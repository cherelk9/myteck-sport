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

 
describe("rotating provider request windows", () => {
  it("covers the full catalogue in bounded non-overlapping slices", async () => {
    const { selectRotatingWindow } = await import("./schedulerAlarmPolicy");
    const items = Array.from({ length: 26 }, (_, index) => index);
    const slices = [0, 1, 2].map(slot => selectRotatingWindow(items, 9, slot));
    expect(slices.map(slice => slice.length)).toEqual([9, 9, 8]);
    expect(new Set(slices.flat()).size).toBe(26);
  });

  it("wraps around safely for negative and large scheduler slots", async () => {
    const { selectRotatingWindow } = await import("./schedulerAlarmPolicy");
    expect(selectRotatingWindow([1, 2, 3, 4, 5], 2, 5)).toEqual([5]);
    expect(selectRotatingWindow([1, 2, 3], 2, -1)).toEqual([3]);
    expect(selectRotatingWindow([], 2, 0)).toEqual([]);
  });
});

 
describe("database reconciliation scheduler budget", () => {
  it("uses a cached successful reconciliation until it expires", async () => {
    const { decideReconciliationCheck } = await import("./schedulerAlarmPolicy");
    expect(decideReconciliationCheck({pending:0,conflicts:0,applied:0},"1")).toEqual({
      shouldRun:false,verified:true,invalidateCache:false
    });
  });

  it("rechecks immediately after replay applies changes", async () => {
    const { decideReconciliationCheck } = await import("./schedulerAlarmPolicy");
    expect(decideReconciliationCheck({pending:0,conflicts:0,applied:2},"1").shouldRun).toBe(true);
  });

  it("invalidates cached verification while pending writes or conflicts remain", async () => {
    const { decideReconciliationCheck } = await import("./schedulerAlarmPolicy");
    expect(decideReconciliationCheck({pending:1,conflicts:0,applied:0},"1")).toEqual({
      shouldRun:false,verified:false,invalidateCache:true
    });
    expect(decideReconciliationCheck({pending:0,conflicts:2,applied:0},"1").invalidateCache).toBe(true);
  });

  it("runs the first verification when no cached result exists", async () => {
    const { decideReconciliationCheck } = await import("./schedulerAlarmPolicy");
    expect(decideReconciliationCheck({pending:0,conflicts:0,applied:0},null).shouldRun).toBe(true);
  });
});


describe("independent D1 and KV scheduler pauses", () => {
  it("keeps Neon scheduler work active during a D1 read pause", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(200, 0, 100)).toEqual({ d1Paused: true, kvPaused: false });
  });
  it("pauses the complete scheduler only when KV writes are unavailable", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(200, 300, 100)).toEqual({ d1Paused: true, kvPaused: true });
  });
  it("clears expired pause states", async () => {
    const { schedulerPauseState } = await import("./schedulerAlarmPolicy");
    expect(schedulerPauseState(10, 20, 30)).toEqual({ d1Paused: false, kvPaused: false });
  });
});
