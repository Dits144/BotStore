const { connectDatabase } = require('../database/connection');

// Per-DB handle FIFO mutex so concurrent async handlers on a single sqlite3 connection
// never interleave BEGIN IMMEDIATE / COMMIT / ROLLBACK calls.
const txMutexMap = new WeakMap();

/**
 * Execute `fn(db)` inside an exclusive SQLite IMMEDIATE transaction.
 * Serializes concurrent callers on the same DB instance safely.
 */
async function withTransaction(fn, dbOverride = null) {
  const db = dbOverride || (await connectDatabase());
  const prevTail = txMutexMap.get(db) || Promise.resolve();

  let releaseCurrent;
  const currentGate = new Promise((resolve) => {
    releaseCurrent = resolve;
  });
  const nextTail = prevTail.then(() => currentGate, () => currentGate);
  txMutexMap.set(db, nextTail);

  await prevTail;
  try {
    await db.exec('BEGIN IMMEDIATE');
    const result = await fn(db);
    await db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      await db.exec('ROLLBACK');
    } catch (_) {
      // Ignore rollback failure if connection aborted
    }
    throw err;
  } finally {
    releaseCurrent();
  }
}

async function getDb(dbOverride = null) {
  return dbOverride || (await connectDatabase());
}

/**
 * Strip sensitive fields (like invoice codes) from activity log metadata.
 */
function sanitizeLogMetadata(metadata = {}) {
  const cloned = { ...metadata };
  delete cloned.invoice_code;
  delete cloned.invoiceCode;
  return JSON.stringify(cloned);
}

async function insertActivityLog(db, { eventId, action, memberId = '', metadata = {}, createdAt = null }) {
  const ts = createdAt || new Date().toISOString();
  await db.run(
    `INSERT INTO giveaway_activity_logs (event_id, action, member_id, metadata, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [eventId, action, String(memberId || ''), sanitizeLogMetadata(metadata), ts]
  );
}

async function listEvents({ groupJid = '' } = {}, dbOverride = null) {
  const db = await getDb(dbOverride);
  if (groupJid) {
    return db.all(
      'SELECT * FROM giveaway_events WHERE group_jid = ? ORDER BY id DESC',
      [groupJid]
    );
  }
  return db.all('SELECT * FROM giveaway_events ORDER BY id DESC');
}

async function getEventById(eventId, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
}

async function getActiveEventByGroup(groupJid, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.get(
    `SELECT * FROM giveaway_events
     WHERE group_jid = ? AND status = 'ACTIVE'
     ORDER BY id DESC LIMIT 1`,
    [groupJid]
  );
}

async function findEventByGroupAndCommand(groupJid, commandLower, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.get(
    `SELECT * FROM giveaway_events
     WHERE group_jid = ? AND lower(trim(command)) = ?
     ORDER BY CASE status
       WHEN 'ACTIVE' THEN 1
       WHEN 'PAUSED' THEN 2
       WHEN 'READY' THEN 3
       WHEN 'DRAFT' THEN 4
       ELSE 5
     END, id DESC
     LIMIT 1`,
    [groupJid, commandLower]
  );
}

async function findAnyActiveGiveawayCommand(commandLower, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.get(
    `SELECT id, command FROM giveaway_events
     WHERE lower(trim(command)) = ?
     LIMIT 1`,
    [commandLower]
  );
}

async function createEvent(data, dbOverride = null) {
  const now = new Date().toISOString();
  return withTransaction(async (db) => {
    const res = await db.run(
      `INSERT INTO giveaway_events
        (name, group_jid, command, status, max_claims_per_user, starts_at, ends_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?)`,
      [
        data.name,
        data.group_jid || '',
        data.command || '#happybirhtdayditstore1th',
        Number(data.max_claims_per_user || 1),
        data.starts_at || null,
        data.ends_at || null,
        data.created_by || '',
        now,
        now,
      ]
    );
    const created = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [res.lastID]);
    return created;
  }, dbOverride);
}

async function updateEvent(eventId, fields, dbOverride = null) {
  const now = new Date().toISOString();
  const db = await getDb(dbOverride);
  const allowed = [
    'name',
    'group_jid',
    'command',
    'status',
    'ended_reason',
    'max_claims_per_user',
    'starts_at',
    'ends_at',
    'snapshot_at',
    'snapshot_count',
  ];
  const sets = [];
  const params = [];
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      sets.push(`${key} = ?`);
      params.push(fields[key]);
    }
  }
  if (sets.length === 0) return getEventById(eventId, db);
  sets.push('updated_at = ?');
  params.push(now, eventId);
  await db.run(`UPDATE giveaway_events SET ${sets.join(', ')} WHERE id = ?`, params);
  return getEventById(eventId, db);
}

async function listEligibleMembers(eventId, { search = '', limit = 500, offset = 0 } = {}, dbOverride = null) {
  const db = await getDb(dbOverride);
  const q = String(search || '').trim().toLowerCase();
  if (q) {
    const like = `%${q}%`;
    return db.all(
      `SELECT * FROM giveaway_eligible_members
       WHERE event_id = ?
         AND (lower(display_name) LIKE ? OR lower(canonical_member_id) LIKE ? OR lower(whatsapp_jid) LIKE ? OR lower(whatsapp_lid) LIKE ?)
       ORDER BY id ASC
       LIMIT ? OFFSET ?`,
      [eventId, like, like, like, like, limit, offset]
    );
  }
  return db.all(
    `SELECT * FROM giveaway_eligible_members
     WHERE event_id = ?
     ORDER BY id ASC
     LIMIT ? OFFSET ?`,
    [eventId, limit, offset]
  );
}

async function findEligibleMemberByCandidates(eventId, candidates = [], dbOverride = null) {
  const db = await getDb(dbOverride);
  const clean = [...new Set(candidates.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))];
  if (clean.length === 0) return null;

  const placeholders = clean.map(() => '?').join(', ');
  return db.get(
    `SELECT * FROM giveaway_eligible_members
     WHERE event_id = ?
       AND (
         lower(canonical_member_id) IN (${placeholders})
         OR (whatsapp_jid != '' AND lower(whatsapp_jid) IN (${placeholders}))
         OR (whatsapp_lid != '' AND lower(whatsapp_lid) IN (${placeholders}))
       )
     LIMIT 1`,
    [eventId, ...clean, ...clean, ...clean]
  );
}

async function listRewards(eventId, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.all(
    `SELECT r.*,
            c.id AS claim_id,
            c.display_name AS claimer_name,
            c.masked_phone AS claimer_masked_phone,
            c.claimed_at AS claimer_at,
            c.delivery_status AS delivery_status,
            c.delivery_attempts AS delivery_attempts,
            c.claim_rank AS claim_rank
     FROM giveaway_rewards r
     LEFT JOIN giveaway_claims c ON c.reward_id = r.id
     WHERE r.event_id = ?
     ORDER BY CASE r.reward_type WHEN 'FASTEST' THEN 0 ELSE 1 END,
              COALESCE(r.priority_rank, 999999),
              r.id ASC`,
    [eventId]
  );
}

async function getEventOverview(eventId, dbOverride = null) {
  const db = await getDb(dbOverride);
  const event = await db.get('SELECT * FROM giveaway_events WHERE id = ?', [eventId]);
  if (!event) return null;

  const memberCountRow = await db.get(
    'SELECT COUNT(*) AS cnt FROM giveaway_eligible_members WHERE event_id = ?',
    [eventId]
  );
  const rewardStats = await db.get(
    `SELECT
       COUNT(*) AS total_rewards,
       SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available_rewards,
       SUM(CASE WHEN status IN ('RESERVED', 'ASSIGNED', 'DELIVERED') THEN 1 ELSE 0 END) AS allocated_rewards,
       SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) AS delivered_rewards
     FROM giveaway_rewards
     WHERE event_id = ?`,
    [eventId]
  );
  const claimStats = await db.get(
    `SELECT
       COUNT(*) AS participant_count,
       SUM(CASE WHEN delivery_status = 'SENT' THEN 1 ELSE 0 END) AS delivery_sent_count,
       SUM(CASE WHEN delivery_status = 'DELIVERY_FAILED' THEN 1 ELSE 0 END) AS delivery_failed_count,
       SUM(CASE WHEN delivery_status = 'DELIVERY_PENDING' THEN 1 ELSE 0 END) AS delivery_pending_count
     FROM giveaway_claims
     WHERE event_id = ?`,
    [eventId]
  );
  const dupAttemptsRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM giveaway_activity_logs
     WHERE event_id = ? AND action = 'DUPLICATE_CLAIM_REJECTED'`,
    [eventId]
  );

  return {
    event,
    eligible_members_count: Number(memberCountRow?.cnt || 0),
    total_rewards: Number(rewardStats?.total_rewards || 0),
    available_rewards: Number(rewardStats?.available_rewards || 0),
    allocated_rewards: Number(rewardStats?.allocated_rewards || 0),
    delivered_rewards: Number(rewardStats?.delivered_rewards || 0),
    participant_count: Number(claimStats?.participant_count || 0),
    delivery_sent_count: Number(claimStats?.delivery_sent_count || 0),
    delivery_failed_count: Number(claimStats?.delivery_failed_count || 0),
    delivery_pending_count: Number(claimStats?.delivery_pending_count || 0),
    duplicate_attempts: Number(dupAttemptsRow?.cnt || 0),
  };
}

