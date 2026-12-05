const crypto = require('crypto');
const logger = require('../config/logger');
const {
  normalizeUserJid,
  normalizeGroupJid,
  extractJidDigits,
  buildCanonicalMemberId,
  maskPhoneNumber,
} = require('../utils/jid');
const { reactSuccess, reactError } = require('../utils/messageActions');
const giveawayRepo = require('../repositories/giveawayRepository');
const contactRepository = require('../repositories/contactRepository');

// Short-lived live group participant cache (10s TTL) invalidated on group-participants.update
const GROUP_CACHE_TTL_MS = 10_000;
const groupParticipantsCache = new Map();

function invalidateGroupCache(groupJid) {
  const clean = normalizeGroupJid(groupJid);
  if (clean) groupParticipantsCache.delete(clean);
}

/**
 * Resolve live group participants via Baileys with short-lived cache.
 */
async function getLiveGroupMetadata(sock, groupJid, { forceRefresh = false } = {}) {
  const cleanGroup = normalizeGroupJid(groupJid);
  if (!sock || !cleanGroup) return null;

  const cached = groupParticipantsCache.get(cleanGroup);
  if (!forceRefresh && cached && Date.now() - cached.ts < GROUP_CACHE_TTL_MS) {
    return cached.meta;
  }

  const meta = await sock.groupMetadata(cleanGroup);
  groupParticipantsCache.set(cleanGroup, { meta, ts: Date.now() });
  return meta;
}

/**
 * Format exact private WhatsApp reward message matching Section 6 templates.
 */
function buildRewardDeliveryMessage({ rewardType, claimRank, productName, invoiceCode }) {
  const prod = String(productName || 'Hadiah Anniversary').trim();
  const inv = String(invoiceCode || '').trim();

  if (rewardType === 'FASTEST' && Number(claimRank) >= 1 && Number(claimRank) <= 3) {
    return (
      `╭━━〔 🎂 DITSSTORE ANNIVERSARY 〕\n` +
      `┃\n` +
      `┃ 🏆 SELAMAT!\n` +
      `┃ Kamu menjadi peserta tercepat\n` +
      `┃ ke-${claimRank} dalam giveaway DitsStore.\n` +
      `┃\n` +
      `┃ 🎁 Hadiah: ${prod}\n` +
      `┃ 🎟️ Invoice: ${inv}\n` +
      `┃ 💰 Harga: GRATIS\n` +
      `┃\n` +
      `╰━━━━━━━━━━━━━━━━\n\n` +
      `Cara mengambil hadiah:\n\n` +
      `1. Buka https://ditstore.biz.id/#pesanan\n` +
      `2. Masukkan kode invoice di atas.\n` +
      `3. Ambil produk hadiah kamu.\n\n` +
      `Jangan membagikan kode invoice kepada orang lain.\n\n` +
      `Terima kasih sudah menjadi bagian dari perjalanan DitsStore selama satu tahun! ❤️`
    );
  }

  return (
    `╭━━〔 🎂 DITSSTORE ANNIVERSARY 〕\n` +
    `┃\n` +
    `┃ 🎉 SELAMAT!\n` +
    `┃ Kamu berhasil mendapatkan\n` +
    `┃ hadiah Anniversary DitsStore.\n` +
    `┃\n` +
    `┃ 🎁 Hadiah: ${prod}\n` +
    `┃ 🎟️ Invoice: ${inv}\n` +
    `┃ 💰 Harga: GRATIS\n` +
    `┃\n` +
    `╰━━━━━━━━━━━━━━━━\n\n` +
    `Klaim hadiah kamu melalui:\n` +
    `https://ditstore.biz.id/#pesanan\n\n` +
    `Terima kasih sudah menjadi bagian dari perjalanan DitsStore! ❤️`
  );
}

/**
 * Validate invoice code format without leaking raw code in logs.
 */
function validateInvoiceCodeFormat(rawCode) {
  const normalized = String(rawCode || '').trim().toUpperCase();
  if (!normalized) {
    return { valid: false, normalized, reason: 'Kode invoice kosong' };
  }
  if (normalized.length < 5 || normalized.length > 64) {
    return { valid: false, normalized, reason: 'Panjang kode harus 5-64 karakter' };
  }
  if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(normalized)) {
    return { valid: false, normalized, reason: 'Hanya huruf, angka, tanda hubung (-), atau underscore (_)' };
  }
  const suffixPart = normalized.replace(/^[A-Z]+[-_]?/, '');
  const isWeakSequential = /^\d{1,4}$/.test(suffixPart);
  return {
    valid: true,
    normalized,
    weakEntropy: isWeakSequential,
    reason: isWeakSequential ? 'Peringatan: pola angka pendek mudah ditebak' : '',
  };
}

/**
 * Build a contact name lookup map from SQLite contacts repository.
 */
async function buildContactLookupMap() {
  const contacts = await contactRepository.getAll().catch(() => []);
  const map = new Map();
  for (const c of contacts || []) {
    if (!c.jid || !c.name) continue;
    const cleanName = String(c.name).trim();
    if (!cleanName) continue;
    map.set(String(c.jid).toLowerCase(), cleanName);
    const digits = extractJidDigits(c.jid);
    if (digits) {
      map.set(digits, cleanName);
      map.set(`${digits}@s.whatsapp.net`, cleanName);
      map.set(`${digits}@lid`, cleanName);
    }
  }
  return map;
}

/**
 * Capture and lock current group members into giveaway_eligible_members.
 * Handles JID, LID, and PN mapping so a member cannot hold duplicate identities.
 */
