# MyTeck Sport database failover rollout
## Authority boundaries
- D1 remains the only authority for auth users, sessions, setup tokens and login security.
- Neon is intended to become primary for sports/application data.
- D1 is the emergency fallback and durable journal for writes accepted during a Neon outage.
- Do not enable dual writes or production routing until every data repository has an idempotent adapter.

## Safety invariants
1. Commit the fallback mutation and journal record atomically in D1.
2. Every operation has a stable caller-generated idempotency key.
3. Replay is ordered and idempotent; the Neon receipt and target mutation share a transaction.
4. Validation, constraint and business-rule errors do not trigger fallback.
5. Return to Neon only after the journal is empty and a separate row-key/hash verification passes.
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
