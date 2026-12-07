/**
 * Preventive maintenance due computation (plan §4.2). Pure functions over plain dates
 * ('YYYY-MM-DD' in the plant's time zone) and decimal meter values (lifetime readings, so meter
 * resets and replacements never re-trigger).
 *
 * Calendar, fixed basis: due dates follow the series start_on + k × interval (month arithmetic
 * keeps the anchor day and clamps to the month end: 31 Jan → 28/29 Feb → 31 Mar). The next due
 * date is the first series date after the last occurrence's due date and not before the day of
 * the last completion — overdue work done late is not followed by a burst of catch-up work.
 * Calendar, floating basis: next due = last completion + interval (first: start_on).
 * Meter: next due = last completed lifetime value (baseline) + interval.
 */
import Decimal from 'decimal.js';
import type { Compliance, Frequency, ScheduleBasis, TriggerType } from '@mom/contracts';

// -- plain dates ---------------------------------------------------------------------------------
const parse = (day: string): Date => new Date(`${day}T00:00:00Z`);
const format = (d: Date): string => d.toISOString().slice(0, 10);

export function addDays(day: string, days: number): string {
  const d = parse(day);
  d.setUTCDate(d.getUTCDate() + days);
  return format(d);
}

const daysInMonth = (year: number, month0: number) =>
  new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();

/** `anchor` + `months`, keeping the anchor's day of month (clamped to the month end). */
export function addMonths(anchor: string, months: number): string {
  const a = parse(anchor);
  const total = a.getUTCFullYear() * 12 + a.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month0 = total - year * 12;
  const dayOfMonth = Math.min(a.getUTCDate(), daysInMonth(year, month0));
  return format(new Date(Date.UTC(year, month0, dayOfMonth)));
}

export const daysBetween = (from: string, to: string): number =>
  Math.round((parse(to).getTime() - parse(from).getTime()) / 86_400_000);

/** Length of one recurrence step: in days, or in months. */
function step(frequency: Frequency, interval: number): { days?: number; months?: number } {
  switch (frequency) {
    case 'daily':
    case 'days':
      return { days: interval };
    case 'weekly':
      return { days: 7 * interval };
    case 'monthly':
      return { months: interval };
    case 'quarterly':
      return { months: 3 * interval };
    case 'yearly':
      return { months: 12 * interval };
  }
}

/** The k-th date of the series starting at `start` (k = 0 is start itself). */
export function seriesDate(
  start: string,
  frequency: Frequency,
  interval: number,
  k: number,
): string {
  const s = step(frequency, interval);
  return s.days !== undefined ? addDays(start, s.days * k) : addMonths(start, s.months! * k);
}

/** One step after `from` (floating basis). */
export const addInterval = (from: string, frequency: Frequency, interval: number): string =>
  seriesDate(from, frequency, interval, 1);

/** First series date strictly after `after` and on/after `notBefore` (both optional). */
export function nextSeriesDate(
  start: string,
  frequency: Frequency,
  interval: number,
  after: string | null,
  notBefore: string | null,
): string {
  const floor = [after ? addDays(after, 1) : null, notBefore]
    .filter((d): d is string => Boolean(d))
    .sort()
    .pop();
  if (!floor || floor <= start) return start;
  const s = step(frequency, interval);
  // Estimate k, then correct (month-end clamping can make the estimate one step off).
  let k: number;
  if (s.days !== undefined) {
    k = Math.max(0, Math.ceil(daysBetween(start, floor) / s.days));
  } else {
    const a = parse(start);
    const f = parse(floor);
    const months =
      (f.getUTCFullYear() - a.getUTCFullYear()) * 12 + f.getUTCMonth() - a.getUTCMonth();
    k = Math.max(0, Math.floor(months / s.months!));
  }
  while (k > 0 && seriesDate(start, frequency, interval, k - 1) >= floor) k -= 1;
  while (seriesDate(start, frequency, interval, k) < floor) k += 1;
  return seriesDate(start, frequency, interval, k);
}

// -- schedule evaluation -------------------------------------------------------------------------
export interface ScheduleState {
  trigger_type: TriggerType;
  frequency: Frequency | null;
  interval_count: number | null;
  start_on: string | null;
  basis: ScheduleBasis;
  meter_interval: string | null;
  meter_tolerance: string | null;
  meter_lead: string | null;
  tolerance_before_days: number;
  tolerance_after_days: number;
  lead_days: number;
  /** Local day of the last completion. */
  last_completed_on: string | null;
  last_completed_meter: string | null;
  last_due_on: string | null;
}

export const usesCalendar = (t: TriggerType) => t !== 'meter';
export const usesMeter = (t: TriggerType) => t !== 'calendar';

/** Next calendar due date (null for meter-only schedules). */
export function nextCalendarDue(s: ScheduleState): string | null {
  if (!usesCalendar(s.trigger_type) || !s.frequency || !s.interval_count || !s.start_on)
    return null;
  if (s.basis === 'floating') {
    return s.last_completed_on
      ? addInterval(s.last_completed_on, s.frequency, s.interval_count)
      : s.start_on;
  }
  return nextSeriesDate(
    s.start_on,
    s.frequency,
    s.interval_count,
    s.last_due_on,
    s.last_completed_on,
  );
}

