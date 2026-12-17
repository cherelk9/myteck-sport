export type SchedulerAlarmDecision = { alarmAt: number; reset: boolean };

/** Keep the durable scheduler awake without postponing an alarm already due soon. */
export function ensureNearTermSchedulerAlarm(currentAlarm: number | null, now: number): SchedulerAlarmDecision {
  const nextMinute = Math.floor(now / 60000 + 1) * 60000;
  if (currentAlarm === null || currentAlarm <= now || currentAlarm > nextMinute) {
    return { alarmAt: nextMinute, reset: true };
  }
  return { alarmAt: currentAlarm, reset: false };
}


/** Detect Cloudflare's hard daily D1 read-quota response (not generic SQL errors). */
export function isD1DailyReadLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /D1_ERROR.*daily row read limit|exceeded D1's free tier daily row read limit|daily row read limit/i.test(message);
}

/** Resume scheduler work shortly after the free-tier D1 quota resets at 00:00 UTC. */
export function nextUtcMidnightWithBuffer(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) + 30_000;
}

/** Detect Cloudflare KV's hard daily write cap so the cache can fail open. */
export function isKVDailyWriteLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.toLowerCase().includes("kv put() limit exceeded for the day") || /daily write limit/i.test(message);
}

 
/** Select one deterministic slice of a catalogue so large provider fan-outs are spread across scheduler cycles. */
export function selectRotatingWindow<T>(items: readonly T[], windowSize: number, slot: number): T[] {
  if (!items.length || !Number.isFinite(windowSize) || windowSize < 1) return [];
  const size = Math.max(1, Math.floor(windowSize));
  const windows = Math.ceil(items.length / size);
  const normalizedSlot = ((Math.floor(Number.isFinite(slot) ? slot : 0) % windows) + windows) % windows;
  const start = normalizedSlot * size;
  return items.slice(start, start + size);
}

 
export type ReconciliationCheckDecision = {
  shouldRun: boolean;
  verified: boolean;
  invalidateCache: boolean;
};

/** Avoid full-table D1/Neon reconciliation scans on every minute-level scheduler alarm. */
export function decideReconciliationCheck(
  replay: { pending: number; conflicts: number; applied: number },
  cachedResult: string | null
): ReconciliationCheckDecision {
  if (replay.pending > 0 || replay.conflicts > 0) {
    return { shouldRun: false, verified: false, invalidateCache: true };
  }
  if (replay.applied > 0 || cachedResult === null) {
    return { shouldRun: true, verified: false, invalidateCache: false };
  }
  return { shouldRun: false, verified: cachedResult === "1", invalidateCache: false };
}


/** D1 read exhaustion pauses D1 work, while a KV write cap pauses the durable scheduler. */
export function schedulerPauseState(d1PausedUntil: number, kvPausedUntil: number, now: number): { d1Paused: boolean; kvPaused: boolean } {
  return { d1Paused: d1PausedUntil > now, kvPaused: kvPausedUntil > now };
}
