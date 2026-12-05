const { connectDatabase } = require('../database/connection');
const logger = require('../config/logger');
const { normalizeGroupJid } = require('../utils/jid');
const giveawayRepo = require('../repositories/giveawayRepository');
const giveawayService = require('../services/giveawayService');

/**
 * Verify that the authenticated dashboard user owns or has linked access to `groupToken`.
 */
async function ensureGroupAccess(req, res, groupToken) {
  const cleanGroup = normalizeGroupJid(groupToken) || String(groupToken || '').trim();
  const db = await connectDatabase();
  if (req.user?.role === 'owner') {
    return { db, groupJid: cleanGroup };
  }
  const hasAccess = await db.get(
    'SELECT 1 FROM user_groups WHERE user_id = ? AND group_id = ?',
    [req.user.id, cleanGroup]
  );
  if (!hasAccess) {
    res.status(403).json({ error: 'Akses ditolak' });
    return null;
  }
  return { db, groupJid: cleanGroup };
}

/**
 * Fetch an event and verify it belongs to the authorized groupToken.
 */
async function ensureEventInGroup(req, res, groupToken, eventId) {
  const access = await ensureGroupAccess(req, res, groupToken);
  if (!access) return null;

  const event = await giveawayRepo.getEventById(Number(eventId), access.db);
  if (!event || (event.group_jid && event.group_jid !== access.groupJid)) {
    res.status(404).json({ error: 'Event giveaway tidak ditemukan pada grup ini' });
    return null;
  }
  return { ...access, event };
}

/**
 * Mount all Anniversary Giveaway Admin endpoints under `/api/giveaway`.
 */
