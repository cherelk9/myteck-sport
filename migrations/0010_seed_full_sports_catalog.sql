-- Keep the database catalog aligned with every sport slug accepted by the Worker.
-- Some sports are catalogued but do not yet have a reliable live-data provider.
INSERT OR IGNORE INTO sports (id, name, slug) VALUES
  ('boxing', 'Boxe', 'boxing'),
  ('mma', 'MMA', 'mma'),
  ('cycling', 'Cyclisme', 'cycling'),
  ('athletics', 'Athlétisme', 'athletics'),
  ('swimming', 'Natation', 'swimming'),
  ('golf', 'Golf', 'golf'),
  ('hockey', 'Hockey sur glace', 'hockey'),
  ('table-tennis', 'Tennis de table', 'table-tennis'),
  ('badminton', 'Badminton', 'badminton'),
  ('esports', 'Esport', 'esports'),
  ('ski', 'Sports d’hiver', 'ski');
