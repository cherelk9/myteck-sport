-- Append-only control state and fallback journal. Auth tables are untouched.
CREATE TABLE IF NOT EXISTS database_failover_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('d1_primary', 'neon_continuity', 'reconciling', 'unavailable')),
  neon_healthy INTEGER NOT NULL DEFAULT 0 CHECK (neon_healthy IN (0, 1)),
  last_neon_success_at TEXT,
  last_neon_failure_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO database_failover_state (id, mode, neon_healthy, updated_at)
VALUES (1, 'd1_primary', 0, CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS database_sync_journal (
  operation_id TEXT PRIMARY KEY, entity TEXT NOT NULL, row_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('insert', 'update', 'delete')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'applied', 'conflict')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_database_sync_journal_pending ON database_sync_journal(status, created_at, operation_id);
CREATE INDEX IF NOT EXISTS idx_database_sync_journal_entity_key ON database_sync_journal(entity, row_key);