async function captureGroupSnapshot(eventId, { sock, dbOverride = null } = {}) {
  const event = await giveawayRepo.getEventById(eventId, dbOverride);
  if (!event) throw new Error('Event tidak ditemukan');
  if (event.status === 'ACTIVE') {
    throw new Error('Tidak dapat mengambil atau mengubah snapshot saat event sedang ACTIVE');
  }
  if (!event.group_jid) {
    throw new Error('Pilih grup WhatsApp terlebih dahulu sebelum mengambil snapshot');
  }
  if (!sock || !sock.user) {
    throw new Error('WhatsApp bot tidak terhubung');
  }

  const meta = await getLiveGroupMetadata(sock, event.group_jid, { forceRefresh: true });
  const participants = Array.isArray(meta?.participants) ? meta.participants : [];
  if (participants.length === 0) {
    throw new Error('Gagal mengambil anggota grup atau grup tidak memiliki peserta');
  }

  const contactMap = await buildContactLookupMap();
  const deduped = new Map();
  const capturedAt = new Date().toISOString();

  for (const p of participants) {
    const rawId = normalizeUserJid(p.id || '');
    const phoneJid = normalizeUserJid(p.phoneNumber || (rawId.endsWith('@s.whatsapp.net') ? rawId : ''));
    const lidJid = normalizeUserJid(rawId.endsWith('@lid') ? rawId : (p.lid || ''));

    const canonicalId = buildCanonicalMemberId({
      phoneJid,
      lidJid,
      fallbackJid: rawId,
    });
    if (!canonicalId) continue;

    const phoneDigits = extractJidDigits(phoneJid);
    const lidDigits = extractJidDigits(lidJid);
    const storePhone = phoneJid ? sock.store?.contacts?.[phoneJid] : null;
    const storeLid = lidJid ? sock.store?.contacts?.[lidJid] : null;
    const storeRaw = rawId ? sock.store?.contacts?.[rawId] : null;

    const rawName =
      (phoneJid && contactMap.get(phoneJid)) ||
      (lidJid && contactMap.get(lidJid)) ||
      (rawId && contactMap.get(rawId)) ||
      (phoneDigits && contactMap.get(phoneDigits)) ||
      (lidDigits && contactMap.get(lidDigits)) ||
      p.pushName ||
      p.notify ||
      p.name ||
      storePhone?.name ||
      storePhone?.notify ||
      storeLid?.name ||
      storeLid?.notify ||
      storeRaw?.name ||
      storeRaw?.notify ||
      '';

    const displayName = String(rawName || '').trim() || maskPhoneNumber(phoneDigits || lidDigits);

    const existing = deduped.get(canonicalId);
    if (existing) {
      if (!existing.whatsapp_jid && phoneJid) existing.whatsapp_jid = phoneJid;
      if (!existing.whatsapp_lid && lidJid) existing.whatsapp_lid = lidJid;
      if (existing.display_name.startsWith('+') && displayName && !displayName.startsWith('+')) {
        existing.display_name = displayName;
      }
    } else {
      deduped.set(canonicalId, {
        canonical_member_id: canonicalId,
        whatsapp_jid: phoneJid,
        whatsapp_lid: lidJid,
        display_name: displayName,
      });
    }
  }

  const memberRows = Array.from(deduped.values());

  return giveawayRepo.withTransaction(async (db) => {
    await db.run('DELETE FROM giveaway_eligible_members WHERE event_id = ?', [eventId]);

    for (const m of memberRows) {
      await db.run(
        `INSERT INTO giveaway_eligible_members
          (event_id, group_jid, canonical_member_id, whatsapp_jid, whatsapp_lid, display_name, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          eventId,
          event.group_jid,
          m.canonical_member_id,
          m.whatsapp_jid,
          m.whatsapp_lid,
          m.display_name,
          capturedAt,
        ]
      );
    }

    await db.run(
      `UPDATE giveaway_events
       SET snapshot_at = ?, snapshot_count = ?, updated_at = ?
       WHERE id = ?`,
      [capturedAt, memberRows.length, capturedAt, eventId]
    );

    await giveawayRepo.insertActivityLog(db, {
      eventId,
      action: 'SNAPSHOT_CAPTURED',
      metadata: {
        group_jid: event.group_jid,
        member_count: memberRows.length,
        captured_at: capturedAt,
      },
      createdAt: capturedAt,
    });

    await syncReadyStatusInTx(db, eventId);
    return {
      snapshot_at: capturedAt,
      snapshot_count: memberRows.length,
      members: memberRows,
    };
  }, dbOverride);
}

/**
 * Reset eligible member snapshot (blocked when ACTIVE).
 */
async function resetSnapshot(eventId, { dbOverride = null } = {}) {
  return giveawayRepo.withTransaction(async (db) => {
    const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
    if (!event) throw new Error('Event tidak ditemukan');
    if (event.status === 'ACTIVE') {
      throw new Error('Snapshot tidak dapat direset saat event sedang ACTIVE');
    }
    const claimedRow = await db.get('SELECT COUNT(*) AS cnt FROM giveaway_claims WHERE event_id = ?', [eventId]);
    if (Number(claimedRow?.cnt || 0) > 0) {
      throw new Error('Snapshot tidak dapat direset karena sudah ada peserta yang melakukan klaim');
    }

    const now = new Date().toISOString();
    await db.run('DELETE FROM giveaway_eligible_members WHERE event_id = ?', [eventId]);
    const nextStatus = event.status === 'READY' ? 'DRAFT' : event.status;
    await db.run(
      `UPDATE giveaway_events
       SET snapshot_at = NULL, snapshot_count = 0, status = ?, updated_at = ?
       WHERE id = ?`,
      [nextStatus, now, eventId]
    );

    await giveawayRepo.insertActivityLog(db, {
      eventId,
      action: 'SNAPSHOT_RESET',
      metadata: { previous_count: event.snapshot_count || 0 },
      createdAt: now,
    });

    return { reset: true };
  }, dbOverride);
}

/**
 * Update event readiness between DRAFT and READY inside an open transaction.
 */
async function syncReadyStatusInTx(db, eventId) {
  const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
  if (!event || (event.status !== 'DRAFT' && event.status !== 'READY')) return event;

  const memberCount = await db.get(
    'SELECT COUNT(*) AS cnt FROM giveaway_eligible_members WHERE event_id = ?',
    [eventId]
  );
  const fastestRows = await db.all(
    `SELECT priority_rank, invoice_code FROM giveaway_rewards
     WHERE event_id = ? AND reward_type = 'FASTEST' AND priority_rank IN (1, 2, 3)`,
    [eventId]
  );

  const hasAllTop3 = [1, 2, 3].every((rank) => {
    const row = fastestRows.find((r) => Number(r.priority_rank) === rank);
    return row && validateInvoiceCodeFormat(row.invoice_code).valid;
  });

  const isReady =
    Boolean(event.group_jid) &&
    Boolean(event.snapshot_at) &&
    Number(memberCount?.cnt || 0) > 0 &&
    hasAllTop3;

  const targetStatus = isReady ? 'READY' : 'DRAFT';
  if (targetStatus !== event.status) {
    await db.run('UPDATE giveaway_events SET status = ?, updated_at = ? WHERE id = ?', [
      targetStatus,
      new Date().toISOString(),
      eventId,
    ]);
  }
  return db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
}

/**
 * Configure Top 3 Fastest Rewards (Rank 1, 2, 3).
 * Never alters already RESERVED/ASSIGNED/DELIVERED slots.
 */
async function upsertFastestRewards(eventId, slots = [], { dbOverride = null } = {}) {
  if (!Array.isArray(slots) || slots.length === 0) {
    throw new Error('Data hadiah Top 3 tidak valid');
  }

  const normalizedSlots = [];
  const seenCodes = new Set();

  for (const item of slots) {
    const rank = Number(item.priority_rank);
    if (![1, 2, 3].includes(rank)) {
      throw new Error(`Ranking prioritas harus 1, 2, atau 3 (ditemukan: ${item.priority_rank})`);
    }
    const { valid, normalized, reason } = validateInvoiceCodeFormat(item.invoice_code);
    if (!valid) {
      throw new Error(`Rank ${rank}: ${reason}`);
    }
    if (seenCodes.has(normalized)) {
      throw new Error(`Invoice Rank ${rank} duplikat dengan posisi lain`);
    }
    seenCodes.add(normalized);

    normalizedSlots.push({
      priority_rank: rank,
      invoice_code: normalized,
      product_name: String(item.product_name || '').trim() || `Hadiah Juara ${rank}`,
      duration: String(item.duration || '').trim() || '-',
    });
  }

  return giveawayRepo.withTransaction(async (db) => {
    const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
    if (!event) throw new Error('Event tidak ditemukan');

    const now = new Date().toISOString();

    for (const slot of normalizedSlots) {
      const existingAtRank = await db.get(
        `SELECT * FROM giveaway_rewards
         WHERE event_id = ? AND reward_type = 'FASTEST' AND priority_rank = ?`,
        [eventId, slot.priority_rank]
      );

      if (existingAtRank && existingAtRank.status !== 'AVAILABLE') {
        if (existingAtRank.invoice_code !== slot.invoice_code) {
          throw new Error(`Juara ${slot.priority_rank} sudah diklaim dan tidak dapat diganti`);
        }
        continue;
      }

      const conflict = await db.get(
        'SELECT id, event_id, reward_type, priority_rank FROM giveaway_rewards WHERE invoice_code = ?',
        [slot.invoice_code]
      );
      if (conflict && (!existingAtRank || conflict.id !== existingAtRank.id)) {
        throw new Error(
          conflict.reward_type === 'RANDOM'
            ? `Invoice untuk Juara ${slot.priority_rank} sudah berada di Random Pool`
            : `Invoice untuk Juara ${slot.priority_rank} sudah dipakai pada slot/event lain`
        );
      }

      if (existingAtRank) {
        await db.run(
          `UPDATE giveaway_rewards
           SET invoice_code = ?, product_name = ?, duration = ?
           WHERE id = ?`,
          [slot.invoice_code, slot.product_name, slot.duration, existingAtRank.id]
        );
      } else {
        await db.run(
          `INSERT INTO giveaway_rewards
            (event_id, invoice_code, product_name, duration, reward_type, priority_rank, status, created_at)
           VALUES (?, ?, ?, ?, 'FASTEST', ?, 'AVAILABLE', ?)`,
          [eventId, slot.invoice_code, slot.product_name, slot.duration, slot.priority_rank, now]
        );
      }
    }

    await giveawayRepo.insertActivityLog(db, {
      eventId,
      action: 'FASTEST_REWARDS_UPDATED',
      metadata: { slots_updated: normalizedSlots.map((s) => s.priority_rank) },
      createdAt: now,
    });

    await syncReadyStatusInTx(db, eventId);
    return giveawayRepo.listRewards(eventId, db);
  }, dbOverride);
}

/**
 * Bulk add or single add rewards to the Random Reward Pool with duplicate detection.
 */
async function addRandomRewards(eventId, entries = [], { dbOverride = null } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Daftar invoice kosong');
  }

  return giveawayRepo.withTransaction(async (db) => {
    const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
    if (!event) throw new Error('Event tidak ditemukan');

    const now = new Date().toISOString();
    const added = [];
    const duplicates = [];
    const invalid = [];
    const batchSeen = new Set();

    for (const rawEntry of entries) {
      const invoiceInput = typeof rawEntry === 'string' ? rawEntry : rawEntry?.invoice_code;
      const productName =
        typeof rawEntry === 'object' && rawEntry?.product_name
          ? String(rawEntry.product_name).trim()
          : 'Hadiah Giveaway DitsStore';
      const duration =
        typeof rawEntry === 'object' && rawEntry?.duration
          ? String(rawEntry.duration).trim()
          : '-';

      const check = validateInvoiceCodeFormat(invoiceInput);
      if (!check.valid) {
        invalid.push({ code: String(invoiceInput || ''), reason: check.reason });
        continue;
      }

      if (batchSeen.has(check.normalized)) {
        duplicates.push({ code: check.normalized, reason: 'Duplikat dalam input import' });
        continue;
      }
      batchSeen.add(check.normalized);

      const existsInDb = await db.get(
        'SELECT id, reward_type, event_id FROM giveaway_rewards WHERE invoice_code = ?',
        [check.normalized]
      );
      if (existsInDb) {
        duplicates.push({
          code: check.normalized,
          reason:
            existsInDb.reward_type === 'FASTEST'
              ? 'Sudah terdaftar pada Top 3 Fastest Rewards'
              : 'Sudah ada di database reward',
        });
        continue;
      }

      const res = await db.run(
        `INSERT INTO giveaway_rewards
          (event_id, invoice_code, product_name, duration, reward_type, priority_rank, status, created_at)
         VALUES (?, ?, ?, ?, 'RANDOM', NULL, 'AVAILABLE', ?)`,
        [eventId, check.normalized, productName, duration, now]
      );
      added.push({
        id: res.lastID,
        invoice_code: check.normalized,
        product_name: productName,
        duration,
        weakEntropy: check.weakEntropy,
      });
    }

    if (added.length > 0) {
      await giveawayRepo.insertActivityLog(db, {
        eventId,
        action: 'RANDOM_POOL_ADDED',
        metadata: { added_count: added.length, duplicate_count: duplicates.length },
        createdAt: now,
      });
    }

    return {
      added_count: added.length,
      duplicate_count: duplicates.length,
      invalid_count: invalid.length,
      added,
      duplicates,
      invalid,
    };
  }, dbOverride);
}

/**
 * Edit an unallocated (AVAILABLE) reward.
 */
async function updateReward(eventId, rewardId, fields = {}, { dbOverride = null } = {}) {
  return giveawayRepo.withTransaction(async (db) => {
    const reward = await db.get(
      'SELECT * FROM giveaway_rewards WHERE id = ? AND event_id = ?',
      [rewardId, eventId]
    );
    if (!reward) throw new Error('Reward tidak ditemukan');
    if (reward.status !== 'AVAILABLE') {
      throw new Error('Invoice yang sudah dialokasikan tidak dapat diubah');
    }

    const nextCode =
      fields.invoice_code !== undefined
        ? validateInvoiceCodeFormat(fields.invoice_code)
        : { valid: true, normalized: reward.invoice_code };
    if (!nextCode.valid) throw new Error(nextCode.reason);

    if (nextCode.normalized !== reward.invoice_code) {
      const dup = await db.get(
        'SELECT id FROM giveaway_rewards WHERE invoice_code = ? AND id != ?',
        [nextCode.normalized, rewardId]
      );
      if (dup) throw new Error('Kode invoice tersebut sudah digunakan');
    }

    const nextProduct =
      fields.product_name !== undefined
        ? String(fields.product_name).trim() || reward.product_name
        : reward.product_name;
    const nextDuration =
      fields.duration !== undefined
        ? String(fields.duration).trim() || '-'
        : reward.duration;

    await db.run(
      `UPDATE giveaway_rewards
       SET invoice_code = ?, product_name = ?, duration = ?
       WHERE id = ?`,
      [nextCode.normalized, nextProduct, nextDuration, rewardId]
    );

    return db.get('SELECT * FROM giveaway_rewards WHERE id = ?', [rewardId]);
  }, dbOverride);
}

/**
 * Delete an AVAILABLE reward from the pool.
 */
async function deleteAvailableReward(eventId, rewardId, { dbOverride = null } = {}) {
  return giveawayRepo.withTransaction(async (db) => {
    const reward = await db.get(
      'SELECT * FROM giveaway_rewards WHERE id = ? AND event_id = ?',
      [rewardId, eventId]
    );
    if (!reward) throw new Error('Reward tidak ditemukan');
    if (reward.status !== 'AVAILABLE') {
      throw new Error('Invoice yang sudah dialokasikan atau terkirim tidak dapat dihapus');
    }

    await db.run('DELETE FROM giveaway_rewards WHERE id = ?', [rewardId]);
    await syncReadyStatusInTx(db, eventId);
    return { deleted: true };
  }, dbOverride);
}

/**
 * Validate invoice codes against format, existing pool duplicates, and optionally BotTele VPS API.
 */
async function validateInvoicesAgainstSystem(eventId, codes = [], { checkExternal = false, dbOverride = null } = {}) {
  const db = await giveawayRepo.getDb(dbOverride);
  const results = [];
  const seen = new Set();

  for (const raw of codes) {
    const fmt = validateInvoiceCodeFormat(raw);
    const entry = {
      code: fmt.normalized || String(raw || '').trim(),
      valid_format: fmt.valid,
      weak_entropy: Boolean(fmt.weakEntropy),
      duplicate_in_batch: false,
      exists_in_giveaway: false,
      external_status: null,
      reason: fmt.reason || '',
    };

    if (fmt.valid) {
      if (seen.has(fmt.normalized)) {
        entry.duplicate_in_batch = true;
        entry.reason = 'Duplikat di input';
      }
      seen.add(fmt.normalized);

      const existing = await db.get(
        'SELECT id, event_id, reward_type, priority_rank FROM giveaway_rewards WHERE invoice_code = ?',
        [fmt.normalized]
      );
      if (existing) {
        entry.exists_in_giveaway = true;
        entry.reason =
          Number(existing.event_id) === Number(eventId)
            ? `Sudah terdaftar di event ini (${existing.reward_type})`
            : 'Sudah terdaftar di event lain';
      }

      if (checkExternal && !existing) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const res = await fetch(
            `https://pay.ditstore.biz.id/api/order-status/${encodeURIComponent(fmt.normalized)}`,
            { headers: { Accept: 'application/json' }, signal: controller.signal }
          );
          clearTimeout(timer);
          if (res.ok) {
            const data = await res.json().catch(() => null);
            entry.external_status = data?.success ? `FOUND_${String(data.status || 'UNKNOWN').toUpperCase()}` : 'NOT_FOUND_BOTTELE';
          } else {
            entry.external_status = 'NOT_FOUND_BOTTELE';
          }
        } catch {
          entry.external_status = 'EXTERNAL_CHECK_UNAVAILABLE';
        }
      }
    }

    results.push(entry);
  }

  return results;
}

