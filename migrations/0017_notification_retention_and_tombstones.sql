-- Notification expiry and anti-resurrection guard.
-- Safe additive migration: existing notification rows are retained until the scheduled TTL cleanup.
CREATE TABLE IF NOT EXISTS notification_tombstones (
  event_key TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reason TEXT NOT NULL CHECK (reason IN ('user_delete','ttl_expired','admin_delete'))
);
CREATE TABLE IF NOT EXISTS neon_sync_receipts (
  operation_id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sport_notifications_created_at
  ON sport_notifications(created_at);
CREATE INDEX IF NOT EXISTS idx_notification_tombstones_deleted_at
  ON notification_tombstones(deleted_at);
