# MyTeck Sport recovery audit — 2026-12-19

## Scope
Read-only verification of `cherelk9/myteck-sport`, Cloudflare Worker `myteck-sport`, D1 database `myteck-sport`, and Neon project `steep-cell-77244312`. No production routing, secrets, schema, or data were changed.

## D1
- Cloudflare D1 API and read-only SQL responded successfully.
- Database UUID: `6530b19f-fa12-436e-a081-c8d7ed42d15e`.
- 32 application tables are present (plus Cloudflare/internal SQLite objects).
- Counts verified: `auth_users=2`, `sports=20`, `m_sports_team_ratings=2811`, `fixtures=777`, `ai_predictions=227`.
- Migration table columns are `id`, `name`, `applied_at`; latest recorded migration is ID 17, `0017_notification_retention_and_tombstones.sql`, applied 2026-12-14 12:41:52.
- D1 usage insights (not quota remaining): 2026-12-18 UTC day: 4,061 queries, 2,220,227 rows read, 4 written. 2026-12-19 00:00–08:00 UTC: 4,024 queries, 4,563 rows read, 2 written.
- These usage metrics confirm activity, not the remaining daily quota or plan ceiling.

## Neon
- Project metadata is readable; project is `myteck-sport-secondary`, PostgreSQL 17, free_v3 owner subscription.
- Main branch `br-small-moon-bg7nizzs` is administratively `ready`; reported logical size 192,020,480 bytes.
- SQL connectivity test fails with HTTP 402: `Your account or project has exceeded the quota. Upgrade your plan to increase limits.`
- Therefore no PostgreSQL schema inspection, row counts, integrity checks, or migration/import were performed. Existing Neon data (including sports/ratings) remains untouched and unverified in this run.

## Worker
- Cloudflare deployment API reports latest active deployment at 2026-12-17T13:37:52.384902Z, 100% traffic on version `7e90b2cd-36ef-46b3-b444-decfb7708c75`.
- No deployment was made in this audit.
- Worker source download is available through the Cloudflare API, but a complete route-level smoke test was not performed here.

## Safety and next steps
1. Resolve Neon quota/account limit, then repeat a read-only SQL connectivity test.
2. Inspect the live Neon schema and counts before planning any additive migration.
3. Obtain a consistent D1 export; do not assume a dump is already available.
4. Convert SQLite data/types to PostgreSQL in a disposable/test branch, preserving all existing Neon rows.
5. Compare every table, key, foreign-key relationship, account/session counts, and checksums before any production change.
6. Run auth/data route smoke tests and review current Worker logs.
7. Only consider production cutover after all tests pass and after explicit verification; no cutover is authorized by this audit.

## Explicit non-actions
No D1 writes, Neon writes, exports/imports, migrations, secret changes, Worker deployments, production failover, deletes, truncations, or overwrites were performed.
