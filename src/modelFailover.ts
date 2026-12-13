export type ModelDataSource = "neon" | "d1";

export interface ModelFailoverCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

export type ModelFailoverResult<T> = {
  data: T;
  source: ModelDataSource;
  degraded: boolean;
  reason: string | null;
};

export function classifyNeonAvailabilityError(error: unknown): { available: boolean; cooldownSeconds: number; reason: string } {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const detail = message.toLowerCase();
  if (/\b(402|53000)\b|quota|exceeded.*(limit|allowance)|compute.*suspend/.test(detail)) {
    return { available: false, cooldownSeconds: 1800, reason: "neon_quota_or_suspended" };
  }
  if (/\b429\b|rate.?limit|too many requests/.test(detail)) {
    return { available: false, cooldownSeconds: 60, reason: "neon_rate_limited" };
  }
  if (/\b5\d\d\b|timeout|timed out|etimedout|econnrefused|econnreset|enotfound|fetch failed|network|connection terminated|socket hang up|temporarily unavailable/.test(detail)) {
    return { available: false, cooldownSeconds: 30, reason: "neon_transport_unavailable" };
  }
  return { available: true, cooldownSeconds: 0, reason: "neon_non_availability_error" };
}

/**
 * Reads the published Neon model first. D1 is a transparent availability fallback.
 * Authentication, permission, SQL/schema and programming errors are deliberately
 * not hidden behind fallback; only quota, rate-limit and transport/server failures
 * open the circuit.
 */
export async function readModelWithFailover<T>(input: {
  neonConfigured: boolean;
  cache: ModelFailoverCache;
  circuitKey: string;
  readNeon: () => Promise<T>;
  readD1: () => Promise<T>;
  hasUsableData: (data: T) => boolean;
}): Promise<ModelFailoverResult<T>> {
  let reason: string | null = null;
  let circuitOpen = false;

  if (input.neonConfigured) {
    try {
      const retryAt = Number(await input.cache.get(input.circuitKey) || 0);
      circuitOpen = Number.isFinite(retryAt) && retryAt > Date.now();
    } catch {
      // KV is an optimization only. A cache outage must not disable Neon.
      circuitOpen = false;
    }

    if (!circuitOpen) {
      try {
        const data = await input.readNeon();
        if (input.hasUsableData(data)) {
          await input.cache.delete(input.circuitKey).catch(() => undefined);
          return { data, source: "neon", degraded: false, reason: null };
        }
        reason = "neon_model_not_published_for_sport";
      } catch (error) {
        const classified = classifyNeonAvailabilityError(error);
        if (classified.available) throw error;
        reason = classified.reason;
        await input.cache.put(
          input.circuitKey,
          String(Date.now() + classified.cooldownSeconds * 1000),
          { expirationTtl: classified.cooldownSeconds }
        ).catch(() => undefined);
      }
    } else {
      reason = "neon_circuit_open";
    }
  } else {
    reason = "neon_not_configured";
  }

  const data = await input.readD1();
  return {
    data,
    source: "d1",
    degraded: true,
    reason
  };
}
