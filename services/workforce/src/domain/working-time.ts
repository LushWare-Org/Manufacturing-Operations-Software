/**
 * Working-time calculation from a reconciled attendance record (plan §4.7). Calculated values
 * are never edited; corrections go through approved adjustments.
 */
import type { PolicyFacts, Interval } from './attendance';
import { minutesInDailyWindow, overlapMinutes } from './time';

export const CALCULATION_VERSION = 1;

export interface ScheduleFacts {
  plannedMinutes: number;
  breaks: { starts_at: string; ends_at: string; is_paid: boolean }[];
}

export interface WorkingTimeInput {
  clockInAt: Date | null;
  clockOutAt: Date | null;
  attendedMinutes: number;
  /** Breaks recorded with break_start/break_end events. */
  recordedBreaks: Interval[];
  schedule: ScheduleFacts | null;
  policy: PolicyFacts;
  timeZone: string;
  /** Worked minutes of the employee's earlier records on the same work date (daily basis). */
  workedEarlierSameDay: number;
}

export interface WorkingTimeResult {
  scheduledMinutes: number;
  attendedMinutes: number;
  paidBreakMinutes: number;
  unpaidBreakMinutes: number;
  workedMinutes: number;
  regularMinutes: number;
  overtimeMinutes: number;
  nightMinutes: number;
}

export function calculateWorkingTime(input: WorkingTimeInput): WorkingTimeResult {
  const { policy, schedule } = input;
  const scheduled = schedule?.plannedMinutes ?? 0;
  const zero = {
    scheduledMinutes: scheduled,
    attendedMinutes: 0,
    paidBreakMinutes: 0,
    unpaidBreakMinutes: 0,
    workedMinutes: 0,
    regularMinutes: 0,
    overtimeMinutes: 0,
    nightMinutes: 0,
  };
  if (!input.clockInAt || !input.clockOutAt || input.attendedMinutes <= 0) return zero;
  const start = input.clockInAt;
  const end = input.clockOutAt;

  const scheduledBreaks = (schedule?.breaks ?? []).map((b) => ({
    start: new Date(b.starts_at),
    end: new Date(b.ends_at),
    paid: b.is_paid,
  }));
  const unpaidIntervals: Interval[] =
    input.recordedBreaks.length > 0
      ? input.recordedBreaks
      : scheduledBreaks.filter((b) => !b.paid).map((b) => ({ start: b.start, end: b.end }));
  const unpaid = unpaidIntervals.reduce(
    (s, b) => s + overlapMinutes(start, end, b.start, b.end),
    0,
  );
  const paid = scheduledBreaks
    .filter((b) => b.paid)
    .reduce((s, b) => s + overlapMinutes(start, end, b.start, b.end), 0);

  let worked = Math.max(0, input.attendedMinutes - unpaid);
  if (policy.rounding_minutes > 0) {
    worked = Math.floor(worked / policy.rounding_minutes) * policy.rounding_minutes;
  }

  let overtime = 0;
  if (policy.overtime_basis === 'shift') {
    overtime = schedule ? Math.max(0, worked - scheduled) : worked;
  } else if (policy.overtime_basis === 'daily') {
    const before = input.workedEarlierSameDay;
    const limit = policy.daily_regular_minutes;
    overtime = Math.max(0, before + worked - limit) - Math.max(0, before - limit);
  }
  overtime = Math.min(overtime, worked);

  const nightRaw =
    minutesInDailyWindow(start, end, policy.night_start, policy.night_end, input.timeZone) -
    unpaidIntervals.reduce((s, b) => {
      const bs = new Date(Math.max(b.start.getTime(), start.getTime()));
      const be = new Date(Math.min(b.end.getTime(), end.getTime()));
      return s + minutesInDailyWindow(bs, be, policy.night_start, policy.night_end, input.timeZone);
    }, 0);

  return {
    scheduledMinutes: scheduled,
    attendedMinutes: input.attendedMinutes,
    paidBreakMinutes: paid,
    unpaidBreakMinutes: unpaid,
    workedMinutes: worked,
    regularMinutes: worked - overtime,
    overtimeMinutes: overtime,
    nightMinutes: Math.max(0, Math.min(worked, nightRaw)),
  };
}
