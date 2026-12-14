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


## Controlled reconciliation checkpoint — 2026-12-14 (not deployed)

The following additive / timestamp-aware reconciliation was performed against production D1 and Neon. No production rows were deleted or truncated.

### Verified aligned tables

| Table | D1 | Neon | Result |
|---|---:|---:|---|
| sports | 20 | 20 | Counts aligned |
| competitions | 53 | 53 | Keys and business fields aligned |
| teams | 438 | 438 | Keys and business fields aligned |
| fixtures | 336 | 336 | Keys, match fields and updated_at aligned |
| ai_predictions | 112 | 112 | prediction_key and business fields aligned |
| sport_daily_analyses | 68 | 68 | IDs and full content aligned |
| m_sports_training_runs | 84 | 84 | IDs aligned |

Additional checks:
- 1 D1-only competition, 6 teams and 3 fixtures were added to Neon without replacing existing records.
- 22 fixture result/status records were refreshed in Neon only where D1's updated_at was newer. A subsequent comparison confirmed the fixture fields and updated_at values match.
- 8 D1-only daily analyses were copied to Neon; a full content comparison then matched all 68 records.
- 21 Neon-only training-run records were copied to D1; IDs now match.
- 27 older D1 prediction versions were archived before being updated from newer Neon records. Four same-version/same-time conflicts were also archived and resolved in favor of Neon, the designated primary.
- The old D1 prediction versions are retained in ai_predictions_reconciliation_archive. The reconciliation ledger is retained in ai_predictions_reconciliation_conflicts with resolved status.
- 27 superseded D1 model-state values were archived before timestamp-aware updates. All overlapping state keys now match; the D1-only training_requested_football control key was deliberately preserved.
- D1's team-rating keys are a subset of Neon for the shared sports checked; rating and match values match. Neon has additional sports/ratings.

### Still not fully reconciled

| Table | D1 | Neon | Remaining limitation |
|---|---:|---:|---|
| m_sports_team_ratings | 1,622 | 2,811 | D1 is a verified subset for shared sports; Neon has additional rows/sports |
| m_sports_training_fixtures | 235,313 | 262,314 | D1 contains 3 sports, Neon 7; sampled D1 keys exist in Neon, but a full key/content comparison has not completed |
| sport_notifications | 780 | 1,535 | Historical notification sets are still divergent; they are not yet fully reconciled |
| push_subscriptions | 1 | 0 | D1 remains the authority; do not copy push endpoints blindly |

D1's database_sync_journal currently has zero pending entries. The journal and Neon receipt schema are additive prerequisites, not proof of a completed two-way cutover.

### Code and rollout status

- Cotes UI now includes the complete upcoming-match market list, including matches for which the model abstains. It is in this branch only.
- Live bookmaker odds remain unavailable unless API_SPORTS_KEY or THE_ODDS_API_KEY is configured. Fair model odds are not bookmaker prices.
- Replay adapters now cover provider fixture bundles, predictions, daily analyses, notifications (including snapshot-safe delete-all), and trained model snapshots.
- Model snapshot replay is timestamp-aware and receipt-gated. Notification delete-all replays only the exact IDs captured at deletion time.
- CI passed on the latest PR head recorded at this checkpoint. Production deployment was not performed; the latest confirmed Worker deployment remains 2026-12-13 07:56:34 UTC.
- The PR remains a draft. Do not merge or deploy until the remaining training-fixture comparison, notification policy, Neon-to-D1 recovery path, and two-direction failure/recovery tests are complete.