/**
 * Public/Leaderboard query: strictly excludes invoice_code!
 */
async function getLeaderboard(eventId, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.all(
    `SELECT
       c.id AS claim_id,
       c.claim_rank,
       c.display_name,
       c.masked_phone,
       c.reward_type,
       r.product_name,
       r.duration,
       c.claimed_at,
       c.received_at,
       c.delivery_status,
       c.delivery_attempts,
       c.delivered_at
     FROM giveaway_claims c
     JOIN giveaway_rewards r ON r.id = c.reward_id
     WHERE c.event_id = ?
     ORDER BY c.claim_rank ASC`,
    [eventId]
  );
}

async function listActivityLogs(eventId, { limit = 100 } = {}, dbOverride = null) {
  const db = await getDb(dbOverride);
  return db.all(
    `SELECT l.*,
            c.id AS failed_claim_id,
            c.delivery_status AS claim_delivery_status
     FROM giveaway_activity_logs l
     LEFT JOIN giveaway_claims c
       ON c.event_id = l.event_id AND c.canonical_member_id = l.member_id
     WHERE l.event_id = ?
     ORDER BY l.id DESC
     LIMIT ?`,
    [eventId, limit]
  );
}

module.exports = {
  withTransaction,
  getDb,
  sanitizeLogMetadata,
  insertActivityLog,
  listEvents,
  getEventById,
  getActiveEventByGroup,
  findEventByGroupAndCommand,
  findAnyActiveGiveawayCommand,
  createEvent,
  updateEvent,
  listEligibleMembers,
  findEligibleMemberByCandidates,
  listRewards,
  getEventOverview,
  getLeaderboard,
  listActivityLogs,
};