/**
 * Evaluate strict pre-start readiness checklist (Section 12).
 */
async function evaluateEventReadiness(eventId, { sock = null, requireConnectedBot = true, dbOverride = null } = {}) {
  const db = await giveawayRepo.getDb(dbOverride);
  const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
  if (!event) throw new Error('Event tidak ditemukan');

  const memberCountRow = await db.get(
    'SELECT COUNT(*) AS cnt FROM giveaway_eligible_members WHERE event_id = ?',
    [eventId]
  );
  const rewards = await db.all(
    'SELECT * FROM giveaway_rewards WHERE event_id = ?',
    [eventId]
  );

  const fastestByRank = new Map();
  for (const r of rewards) {
    if (r.reward_type === 'FASTEST' && [1, 2, 3].includes(Number(r.priority_rank))) {
      fastestByRank.set(Number(r.priority_rank), r);
    }
  }

  const seenCodes = new Set();
  let hasDuplicate = false;
  let hasInvalidFormat = false;
  for (const r of rewards) {
    const check = validateInvoiceCodeFormat(r.invoice_code);
    if (!check.valid) hasInvalidFormat = true;
    if (seenCodes.has(check.normalized)) hasDuplicate = true;
    seenCodes.add(check.normalized);
  }

  const botConnected = !requireConnectedBot || Boolean(sock?.user);
  const hasGroup = Boolean(event.group_jid);
  const hasSnapshot = Boolean(event.snapshot_at) && Number(memberCountRow?.cnt || 0) > 0;
  const hasTop3 = [1, 2, 3].every((rank) => {
    const row = fastestByRank.get(rank);
    return row && validateInvoiceCodeFormat(row.invoice_code).valid;
  });

  const checks = [
    { key: 'group', label: 'Grup WhatsApp terpilih', passed: hasGroup },
    { key: 'snapshot', label: 'Member snapshot tersedia', passed: hasSnapshot },
    { key: 'bot', label: 'Bot WhatsApp terhubung', passed: botConnected },
    { key: 'top3', label: 'Invoice Top 3 (Juara 1, 2, 3) lengkap', passed: hasTop3 },
    { key: 'no_duplicates', label: 'Tidak ada invoice duplikat', passed: !hasDuplicate },
    { key: 'valid_invoices', label: 'Seluruh format invoice valid', passed: !hasInvalidFormat },
  ];

  const reasons = checks.filter((c) => !c.passed).map((c) => c.label);
  return { ready: reasons.length === 0, checks, reasons };
}

