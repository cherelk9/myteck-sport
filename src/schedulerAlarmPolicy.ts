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


/** Distinguish a D1 read-quota pause from a KV write-quota pause.
 * D1-dependent work must pause, but Neon-only scheduler work can continue.
 */
export function schedulerPauseState(d1PausedUntil: number, kvPausedUntil: number, now: number): { d1Paused: boolean; kvPaused: boolean } {
  return { d1Paused: d1PausedUntil > now, kvPaused: kvPausedUntil > now };
}
