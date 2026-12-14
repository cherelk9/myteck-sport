import { describe, expect, it } from "vitest";
import { isTransientDatabaseFailure, nextDatabaseMode } from "./databaseFailover";
describe("database failover state machine", () => {
  it("falls back only for infrastructure errors", () => {
    expect(isTransientDatabaseFailure(new Error("Neon HTTP 503"))).toBe(true);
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
