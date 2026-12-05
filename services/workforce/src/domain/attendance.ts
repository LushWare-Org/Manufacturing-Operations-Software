/**
 * Attendance validation and reconciliation (plan §4.6). Deterministic: the same roster
 * entries, events, leave periods, policy and clock always give the same records.
 */
import type { AttendanceEventType, AttendanceException, AttendanceStatus } from '@mom/contracts';
import { localDate, minutesBetween } from './time';

export interface PolicyFacts {
  overtime_basis: 'none' | 'shift' | 'daily';
  daily_regular_minutes: number;
  night_start: string;
  night_end: string;
  late_grace_minutes: number;
  early_leave_grace_minutes: number;
  clock_in_window_minutes: number;
  clock_out_window_minutes: number;
  missing_clock_out_after_minutes: number;
  rounding_minutes: number;
}

/** Built-in policy when neither the plant nor the organization defines one. */
export const DEFAULT_POLICY: PolicyFacts = {
  overtime_basis: 'shift',
  daily_regular_minutes: 480,
  night_start: '22:00',
  night_end: '06:00',
  late_grace_minutes: 5,
  early_leave_grace_minutes: 5,
  clock_in_window_minutes: 120,
  clock_out_window_minutes: 240,
  missing_clock_out_after_minutes: 120,
  rounding_minutes: 0,
};

export const DUPLICATE_WINDOW_MS = 60_000;
export const MAX_FUTURE_MS = 5 * 60_000;
export const MAX_AGE_MS = 31 * 86_400_000;

/** invalid_time: more than 5 minutes in the future or more than 31 days old. */
export function timeValidation(occurredAt: Date, now: Date): string | null {
  if (occurredAt.getTime() > now.getTime() + MAX_FUTURE_MS) return 'Timestamp is in the future';
  if (occurredAt.getTime() < now.getTime() - MAX_AGE_MS) return 'Timestamp is older than 31 days';
  return null;
}

/** Duplicate: same event type within 60 s of an existing valid event of the employee. */
export function isDuplicate(
  occurredAt: Date,
  eventType: AttendanceEventType,
  existing: { event_type: string; occurred_at: Date }[],
): boolean {
  return existing.some(
    (e) =>
      e.event_type === eventType &&
      Math.abs(e.occurred_at.getTime() - occurredAt.getTime()) <= DUPLICATE_WINDOW_MS,
  );
}

export interface RosterFacts {
  id: string;
  shift_instance_id: string;
  work_date: string;
  starts_at: Date;
  ends_at: Date;
}

export interface EventFacts {
  id: string;
  event_type: AttendanceEventType;
  occurred_at: Date;
}

export interface Interval {
  start: Date;
  end: Date;
}

export interface ReconciledRecord {
  rosterEntryId: string | null;
  shiftInstanceId: string | null;
  workDate: string;
  scheduledStartAt: Date | null;
  scheduledEndAt: Date | null;
  clockInAt: Date | null;
  clockOutAt: Date | null;
  clockInEventId: string | null;
  clockOutEventId: string | null;
  status: AttendanceStatus;
  lateMinutes: number;
  earlyDepartureMinutes: number;
  attendedMinutes: number;
  breakMinutes: number;
  breakIntervals: Interval[];
  exceptions: AttendanceException[];
  eventCount: number;
}

const byTime = (a: EventFacts, b: EventFacts) =>
  a.occurred_at.getTime() - b.occurred_at.getTime() || a.id.localeCompare(b.id);

function punches(events: EventFacts[]) {
  const sorted = [...events].sort(byTime);
  const clockIn = sorted.find((e) => e.event_type === 'clock_in') ?? null;
  const outs = sorted.filter(
    (e) => e.event_type === 'clock_out' && (!clockIn || e.occurred_at >= clockIn.occurred_at),
  );
  const clockOut = outs.at(-1) ?? null;
  const breaks: Interval[] = [];
  let open: Date | null = null;
  for (const e of sorted) {
    if (e.event_type === 'break_start' && open === null) open = e.occurred_at;
    else if (e.event_type === 'break_end' && open !== null) {
      breaks.push({ start: open, end: e.occurred_at });
      open = null;
    }
  }
  const breakMinutes = breaks.reduce((s, b) => s + minutesBetween(b.start, b.end), 0);
  return { clockIn, clockOut, breaks, breakMinutes };
}

/**
 * Attach events to roster entries (window [start − in_window, end + out_window], closest start
 * wins), build one record per entry and one "unscheduled" record per local date for the rest.
 */