/**
 * Transition event lifecycle safely (DRAFT -> READY -> ACTIVE -> PAUSED -> ACTIVE -> ENDED).
 */
async function transitionEventLifecycle(
  eventId,
  action,
  { sock = null, requireConnectedBot = true, dbOverride = null } = {}
) {
  const act = String(action || '').toLowerCase();
  if (!['start', 'pause', 'resume', 'end'].includes(act)) {
    throw new Error('Aksi lifecycle tidak dikenal');
  }

  if (act === 'start' || act === 'resume') {
    const readiness = await evaluateEventReadiness(eventId, {
      sock,
      requireConnectedBot,
      dbOverride,
    });
    if (!readiness.ready) {
      throw new Error(`Event belum siap dimulai: ${readiness.reasons.join('; ')}`);
    }
  }

  return giveawayRepo.withTransaction(async (db) => {
    const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
    if (!event) throw new Error('Event tidak ditemukan');
    const now = new Date().toISOString();

    if (act === 'start') {
      if (!['DRAFT', 'READY'].includes(event.status)) {
        throw new Error(`Event berstatus ${event.status} tidak dapat dimulai (gunakan Resume atau buat event baru)`);
      }
      const availRow = await db.get(
        "SELECT COUNT(*) AS cnt FROM giveaway_rewards WHERE event_id = ? AND status = 'AVAILABLE'",
        [eventId]
      );
      if (Number(availRow?.cnt || 0) === 0) {
        throw new Error('Tidak ada invoice yang tersedia untuk dimulai');
      }
      await db.run(
        `UPDATE giveaway_events SET status = 'ACTIVE', ended_reason = NULL, updated_at = ? WHERE id = ?`,
        [now, eventId]
      );
      await giveawayRepo.insertActivityLog(db, {
        eventId,
        action: 'EVENT_STARTED',
        metadata: { group_jid: event.group_jid },
        createdAt: now,
      });
    } else if (act === 'pause') {
      if (event.status !== 'ACTIVE') {
        throw new Error('Hanya event ACTIVE yang dapat dijeda');
      }
      await db.run(`UPDATE giveaway_events SET status = 'PAUSED', updated_at = ? WHERE id = ?`, [
        now,
        eventId,
      ]);
      await giveawayRepo.insertActivityLog(db, {
        eventId,
        action: 'EVENT_PAUSED',
        metadata: {},
        createdAt: now,
      });
    } else if (act === 'resume') {
      if (event.status !== 'PAUSED') {
        throw new Error('Hanya event PAUSED yang dapat dilanjutkan');
      }
      await db.run(`UPDATE giveaway_events SET status = 'ACTIVE', updated_at = ? WHERE id = ?`, [
        now,
        eventId,
      ]);
      await giveawayRepo.insertActivityLog(db, {
        eventId,
        action: 'EVENT_RESUMED',
        metadata: {},
        createdAt: now,
      });
    } else if (act === 'end') {
      if (event.status === 'ENDED') {
        throw new Error('Event sudah berakhir');
      }
      await db.run(
        `UPDATE giveaway_events SET status = 'ENDED', ended_reason = 'MANUAL', updated_at = ? WHERE id = ?`,
        [now, eventId]
      );
      await giveawayRepo.insertActivityLog(db, {
        eventId,
        action: 'EVENT_ENDED',
        metadata: { reason: 'MANUAL' },
        createdAt: now,
      });
    }

    return db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
  }, dbOverride);
}

