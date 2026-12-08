ALTER TABLE ai_predictions ADD COLUMN result_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE ai_predictions ADD COLUMN actual_outcome TEXT;
ALTER TABLE ai_predictions ADD COLUMN actual_home_score INTEGER;
ALTER TABLE ai_predictions ADD COLUMN actual_away_score INTEGER;
ALTER TABLE ai_predictions ADD COLUMN evaluated_at TEXT;
ALTER TABLE ai_predictions ADD COLUMN model_version TEXT NOT NULL DEFAULT 'external-feed-v1';
ALTER TABLE ai_predictions ADD COLUMN bookmaker_odds REAL;
ALTER TABLE ai_predictions ADD COLUMN prediction_result TEXT;
CREATE INDEX IF NOT EXISTS idx_ai_predictions_result_status ON ai_predictions(result_status, game_time_utc);
