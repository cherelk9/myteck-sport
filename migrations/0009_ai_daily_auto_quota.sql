CREATE TABLE IF NOT EXISTS ai_daily_auto_quota (
  usage_day TEXT PRIMARY KEY,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0 AND request_count <= 5),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