/**
 * Resolve sender against live group participants and snapshot members.
 */
async function validateSenderEligibility(sock, event, msg, dbOverride = null) {
  const groupJid = event.group_jid;
  const senderRaw = normalizeUserJid(
    msg?.key?.participant ||
      msg?.message?.extendedTextMessage?.contextInfo?.participant ||
      ''
  );
  const altPn = msg?.key?.participantPn ? normalizeUserJid(msg.key.participantPn) : '';
  const altLid = msg?.key?.participantLid ? normalizeUserJid(msg.key.participantLid) : '';

  const senderCandidates = new Set([senderRaw, altPn, altLid].filter(Boolean));
  for (const c of Array.from(senderCandidates)) {
    const digits = extractJidDigits(c);
    if (digits) {
      senderCandidates.add(`pn:${digits}`);
      senderCandidates.add(`lid:${digits}`);
    }
  }

  // Verify live group membership via Baileys groupMetadata
  let liveParticipants = [];
  try {
    const meta = await getLiveGroupMetadata(sock, groupJid);
    liveParticipants = Array.isArray(meta?.participants) ? meta.participants : [];
  } catch (err) {
    logger.warn({ err: err?.message, groupJid }, '[Giveaway] Failed reading live groupMetadata');
    return { eligible: false, reason: 'GROUP_METADATA_UNAVAILABLE' };
  }

  const matchedLive = liveParticipants.find((p) => {
    const pid = normalizeUserJid(p.id || '');
    const plid = normalizeUserJid(p.lid || '');
    const ppn = normalizeUserJid(p.phoneNumber || '');
    return (
      (pid && senderCandidates.has(pid)) ||
      (plid && senderCandidates.has(plid)) ||
      (ppn && senderCandidates.has(ppn))
    );
  });

  if (!matchedLive) {
    return { eligible: false, reason: 'NOT_CURRENT_MEMBER' };
  }

  // Enrich candidates with all known identifiers for this participant
  const liveIds = [
    normalizeUserJid(matchedLive.id || ''),
    normalizeUserJid(matchedLive.lid || ''),
    normalizeUserJid(matchedLive.phoneNumber || ''),
  ].filter(Boolean);

  for (const id of liveIds) {
    senderCandidates.add(id);
    const d = extractJidDigits(id);
    if (d) {
      senderCandidates.add(`pn:${d}`);
      senderCandidates.add(`lid:${d}`);
    }
  }

  const snapshotMember = await giveawayRepo.findEligibleMemberByCandidates(
    event.id,
    Array.from(senderCandidates),
    dbOverride
  );

  if (!snapshotMember) {
    return { eligible: false, reason: 'NOT_IN_SNAPSHOT', senderKey: liveIds[0] || senderRaw };
  }

  // Prefer PN JID (@s.whatsapp.net) for personal chat delivery, fallback to LID or senderRaw
  const preferredDeliveryJid =
    snapshotMember.whatsapp_jid ||
    altPn ||
    (normalizeUserJid(matchedLive.phoneNumber || '').endsWith('@s.whatsapp.net')
      ? normalizeUserJid(matchedLive.phoneNumber)
      : '') ||
    (senderRaw.endsWith('@s.whatsapp.net') ? senderRaw : '') ||
    snapshotMember.whatsapp_lid ||
    senderRaw;

  const displayName =
    String(msg?.pushName || '').trim() ||
    snapshotMember.display_name ||
    maskPhoneNumber(snapshotMember.canonical_member_id);

  const maskedPhone = maskPhoneNumber(
    snapshotMember.whatsapp_jid || snapshotMember.canonical_member_id || preferredDeliveryJid
  );

  return {
    eligible: true,
    member: snapshotMember,
    preferredDeliveryJid,
    displayName,
    maskedPhone,
  };
}

