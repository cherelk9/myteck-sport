# Neon-only model training and fresh football history

- M Sports training requires `NEON_DATABASE_URL` and never falls back to D1, including transient Neon failures.
- A queued football training request is consumed from Neon model state by the Durable Object scheduler.
- The current OpenFootball season is re-fetched every six hours; completed past seasons retain long-lived cache entries.
- The queue imports the newest completed results from the current public history feeds, then trains against the bounded recent historical archive (including the last year) with the existing contextual features and independent validation gate.
- No D1 schema or data is read or changed by model training. No database migrations are required. [skip-d1-migrations]