/** Next meter due value (null for calendar-only schedules). */
export function nextMeterDue(s: ScheduleState): Decimal | null {
  if (!usesMeter(s.trigger_type) || !s.meter_interval) return null;
  return new Decimal(s.last_completed_meter ?? 0).plus(s.meter_interval);
}

export interface DueDecision {
  generate: boolean;
  reason: 'calendar' | 'meter' | null;
  due_on: string | null;
  due_meter: Decimal | null;
  window_start: string;
  window_end: string;
}

/**
 * Whether an occurrence is to be generated now (plan §4.2): calendar when today ≥ due − lead days,
 * meter when the lifetime value ≥ due − meter lead. For calendar_or_meter whichever comes first.
 * The window is the calendar tolerance window; a meter-triggered occurrence without a calendar
 * due date gets today … today + tolerance_after_days.
 */
export function evaluateSchedule(
  s: ScheduleState,
  today: string,
  lifetimeMeter: string | null,
): DueDecision {
  const dueOn = nextCalendarDue(s);
  const dueMeter = nextMeterDue(s);
  const calendarHit = dueOn !== null && today >= addDays(dueOn, -s.lead_days);
  const meterHit =
    dueMeter !== null &&
    lifetimeMeter !== null &&
    new Decimal(lifetimeMeter).gte(dueMeter.minus(s.meter_lead ?? 0));
  const reason = calendarHit ? 'calendar' : meterHit ? 'meter' : null;
  const windowStart = dueOn ? addDays(dueOn, -s.tolerance_before_days) : today;
  const windowEnd = dueOn
    ? addDays(dueOn, s.tolerance_after_days)
    : addDays(today, s.tolerance_after_days);
  return {
    generate: reason !== null,
    reason,
    due_on: dueOn,
    due_meter: dueMeter,
    // A meter hit before the calendar window opens: the window starts today.
    window_start: reason === 'meter' && windowStart > today ? today : windowStart,
    window_end: windowEnd < today && reason === 'meter' ? today : windowEnd,
  };
}

export interface OccurrenceFacts {
  trigger_reason: 'calendar' | 'meter' | 'manual';
  due_on: string | null;
  due_meter: string | null;
  window_start: string;
  window_end: string;
}

/** Compliance of a completion (plan §4.2). */
export function compliance(
  o: OccurrenceFacts,
  completedOn: string,
  completedMeter: string | null,
  meterTolerance: string | null,
): Compliance {
  if (o.trigger_reason === 'meter' && o.due_meter !== null && completedMeter !== null) {
    const due = new Decimal(o.due_meter);
    const tol = new Decimal(meterTolerance ?? 0);
    const at = new Decimal(completedMeter);
    if (at.lt(due.minus(tol))) return 'early';
    if (at.gt(due.plus(tol))) return 'late';
    return 'on_time';
  }
  if (completedOn < o.window_start) return 'early';
  if (completedOn > o.window_end) return 'late';
  return 'on_time';
}

/**
 * Whether an open occurrence is overdue: the calendar window has passed, or the meter is beyond
 * due + tolerance. Meter-only occurrences are judged by the meter alone.
 */
export function isOverdue(
  o: OccurrenceFacts,
  today: string,
  lifetimeMeter: string | null,
  meterTolerance: string | null,
): boolean {
  if (o.due_on !== null && today > o.window_end) return true;
  if (o.due_on === null && o.due_meter === null && today > o.window_end) return true;
  if (o.due_meter !== null && lifetimeMeter !== null) {
    return new Decimal(lifetimeMeter).gt(new Decimal(o.due_meter).plus(meterTolerance ?? 0));
  }
  return false;
}

/**
 * Projected calendar due dates within [from, to] (calendar view). Floating schedules are
 * projected as if each occurrence were completed on its due date.
 */
export function projectDueDates(s: ScheduleState, from: string, to: string, max = 60): string[] {
  const first = nextCalendarDue(s);
  if (!first || !s.frequency || !s.interval_count) return [];
  const { frequency, interval_count: n } = s;
  const out: string[] = [];
  let next = first;
  while (next <= to && out.length < max) {
    if (next >= from) out.push(next);
    next =
      s.basis === 'fixed' && s.start_on
        ? nextSeriesDate(s.start_on, frequency, n, next, null)
        : addInterval(next, frequency, n);
  }
  return out;
}

/** Validation of a schedule definition; returns the first problem. */
export function scheduleProblem(s: {
  trigger_type: TriggerType;
  frequency?: Frequency | null;
  interval_count?: number | null;
  start_on?: string | null;
  meter_id?: string | null;
  meter_interval?: string | null;
}): { field: string; message: string } | null {
  if (usesCalendar(s.trigger_type)) {
    if (!s.frequency)
      return { field: 'frequency', message: 'A calendar schedule needs a frequency' };
    if (!s.interval_count) {
      return { field: 'interval_count', message: 'A calendar schedule needs an interval' };
    }
    if (!s.start_on)
      return { field: 'start_on', message: 'A calendar schedule needs a start date' };
  }
  if (usesMeter(s.trigger_type)) {
    if (!s.meter_id) return { field: 'meter_id', message: 'A meter schedule needs a meter' };
    if (!s.meter_interval) {
      return { field: 'meter_interval', message: 'A meter schedule needs a meter interval' };
    }
  }
  return null;
}