/**
 * Atomic claim entrypoint called when `#happybirhtdayditstore1th` arrives in a WhatsApp group.
 * Strictly enforces silent ignore for non-eligible/inactive cases, atomic DB allocation,
 * persistent delivery queue, and reaction after confirmed DM delivery.
 */
async function handleIncomingGiveawayCommand({ sock, msg, body, chatJid, isGroup, dbOverride = null }) {
  const trimmedBody = String(body || '').trim().toLowerCase();
  if (!trimmedBody) return { handled: false };

  // Personal chat: never respond, never react
  if (!isGroup) {
    const anyMatch = await giveawayRepo.findAnyActiveGiveawayCommand(trimmedBody, dbOverride);
    if (anyMatch) return { handled: true, outcome: 'IGNORED_PERSONAL_CHAT', reaction: null };
    return { handled: false };
  }

  const groupJid = normalizeGroupJid(chatJid);
  const event = await giveawayRepo.findEventByGroupAndCommand(groupJid, trimmedBody, dbOverride);

  if (!event) {
    const anyCommand = await giveawayRepo.findAnyActiveGiveawayCommand(trimmedBody, dbOverride);
    if (anyCommand) return { handled: true, outcome: 'IGNORED_OTHER_GROUP', reaction: null };
    return { handled: false };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Check active window / status
  if (event.status !== 'ACTIVE') {
    return { handled: true, outcome: `IGNORED_STATUS_${event.status}`, reaction: null };
  }
  if (event.starts_at && Date.parse(event.starts_at) > nowMs) {
    return { handled: true, outcome: 'IGNORED_NOT_STARTED', reaction: null };
  }
  if (event.ends_at && Date.parse(event.ends_at) <= nowMs) {
    await giveawayRepo.updateEvent(event.id, { status: 'ENDED', ended_reason: 'EXPIRED' }, dbOverride);
    return { handled: true, outcome: 'IGNORED_EXPIRED', reaction: null };
  }

  // Validate live membership & snapshot eligibility BEFORE allocating or reacting
  const eligibility = await validateSenderEligibility(sock, event, msg, dbOverride);
  if (!eligibility.eligible) {
    if (eligibility.reason === 'NOT_IN_SNAPSHOT') {
      await giveawayRepo.withTransaction(async (db) => {
        await giveawayRepo.insertActivityLog(db, {
          eventId: event.id,
          action: 'NEW_MEMBER_REJECTED',
          memberId: maskPhoneNumber(eligibility.senderKey || ''),
          metadata: { reason: 'NOT_IN_SNAPSHOT' },
          createdAt: nowIso,
        });
      }, dbOverride).catch(() => {});
    }
    return { handled: true, outcome: eligibility.reason, reaction: null };
  }

  const messageId = String(msg?.key?.id || `msg-${nowMs}-${crypto.randomBytes(4).toString('hex')}`);
  const receivedAt = nowIso;

  // Execute atomic reservation inside exclusive IMMEDIATE transaction
  const txResult = await giveawayRepo.withTransaction(async (db) => {
    const liveEvent = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [event.id]);
    if (!liveEvent || liveEvent.status !== 'ACTIVE') {
      return { outcome: 'IGNORED_NOT_ACTIVE', reaction: null };
    }

    // Deduplicate incoming WhatsApp message event atomically
    try {
      await db.run(
        `INSERT INTO giveaway_processed_messages (group_jid, message_id, sender_jid, outcome, created_at)
         VALUES (?, ?, ?, 'PROCESSING', ?)`,
        [groupJid, messageId, eligibility.preferredDeliveryJid, receivedAt]
      );
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) {
        return { outcome: 'DUPLICATE_MESSAGE', reaction: null };
      }
      throw err;
    }

    // Check if member already claimed in this event
    const existingClaim = await db.get(
      'SELECT id, claim_rank FROM giveaway_claims WHERE event_id = ? AND canonical_member_id = ?',
      [event.id, eligibility.member.canonical_member_id]
    );
    if (existingClaim) {
      await db.run(
        'UPDATE giveaway_processed_messages SET outcome = ? WHERE group_jid = ? AND message_id = ?',
        ['DUPLICATE_CLAIM', groupJid, messageId]
      );
      await giveawayRepo.insertActivityLog(db, {
        eventId: event.id,
        action: 'DUPLICATE_CLAIM_REJECTED',
        memberId: eligibility.member.canonical_member_id,
        metadata: {
          display_name: eligibility.displayName,
          existing_rank: existingClaim.claim_rank,
        },
        createdAt: receivedAt,
      });
      return { outcome: 'DUPLICATE_CLAIM', reaction: '❌' };
    }

    // Determine next atomic rank
    const rankRow = await db.get(
      'SELECT COALESCE(MAX(claim_rank), 0) + 1 AS next_rank FROM giveaway_claims WHERE event_id = ?',
      [event.id]
    );
    const nextRank = Number(rankRow?.next_rank || 1);

    let chosenReward = null;
    if (nextRank <= 3) {
      chosenReward = await db.get(
        `SELECT * FROM giveaway_rewards
         WHERE event_id = ? AND reward_type = 'FASTEST' AND priority_rank = ? AND status = 'AVAILABLE'
         LIMIT 1`,
        [event.id, nextRank]
      );
    } else {
      const randomPool = await db.all(
        `SELECT * FROM giveaway_rewards
         WHERE event_id = ? AND reward_type = 'RANDOM' AND status = 'AVAILABLE'
         ORDER BY id ASC`,
        [event.id]
      );
      if (randomPool.length > 0) {
        const randomIndex = crypto.randomInt(0, randomPool.length);
        chosenReward = randomPool[randomIndex];
      }
    }

    if (!chosenReward) {
      await db.run(
        'UPDATE giveaway_processed_messages SET outcome = ? WHERE group_jid = ? AND message_id = ?',
        ['SOLD_OUT', groupJid, messageId]
      );
      await giveawayRepo.insertActivityLog(db, {
        eventId: event.id,
        action: 'SOLD_OUT_REJECTED',
        memberId: eligibility.member.canonical_member_id,
        metadata: { display_name: eligibility.displayName, attempted_rank: nextRank },
        createdAt: receivedAt,
      });
      return { outcome: 'SOLD_OUT', reaction: '❌' };
    }

    const claimedAt = new Date().toISOString();

    // Reserve invoice atomically
    const updRes = await db.run(
      `UPDATE giveaway_rewards
       SET status = 'ASSIGNED', assigned_to = ?, assigned_at = ?
       WHERE id = ? AND status = 'AVAILABLE'`,
      [eligibility.member.canonical_member_id, claimedAt, chosenReward.id]
    );
    if (!updRes || updRes.changes !== 1) {
      throw new Error('Failed atomic reward reservation');
    }

    // Insert claim record
    const claimIns = await db.run(
      `INSERT INTO giveaway_claims
        (event_id, reward_id, canonical_member_id, whatsapp_jid, display_name, masked_phone,
         claim_rank, reward_type, message_id, group_jid, received_at, claimed_at,
         delivery_status, delivery_attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERY_PENDING', 0, ?)`,
      [
        event.id,
        chosenReward.id,
        eligibility.member.canonical_member_id,
        eligibility.preferredDeliveryJid,
        eligibility.displayName,
        eligibility.maskedPhone,
        nextRank,
        chosenReward.reward_type,
        messageId,
        groupJid,
        receivedAt,
        claimedAt,
        claimedAt,
      ]
    );
    const claimId = claimIns.lastID;

    // Transactional outbox row so restart/crash never loses delivery
    await db.run(
      `INSERT INTO giveaway_delivery_queue
        (event_id, claim_id, reward_id, target_jid, status, attempts, max_attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'PENDING', 0, 5, ?, ?, ?)`,
      [event.id, claimId, chosenReward.id, eligibility.preferredDeliveryJid, claimedAt, claimedAt, claimedAt]
    );

    await db.run(
      'UPDATE giveaway_processed_messages SET outcome = ? WHERE group_jid = ? AND message_id = ?',
      [`CLAIMED_RANK_${nextRank}`, groupJid, messageId]
    );

    await giveawayRepo.insertActivityLog(db, {
      eventId: event.id,
      action: 'VALID_CLAIM_RECEIVED',
      memberId: eligibility.member.canonical_member_id,
      metadata: {
        display_name: eligibility.displayName,
        masked_phone: eligibility.maskedPhone,
        claim_rank: nextRank,
      },
      createdAt: claimedAt,
    });

    const rankAction =
      nextRank === 1
        ? 'FIRST_PLACE_CLAIMED'
        : nextRank === 2
          ? 'SECOND_PLACE_CLAIMED'
          : nextRank === 3
            ? 'THIRD_PLACE_CLAIMED'
            : 'RANDOM_INVOICE_ASSIGNED';

    await giveawayRepo.insertActivityLog(db, {
      eventId: event.id,
      action: rankAction,
      memberId: eligibility.member.canonical_member_id,
      metadata: {
        display_name: eligibility.displayName,
        masked_phone: eligibility.maskedPhone,
        claim_rank: nextRank,
        reward_type: chosenReward.reward_type,
        product_name: chosenReward.product_name,
        claimed_at: claimedAt,
      },
      createdAt: claimedAt,
    });

    return {
      outcome: 'CLAIMED',
      claimId,
      claimRank: nextRank,
      rewardType: chosenReward.reward_type,
      productName: chosenReward.product_name,
      targetJid: eligibility.preferredDeliveryJid,
    };
  }, dbOverride);

  if (txResult.outcome === 'DUPLICATE_CLAIM' || txResult.outcome === 'SOLD_OUT') {
    if (txResult.reaction === '❌' && sock) {
      await reactError(sock, msg).catch(() => {});
    }
    return { handled: true, outcome: txResult.outcome, reaction: txResult.reaction };
  }

  if (txResult.outcome !== 'CLAIMED') {
    return { handled: true, outcome: txResult.outcome, reaction: null };
  }

  // Execute private message delivery immediately using persisted outbox record
  const deliveryRes = await deliverQueuedClaim(txResult.claimId, {
    sock,
    originalMsg: msg,
    dbOverride,
  });

  return {
    handled: true,
    outcome: txResult.outcome,
    claimId: txResult.claimId,
    claimRank: txResult.claimRank,
    deliveryStatus: deliveryRes.status,
    reaction: deliveryRes.reacted ? '✅' : null,
  };
}

