/**
 * Performance calendar (plan §4.3): weekly shift windows in plant time, overnight shifts belong to
 * the day they start, closed dates have no scheduled time. Pure: epoch milliseconds.
 */
import type { PerformanceShift } from '@mom/contracts';
import { addDays, hhmmToMinutes, isoWeekday, merge, zoned, type Span } from './time';

export interface CalendarDef {
  shifts: readonly PerformanceShift[];
  closedDates: readonly string[];
}

export interface ShiftWindow {
  /** Plant-local date the shift starts on. */
  day: string;
  name: string;
  start: number;
  end: number;
}

/** Shift windows starting on plant-local dates [fromDay, toDay]. */
export function shiftWindows(
  cal: CalendarDef,
  fromDay: string,
  toDay: string,
  timeZone: string,
): ShiftWindow[] {
  const out: ShiftWindow[] = [];
  const closed = new Set(cal.closedDates);
  for (let d = fromDay, n = 0; d <= toDay && n < 400; d = addDays(d, 1), n += 1) {
    if (closed.has(d)) continue;
    const weekday = isoWeekday(d);
    for (const s of cal.shifts.filter((x) => x.weekday === weekday)) {
      const start = zoned(d, s.start === '24:00' ? '00:00' : s.start, timeZone);
      const overnight = hhmmToMinutes(s.end) <= hhmmToMinutes(s.start);
      const endDay = overnight || s.end === '24:00' ? addDays(d, 1) : d;
      const end = zoned(endDay, s.end === '24:00' ? '00:00' : s.end, timeZone);
      if (end > start) out.push({ day: d, name: s.name, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Scheduled spans (union of shift windows) touching [from, to); one day of margin for overnight shifts. */
export function scheduledSpans(
  cal: CalendarDef,
  fromDay: string,
  toDay: string,
  timeZone: string,
): Span[] {
  return merge(
    shiftWindows(cal, addDays(fromDay, -1), toDay, timeZone).map((w) => [w.start, w.end] as Span),
  );
}

/** Weekly shift validation: windows of the same weekday must not overlap. Returns messages. */
export function checkShifts(shifts: readonly PerformanceShift[]): string[] {
  const problems: string[] = [];
  for (let w = 1; w <= 7; w += 1) {
    const day = shifts
      .filter((s) => s.weekday === w)
      .map((s) => {
        const a = hhmmToMinutes(s.start === '24:00' ? '00:00' : s.start);
        let b = hhmmToMinutes(s.end);
        if (b <= a) b += 24 * 60;
        return { name: s.name, a, b };
      })
      .sort((x, y) => x.a - y.a);
    for (let i = 1; i < day.length; i += 1) {
      if (day[i]!.a < day[i - 1]!.b) {
        problems.push(`Shifts ${day[i - 1]!.name} and ${day[i]!.name} overlap on weekday ${w}`);
      }
    }
  }
  return problems;
}
