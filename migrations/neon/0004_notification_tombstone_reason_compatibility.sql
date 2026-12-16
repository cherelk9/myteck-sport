-- Keep the Neon tombstone reason constraint compatible with the D1 worker.
-- D1 currently emits these exact values for notification deletion and expiry.
-- Existing accepted values remain valid; this only widens the allowed set.
ALTER TABLE notification_tombstones
  DROP CONSTRAINT IF EXISTS notification_tombstones_reason_check;

ALTER TABLE notification_tombstones
  ADD CONSTRAINT notification_tombstones_reason_check
  CHECK (reason IN (
    'user_delete',
    'ttl_expired',
    'admin_delete',
    'user_deleted',
    'expired_72h'
  ));