/**
 * Deliver a reserved claim via WhatsApp private chat and update outbox + reward + group reaction.
 * Retries safely on the SAME assigned invoice without ever minting a duplicate invoice.
 */
async function deliverQueuedClaim(claimId, { sock, originalMsg = null, dbOverride = null, isRetry = false } = {}) {
  const db = await giveawayRepo.getDb(dbOverride);
  const row = await db.get(
    `SELECT c.*,
            r.invoice_code,
            r.product_name,
            r.duration,
            q.id AS queue_id,
            q.attempts AS queue_attempts,
            q.max_attempts AS queue_max_attempts,
            q.target_jid
     FROM giveaway_claims c
     JOIN giveaway_rewards r ON r.id = c.reward_id
     LEFT JOIN giveaway_delivery_queue q ON q.claim_id = c.id
     WHERE c.id = ?`,
    [claimId]
  );

  if (!row) throw new Error('Claim tidak ditemukan');
  if (row.delivery_status === 'SENT') {
    return { status: 'SENT', reacted: false, alreadySent: true };
  }

  if (!sock || !sock.user) {
    const errMsg = 'Bot WhatsApp offline saat pengiriman DM';
    await markDeliveryFailure(row, errMsg, { isRetry, dbOverride });
    return { status: 'DELIVERY_FAILED', reacted: false, error: errMsg };
  }

  const text = buildRewardDeliveryMessage({
    rewardType: row.reward_type,
    claimRank: row.claim_rank,
    productName: row.product_name,
    invoiceCode: row.invoice_code,
  });

  try {
    const sendRes = await sock.sendMessage(row.target_jid || row.whatsapp_jid, { text });
    if (!sendRes || !sendRes.key?.id) {
      throw new Error('WhatsApp API tidak mengembalikan konfirmasi key pesan');
    }

    const now = new Date().toISOString();
    await giveawayRepo.withTransaction(async (txDb) => {
      await txDb.run(
        `UPDATE giveaway_claims
         SET delivery_status = 'SENT',
             delivery_attempts = delivery_attempts + 1,
             delivery_error = '',
             delivered_at = ?
         WHERE id = ?`,
        [now, row.id]
      );
      await txDb.run(
        `UPDATE giveaway_rewards SET status = 'DELIVERED' WHERE id = ?`,
        [row.reward_id]
      );
      await txDb.run(
        `UPDATE giveaway_delivery_queue
         SET status = 'SENT',
             attempts = attempts + 1,
             last_error = '',
             updated_at = ?
         WHERE claim_id = ?`,
        [now, row.id]
      );

      await giveawayRepo.insertActivityLog(txDb, {
        eventId: row.event_id,
        action: isRetry ? 'DELIVERY_RETRIED' : 'INVOICE_DELIVERED',
        memberId: row.canonical_member_id,
        metadata: {
          display_name: row.display_name,
          claim_rank: row.claim_rank,
          reward_type: row.reward_type,
          delivered_at: now,
        },
        createdAt: now,
      });

      await checkAndCloseSoldOutEventInTx(txDb, row.event_id, now);
    }, dbOverride);

    // Only react ✅ AFTER personal message confirmation!
    const msgForReaction = originalMsg || {
      key: {
        remoteJid: row.group_jid,
        id: row.message_id,
        participant: row.whatsapp_jid,
        fromMe: false,
      },
    };
    const reacted = await reactSuccess(sock, msgForReaction).catch(() => false);
    return { status: 'SENT', reacted };
  } catch (err) {
    const errMsg = String(err?.message || 'Gagal mengirim pesan pribadi');
    await markDeliveryFailure(row, errMsg, { isRetry, dbOverride });
    return { status: 'DELIVERY_FAILED', reacted: false, error: errMsg };
  }
}

