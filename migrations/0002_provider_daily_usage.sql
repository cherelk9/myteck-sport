CREATE TABLE IF NOT EXISTS provider_daily_usage (
  provider TEXT NOT NULL,
  usage_day TEXT NOT NULL,
  call_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (provider, usage_day, call_key)
);
CREATE INDEX IF NOT EXISTS idx_provider_daily_usage_day
  ON provider_daily_usage(provider, usage_day);
