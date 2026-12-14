# MyTeck Sport database failover rollout
## Authority boundaries
- D1 remains the only authority for auth users, sessions, setup tokens and login security.
- D1 remains the authoritative primary for application data. Neon is a synchronized continuity replica, not a global primary.
- Neon is the continuity store when D1 is unavailable; a separate Neon-side outbox is required for writes accepted during that outage.
- Do not enable dual writes or production routing until every data repository has an idempotent adapter.

## Safety invariants
1. Commit the fallback mutation and journal record atomically in D1.
2. Every operation has a stable caller-generated idempotency key.
3. Replay is ordered and idempotent; the Neon receipt and target mutation share a transaction.
4. Validation, constraint and business-rule errors do not trigger fallback.
5. Restore D1 as active authority only after Neon-side continuity operations are replayed and independent row-key/hash verification passes.
6. Mark conflicting rows for deterministic/manual resolution; never guess which copy is newer.
7. Auth/session tables are excluded from migration and replay.

## Rollout phases
- A: add state machine and append-only D1 journal (this change).
- B: add table-specific Neon replay adapters and receipt transactions.
- C: route every sports-data repository through a shared primary/fallback facade.
- D: backfill with per-table key comparisons and checksums, preserving extra rows on both sides.
- E: run staged outage/recovery tests and verify partial failures.
- F: controlled production rollout with tested rollback.

## Operational limitation
The journal is stored in D1 because it must remain writable while Neon is down. If D1 is itself over quota or unavailable, the Worker cannot safely accept a new fallback write. It must return a retryable service-unavailable response. Browser IndexedDB snapshots are read caches, not server-side write journals.

## Verified implementation status — 2026-12-14

This section is deliberately conservative. A green pull-request CI run is not a production cutover.

- Phase A: implementation is present on the feature branch; migration `0016_database_failover_journal.sql` is **not yet applied to production D1**. The state labels are D1-authoritative (`d1_primary`) and Neon-continuity (`neon_continuity`).
- Phase B: replay adapters are present for `ai_predictions`, `sport_notifications`, `sport_daily_analyses`, `provider_fixture_bundle`, `m_sports_model_snapshot`, and `m_sports_training_fixture_batch`. Other journal entities remain quarantined until a reviewed adapter exists.
- Phase C: partial. Multiple sports reads use Neon first with D1 primary, and several fallback writes are journaled. The Worker still contains direct D1 access for authentication (intentionally), legacy/fallback reads, push subscriptions, provider diagnostics, and other sports paths. Do not call this phase complete.
- Phase D: partial. Additive Neon prerequisites and selected row-count/key checks exist; complete per-table key/hash reconciliation and conflict resolution are still required. Existing data must remain untouched until a table-specific policy is approved.
- Phase E: unit tests, TypeScript checks, production build, and SQL `EXPLAIN` checks have passed on the feature branch. Live two-direction outage/recovery tests and application HTTP smoke tests have **not** passed; the Cloudflare API execution environment blocks direct requests to the public Worker.
- Phase F: not started. The feature branch remains a draft PR; no production D1 migration, merge, or deployment has been performed for this failover work.

The `Cotes bookmakers` tab is present in the feature-branch UI. Production is still on the earlier deployment, and the deployed Worker currently has no `API_SPORTS_KEY` or `THE_ODDS_API_KEY` binding, so real bookmaker prices cannot be assumed available. The tab must be verified after a controlled deployment, and any real-odds provider must be explicitly configured before claiming bookmaker coverage.
