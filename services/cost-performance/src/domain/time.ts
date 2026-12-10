/**
 * Time arithmetic (copied from planning-service; services share no code but @mom packages): intervals in epoch milliseconds (half-open [start, end)),
 * plant-local calendar dates and wall-clock times converted to instants with Intl (DST-safe), and
 * bucket boundaries. Pure functions, no dependencies.
 */
export type Span = readonly [number, number];

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const minutes = (ms: number) => ms / MINUTE;

/** Sort and merge overlapping or touching spans. */
export function merge(spans: readonly Span[]): Span[] {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** `base` minus every span of `remove` (both may be unsorted). */
export function subtract(base: readonly Span[], remove: readonly Span[]): Span[] {
  const cuts = merge(remove);
  const out: Span[] = [];
  for (const [a0, b0] of merge(base)) {
    let a = a0;
    for (const [c, d] of cuts) {
      if (d <= a || c >= b0) continue;
      if (c > a) out.push([a, c]);
      a = Math.max(a, d);
      if (a >= b0) break;
    }
    if (a < b0) out.push([a, b0]);
  }
  return out;
}

/** Intersection of two span lists. */
export function intersect(x: readonly Span[], y: readonly Span[]): Span[] {
  const a = merge(x);
  const b = merge(y);
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i]![0], b[j]![0]);
    const e = Math.min(a[i]![1], b[j]![1]);
    if (e > s) out.push([s, e]);
    if (a[i]![1] < b[j]![1]) i += 1;
    else j += 1;
  }
  return out;
}

export const clip = (spans: readonly Span[], from: number, to: number): Span[] =>
  intersect(spans, [[from, to]]);

/** Total length in minutes. */
export const totalMinutes = (spans: readonly Span[]): number =>
  spans.reduce((s, [a, b]) => s + (b - a), 0) / MINUTE;

/** Minutes of `spans` inside [from, to). */
export const minutesWithin = (spans: readonly Span[], from: number, to: number): number =>
  totalMinutes(clip(spans, from, to));

export const overlaps = (a: Span, b: Span) => a[0] < b[1] && b[0] < a[1];

// -- time zones ----------------------------------------------------------------------------------
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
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
    } catch {
      f = formatter('UTC');
    }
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
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
  };
}

/** Offset of `timeZone` from UTC at instant `ms`, in milliseconds. */
export function offsetAt(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ms / MINUTE) * MINUTE;
}

/** Instant of a plant-local date ('YYYY-MM-DD') and wall-clock time ('HH:MM'). */
export function zoned(dayStr: string, hhmm: string, timeZone: string): number {
  const [y, m, d] = dayStr.split('-').map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const first = guess - offsetAt(guess, timeZone);
  const second = guess - offsetAt(first, timeZone);
  return second;
}

/** Plant-local calendar date of an instant. */
export function localDay(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export const addDays = (dayStr: string, days: number): string =>
  new Date(Date.parse(`${dayStr}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** ISO weekday of a date string: 1 = Monday … 7 = Sunday. */
export const isoWeekday = (dayStr: string): number => {
  const d = new Date(`${dayStr}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
};

export const hhmmToMinutes = (t: string) => {
  const [h, m] = t.split(':').map(Number) as [number, number];
  return h * 60 + m;
};

// -- buckets -------------------------------------------------------------------------------------
export interface Bucket {
  start: number;
  end: number;
  label: string;
}

/** Day / ISO-week / month buckets covering plant-local dates [fromDay, toDay]. */
export function buckets(
  fromDay: string,
  toDay: string,
  size: 'day' | 'week' | 'month',
  timeZone: string,
): Bucket[] {
  const out: Bucket[] = [];
  let cur = fromDay;
  if (size === 'week') cur = addDays(cur, 1 - isoWeekday(cur));
  if (size === 'month') cur = `${cur.slice(0, 7)}-01`;
  let guard = 0;
  while (cur <= toDay && guard < 1000) {
    guard += 1;
    let next: string;
    let label: string;
    if (size === 'day') {
      next = addDays(cur, 1);
      label = cur;
    } else if (size === 'week') {
      next = addDays(cur, 7);
      label = `W ${cur}`;
    } else {
      const [y, m] = cur.split('-').map(Number) as [number, number];
      next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
      label = cur.slice(0, 7);
    }
    const start = Math.max(zoned(cur, '00:00', timeZone), zoned(fromDay, '00:00', timeZone));
    const end = Math.min(
      zoned(next, '00:00', timeZone),
      zoned(addDays(toDay, 1), '00:00', timeZone),
    );
    if (end > start) out.push({ start, end, label });
    cur = next;
  }
  return out;
}
