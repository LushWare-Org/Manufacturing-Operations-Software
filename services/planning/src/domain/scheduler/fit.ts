/**
 * Slot search on one resource: consume `work` milliseconds of working time from a start (forward)
 * or back from a latest end (backward), skipping occupied spans. The operation occupies the
 * resource continuously from its start to its end (it may pause across non-working time, during
 * which nothing else runs on the resource).
 */
import type { Span } from '../time';

export interface Occupied {
  start: number;
  end: number;
}

/** Earliest [start, end) with `work` ms of working time, start ≥ est, end ≤ limit, no overlap. */
export function fitForward(
  working: readonly Span[],
  occupied: readonly Occupied[],
  est: number,
  work: number,
  limit: number,
): Span | null {
  let t = est;
  for (let iter = 0; iter < 5000; iter += 1) {
    let i = working.findIndex(([, b]) => b > t);
    if (i < 0) return null;
    const start = Math.max(t, working[i]![0]);
    if (start >= limit) return null;
    let remaining = work;
    let end = start;
    let cursor = start;
    while (remaining > 0) {
      const w = working[i];
      if (!w) return null;
      const a = Math.max(cursor, w[0]);
      const take = Math.min(w[1] - a, remaining);
      end = a + take;
      remaining -= take;
      cursor = w[1];
      i += 1;
    }
    if (end > limit) return null;
    let clash: Occupied | null = null;
    for (const o of occupied) {
      if (o.start < end && o.end > start && (!clash || o.end > clash.end)) clash = o;
    }
    if (!clash) return [start, end];
    t = clash.end;
  }
  return null;
}

/** Latest [start, end) with `work` ms of working time, end ≤ lct, start ≥ floor, no overlap. */
export function fitBackward(
  working: readonly Span[],
  occupied: readonly Occupied[],
  lct: number,
  work: number,
  floor: number,
): Span | null {
  let t = lct;
  for (let iter = 0; iter < 5000; iter += 1) {
    let i = -1;
    for (let k = working.length - 1; k >= 0; k -= 1) {
      if (working[k]![0] < t) {
        i = k;
        break;
      }
    }
    if (i < 0) return null;
    const end = Math.min(t, working[i]![1]);
    if (end <= floor) return null;
    let remaining = work;
    let start = end;
    let cursor = end;
    while (remaining > 0) {
      const w = working[i];
      if (!w) return null;
      const b = Math.min(cursor, w[1]);
      const take = Math.min(b - w[0], remaining);
      start = b - take;
      remaining -= take;
      cursor = w[0];
      i -= 1;
    }
    if (start < floor) return null;
    let clash: Occupied | null = null;
    for (const o of occupied) {
      if (o.start < end && o.end > start && (!clash || o.start < clash.start)) clash = o;
    }
    if (!clash) return [start, end];
    t = clash.start;
  }
  return null;
}

/** Insert keeping the list sorted by start. */
export function occupy<T extends Occupied>(list: T[], item: T): void {
  let i = list.length;
  while (i > 0 && list[i - 1]!.start > item.start) i -= 1;
  list.splice(i, 0, item);
}
