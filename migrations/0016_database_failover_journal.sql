-- Durable D1 outbox for operations accepted by D1 while Neon is unavailable.
-- No global primary/secondary mode is stored: routing is operation-specific.
-- Authentication/session tables are not mirrored by this journal.
CREATE TABLE IF NOT EXISTS database_sync_journal (
  operation_id TEXT PRIMARY KEY,
  entity TEXT NOT NULL,
  row_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('insert', 'update', 'delete')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'applied', 'conflict')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_database_sync_journal_pending
  ON database_sync_journal(status, created_at, operation_id);
CREATE INDEX IF NOT EXISTS idx_database_sync_journal_entity_key
  ON database_sync_journal(entity, row_key);
