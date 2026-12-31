import { describe, expect, it } from "vitest";
import { appendFallbackWriteGroups, isTransientDatabaseFailure, listPendingFallbackWrites, nextDatabaseMode, readFailoverState, routeBusinessRead, routeBusinessWrite, MAX_NEON_HEALTH_AGE_MS, type D1FailoverDatabase, type D1FailoverStatement } from "./databaseFailover";
describe("database failover state machine", () => {
  it("treats persisted Neon health as unavailable after the freshness window", async () => {
    const stale = new Date(Date.now() - MAX_NEON_HEALTH_AGE_MS - 1).toISOString();
    const db = {
      prepare: () => ({
        bind() { return this; },
        async first() { return { mode: "neon_primary", neon_healthy: 1, last_neon_success_at: stale, last_neon_failure_at: null, updated_at: stale }; }
      })
    } as unknown as D1FailoverDatabase;
    await expect(readFailoverState(db)).resolves.toMatchObject({ mode: "d1_fallback", neonHealthy: false, updatedAt: stale });
  });
  it("falls back only for infrastructure errors", () => {
    expect(isTransientDatabaseFailure(new Error("Neon HTTP 503"))).toBe(true);
    // Neon Free suspends compute and returns HTTP 402 after quota exhaustion.
    // This is an infrastructure availability failure and must use D1 fallback.
    expect(isTransientDatabaseFailure(new Error("Neon HTTP 402 quota exceeded"))).toBe(true);
    expect(isTransientDatabaseFailure(new Error("connection timed out"))).toBe(true);
    expect(isTransientDatabaseFailure(new Error("duplicate key violates unique constraint"))).toBe(false);
    expect(isTransientDatabaseFailure(new Error("invalid input syntax for integer"))).toBe(false);
  });
  it("enters D1 fallback when Neon is unavailable", () => {
    expect(nextDatabaseMode({ current: "neon_primary", neonHealthy: false, pendingWrites: 0 })).toBe("d1_fallback");
  });
  it("requires an empty journal and independent verification before returning to Neon", () => {
    expect(nextDatabaseMode({ current: "d1_fallback", neonHealthy: true, pendingWrites: 0, reconciliationVerified: true })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", neonHealthy: true, pendingWrites: 2, reconciliationVerified: true })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", neonHealthy: true, pendingWrites: 0, reconciliationVerified: false })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", neonHealthy: true, pendingWrites: 0, reconciliationVerified: true })).toBe("neon_primary");
  });
  it("returns to D1 fallback if Neon fails during replay", () => {
    expect(nextDatabaseMode({ current: "reconciling", neonHealthy: false, pendingWrites: 1 })).toBe("d1_fallback");
  });
});


