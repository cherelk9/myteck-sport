-- Durable Neon-side outbox for operations accepted while D1 is quota-limited or unavailable.
-- Outbox rows are retained until D1 confirms an idempotent replay receipt.
CREATE TABLE IF NOT EXISTS database_sync_outbox (
  operation_id text PRIMARY KEY,
  entity text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('insert','update','delete')),
  row_key text NOT NULL,
  payload_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','applied','conflict')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_database_sync_outbox_pending
  ON database_sync_outbox(status,created_at,operation_id);
CREATE INDEX IF NOT EXISTS idx_database_sync_outbox_entity_key
  ON database_sync_outbox(entity,row_key);

-- Compact permanent guard: an expired/deleted event_key must never be reinserted
-- by a stale mirror or replay. This table is deliberately separate from notifications.
CREATE TABLE IF NOT EXISTS notification_tombstones (
  event_key text PRIMARY KEY,
  notification_id text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL CHECK (reason IN ('user_delete','ttl_expired','admin_delete'))
);
CREATE INDEX IF NOT EXISTS idx_notification_tombstones_deleted_at
  ON notification_tombstones(deleted_at);
