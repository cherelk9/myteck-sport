-- One-time bootstrap for the two owner-approved MYTECK SPORT accounts.
-- Only the SHA-256 digest is stored in this public migration; the raw setup token is shared separately.
INSERT OR IGNORE INTO auth_setup_tokens (token_hash, expires_at, used_at)
VALUES (
  '2KvyjrP9kPc57IOY8KO8PQA-o9ZXdYNLLoYb7kiAOAQ',
  (CAST(strftime('%s', 'now') AS INTEGER) * 1000) + 86400000,
  NULL
);
