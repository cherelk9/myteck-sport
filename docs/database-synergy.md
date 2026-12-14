# MyTeck Sport — D1 + Neon workload synergy

## Architecture rule
D1 and Neon are complementary stores. There is no global primary/secondary database mode. Routing is decided per operation, according to workload and data ownership.

## Ownership and routing
- D1: account identity, authentication, sessions, setup/security tokens, lightweight account operations, push-subscription control and lightweight notification metadata.
- Neon: bulk sports reads/writes, match history, fixture/training datasets, model state and ratings, AI analyses, predictions, and analytical workloads.
- Shared/relay-eligible: compatible non-identity operations may be served by the other healthy store during quota exhaustion or outage. Every relay must be idempotent and journaled durably on the accepting store.
- Identity/security: never fail over password hashes, session authority, or account ownership by blindly copying credentials. If D1 cannot safely authenticate, fail closed rather than create a second identity authority.

## Failure handling
- Classify quota/rate-limit failures separately from transient infrastructure failures.
- If the preferred store is quota-limited or unavailable, route only operations explicitly marked relay-compatible to the other healthy store.
- If both stores are unavailable, return a retryable error; never report a write as successful unless it is durable.
- Use stable operation IDs, transactional receipts, ordered replay, payload hashes, and explicit conflict quarantine.
- Keep independent health for D1 and Neon. Do not use one global mode to represent both services.

## Notifications
- Notification history is transient application data, not an indefinitely retained archive.
- Scheduled cleanup target: remove notifications older than 72 hours; transient event types may use a 48-hour expiry.
- Cleanup must run from a scheduled Worker task, not only when a user opens the app.
- Apply the same expiry policy to both stores and preserve deletion/expiry tombstones or an equivalent replay guard so an old replica cannot resurrect expired notifications.
- Never apply this TTL to push subscriptions, account sessions, or delivery/security records.

## Rollout safety
1. Keep production D1 and Neon data unchanged during code and test work.
2. Audit every repository read/write and assign its operation class.
3. Add bidirectional durable outboxes and table-specific idempotent replay adapters.
4. Compare keys and content hashes before reconciling divergent data; preserve both sides on conflicts.
5. Verify quota-triggered and outage-triggered fallback independently in both directions.
6. Verify scheduled notification expiry on both stores.
7. Deploy only after CI, staging integration tests, and production-safe smoke checks pass.

## Current implementation boundary
The new src/databaseRouting.ts helper contains the operation-class routing policy and unit tests. Existing legacy failover code and routes still need to be migrated to this policy before production use. This document and the routing helper do not claim that bidirectional failover or notification expiry is already active.
