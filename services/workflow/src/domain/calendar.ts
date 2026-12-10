/**
 * SLA arithmetic (plan §6.5): add minutes to an instant either on the wall clock or in working
 * time (working days, daily window, holidays) in a plant's time zone. Dependency-free (Intl).
 */
import type { WfCalendar } from '@mom/contracts';

const DTF = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = DTF.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    DTF.set(timeZone, f);
  }
  return f;
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts {
  day: string;
  minutes: number;
  weekday: number;
}

export function localParts(utcMs: number, timeZone: string): LocalParts {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(utcMs))
      .map((p) => [p.type, p.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: WEEKDAY[parts.weekday as string] ?? 1,
  };
}

function offsetMs(utcMs: number, timeZone: string): number {
  const p = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(utcMs))
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** The instant of a local date and time ('YYYY-MM-DD', 'HH:MM') in a time zone. */
export function zoned(day: string, time: string, timeZone: string): number {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wall - offsetMs(wall, timeZone);
  guess = wall - offsetMs(guess, timeZone);
  return guess;
}

export function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

export interface SlaClock {
  use_business_hours: boolean;
  calendar: WfCalendar;
}

/** `from` plus `minutes`, on the wall clock or in working time of `timeZone`. */
export function addMinutes(
  from: Date,
  minutes: number,
  clock: SlaClock | null,
  timeZone = 'UTC',
): Date {
  if (!clock?.use_business_hours) return new Date(from.getTime() + minutes * 60_000);
  const cal = clock.calendar;
  let t = from.getTime();
  let remaining = minutes;
  for (let guard = 0; guard < 800; guard++) {
    const local = localParts(t, timeZone);
    const working = cal.days.includes(local.weekday) && !cal.holidays.includes(local.day);
    if (working) {
      const open = zoned(local.day, cal.start, timeZone);
      const close = zoned(local.day, cal.end, timeZone);
      if (t < open) t = open;
      if (t < close) {
        const available = (close - t) / 60_000;
        if (remaining <= available) return new Date(t + remaining * 60_000);
        remaining -= available;
      }
    }
    t = zoned(nextDay(local.day), '00:00', timeZone);
  }
  // A calendar without working time: fall back to the wall clock rather than never.
  return new Date(from.getTime() + minutes * 60_000);
}
