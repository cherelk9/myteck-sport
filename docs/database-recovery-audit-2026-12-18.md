# MyTeck Sport database recovery audit — 2026-12-18

## Scope
Repository `cherelk9/myteck-sport`, Cloudflare Worker `myteck-sport`, D1 database `myteck-sport`, Neon project `steep-cell-77244312`. Read-only production audit; no cutover, deployment, destructive SQL, or data writes performed.

## Verified D1 state
- D1 UUID `6530b19f-fa12-436e-a081-c8d7ed42d15e`; detail API returned success.
- 32 tables; file size 84,500,480 bytes; primary region WEUR.
- Read-only SQL query to `sqlite_master` succeeded at the production primary.
- Independent read-only counts: sports 20; m_sports_team_ratings 2,811; fixtures 777; ai_predictions 227; auth_users 2; m_sports_training_fixtures 235,313; m_sports_training_runs 84; d1_migrations 17.
- Recorded migrations are 0001 through 0017, ending `0017_notification_retention_and_tombstones.sql`.
- A combined UNION ALL count query exceeded SQLite's compound-select term limit (error 7500); independent read-only queries then succeeded. No data changed.
- Exact remaining D1 quota/consumption was not returned by the metadata or SQL endpoints queried. D1 accessibility is proven; remaining daily quota is not.

## Verified Neon state
- Project `steep-cell-77244312` exists; metadata is available; PostgreSQL 17.
- Default branch `br-small-moon-bg7nizzs` reports `ready`, logical size 192,020,480 bytes.
- Neon SQL operations (`get_database_tables`, `run_sql`) fail with HTTP 402: `Your account or project has exceeded the quota. Upgrade your plan to increase limits.`
- Therefore PostgreSQL table inventory, exact row counts, schema diff, and integrity checks cannot currently be run. Branch metadata `ready` is not proof SQL is accessible.
- No dump import, INSERT, migration, or production switch was attempted.

## Worker and deployment
- Worker settings confirm D1 binding `DB` to the expected UUID and a `NEON_DATABASE_URL` secret binding. Secret values were not read.
- Observability/logging is enabled in Worker settings.
- Latest five deployment records: newest at 2026-12-17T13:37:52Z, 100% traffic to version `7e90b2cd-36ef-46b3-b444-decfb7708c75`. No deployment was made during this audit.
- Application request logs were not retrieved; auth/data HTTP smoke tests were not completed. Configuration alone does not prove application routes work.

## GitHub / CI
- Default branch `main`; HEAD at audit time: `a27e26441db24d21781ad64f9f56bc33881cfb42`.
- Latest scheduled priority-football-history workflow run (2026-12-18 06:55:50Z) failed: https://github.com/cherelk9/myteck-sport/actions/runs/50243921525
- Recent CI run for the football fallback/downloads change also failed: https://github.com/cherelk9/myteck-sport/actions/runs/50065354850
- Existing PRs were left untouched.

## Safe next steps (blocked)
1. Restore Neon project/account quota or wait for reset; do not treat branch metadata as successful SQL health.
2. Re-run Neon read-only table inventory, schema introspection and exact counts, recording existing sports/ratings before any import.
3. Obtain a consistent D1 export/backup, inspect the dump and migration metadata, then stage conversion in a separate Neon branch only after SQL access returns.
4. Use additive, conflict-aware imports only; preserve every existing Neon row (including all existing sports and ratings), and reconcile D1 auth records separately.
5. Validate per-table counts, keys, duplicate keys, nullability, migration parity, auth flows and data routes. Keep production on its current configuration until all checks pass.

## Safety
No production database rows, Worker configuration, secrets, deployment routing, or other project were changed. The only repository change in this branch is this audit document.
