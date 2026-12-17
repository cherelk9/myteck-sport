import { describe, expect, it } from "vitest";
import { ensureNearTermSchedulerAlarm } from "./schedulerAlarmPolicy";

describe("durable scheduler alarm recovery", () => {
  it("starts the scheduler when no alarm exists", () => {
    expect(ensureNearTermSchedulerAlarm(null, 120001)).toEqual({ alarmAt: 180000, reset: true });
  });

  it("moves a stale or distant alarm to the next minute", () => {
    expect(ensureNearTermSchedulerAlarm(60000, 120001)).toEqual({ alarmAt: 180000, reset: true });
    expect(ensureNearTermSchedulerAlarm(600000, 120001)).toEqual({ alarmAt: 180000, reset: true });
  });

  it("preserves an alarm that is already due within the next minute", () => {
    expect(ensureNearTermSchedulerAlarm(150000, 120001)).toEqual({ alarmAt: 150000, reset: false });
  });
});

 
describe("D1 daily read-quota circuit breaker", () => {
  it("recognizes the explicit Cloudflare daily read limit without matching generic D1 errors", async () => {
    const { isD1DailyReadLimitError } = await import("./schedulerAlarmPolicy");
    expect(isD1DailyReadLimitError(new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit."))).toBe(true);
    expect(isD1DailyReadLimitError(new Error("D1_ERROR: no such table: fixtures"))).toBe(false);
  });

  it("resumes shortly after the next UTC midnight", async () => {
    const { nextUtcMidnightWithBuffer } = await import("./schedulerAlarmPolicy");
    expect(nextUtcMidnightWithBuffer(new Date("2026-12-16T19:15:00.000Z"))).toBe(Date.parse("2026-12-17T00:00:30.000Z"));
    expect(nextUtcMidnightWithBuffer(new Date("2026-12-31T23:59:59.000Z"))).toBe(Date.parse("2027-01-01T00:00:30.000Z"));
  });
});


describe("KV daily write-quota detection", () => {
  it("recognizes the KV daily write cap without matching unrelated errors", async () => {
    const { isKVDailyWriteLimitError } = await import("./schedulerAlarmPolicy");
    expect(isKVDailyWriteLimitError(new Error("KV put() limit exceeded for the day."))).toBe(true);
    expect(isKVDailyWriteLimitError(new Error("KV namespace not found"))).toBe(false);
  });
});


describe("independent scheduler quota pauses", () => {
  it("pauses D1 work without stopping Neon-backed scheduler work", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(Date.parse("2026-12-18T00:00:30Z"), 0, Date.parse("2026-12-17T12:00:00Z")))
      .toEqual({ d1Paused: true, kvPaused: false });
  });

  it("keeps the full scheduler paused only when KV writes are unavailable", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(Date.parse("2026-12-18T00:00:30Z"), Date.parse("2026-12-18T00:00:30Z"), Date.parse("2026-12-17T12:00:00Z")))
      .toEqual({ d1Paused: true, kvPaused: true });
  });

  it("does not retain expired quota pauses", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(100, 200, 300)).toEqual({ d1Paused: false, kvPaused: false });
  });
});
