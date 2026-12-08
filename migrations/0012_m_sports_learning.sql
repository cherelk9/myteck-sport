CREATE TABLE IF NOT EXISTS m_sports_team_ratings (
  sport TEXT NOT NULL,
  team_name TEXT NOT NULL,
  rating REAL NOT NULL DEFAULT 1500,
  matches INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (sport, team_name)
);
CREATE TABLE IF NOT EXISTS m_sports_model_state (
  state_key TEXT PRIMARY KEY,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS m_sports_training_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  source TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  train_count INTEGER NOT NULL DEFAULT 0,
  validation_count INTEGER NOT NULL DEFAULT 0,
  accuracy_pct REAL,
  brier_score REAL,
  status TEXT NOT NULL DEFAULT 'running',
  error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_m_sports_training_runs_started ON m_sports_training_runs(started_at DESC);
