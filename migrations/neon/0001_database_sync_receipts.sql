-- Apply after reviewing Neon schema and before enabling replay.
-- Receipt and target-row mutation must share one Neon transaction.
CREATE TABLE IF NOT EXISTS database_sync_receipts (
  operation_id text PRIMARY KEY,
  entity text NOT NULL,
  row_key text NOT NULL,
  payload_sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_database_sync_receipts_entity_key ON database_sync_receipts(entity, row_key);
