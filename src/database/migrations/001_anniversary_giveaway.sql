-- DitsStore 1st Anniversary Giveaway System Migration (SQLite)

CREATE TABLE IF NOT EXISTS giveaway_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  group_jid TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL DEFAULT '#happybirhtdayditstore1th',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'READY', 'ACTIVE', 'PAUSED', 'ENDED')),
  ended_reason TEXT DEFAULT NULL,
  max_claims_per_user INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT DEFAULT NULL,
  ends_at TEXT DEFAULT NULL,
  snapshot_at TEXT DEFAULT NULL,
  snapshot_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_giveaway_events_group ON giveaway_events(group_jid);
CREATE INDEX IF NOT EXISTS idx_giveaway_events_status ON giveaway_events(status);

CREATE TABLE IF NOT EXISTS giveaway_eligible_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES giveaway_events(id) ON DELETE CASCADE,
  group_jid TEXT NOT NULL,
  canonical_member_id TEXT NOT NULL,
  whatsapp_jid TEXT NOT NULL DEFAULT '',
  whatsapp_lid TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL,
  UNIQUE(event_id, canonical_member_id)
);

CREATE INDEX IF NOT EXISTS idx_giveaway_members_event ON giveaway_eligible_members(event_id);
CREATE INDEX IF NOT EXISTS idx_giveaway_members_jid ON giveaway_eligible_members(event_id, whatsapp_jid);
CREATE INDEX IF NOT EXISTS idx_giveaway_members_lid ON giveaway_eligible_members(event_id, whatsapp_lid);

CREATE TABLE IF NOT EXISTS giveaway_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES giveaway_events(id) ON DELETE CASCADE,
  invoice_code TEXT NOT NULL UNIQUE,
  product_name TEXT NOT NULL,
  duration TEXT NOT NULL DEFAULT '',
  reward_type TEXT NOT NULL CHECK (reward_type IN ('FASTEST', 'RANDOM')),
  priority_rank INTEGER DEFAULT NULL,
  status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE', 'RESERVED', 'ASSIGNED', 'DELIVERED')),
  assigned_to TEXT DEFAULT NULL,
  assigned_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(event_id, priority_rank)
);

CREATE INDEX IF NOT EXISTS idx_giveaway_rewards_event_status ON giveaway_rewards(event_id, reward_type, status);

CREATE TABLE IF NOT EXISTS giveaway_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES giveaway_events(id) ON DELETE CASCADE,
  reward_id INTEGER NOT NULL UNIQUE REFERENCES giveaway_rewards(id) ON DELETE RESTRICT,
  canonical_member_id TEXT NOT NULL,
  whatsapp_jid TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  masked_phone TEXT NOT NULL DEFAULT '',
  claim_rank INTEGER NOT NULL,
  reward_type TEXT NOT NULL CHECK (reward_type IN ('FASTEST', 'RANDOM')),
  message_id TEXT NOT NULL,
  group_jid TEXT NOT NULL,
  received_at TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'DELIVERY_PENDING' CHECK (delivery_status IN ('DELIVERY_PENDING', 'SENT', 'DELIVERY_FAILED')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_error TEXT NOT NULL DEFAULT '',
  delivered_at TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(event_id, canonical_member_id),
  UNIQUE(event_id, claim_rank),
  UNIQUE(group_jid, message_id)
);

CREATE INDEX IF NOT EXISTS idx_giveaway_claims_event_rank ON giveaway_claims(event_id, claim_rank);
CREATE INDEX IF NOT EXISTS idx_giveaway_claims_delivery ON giveaway_claims(event_id, delivery_status);

CREATE TABLE IF NOT EXISTS giveaway_processed_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_jid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_jid TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(group_jid, message_id)
);

CREATE TABLE IF NOT EXISTS giveaway_delivery_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES giveaway_events(id) ON DELETE CASCADE,
  claim_id INTEGER NOT NULL UNIQUE REFERENCES giveaway_claims(id) ON DELETE CASCADE,
  reward_id INTEGER NOT NULL REFERENCES giveaway_rewards(id) ON DELETE CASCADE,
  target_jid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_error TEXT NOT NULL DEFAULT '',
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_giveaway_queue_pending ON giveaway_delivery_queue(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS giveaway_activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES giveaway_events(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  member_id TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_giveaway_logs_event ON giveaway_activity_logs(event_id, id DESC);