export function reconcile(input: {
  entries: RosterFacts[];
  events: EventFacts[];
  leaves: Interval[];
  policy: PolicyFacts;
  now: Date;
  timeZone: string;
}): ReconciledRecord[] {
  const { entries, policy, now, timeZone } = input;
  const inWindow = policy.clock_in_window_minutes * 60_000;
  const outWindow = policy.clock_out_window_minutes * 60_000;
  const attached = new Map<string, EventFacts[]>(entries.map((e) => [e.id, []]));
  const unscheduled = new Map<string, EventFacts[]>();
  for (const event of [...input.events].sort(byTime)) {
    const t = event.occurred_at.getTime();
    const candidates = entries
      .filter((e) => e.starts_at.getTime() - inWindow <= t && t <= e.ends_at.getTime() + outWindow)
      .sort(
        (a, b) =>
          Math.abs(t - a.starts_at.getTime()) - Math.abs(t - b.starts_at.getTime()) ||
          a.starts_at.getTime() - b.starts_at.getTime(),
      );
    const target = candidates[0];
    if (target) attached.get(target.id)!.push(event);
    else {
      const day = localDate(event.occurred_at, timeZone);
      unscheduled.set(day, [...(unscheduled.get(day) ?? []), event]);
    }
  }

  const records: ReconciledRecord[] = [];
  for (const entry of [...entries].sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime())) {
    const events = attached.get(entry.id)!;
    const p = punches(events);
    const exceptions: AttendanceException[] = [];
    let status: AttendanceStatus;
    let late = 0;
    let early = 0;
    if (p.clockIn) {
      const l = minutesBetween(entry.starts_at, p.clockIn.occurred_at);
      if (l > policy.late_grace_minutes) late = l;
    }
    if (p.clockOut) {
      const e = minutesBetween(p.clockOut.occurred_at, entry.ends_at);
      if (e > policy.early_leave_grace_minutes) early = e;
    }
    if (!p.clockIn && !p.clockOut) {
      if (now < entry.ends_at) status = 'pending';
      else if (input.leaves.some((l) => l.start <= entry.starts_at && l.end > entry.starts_at)) {
        status = 'on_leave';
      } else {
        status = 'absent';
        exceptions.push('absent');
      }
    } else if (p.clockIn && !p.clockOut) {
      const deadline = entry.ends_at.getTime() + policy.missing_clock_out_after_minutes * 60_000;
      if (now.getTime() >= deadline) {
        status = 'incomplete';
        exceptions.push('missing_clock_out');
      } else status = 'pending';
      if (late > 0) exceptions.unshift('late_arrival');
    } else if (!p.clockIn && p.clockOut) {
      status = 'incomplete';
      exceptions.push('missing_clock_in');
      if (early > 0) exceptions.push('early_departure');
    } else {
      status = late > 0 ? 'late' : 'present';
      if (late > 0) exceptions.push('late_arrival');
      if (early > 0) exceptions.push('early_departure');
    }
    const attended =
      p.clockIn && p.clockOut ? minutesBetween(p.clockIn.occurred_at, p.clockOut.occurred_at) : 0;
    records.push({
      rosterEntryId: entry.id,
      shiftInstanceId: entry.shift_instance_id,
      workDate: entry.work_date,
      scheduledStartAt: entry.starts_at,
      scheduledEndAt: entry.ends_at,
      clockInAt: p.clockIn?.occurred_at ?? null,
      clockOutAt: p.clockOut?.occurred_at ?? null,
      clockInEventId: p.clockIn?.id ?? null,
      clockOutEventId: p.clockOut?.id ?? null,
      status,
      lateMinutes: late,
      earlyDepartureMinutes: early,
      attendedMinutes: attended,
      breakMinutes: p.breakMinutes,
      breakIntervals: p.breaks,
      exceptions,
      eventCount: events.length,
    });
  }

  for (const [day, events] of [...unscheduled.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const p = punches(events);
    const exceptions: AttendanceException[] = ['unscheduled'];
    let status: AttendanceStatus = 'unscheduled';
    if (p.clockIn && !p.clockOut) {
      const deadline =
        p.clockIn.occurred_at.getTime() +
        (policy.daily_regular_minutes + policy.missing_clock_out_after_minutes) * 60_000;
      if (now.getTime() < deadline) status = 'pending';
      else exceptions.push('missing_clock_out');
    } else if (!p.clockIn && p.clockOut) exceptions.push('missing_clock_in');
    records.push({
      rosterEntryId: null,
      shiftInstanceId: null,
      workDate: day,
      scheduledStartAt: null,
      scheduledEndAt: null,
      clockInAt: p.clockIn?.occurred_at ?? null,
      clockOutAt: p.clockOut?.occurred_at ?? null,
      clockInEventId: p.clockIn?.id ?? null,
      clockOutEventId: p.clockOut?.id ?? null,
      status,
      lateMinutes: 0,
      earlyDepartureMinutes: 0,
      attendedMinutes:
        p.clockIn && p.clockOut ? minutesBetween(p.clockIn.occurred_at, p.clockOut.occurred_at) : 0,
      breakMinutes: p.breakMinutes,
      breakIntervals: p.breaks,
      exceptions,
      eventCount: events.length,
    });
  }
  return records;
}
