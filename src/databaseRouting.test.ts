import { describe, expect, it, vi } from "vitest";
import { classifyDatabaseFailure, executeWithDatabaseFallback, routeDatabaseOperation, type DatabaseHealthSnapshot } from "./databaseRouting";

describe("MyTeck Sport D1/Neon workload synergy", () => {
  const healthy: DatabaseHealthSnapshot = { d1: "healthy", neon: "healthy" };

  it("keeps authentication, sessions and account security on D1 only", () => {
    for (const operation of ["auth", "session", "account_security"] as const) {
      expect(routeDatabaseOperation(operation, healthy).provider).toBe("d1");
      expect(routeDatabaseOperation(operation, { d1: "quota_exceeded", neon: "healthy" }).provider).toBeNull();
    }
  });

  it("routes heavy sports and AI workloads to Neon", () => {
    for (const operation of ["sports_read", "sports_write", "match_history", "ai_analysis", "prediction", "model_training", "bulk_analytics"] as const) {
      const route = routeDatabaseOperation(operation, healthy);
      expect(route.provider).toBe("neon");
      expect(route.preferred).toBe("neon");
      expect(route.fallback).toBe("d1");
    }
  });

  it("routes lightweight control-plane operations to D1", () => {
    for (const operation of ["light_notification", "push_subscription"] as const) {
      expect(routeDatabaseOperation(operation, healthy).provider).toBe("d1");
    }
  });

  it("relays heavy work to D1 when Neon quota or service is unavailable", () => {
    expect(routeDatabaseOperation("ai_analysis", { d1: "healthy", neon: "quota_exceeded" }).provider).toBe("d1");
    expect(routeDatabaseOperation("match_history", { d1: "healthy", neon: "unavailable" }).usedFallback).toBe(true);
  });

  it("relays compatible lightweight work to Neon when D1 quota is reached", () => {
    expect(routeDatabaseOperation("light_notification", { d1: "quota_exceeded", neon: "healthy" }).provider).toBe("neon");
    expect(routeDatabaseOperation("push_subscription", { d1: "unavailable", neon: "healthy" }).provider).toBe("neon");
  });

  it("does not silently route when both stores are unavailable", () => {
    expect(routeDatabaseOperation("ai_analysis", { d1: "quota_exceeded", neon: "unavailable" }).provider).toBeNull();
  });

  it("distinguishes quota exhaustion from infrastructure outage", () => {
    expect(classifyDatabaseFailure(new Error("D1 rows read quota exceeded"))).toBe("quota_exceeded");
    expect(classifyDatabaseFailure(new Error("HTTP 429 rate limit"))).toBe("quota_exceeded");
    expect(classifyDatabaseFailure(new Error("Neon connection timed out"))).toBe("unavailable");
    expect(classifyDatabaseFailure(new Error("duplicate key violates unique constraint"))).toBe("unknown");
  });
});


describe("quota and recovery relay execution simulations", () => {
  it("relays a D1 quota failure to Neon and returns the Neon result", async () => {
    const result = await executeWithDatabaseFallback(
      "light_notification", "d1",
      async () => { throw new Error("D1 rows written quota exceeded"); },
      async () => "stored-in-neon"
    );
    expect(result).toEqual({ value: "stored-in-neon", provider: "neon", usedFallback: true });
  });

  it("relays a Neon quota failure to D1 and returns the D1 result", async () => {
    const result = await executeWithDatabaseFallback(
      "ai_analysis", "neon",
      async () => { throw new Error("Neon compute usage limit exceeded"); },
      async () => "stored-in-d1"
    );
    expect(result).toEqual({ value: "stored-in-d1", provider: "d1", usedFallback: true });
  });

  it("recovers to the workload-owned store when it becomes healthy again", async () => {
    let neonHealthy = false;
    const first = await executeWithDatabaseFallback(
      "prediction", "neon",
      async () => { if (!neonHealthy) throw new Error("Neon HTTP 503 unavailable"); return "neon"; },
      async () => "d1-fallback"
    );
    neonHealthy = true;
    const recovered = await executeWithDatabaseFallback(
      "prediction", "neon",
      async () => { if (!neonHealthy) throw new Error("Neon HTTP 503 unavailable"); return "neon"; },
      async () => "d1-fallback"
    );
    expect(first.provider).toBe("d1");
    expect(first.usedFallback).toBe(true);
    expect(recovered.provider).toBe("neon");
    expect(recovered.usedFallback).toBe(false);
  });

  it("does not relay validation errors or identity/security operations", async () => {
    const fallback = vi.fn(async () => "unsafe-fallback");
    await expect(executeWithDatabaseFallback(
      "ai_analysis", "neon",
      async () => { throw new Error("invalid input syntax"); }, fallback
    )).rejects.toThrow("invalid input syntax");
    await expect(executeWithDatabaseFallback(
      "auth", "d1",
      async () => { throw new Error("D1 quota exceeded"); }, fallback
    )).rejects.toThrow("D1 quota exceeded");
    expect(fallback).not.toHaveBeenCalled();
  });
});
