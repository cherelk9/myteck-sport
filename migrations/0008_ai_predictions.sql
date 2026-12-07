CREATE TABLE IF NOT EXISTS ai_predictions (
  id TEXT PRIMARY KEY,
  prediction_key TEXT NOT NULL UNIQUE,
  sport TEXT NOT NULL,
  league TEXT NOT NULL,
  game TEXT NOT NULL,
  game_time_utc TEXT,
  market TEXT NOT NULL,
  selection TEXT NOT NULL,
  model_probability_pct REAL,
  fair_odds REAL,
  confidence TEXT,
  verdict TEXT,
  provider TEXT NOT NULL DEFAULT 'Bet Better',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_predictions_sport_time ON ai_predictions(sport, game_time_utc);
CREATE INDEX IF NOT EXISTS idx_ai_predictions_created ON ai_predictions(created_at);
