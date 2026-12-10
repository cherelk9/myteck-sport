-- Candidate Elo ratings are isolated here until the complete model is atomically published.
-- Rows are scoped by training run and are removed in the same transaction as publication.
CREATE TABLE IF NOT EXISTS m_sports_team_ratings_staging (
  run_id TEXT NOT NULL,
  sport TEXT NOT NULL,
  team_name TEXT NOT NULL,
  rating REAL NOT NULL,
  matches INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (run_id, sport, team_name)
);
CREATE INDEX IF NOT EXISTS idx_m_sports_ratings_staging_run
  ON m_sports_team_ratings_staging(run_id, sport);
