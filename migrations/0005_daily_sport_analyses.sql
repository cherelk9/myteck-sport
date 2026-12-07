CREATE TABLE IF NOT EXISTS sport_daily_analyses (
  id TEXT PRIMARY KEY,
  analysis_date TEXT NOT NULL,
  sport TEXT NOT NULL,
  provider TEXT NOT NULL,
  match_count INTEGER NOT NULL DEFAULT 0,
  analysis_text TEXT NOT NULL,
  generated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(analysis_date, sport)
);
CREATE INDEX IF NOT EXISTS idx_sport_daily_analyses_date
  ON sport_daily_analyses(analysis_date, sport);

CREATE TABLE IF NOT EXISTS ai_daily_auto_usage (
  usage_day TEXT NOT NULL,
  sport TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(usage_day, sport)
);
