/**
 * Failover primitives. D1 remains the auth authority and durable fallback journal.
 * Every data repository must opt in with a table-specific, idempotent replay adapter.
 */
export type DatabaseMode = "d1_primary" | "neon_continuity" | "reconciling" | "unavailable";
export type JournalStatus = "pending" | "processing" | "applied" | "conflict";
export interface D1FailoverStatement {
  bind(...values: unknown[]): D1FailoverStatement;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}
export interface D1FailoverDatabase {
  prepare(query: string): D1FailoverStatement;
  batch(statements: D1FailoverStatement[]): Promise<unknown[]>;
}
export interface FailoverState {
  mode: DatabaseMode; neonHealthy: boolean;
  lastNeonSuccessAt: string | null; lastNeonFailureAt: string | null; updatedAt: string;
}
export interface FallbackWrite {
  operationId: string; entity: string; rowKey: string;
  operation: "insert" | "update" | "delete";
  payload: Record<string, unknown>; createdAt?: string;
}
export interface JournalRecord extends FallbackWrite {
  status: JournalStatus; attempts: number; lastError: string | null;
}
const TRANSIENT_PATTERNS = [
  /timeout/i, /timed out/i, /connection reset/i, /connection refused/i,
  /network/i, /fetch failed/i, /temporar/i, /too many connections/i,
  /rate.?limit/i, /http\s*(429|500|502|503|504)/i, /\b(429|500|502|503|504)\b/
];
/** SQL/data/validation errors must never trigger a failover. */
export function isTransientDatabaseFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return TRANSIENT_PATTERNS.some(pattern => pattern.test(message));
}
/** D1 remains authoritative. Neon is a continuity copy and is never promoted to global primary. */
export function nextDatabaseMode(input: {
  current: DatabaseMode; d1Healthy?: boolean; neonHealthy: boolean;
  pendingWrites: number; reconciliationVerified?: boolean;
}): DatabaseMode {
  const d1Healthy = input.d1Healthy !== false;
  if (!d1Healthy) return input.neonHealthy ? "neon_continuity" : "unavailable";
  if (input.current === "neon_continuity" || input.current === "reconciling") {
    return input.neonHealthy && input.pendingWrites === 0 && input.reconciliationVerified === true
      ? "d1_primary"
      : "reconciling";
  }
  return "d1_primary";
}
export async function readFailoverState(db: D1FailoverDatabase): Promise<FailoverState> {
  const row = await db.prepare(
    "SELECT mode, neon_healthy, last_neon_success_at, last_neon_failure_at, updated_at FROM database_failover_state WHERE id = 1"
  ).bind().first<Record<string, unknown>>();
  if (!row) return { mode: "d1_primary", neonHealthy: false, lastNeonSuccessAt: null, lastNeonFailureAt: null, updatedAt: new Date(0).toISOString() };
  const neonHealthy = Number(row.neon_healthy) === 1;
  const storedMode = String(row.mode);
  const mode: DatabaseMode = storedMode === "reconciling" ? "reconciling"
    : storedMode === "neon_continuity" ? "neon_continuity"
    : storedMode === "unavailable" ? "unavailable" : "d1_primary";
  return {
    mode,
    neonHealthy,
    lastNeonSuccessAt: row.last_neon_success_at ? String(row.last_neon_success_at) : null,
    lastNeonFailureAt: row.last_neon_failure_at ? String(row.last_neon_failure_at) : null,
    updatedAt: String(row.updated_at)
  };
}
export async function persistFailoverState(db: D1FailoverDatabase, mode: DatabaseMode, neonHealthy: boolean, checkedAt = new Date().toISOString()): Promise<void> {
  if (mode === "neon_continuity" && !neonHealthy) throw new Error("Cannot persist Neon continuity mode while Neon is unhealthy");
  await db.prepare(`INSERT INTO database_failover_state
    (id, mode, neon_healthy, last_neon_success_at, last_neon_failure_at, updated_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, neon_healthy = excluded.neon_healthy,
      last_neon_success_at = COALESCE(excluded.last_neon_success_at, database_failover_state.last_neon_success_at),
      last_neon_failure_at = COALESCE(excluded.last_neon_failure_at, database_failover_state.last_neon_failure_at),
      updated_at = excluded.updated_at`)
    .bind(mode, neonHealthy ? 1 : 0, neonHealthy ? checkedAt : null, neonHealthy ? null : checkedAt, checkedAt).run();
}
/** Atomically commit the D1 fallback mutation and its replay journal entry. */
export async function appendFallbackWriteGroups(
  db: D1FailoverDatabase,
  writes: Array<{ mutations: D1FailoverStatement[]; entry: FallbackWrite }>
): Promise<void> {
  if (!writes.length) return;
  // Each group keeps its business mutation(s) adjacent to its journal receipt.
  // A chunk is a single D1 transaction; no mutation can commit without its journal row.
  let statements: D1FailoverStatement[] = [];
  for (const { mutations, entry } of writes) {
    if (!entry.operationId || !entry.entity || !entry.rowKey || !mutations.length) {
      throw new Error("Stable operationId, entity, rowKey and at least one mutation are required");
    }
    const journal = db.prepare(`INSERT INTO database_sync_journal
      (operation_id, entity, row_key, operation, payload_json, status, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?) ON CONFLICT(operation_id) DO NOTHING`)
      .bind(entry.operationId, entry.entity, entry.rowKey, entry.operation, JSON.stringify(entry.payload), entry.createdAt ?? new Date().toISOString());
    if (statements.length + mutations.length + 1 > 80) {
      await db.batch(statements);
      statements = [];
    }
    statements.push(...mutations, journal);
  }
  if (statements.length) await db.batch(statements);
}
export async function appendFallbackWrites(
  db: D1FailoverDatabase,
  writes: Array<{ mutation: D1FailoverStatement; entry: FallbackWrite }>
): Promise<void> {
  await appendFallbackWriteGroups(db, writes.map(({mutation,entry})=>({mutations:[mutation],entry})));
}
export async function appendFallbackWrite(db: D1FailoverDatabase, mutation: D1FailoverStatement, entry: FallbackWrite): Promise<void> {
  await appendFallbackWrites(db, [{ mutation, entry }]);
}
export async function listPendingFallbackWrites(db: D1FailoverDatabase, limit = 100): Promise<JournalRecord[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const result = await db.prepare(`SELECT operation_id AS operationId, entity, row_key AS rowKey,
      operation, payload_json AS payloadJson, status, attempts, last_error AS lastError, created_at AS createdAt
    FROM database_sync_journal WHERE status IN ('pending', 'processing')
    ORDER BY created_at, operation_id LIMIT ?`).bind(safeLimit).all<Record<string, unknown>>();
  return result.results.map(row => ({
    operationId: String(row.operationId), entity: String(row.entity), rowKey: String(row.rowKey),
    operation: row.operation as FallbackWrite["operation"],
    payload: JSON.parse(String(row.payloadJson)) as Record<string, unknown>,
    status: row.status as JournalStatus, attempts: Number(row.attempts ?? 0),
    lastError: row.lastError ? String(row.lastError) : null, createdAt: String(row.createdAt)
  }));
}
export async function markFallbackWrite(db: D1FailoverDatabase, operationId: string, status: Exclude<JournalStatus, "pending">, error?: string): Promise<void> {
  await db.prepare(`UPDATE database_sync_journal SET status = ?,
    attempts = attempts + CASE WHEN ? = 'processing' THEN 1 ELSE 0 END,
    last_error = ?, updated_at = ? WHERE operation_id = ?`)
    .bind(status, status, error?.slice(0, 1000) ?? null, new Date().toISOString(), operationId).run();
}
