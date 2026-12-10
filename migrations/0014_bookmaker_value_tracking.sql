ALTER TABLE ai_predictions ADD COLUMN bookmaker_name TEXT;
ALTER TABLE ai_predictions ADD COLUMN bookmaker_market TEXT;
ALTER TABLE ai_predictions ADD COLUMN bookmaker_probability_pct REAL;
ALTER TABLE ai_predictions ADD COLUMN value_edge_pct REAL;
ALTER TABLE ai_predictions ADD COLUMN expected_value_pct REAL;
ALTER TABLE ai_predictions ADD COLUMN odds_provider TEXT;
ALTER TABLE ai_predictions ADD COLUMN odds_updated_at TEXT;
CREATE INDEX IF NOT EXISTS idx_ai_predictions_odds_updated ON ai_predictions(odds_updated_at);
