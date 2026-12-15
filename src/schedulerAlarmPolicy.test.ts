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
