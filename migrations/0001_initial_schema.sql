CREATE TABLE IF NOT EXISTS sports (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS competitions (
  id TEXT PRIMARY KEY,
  sport_id TEXT NOT NULL REFERENCES sports(id),
  name TEXT NOT NULL,
  country TEXT,
  season TEXT,
  provider TEXT NOT NULL,
  provider_competition_id TEXT,
  UNIQUE(provider, provider_competition_id)
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  sport_id TEXT NOT NULL REFERENCES sports(id),
  name TEXT NOT NULL,
  short_name TEXT,
  country TEXT,
  logo_url TEXT,
  provider TEXT NOT NULL,
  provider_team_id TEXT,
  UNIQUE(provider, provider_team_id)
);

CREATE TABLE IF NOT EXISTS fixtures (
  id TEXT PRIMARY KEY,
  competition_id TEXT REFERENCES competitions(id),
  sport_id TEXT NOT NULL REFERENCES sports(id),
  home_team_id TEXT REFERENCES teams(id),
  away_team_id TEXT REFERENCES teams(id),
  starts_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  home_score INTEGER,
  away_score INTEGER,
  minute INTEGER,
  provider TEXT NOT NULL,
  provider_fixture_id TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider, provider_fixture_id)
);

CREATE INDEX IF NOT EXISTS idx_fixtures_starts_at ON fixtures(starts_at);
CREATE INDEX IF NOT EXISTS idx_fixtures_status ON fixtures(status);
CREATE INDEX IF NOT EXISTS idx_fixtures_sport_date ON fixtures(sport_id, starts_at);

CREATE TABLE IF NOT EXISTS fixture_events (
  id TEXT PRIMARY KEY,
  fixture_id TEXT NOT NULL REFERENCES fixtures(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  period TEXT,
  minute INTEGER,
  team_id TEXT REFERENCES teams(id),
  description TEXT,
  provider_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fixture_events_fixture ON fixture_events(fixture_id, minute);

CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY,
  fixture_id TEXT NOT NULL REFERENCES fixtures(id),
  model_version TEXT NOT NULL,
  home_win_probability REAL NOT NULL,
  draw_probability REAL,
  away_win_probability REAL NOT NULL,
  predicted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actual_outcome TEXT,
  evaluated_at TEXT,
  CHECK(home_win_probability >= 0 AND home_win_probability <= 1),
  CHECK(away_win_probability >= 0 AND away_win_probability <= 1),
  CHECK(draw_probability IS NULL OR (draw_probability >= 0 AND draw_probability <= 1))
);

CREATE INDEX IF NOT EXISTS idx_predictions_fixture ON predictions(fixture_id, predicted_at);

CREATE TABLE IF NOT EXISTS provider_sync_state (
  provider TEXT PRIMARY KEY,
  last_success_at TEXT,
  last_cursor TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  error_message TEXT
);

-- Seed the supported sports catalog.
INSERT OR IGNORE INTO sports (id, name, slug) VALUES
  ('football', 'Football', 'football'),
  ('basketball', 'Basketball', 'basketball'),
  ('cricket', 'Cricket', 'cricket'),
  ('tennis', 'Tennis', 'tennis'),
  ('rugby', 'Rugby', 'rugby'),
  ('volleyball', 'Volleyball', 'volleyball'),
  ('handball', 'Handball', 'handball'),
  ('baseball', 'Baseball', 'baseball'),
  ('motorsport', 'Motorsport', 'motorsport');
