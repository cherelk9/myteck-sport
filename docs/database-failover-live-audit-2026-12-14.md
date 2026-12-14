# MyTeck Sport — live database failover audit (2026-12-14)

## Scope and safety

This audit queried the live Cloudflare D1 database and the Neon `myteck_sport` database in read-only mode, except for the two additive Neon tables described below. No existing rows were updated, deleted, truncated, or copied. D1 remains the only authentication/session authority.

## Schema compatibility findings

The live D1 schema contained 25 application/system tables; Neon contained 23. The two D1-only tables were:

- `d1_migrations` (D1 migration bookkeeping; intentionally not copied to Neon).
- `m_sports_team_ratings_staging` (required by the model-training staging workflow).

The D1 staging table contained **0 rows** at the time of inspection.

### Additive Neon prerequisites applied

The following objects were created on the Neon main branch using `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`:

- `m_sports_team_ratings_staging`, matching D1's composite key `(run_id, sport, team_name)`.
- `database_sync_receipts`, keyed by `operation_id`, with entity, row key, payload SHA-256, and applied timestamp.
- Index `idx_database_sync_receipts_entity_key`.

Post-change verification confirmed both tables exist and both are empty. These changes are additive and do not change existing application rows. The matching migration is `migrations/neon/0002_staging_and_replay.sql`.

## Live row-count snapshot

Counts are diagnostics only. They are **not** evidence of equivalence and must not be used as a reason to delete or overwrite rows.

| Table | D1 | Neon |
|---|---:|---:|
| sports | 20 | 20 |
| competitions | 53 | 52 |
| teams | 438 | 432 |
| fixtures | 336 | 333 |
| fixture_events | 0 | 0 |
| predictions | 0 | 0 |
| ai_predictions | 109 | 112 |
| m_sports_team_ratings | 1,622 | 2,811 |
| m_sports_model_state | 66 | 227 |
| m_sports_training_fixtures | 235,313 | 262,314 |
| m_sports_training_runs | 63 | 84 |
| sport_daily_analyses | 68 | 60 |
| sport_notifications | 709 | 1,479 |
| push_subscriptions | 1 | 0 |
| provider_sync_state | 3 | 3 |
| provider_daily_usage | 3 | 3 |
| ai_daily_usage | 2 | 2 |
| ai_daily_auto_usage | 5 | 5 |
| ai_daily_auto_quota | 0 | 0 |

Both databases contain unique records not reflected in the other. A safe reconciliation must compare stable primary keys and row content, classify conflicts, and preserve both sides until a table-specific resolution rule is approved. The larger Neon counts for training data, model state, ratings, and notifications are particularly important: D1 must not overwrite them.

## Current implementation status

- Failover state/journal primitives exist in `src/databaseFailover.ts`.
- Atomic D1 mutation + journal insertion is available through `appendFallbackWrite`, but production write routes have not yet been refactored to call it.
- The worker still has many direct D1 queries. Route-by-route repository integration is outstanding.
- The Neon receipt table is present, but transactional, table-specific replay adapters are not yet implemented.
- The D1 migration `0016_database_failover_journal.sql` has not been applied to production.
- No bulk backfill, conflict resolution, row-hash verification, failover simulation, or production cutover has been performed.
- D1 authentication, users, sessions, setup tokens, and login security remain authoritative and are not part of the Neon migration.

## Gate before cutover

Do not switch production to Neon until all sports routes use the repository layer, every fallback mutation writes a journal entry atomically, all journal entities have replay adapters with transactional receipts, key/content reconciliation is complete, and outage/recovery tests pass in both directions. A successful build alone is not sufficient.
