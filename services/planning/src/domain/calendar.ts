/**
 * Planning calendars (plan §6.2): a weekly working pattern per plant-local ISO weekday plus
 * date exceptions, expanded into working spans (UTC instants) for a window.
 *
 * - A shift whose end time is at or before its start time ends on the next day.
 * - Break minutes are taken out of the middle of the shift (the calendar does not say when the
 *   break is; the middle is the neutral assumption and keeps the shift's edges intact).
 * - Exceptions per date: `closed` removes every shift starting that day, `custom_hours` replaces
 *   them with the given hours, `extra_shift` adds hours to the pattern.
 */
import {
  DAY,
  addDays,
  clip,
  hhmmToMinutes,
  isoWeekday,
  localDay,
  merge,
  MINUTE,
  type Span,
  zoned,
} from './time';

export interface CalendarShiftDef {
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_minutes: number;
}

export interface CalendarExceptionDef {
  exception_date: string;
  exception_type: 'closed' | 'custom_hours' | 'extra_shift';
  start_time: string | null;
  end_time: string | null;
  break_minutes: number;
}

export interface CalendarDef {
  time_zone: string;
  shifts: CalendarShiftDef[];
  exceptions: CalendarExceptionDef[];
}

function shiftSpans(
  dayStr: string,
  start: string,
  end: string,
  breakMinutes: number,
  timeZone: string,
): Span[] {
  const s = zoned(dayStr, start.slice(0, 5), timeZone);
  const crosses = hhmmToMinutes(end.slice(0, 5)) <= hhmmToMinutes(start.slice(0, 5));
  const e = zoned(crosses ? addDays(dayStr, 1) : dayStr, end.slice(0, 5), timeZone);
  if (e <= s) return [];
  const b = Math.min(Math.max(breakMinutes, 0) * MINUTE, e - s);
  if (b <= 0) return [[s, e]];
  const mid = s + Math.floor((e - s - b) / 2);
  const parts: Span[] = [
    [s, mid],
    [mid + b, e],
  ];
  return parts.filter(([a, z]) => z > a);
}

/** Working spans of `calendar` inside [from, to). */
export function expandCalendar(calendar: CalendarDef, from: number, to: number): Span[] {
  if (to <= from) return [];
  const tz = calendar.time_zone || 'UTC';
  const byDate = new Map<string, CalendarExceptionDef[]>();
  for (const x of calendar.exceptions) {
    const list = byDate.get(x.exception_date) ?? [];
    list.push(x);
    byDate.set(x.exception_date, list);
  }
  const out: Span[] = [];
  // Start a day early: a shift of the previous day may cross midnight into the window.
  let cur = addDays(localDay(from, tz), -1);
  const last = localDay(to, tz);
  let guard = 0;
  while (cur <= last && guard < 4000) {
    guard += 1;
    const ex = byDate.get(cur) ?? [];
    const closed = ex.some((x) => x.exception_type === 'closed');
    const custom = ex.filter((x) => x.exception_type === 'custom_hours');
    const extra = ex.filter((x) => x.exception_type === 'extra_shift');
    if (!closed) {
      if (custom.length > 0) {
        for (const c of custom) {
          out.push(...shiftSpans(cur, c.start_time!, c.end_time!, c.break_minutes, tz));
        }
      } else {
        const wd = isoWeekday(cur);
        for (const s of calendar.shifts.filter((x) => x.day_of_week === wd)) {
          out.push(...shiftSpans(cur, s.start_time, s.end_time, s.break_minutes, tz));
        }
      }
    }
    for (const x of extra) {
      out.push(...shiftSpans(cur, x.start_time!, x.end_time!, x.break_minutes, tz));
    }
    cur = addDays(cur, 1);
  }
  return clip(merge(out), from, to);
}

/** A calendar that is always working (used when a plant has no calendar; flagged as a warning). */
export const ALWAYS: CalendarDef = {
  time_zone: 'UTC',
  shifts: [1, 2, 3, 4, 5, 6, 7].map((d) => ({
    day_of_week: d,
    start_time: '00:00',
    end_time: '00:00',
    break_minutes: 0,
  })),
  exceptions: [],
};

/** Minutes of one week of the pattern (shown on calendar screens). */
export function weeklyMinutes(shifts: readonly CalendarShiftDef[]): number {
  let total = 0;
  for (const s of shifts) {
    let len = hhmmToMinutes(s.end_time.slice(0, 5)) - hhmmToMinutes(s.start_time.slice(0, 5));
    if (len <= 0) len += DAY / MINUTE;
    total += Math.max(0, len - s.break_minutes);
  }
  return total;
}
