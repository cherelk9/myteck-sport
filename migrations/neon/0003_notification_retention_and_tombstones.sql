-- Durable Neon-side notification tombstones.
-- Keep tombstones after notification expiry/deletion to block journal replays.
CREATE TABLE IF NOT EXISTS notification_tombstones (
  event_key text PRIMARY KEY,
  notification_id text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_tombstones_deleted_at
  ON notification_tombstones(deleted_at);
