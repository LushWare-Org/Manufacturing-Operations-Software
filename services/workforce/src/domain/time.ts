/**
 * Plant-local calendar math (plan §4.5). Instants are UTC `Date`s; plant calendars use IANA
 * time zones. Local dates are 'YYYY-MM-DD' strings and local times 'HH:MM'.
 *
 * Wall-clock → instant: a local time that does not exist (DST gap) moves forward by the gap;
 * an ambiguous one (DST overlap) resolves to the earlier instant.
 */
const MINUTE = 60_000;
const DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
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
    });
    formatters.set(timeZone, f);
  }
  return f;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function localParts(instant: Date, timeZone: string): LocalParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(instant)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour! % 24,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** UTC offset (ms, local − UTC) of `timeZone` at `instant`. */
export function offsetAt(instant: Date, timeZone: string): number {
  const p = localParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(instant.getTime() / 1000) * 1000;
  return asUtc - truncated;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function parseDate(value: string): { year: number; month: number; day: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw new Error(`invalid date ${value}`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

export function parseTime(value: string): number {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) throw new Error(`invalid time ${value}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatTime(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** Instant of local `date` at local `time` ('HH:MM') in `timeZone`. */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  const { year, month, day } = parseDate(date);
  const minutes = parseTime(time);
  const wall = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const before = offsetAt(new Date(wall - DAY), timeZone);
  const after = offsetAt(new Date(wall + DAY), timeZone);
  const valid = [wall - before, wall - after].filter(
    (t) => offsetAt(new Date(t), timeZone) === wall - t,
  );
  if (valid.length > 0) return new Date(Math.min(...valid));
  // DST gap: the wall time does not exist; reading it with the earlier offset moves it forward.
  return new Date(wall - before);
}

/** Local calendar date of `instant` in `timeZone`. */
export function localDate(instant: Date, timeZone: string): string {
  const p = localParts(instant, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Local minutes since midnight of `instant` in `timeZone`. */
export function localMinutes(instant: Date, timeZone: string): number {
  const p = localParts(instant, timeZone);
  return p.hour * 60 + p.minute;
}

export function addDays(date: string, days: number): string {
  const { year, month, day } = parseDate(date);
  const d = new Date(Date.UTC(year, month - 1, day) + days * DAY);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (b − a). */
export function daysBetween(a: string, b: string): number {
  const pa = parseDate(a);
  const pb = parseDate(b);
  return Math.round(
    (Date.UTC(pb.year, pb.month - 1, pb.day) - Date.UTC(pa.year, pa.month - 1, pa.day)) / DAY,
  );
}

/** Calendar months later, clamped to the month's last day (31 Jan + 1 month → 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const { year, month, day } = parseDate(date);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${pad(m)}-${pad(Math.min(day, last))}`;
}

/** Inclusive list of dates from `from` to `to`. */
export function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** ISO week start (Monday) of `date`. */
export function weekStart(date: string): string {
  const { year, month, day } = parseDate(date);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 = Sunday
  return addDays(date, -((weekday + 6) % 7));
}

export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export const minutesBetween = (a: Date, b: Date) =>
  Math.round((b.getTime() - a.getTime()) / MINUTE);
export const addMinutes = (a: Date, minutes: number) => new Date(a.getTime() + minutes * MINUTE);

/** Overlap in minutes of [a1, a2) and [b1, b2). */
export function overlapMinutes(a1: Date, a2: Date, b1: Date, b2: Date): number {
  const start = Math.max(a1.getTime(), b1.getTime());
  const end = Math.min(a2.getTime(), b2.getTime());
  return end > start ? Math.round((end - start) / MINUTE) : 0;
}

/**
 * Minutes of [start, end) that fall inside the daily local window [windowStart, windowEnd)
 * (window may cross midnight, e.g. 22:00–06:00).
 */
export function minutesInDailyWindow(
  start: Date,
  end: Date,
  windowStart: string,
  windowEnd: string,
  timeZone: string,
): number {
  if (end <= start) return 0;
  const crosses = parseTime(windowEnd) <= parseTime(windowStart);
  let total = 0;
  const first = addDays(localDate(start, timeZone), -1);
  const last = localDate(end, timeZone);
  for (let d = first; d <= last; d = addDays(d, 1)) {
    const ws = zonedInstant(d, windowStart, timeZone);
    const we = zonedInstant(crosses ? addDays(d, 1) : d, windowEnd, timeZone);
    total += overlapMinutes(start, end, ws, we);
  }
  return total;
}
