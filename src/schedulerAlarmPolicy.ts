export type SchedulerAlarmDecision = { alarmAt: number; reset: boolean };

/** Keep the durable scheduler awake without postponing an alarm already due soon. */
export function ensureNearTermSchedulerAlarm(currentAlarm: number | null, now: number): SchedulerAlarmDecision {
  const nextMinute = Math.floor(now / 60000 + 1) * 60000;
  if (currentAlarm === null || currentAlarm <= now || currentAlarm > nextMinute) {
    return { alarmAt: nextMinute, reset: true };
  }
  return { alarmAt: currentAlarm, reset: false };
}
