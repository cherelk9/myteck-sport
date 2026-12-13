# Myteck Sport — Neon cutover safety audit

Date: 2026-12-13  
Target repository: `cherelk9/myteck-sport`  
Target branch: `migration/neon-cutover-20261213`

## Safety status

- Production Worker remains on the existing D1 binding. No production deployment or binding change is part of this audit.
- D1 database remains intact and is the current production datastore.
- Neon project: `steep-cell-77244312`; default branch: `br-small-moon-bg7nizzs` (`main`).
- A separate Neon backup branch exists: `pre-neon-cutover-backup-2026-12-13`.
- Worker source has approximately 110 direct `env.DB` call sites. A connection-string swap is not a safe migration.

## Confirmed schema inventory

Neon currently has 23 application tables:
`ai_daily_auto_quota`, `ai_daily_auto_usage`, `ai_daily_usage`, `ai_predictions`,
`auth_login_attempts`, `auth_sessions`, `auth_setup_tokens`, `auth_users`,
`competitions`, `fixture_events`, `fixtures`, `m_sports_model_state`,
`m_sports_team_ratings`, `m_sports_training_fixtures`, `m_sports_training_runs`,
`predictions`, `provider_daily_usage`, `provider_sync_state`, `push_subscriptions`,
`sport_daily_analyses`, `sport_notifications`, `sports`, `teams`.

D1 also contains Cloudflare-managed/internal tables and a model-ratings staging table. The staging table was empty at audit time; Cloudflare internal tables must not be copied into application schema.

## Data already mirrored and verified

The following operational datasets were copied to Neon and row counts checked in the prior migration work:

| Table | Neon rows |
|---|---:|
| sports | 20 |
| competitions | 52 |
| teams | 432 |
| fixtures | 333 |
| sport_notifications | 1,479 |
| sport_daily_analyses | 60 |
| provider_sync_state | 3 |
| provider_daily_usage | 3 |
| ai_daily_usage | 2 |
| ai_daily_auto_usage | 5 |
| ai_predictions | 109 |

Model history and published model data were also mirrored previously:
- training fixtures: 235,317
- team ratings: 1,622
- model-state keys: all 65 D1 keys present in Neon
- training run IDs: all 63 D1 run IDs present in Neon

The zero-row D1 tables `ai_daily_auto_quota`, `fixture_events`, `predictions`, and `m_sports_team_ratings_staging` do not currently require data transfer. Their schema compatibility still needs checking before cutover.

## Authentication handling

The user explicitly accepted session invalidation and re-identification. The two allowed account addresses are:
- `ongouda.lionel.cherel@gmail.com`
- `Cherel.elembe@facsciences-uy1.cm`

Neon has the auth tables, but they were empty at the last count. Do not export, log, or attempt to recover password hashes, session tokens, or setup-token secrets through an alternate encoding path. Recreate access through the application's supported secure setup/password-reset flow, with passwords entered by the account owners.

## Blocking compatibility work before any production switch

The Worker currently uses the Cloudflare D1 API:
- `prepare().bind().first()`
- `prepare().bind().all()`
- `prepare().bind().run()`
- `DB.batch()`
- D1 result metadata and SQLite-specific SQL

The source includes SQLite-specific constructs such as `INSERT OR IGNORE`, `INSERT OR REPLACE`, and `datetime('now', ...)`. PostgreSQL also differs in parameter placeholders, date handling, conflict behavior, transaction semantics, and returned metadata.

Do not perform a blind search-and-replace or simply remove the D1 binding. Implement and test an explicit PostgreSQL repository/adapter or migrate each operation to Neon-native SQL in bounded groups.

## Required cutover gates

1. Map every D1 call site to its route/job and data tables.
2. Verify all required Neon columns, constraints, unique indexes, and foreign keys against D1.
3. Implement a typed Neon data-access layer with parameterized SQL and explicit transaction/batch behavior.
4. Migrate auth, sessions, rate-limit records, and push subscriptions using a secure re-identification flow.
5. Migrate each route/job and add regression tests for reads, writes, conflict handling, and failure behavior.
6. Verify provider sync, prediction generation, notifications, scheduled jobs, and training with D1 unavailable in a staging environment.
7. Confirm the production `NEON_DATABASE_URL` secret targets Neon `main`; never print its value.
8. Deploy only after all gates pass; verify live logs and functional smoke tests.
9. Keep D1 intact as a rollback snapshot until the new production path has remained healthy.

## Failover rule

Do not claim transparent automatic failover for writes until a consistency strategy is implemented and tested. Independent writes to D1 and Neon can diverge; a read fallback alone is not a safe write failover design.
