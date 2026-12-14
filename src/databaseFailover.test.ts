import { describe, expect, it } from "vitest";
import { appendFallbackWriteGroups, isTransientDatabaseFailure, listPendingFallbackWrites, nextDatabaseMode, type D1FailoverDatabase, type D1FailoverStatement } from "./databaseFailover";
describe("database failover state machine", () => {
  it("falls back only for infrastructure errors", () => {
    expect(isTransientDatabaseFailure(new Error("Neon HTTP 503"))).toBe(true);
    expect(isTransientDatabaseFailure(new Error("connection timed out"))).toBe(true);
    expect(isTransientDatabaseFailure(new Error("duplicate key violates unique constraint"))).toBe(false);
    expect(isTransientDatabaseFailure(new Error("invalid input syntax for integer"))).toBe(false);
  });
  it("keeps D1 authoritative when Neon is unavailable", () => {
    expect(nextDatabaseMode({ current: "d1_primary", d1Healthy: true, neonHealthy: false, pendingWrites: 0 })).toBe("d1_primary");
  });
  it("uses Neon only as continuity storage when D1 is unavailable", () => {
    expect(nextDatabaseMode({ current: "d1_primary", d1Healthy: false, neonHealthy: true, pendingWrites: 0 })).toBe("neon_continuity");
  });
  it("reports unavailable when both databases are down", () => {
    expect(nextDatabaseMode({ current: "d1_primary", d1Healthy: false, neonHealthy: false, pendingWrites: 0 })).toBe("unavailable");
  });
  it("requires replay and independent verification before restoring D1 as active authority", () => {
    expect(nextDatabaseMode({ current: "neon_continuity", d1Healthy: true, neonHealthy: true, pendingWrites: 0, reconciliationVerified: false })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", d1Healthy: true, neonHealthy: true, pendingWrites: 2, reconciliationVerified: true })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", d1Healthy: true, neonHealthy: true, pendingWrites: 0, reconciliationVerified: false })).toBe("reconciling");
    expect(nextDatabaseMode({ current: "reconciling", d1Healthy: true, neonHealthy: true, pendingWrites: 0, reconciliationVerified: true })).toBe("d1_primary");
  });
  it("keeps D1 primary if Neon fails during reconciliation", () => {
    expect(nextDatabaseMode({ current: "reconciling", d1Healthy: true, neonHealthy: false, pendingWrites: 1 })).toBe("reconciling");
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
