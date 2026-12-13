import { describe, expect, it, vi } from "vitest";
import { classifyNeonAvailabilityError, readModelWithFailover, type ModelFailoverCache } from "./modelFailover";

function makeCache(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const cache: ModelFailoverCache = {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    delete: vi.fn(async (key: string) => { values.delete(key); })
  };
  return { cache, values };
}

describe("Neon-first model failover", () => {
  it("uses Neon when the published model is available", async () => {
    const { cache } = makeCache();
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon: async () => ["neon"], readD1: async () => ["d1"],
      hasUsableData: rows => rows.length > 0
    });
    expect(result).toMatchObject({ data: ["neon"], source: "neon", degraded: false, reason: null });
  });

  it("falls back to D1 on Neon quota exhaustion and opens a temporary circuit", async () => {
    const { cache } = makeCache();
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon: async () => { throw new Error("HTTP 402: project exceeded quota"); },
      readD1: async () => ["legacy"], hasUsableData: rows => rows.length > 0
    });
    expect(result).toMatchObject({ data: ["legacy"], source: "d1", degraded: true, reason: "neon_quota_or_suspended" });
    expect(cache.put).toHaveBeenCalled();
  });

  it("uses D1 when Neon has no published model for the requested sport", async () => {
    const { cache } = makeCache();
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:hockey",
      readNeon: async () => [], readD1: async () => ["legacy-hockey"],
      hasUsableData: rows => rows.length > 0
    });
    expect(result).toMatchObject({ data: ["legacy-hockey"], source: "d1", degraded: true, reason: "neon_model_not_published_for_sport" });
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("skips Neon during the circuit cooldown and returns to Neon after expiry", async () => {
    const { cache } = makeCache({ "model:football": String(Date.now() + 60_000) });
    const readNeon = vi.fn(async () => ["neon"]);
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon, readD1: async () => ["legacy"], hasUsableData: rows => rows.length > 0
    });
    expect(readNeon).not.toHaveBeenCalled();
    expect(result.source).toBe("d1");
  });

  it("returns to Neon automatically when the circuit cooldown has expired", async () => {
    const { cache } = makeCache({ "model:football": String(Date.now() - 1) });
    const readNeon = vi.fn(async () => ["neon-restored"]);
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon, readD1: async () => ["legacy"], hasUsableData: rows => rows.length > 0
    });
    expect(readNeon).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ data: ["neon-restored"], source: "neon", degraded: false, reason: null });
    expect(cache.delete).toHaveBeenCalledWith("model:football");
  });

  it("keeps using Neon when D1 is unavailable", async () => {
    const { cache } = makeCache();
    const result = await readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon: async () => ["neon"], readD1: async () => { throw new Error("D1 unavailable"); },
      hasUsableData: rows => rows.length > 0
    });
    expect(result.source).toBe("neon");
  });

  it("does not mask permission or schema errors with D1 fallback", async () => {
    const { cache } = makeCache();
    const readD1 = vi.fn(async () => ["legacy"]);
    await expect(readModelWithFailover({
      neonConfigured: true, cache, circuitKey: "model:football",
      readNeon: async () => { throw new Error("HTTP 403 permission denied"); },
      readD1, hasUsableData: rows => rows.length > 0
    })).rejects.toThrow("403");
    expect(readD1).not.toHaveBeenCalled();
  });

  it("classifies common quota, rate-limit and transport failures", () => {
    const quota = classifyNeonAvailabilityError(new Error("SQLSTATE 53000 quota exceeded"));
    expect(quota.reason).toBe("neon_quota_or_suspended");
    expect(quota.cooldownSeconds).toBe(6 * 60 * 60);
    expect(classifyNeonAvailabilityError(new Error("HTTP 429 rate limit")).reason).toBe("neon_rate_limited");
    expect(classifyNeonAvailabilityError(new Error("fetch failed: ETIMEDOUT")).reason).toBe("neon_transport_unavailable");
    expect(classifyNeonAvailabilityError(new Error("relation does not exist")).available).toBe(true);
  });
});
