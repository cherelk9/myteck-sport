-- Rebuild the failover control row with D1-authoritative mode names.
-- Preserve the current control state; do not touch the append-only sync journal or business tables.
CREATE TABLE database_failover_state_new (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('d1_primary', 'neon_continuity', 'reconciling', 'unavailable')),
  neon_healthy INTEGER NOT NULL DEFAULT 0 CHECK (neon_healthy IN (0, 1)),
  last_neon_success_at TEXT,
  last_neon_failure_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO database_failover_state_new
  (id, mode, neon_healthy, last_neon_success_at, last_neon_failure_at, updated_at)
SELECT id,
  CASE mode
    WHEN 'neon_primary' THEN 'neon_continuity'
    WHEN 'd1_fallback' THEN 'd1_primary'
    ELSE 'reconciling'
  END,
  neon_healthy, last_neon_success_at, last_neon_failure_at, updated_at
FROM database_failover_state;
DROP TABLE database_failover_state;
ALTER TABLE database_failover_state_new RENAME TO database_failover_state;