describe("durable fallback journal writes", () => {
  class FakeStatement implements D1FailoverStatement {
    values: unknown[] = [];
    constructor(readonly query: string) {}
    bind(...values: unknown[]) { this.values = values; return this; }
    async run() { return { success: true }; }
    async all<T>() { return { results: [] as T[] }; }
    async first<T>() { return null as T | null; }
  }
  class FakeDatabase implements D1FailoverDatabase {
    batches: FakeStatement[][] = [];
    prepare(query: string) { return new FakeStatement(query); }
    async batch(statements: D1FailoverStatement[]) {
      this.batches.push(statements as FakeStatement[]);
      return statements.map(() => ({ success: true }));
    }
  }
  it("commits each fallback mutation with its journal row in the same D1 batch", async () => {
    const db = new FakeDatabase();
    const mutation = db.prepare("INSERT INTO ai_predictions VALUES (?)").bind("prediction-1");
    await appendFallbackWriteGroups(db, [{
      mutations: [mutation],
      entry: { operationId: "op-1", entity: "ai_predictions", rowKey: "prediction-1", operation: "insert", payload: { id: "prediction-1" } }
    }]);
    expect(db.batches).toHaveLength(1);
    expect(db.batches[0]).toHaveLength(2);
    expect(db.batches[0][0].query).toContain("INSERT INTO ai_predictions");
    expect(db.batches[0][1].query).toContain("INSERT INTO database_sync_journal");
    expect(db.batches[0][1].values.slice(0, 5)).toEqual(["op-1", "ai_predictions", "prediction-1", "insert", JSON.stringify({ id: "prediction-1" })]);
  });
  it("keeps all mutations of one business operation adjacent to its single journal entry", async () => {
    const db = new FakeDatabase();
    await appendFallbackWriteGroups(db, [{
      mutations: [db.prepare("UPDATE parent"), db.prepare("INSERT child")],
      entry: { operationId: "op-bundle", entity: "provider_fixture_bundle", rowKey: "fixture-1", operation: "insert", payload: { fixture: { id: "fixture-1" } } }
    }]);
    expect(db.batches[0].map(statement => statement.query.includes("database_sync_journal"))).toEqual([false, false, true]);
  });
  it("rejects incomplete journal metadata before writing any mutation", async () => {
    const db = new FakeDatabase();
    await expect(appendFallbackWriteGroups(db, [{
      mutations: [db.prepare("INSERT INTO ai_predictions")],
      entry: { operationId: "", entity: "ai_predictions", rowKey: "p-1", operation: "insert", payload: {} }
    }])).rejects.toThrow("Stable operationId");
    expect(db.batches).toHaveLength(0);
  });
});

describe("journal crash recovery", () => {
  it("re-queues processing rows after a Worker interruption", async () => {
    const rows = [{
      operationId: "op-interrupted",
      entity: "ai_predictions",
      rowKey: "prediction-1",
      operation: "insert",
      payloadJson: JSON.stringify({ id: "prediction-1" }),
      status: "processing",
      attempts: 2,
      lastError: null,
      createdAt: "2026-12-14T10:00:00.000Z"
    }];
    const db = {
      prepare: () => ({
        bind() { return this; },
        async all<T>() { return { results: rows as unknown as T[] }; },
        async first<T>() { return null as T | null; },
        async run() { return { success: true }; }
      }),
      async batch() { return []; }
    } as unknown as D1FailoverDatabase;
    const pending = await listPendingFallbackWrites(db, 100);
    expect(pending).toHaveLength(1);
    expect(pending[0].operationId).toBe("op-interrupted");
    expect(pending[0].status).toBe("processing");
    expect(pending[0].attempts).toBe(2);
    expect(pending[0].payload).toEqual({ id: "prediction-1" });
  });
});


describe("common business database router", () => {
  it("reads from Neon first and falls back to D1 only on transient failures", async () => {
    const routed = await routeBusinessRead(
      async () => { throw new Error("Neon HTTP 503"); },
      async () => ["d1-row"]
    );
    expect(routed).toEqual({ value: ["d1-row"], source: "d1", pendingSync: true });
  });
  it("does not hide Neon data or validation errors behind D1 fallback", async () => {
    const fallback = async () => ["should-not-run"];
    await expect(routeBusinessRead(
      async () => { throw new Error("invalid input syntax"); },
      fallback
    )).rejects.toThrow("invalid input syntax");
  });
  it("keeps Neon as primary and reports a failed D1 mirror for replay", async () => {
    const routed = await routeBusinessWrite({
      neonWrite: async () => "neon-row",
      d1Mirror: async () => { throw new Error("D1 network timeout"); },
      d1Fallback: async () => "unexpected-fallback",
      onMirrorFailure: async () => undefined
    });
    expect(routed).toEqual({ value: "neon-row", source: "neon", pendingSync: true });
  });
  it("uses the journal-backed D1 fallback only when Neon is transiently unavailable", async () => {
    const routed = await routeBusinessWrite({
      neonWrite: async () => { throw new Error("connection timed out"); },
      d1Fallback: async () => "saved-in-d1-journal"
    });
    expect(routed).toEqual({ value: "saved-in-d1-journal", source: "d1", pendingSync: true });
  });
});