async function markDeliveryFailure(claimRow, errMsg, { isRetry = false, dbOverride = null } = {}) {
  const now = new Date();
  const nowIso = now.toISOString();
  const nextAttempts = Number(claimRow.delivery_attempts || 0) + 1;
  const maxAttempts = Number(claimRow.queue_max_attempts || 5);
  const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 5);
  const nextAttemptIso = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
  const queueStatus = nextAttempts >= maxAttempts ? 'FAILED' : 'PENDING';

  await giveawayRepo.withTransaction(async (db) => {
    await db.run(
      `UPDATE giveaway_claims
       SET delivery_status = 'DELIVERY_FAILED',
           delivery_attempts = delivery_attempts + 1,
           delivery_error = ?
       WHERE id = ? AND delivery_status != 'SENT'`,
      [errMsg, claimRow.id]
    );
    await db.run(
      `UPDATE giveaway_delivery_queue
       SET status = ?,
           attempts = attempts + 1,
           last_error = ?,
           next_attempt_at = ?,
           updated_at = ?
       WHERE claim_id = ? AND status != 'SENT'`,
      [queueStatus, errMsg, nextAttemptIso, nowIso, claimRow.id]
    );
    await giveawayRepo.insertActivityLog(db, {
      eventId: claimRow.event_id,
      action: isRetry ? 'DELIVERY_RETRY_FAILED' : 'DELIVERY_FAILED',
      memberId: claimRow.canonical_member_id,
      metadata: {
        display_name: claimRow.display_name,
        claim_rank: claimRow.claim_rank,
        error: errMsg,
        attempts: nextAttempts,
      },
      createdAt: nowIso,
    });
  }, dbOverride);
}

/**
 * Automatically transition event to ENDED (SOLD_OUT) once all rewards are exhausted
 * and no pending deliveries remain in outbox.
 */
async function checkAndCloseSoldOutEventInTx(db, eventId, nowIso) {
  const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
  if (!event || event.status !== 'ACTIVE') return;

  const avail = await db.get(
    "SELECT COUNT(*) AS cnt FROM giveaway_rewards WHERE event_id = ? AND status = 'AVAILABLE'",
    [eventId]
  );
  if (Number(avail?.cnt || 0) > 0) return;

  const pendingQueue = await db.get(
    "SELECT COUNT(*) AS cnt FROM giveaway_delivery_queue WHERE event_id = ? AND status IN ('PENDING', 'PROCESSING')",
    [eventId]
  );
  if (Number(pendingQueue?.cnt || 0) > 0) return;

  await db.run(
    `UPDATE giveaway_events SET status = 'ENDED', ended_reason = 'SOLD_OUT', updated_at = ? WHERE id = ?`,
    [nowIso, eventId]
  );
  await giveawayRepo.insertActivityLog(db, {
    eventId,
    action: 'EVENT_ENDED',
    metadata: { reason: 'SOLD_OUT' },
    createdAt: nowIso,
  });
}

/**
 * Process pending delivery outbox items (runs periodically & on bot startup).
 */
async function processPendingDeliveryQueue({ sock, dbOverride = null } = {}) {
  if (!sock || !sock.user) return 0;
  const db = await giveawayRepo.getDb(dbOverride);
  const nowIso = new Date().toISOString();

  const dueRows = await db.all(
    `SELECT claim_id FROM giveaway_delivery_queue
     WHERE status = 'PENDING' AND next_attempt_at <= ?
     ORDER BY id ASC
     LIMIT 20`,
    [nowIso]
  );

  let processed = 0;
  for (const row of dueRows) {
    await deliverQueuedClaim(row.claim_id, { sock, isRetry: true, dbOverride });
    processed += 1;
  }
  return processed;
}

/**
 * Scheduled lifecycle sweep for starts_at / ends_at windows.
 */
async function tickGiveawaySchedules({ sock = null, dbOverride = null } = {}) {
  const db = await giveawayRepo.getDb(dbOverride);
  const nowIso = new Date().toISOString();

  // Auto-end ACTIVE or PAUSED events past ends_at
  const expiredEvents = await db.all(
    `SELECT id FROM giveaway_events
     WHERE status IN ('ACTIVE', 'PAUSED') AND ends_at IS NOT NULL AND ends_at <= ?`,
    [nowIso]
  );
  for (const ev of expiredEvents) {
    await giveawayRepo.withTransaction(async (txDb) => {
      await txDb.run(
        `UPDATE giveaway_events SET status = 'ENDED', ended_reason = 'EXPIRED', updated_at = ? WHERE id = ?`,
        [nowIso, ev.id]
      );
      await giveawayRepo.insertActivityLog(txDb, {
        eventId: ev.id,
        action: 'EVENT_ENDED',
        metadata: { reason: 'EXPIRED' },
        createdAt: nowIso,
      });
    }, dbOverride);
  }

  // Auto-start READY events whose starts_at has arrived (only if bot connected and ready)
  if (sock && sock.user) {
    const readyToStart = await db.all(
      `SELECT id FROM giveaway_events
       WHERE status = 'READY' AND starts_at IS NOT NULL AND starts_at <= ?
         AND (ends_at IS NULL OR ends_at > ?)`,
      [nowIso, nowIso]
    );
    for (const ev of readyToStart) {
      await transitionEventLifecycle(ev.id, 'start', { sock, dbOverride }).catch(() => {});
    }
  }

  return processPendingDeliveryQueue({ sock, dbOverride });
}

module.exports = {
  invalidateGroupCache,
  getLiveGroupMetadata,
  buildRewardDeliveryMessage,
  validateInvoiceCodeFormat,
  captureGroupSnapshot,
  resetSnapshot,
  upsertFastestRewards,
  addRandomRewards,
  updateReward,
  deleteAvailableReward,
  validateInvoicesAgainstSystem,
  evaluateEventReadiness,
  transitionEventLifecycle,
  handleIncomingGiveawayCommand,
  deliverQueuedClaim,
  processPendingDeliveryQueue,
  tickGiveawaySchedules,
};
