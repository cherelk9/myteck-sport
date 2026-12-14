# MyTeck Sport — D1 + Neon rollout

## Architecture: synergy, not hierarchy
D1 and Neon are complementary peers. There is no global primary/replica mode and no single database is preferred for every operation. The application routes each operation according to its workload and ownership.

- D1 owns identity: auth users, sessions, setup tokens, account ownership, and security-sensitive operations.
- D1 handles lightweight control-plane work such as push-subscription control and small account/notification operations.
- Neon handles heavy sports reads and writes, match history, fixture/training datasets, model state/ratings, AI analyses, predictions, and bulk analytics.
- Compatible operations may relay to the other healthy database when the preferred store is quota-limited or unavailable.
- Authentication/session authority must not be duplicated. If D1 cannot safely authenticate, fail closed.

## Safety invariants
1. Detect quota exhaustion separately from transient outages.
2. A successful write must be durable on at least one healthy store before returning success.
3. Use stable operation IDs and idempotent, table-specific replay adapters.
4. Keep an outbox on the store that accepted a fallback write; D1-only journaling cannot protect writes accepted during a D1 quota outage.
5. Replay receipts and target mutations in the same transaction.
6. Reconcile by stable keys and content hashes; preserve divergent rows and quarantine conflicts.
7. Never copy password hashes, sessions, or account ownership as ordinary application data.
8. If both stores are unavailable, return a retryable failure instead of silently dropping writes.

## Rollout phases
- A: remove global database authority state and define per-operation routing.
- B: implement durable outboxes and replay adapters in both directions.
- C: migrate every read/write route to the operation router.
- D: complete per-table key/content reconciliation without overwriting unique data.
- E: test D1 quota, Neon quota, both service outages, partial writes, replay, and recovery.
- F: validate notification expiry and anti-resurrection behavior in both stores.
- G: controlled production deployment with verified rollback.

## Notifications retention
Notification history should be removed after 72 hours, with a shorter 48-hour expiry for transient notification categories where appropriate. Cleanup must run on a scheduled Worker task even when nobody opens the app. Both stores must receive the expiry, and replay/synchronization must not resurrect expired rows. Push subscriptions, sessions, and security records are excluded.

## Current branch status
- Added an operation-class routing policy and unit tests in src/databaseRouting.ts and src/databaseRouting.test.ts.
- Removed the global D1-primary state machine from src/databaseFailover.ts and the scheduler's global mode updates.
- Changed migration 0016 to create only the D1 journal; removed the obsolete migration that converted global modes to D1-primary labels.
- Existing worker routes still need complete adoption of the operation router.
- A Neon-side durable outbox, full two-way replay, notification TTL/tombstones, route-level quota handling, full reconciliation, and staged failure tests are not yet complete.
- No production migration, production data modification, merge, or deployment has been performed as part of this rework.