function registerGiveawayRoutes(app, { authenticate, getSock }) {
  // List all events for a group + available linked/rental groups
  app.get('/api/giveaway/:groupToken/events', authenticate, async (req, res) => {
    try {
      const access = await ensureGroupAccess(req, res, req.params.groupToken);
      if (!access) return;

      const events = await giveawayRepo.listEvents({ groupJid: access.groupJid }, access.db);
      const sock = getSock();
      const botConnected = Boolean(sock?.user);

      let availableGroups = [];
      if (req.user?.role === 'owner') {
        availableGroups = await access.db.all(
          'SELECT group_id AS jid, group_name AS name, is_active FROM rentals ORDER BY group_name ASC'
        );
      } else {
        availableGroups = await access.db.all(
          `SELECT r.group_id AS jid, r.group_name AS name, r.is_active
           FROM user_groups ug
           JOIN rentals r ON r.group_id = ug.group_id
           WHERE ug.user_id = ?
           ORDER BY r.group_name ASC`,
          [req.user.id]
        );
      }

      const enriched = await Promise.all(
        events.map(async (ev) => ({
          ...ev,
          overview: await giveawayRepo.getEventOverview(ev.id, access.db),
          readiness: await giveawayService.evaluateEventReadiness(ev.id, {
            sock,
            requireConnectedBot: true,
            dbOverride: access.db,
          }),
        }))
      );

      res.json({
        botConnected,
        botUser: sock?.user || null,
        availableGroups,
        events: enriched,
      });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] list events failed');
      res.status(500).json({ error: 'Gagal memuat daftar event giveaway' });
    }
  });

  // Create new event (or clone configuration template)
  app.post('/api/giveaway/:groupToken/events', authenticate, async (req, res) => {
    try {
      const access = await ensureGroupAccess(req, res, req.params.groupToken);
      if (!access) return;

      const body = req.body || {};
      const name = String(body.name || 'DitsStore 1st Anniversary Giveaway').trim();
      if (!name) return res.status(400).json({ error: 'Nama event wajib diisi' });

      const targetGroup = normalizeGroupJid(body.group_jid || access.groupJid) || access.groupJid;
      if (targetGroup !== access.groupJid && req.user?.role !== 'owner') {
        return res.status(403).json({ error: 'Tidak memiliki akses ke grup tujuan' });
      }

      const event = await giveawayRepo.createEvent(
        {
          name,
          group_jid: targetGroup,
          command: String(body.command || '#happybirhtdayditstore1th').trim() || '#happybirhtdayditstore1th',
          max_claims_per_user: Number(body.max_claims_per_user || 1),
          starts_at: body.starts_at || null,
          ends_at: body.ends_at || null,
          created_by: req.user?.email || String(req.user?.id || ''),
        },
        access.db
      );

      res.status(201).json(event);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] create event failed');
      res.status(400).json({ error: err?.message || 'Gagal membuat event' });
    }
  });

  // Update event configuration
  app.put('/api/giveaway/:groupToken/events/:eventId', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      if (ctx.event.status === 'ENDED') {
        return res.status(400).json({ error: 'Event yang sudah berakhir tidak dapat diubah' });
      }

      const body = req.body || {};
      const updates = {};
      if (body.name !== undefined) updates.name = String(body.name).trim();
      if (body.command !== undefined) {
        const cmd = String(body.command).trim();
        if (!cmd) return res.status(400).json({ error: 'Command giveaway wajib diisi' });
        updates.command = cmd;
      }
      if (body.group_jid !== undefined && ctx.event.status !== 'ACTIVE') {
        const nextGroup = normalizeGroupJid(body.group_jid);
        if (nextGroup) updates.group_jid = nextGroup;
      }
      if (body.starts_at !== undefined) updates.starts_at = body.starts_at || null;
      if (body.ends_at !== undefined) updates.ends_at = body.ends_at || null;
      if (body.max_claims_per_user !== undefined) {
        updates.max_claims_per_user = Math.max(1, Number(body.max_claims_per_user) || 1);
      }

      const updated = await giveawayRepo.updateEvent(ctx.event.id, updates, ctx.db);
      res.json(updated);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] update event failed');
      res.status(400).json({ error: err?.message || 'Gagal menyimpan konfigurasi event' });
    }
  });

  // Full event dashboard snapshot (overview + readiness + rewards + leaderboard + logs)
  app.get('/api/giveaway/:groupToken/events/:eventId/state', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const sock = getSock();
      const [overview, readiness, rewards, leaderboard, logs] = await Promise.all([
        giveawayRepo.getEventOverview(ctx.event.id, ctx.db),
        giveawayService.evaluateEventReadiness(ctx.event.id, {
          sock,
          requireConnectedBot: true,
          dbOverride: ctx.db,
        }),
        giveawayRepo.listRewards(ctx.event.id, ctx.db),
        giveawayRepo.getLeaderboard(ctx.event.id, ctx.db),
        giveawayRepo.listActivityLogs(ctx.event.id, { limit: 150 }, ctx.db),
      ]);

      res.json({
        botConnected: Boolean(sock?.user),
        overview,
        readiness,
        rewards,
        leaderboard,
        logs,
      });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] get state failed');
      res.status(500).json({ error: 'Gagal memuat detail event giveaway' });
    }
  });

  // Capture current group members into snapshot
  app.post('/api/giveaway/:groupToken/events/:eventId/snapshot/capture', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const sock = getSock();
      const result = await giveawayService.captureGroupSnapshot(ctx.event.id, {
        sock,
        dbOverride: ctx.db,
      });
      res.json(result);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] capture snapshot failed');
      res.status(400).json({ error: err?.message || 'Gagal mengambil snapshot anggota grup' });
    }
  });

  // Reset member snapshot (only before event starts / when not active)
  app.post('/api/giveaway/:groupToken/events/:eventId/snapshot/reset', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const result = await giveawayService.resetSnapshot(ctx.event.id, { dbOverride: ctx.db });
      res.json(result);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] reset snapshot failed');
      res.status(400).json({ error: err?.message || 'Gagal mereset snapshot anggota' });
    }
  });

  // List captured eligible members
  app.get('/api/giveaway/:groupToken/events/:eventId/members', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const search = String(req.query.search || '');
      const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 500));
      const offset = Math.max(0, Number(req.query.offset) || 0);
      const members = await giveawayRepo.listEligibleMembers(
        ctx.event.id,
        { search, limit, offset },
        ctx.db
      );
      res.json({ members });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] list eligible members failed');
      res.status(500).json({ error: 'Gagal memuat daftar anggota eligible' });
    }
  });

  // Event lifecycle transitions: start | pause | resume | end
  app.post('/api/giveaway/:groupToken/events/:eventId/lifecycle', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const action = String(req.body?.action || '').toLowerCase();
      const sock = getSock();
      const event = await giveawayService.transitionEventLifecycle(ctx.event.id, action, {
        sock,
        requireConnectedBot: true,
        dbOverride: ctx.db,
      });
      res.json({ event });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] lifecycle transition failed');
      res.status(400).json({ error: err?.message || 'Gagal mengubah status event' });
    }
  });

  // Save Top 3 Fastest Rewards
  app.put('/api/giveaway/:groupToken/events/:eventId/fastest', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
      const rewards = await giveawayService.upsertFastestRewards(ctx.event.id, slots, {
        dbOverride: ctx.db,
      });
      res.json({ rewards });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] save fastest rewards failed');
      res.status(400).json({ error: err?.message || 'Gagal menyimpan hadiah Top 3' });
    }
  });

  // Bulk or single add to Random Reward Pool
  app.post('/api/giveaway/:groupToken/events/:eventId/rewards/bulk', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
      const result = await giveawayService.addRandomRewards(ctx.event.id, entries, {
        dbOverride: ctx.db,
      });
      res.json(result);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] add random rewards failed');
      res.status(400).json({ error: err?.message || 'Gagal menambahkan invoice ke Random Pool' });
    }
  });

  // Validate invoice list (format, duplicate check, optional BotTele verification)
  app.post('/api/giveaway/:groupToken/events/:eventId/rewards/validate', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const codes = Array.isArray(req.body?.codes) ? req.body.codes : [];
      const checkExternal = Boolean(req.body?.checkExternal);
      const results = await giveawayService.validateInvoicesAgainstSystem(ctx.event.id, codes, {
        checkExternal,
        dbOverride: ctx.db,
      });
      res.json({ results });
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] validate rewards failed');
      res.status(400).json({ error: err?.message || 'Gagal memvalidasi invoice' });
    }
  });

  // Edit AVAILABLE reward
  app.put('/api/giveaway/:groupToken/events/:eventId/rewards/:rewardId', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const updated = await giveawayService.updateReward(
        ctx.event.id,
        Number(req.params.rewardId),
        req.body || {},
        { dbOverride: ctx.db }
      );
      res.json(updated);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] update reward failed');
      res.status(400).json({ error: err?.message || 'Gagal memperbarui invoice' });
    }
  });

  // Delete AVAILABLE reward
  app.delete('/api/giveaway/:groupToken/events/:eventId/rewards/:rewardId', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const result = await giveawayService.deleteAvailableReward(
        ctx.event.id,
        Number(req.params.rewardId),
        { dbOverride: ctx.db }
      );
      res.json(result);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] delete reward failed');
      res.status(400).json({ error: err?.message || 'Gagal menghapus invoice' });
    }
  });

  // Retry failed private message delivery on the exact same assigned invoice
  app.post('/api/giveaway/:groupToken/events/:eventId/claims/:claimId/retry', authenticate, async (req, res) => {
    try {
      const ctx = await ensureEventInGroup(req, res, req.params.groupToken, req.params.eventId);
      if (!ctx) return;

      const sock = getSock();
      const result = await giveawayService.deliverQueuedClaim(Number(req.params.claimId), {
        sock,
        isRetry: true,
        dbOverride: ctx.db,
      });
      res.json(result);
    } catch (err) {
      logger.error({ err: err?.message }, '[giveaway-api] retry delivery failed');
      res.status(400).json({ error: err?.message || 'Gagal mengulang pengiriman invoice' });
    }
  });
}

module.exports = { registerGiveawayRoutes };
