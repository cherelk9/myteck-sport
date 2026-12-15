-- Additive Neon prerequisites for failover replay.
-- D1 staging currently has zero rows; this table is created empty.
-- Existing Neon data is not altered.
CREATE TABLE IF NOT EXISTS m_sports_team_ratings_staging (
  run_id text NOT NULL,
  sport text NOT NULL,
  team_name text NOT NULL,
  rating double precision NOT NULL,
  matches integer NOT NULL DEFAULT 0,
  updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, sport, team_name)
);

-- Idempotency receipts: a receipt and its replayed row mutation must be
-- committed in the same Neon transaction by the future table-specific adapter.
CREATE TABLE IF NOT EXISTS database_sync_receipts (
  operation_id text PRIMARY KEY,
  entity text NOT NULL,
  row_key text NOT NULL,
  payload_sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_database_sync_receipts_entity_key
  ON database_sync_receipts(entity, row_key);
