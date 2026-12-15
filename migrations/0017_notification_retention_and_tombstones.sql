-- Durable notification tombstones and 72-hour retention.
-- Tombstones are retained after notification rows are removed so replay cannot
-- recreate a notification that was manually deleted or automatically expired.
CREATE TABLE IF NOT EXISTS notification_tombstones (
  event_key TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_tombstones_deleted_at
  ON notification_tombstones(deleted_at);
