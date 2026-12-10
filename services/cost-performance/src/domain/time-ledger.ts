/**
 * Machine time ledger (plan §4.3): status points → gap-free intervals → time accounts per bucket.
 *
 * The status timeline of a machine has exactly one status at any instant, so availability losses
 * can never overlap. Machines without status data fall back to calendar time minus the *union* of
 * their manual downtime events (overlapping reports are merged, never subtracted twice).
 * Pure: epoch milliseconds, no I/O.
 */
import type { CpDowntimeCategory, StatusClassificationRow, TimeClass } from '@mom/contracts';
import { classify, type Classification } from './classification';
import { clip, intersect, merge, subtract, type Span } from './time';

export interface StatusPoint {
  at: number;
  status: string;
}
export interface StatusInterval {
  start: number;
  end: number;
  status: string;
}

/**
 * Intervals of `points` inside [from, to). A point lasts until the next one; the last lasts until
 * `to`. Time before the first point is `unknown` (no information, never assumed running).
 * Include the latest point at or before `from` so the window starts with the right status.
 */
export function intervalsFrom(points: readonly StatusPoint[], from: number, to: number) {
  const sorted = [...points].sort((a, b) => a.at - b.at);
  const out: StatusInterval[] = [];
  let cursor = from;
  let status = 'unknown';
  for (const p of sorted) {
    if (p.at <= from) {
      status = p.status;
      continue;
    }
    if (p.at >= to) break;
    if (p.at > cursor) out.push({ start: cursor, end: p.at, status });
    cursor = p.at;
    status = p.status;
  }
  if (to > cursor) out.push({ start: cursor, end: to, status });
  return out;
}

export interface ManualStop {
  start: number;
  end: number;
  category: CpDowntimeCategory;
  planned: boolean;
}

export interface TimeAccount {
  calendar: number;
  scheduled: number;
  plannedProduction: number;
  operating: number;
  byClass: Record<TimeClass, number>;
  availabilityLoss: number;
  excluded: number;
  /** Availability loss by downtime category (or time class when uncategorized). */
  losses: Map<string, number>;
  /** Running time outside the calendar's scheduled windows (not counted). */
  operatingOutsideSchedule: number;
  /** Spans in the operating class within scheduled time (for cost and energy attribution). */
  operatingSpans: Span[];
  setupSpans: Span[];
  source: 'status' | 'manual';
}

const emptyClasses = (): Record<TimeClass, number> => ({
  operating: 0,
  setup: 0,
  planned_stop: 0,
  maintenance: 0,
  unplanned_stop: 0,
  idle: 0,
  not_scheduled: 0,
  unknown: 0,
});

const total = (spans: readonly Span[]) => spans.reduce((s, [a, b]) => s + (b - a), 0);

/**
 * Account the bucket [start, end) from status intervals.
 * `calendar` = scheduled windows inside the bucket (basis "calendar") or null (basis "status":
 * scheduled = bucket minus time in `not_scheduled` statuses).
 */
export function accountFromStatus(
  start: number,
  end: number,
  intervals: readonly StatusInterval[],
  calendar: readonly Span[] | null,
  c: Classification,
): TimeAccount {
  const rows = intervals
    .map((i) => ({
      span: [Math.max(i.start, start), Math.min(i.end, end)] as Span,
      row: classify(c, i.status),
    }))
    .filter((x) => x.span[1] > x.span[0]);
  const notScheduledSpans = rows
    .filter((x) => x.row.time_class === 'not_scheduled')
    .map((x) => x.span);
  const scheduledSpans = calendar
    ? merge(clip(calendar, start, end))
    : subtract([[start, end]], notScheduledSpans);
  const scheduled = total(scheduledSpans);
  const byClass = emptyClasses();
  const losses = new Map<string, number>();
  let operating = 0;
  let availabilityLoss = 0;
  let excluded = 0;
  let operatingOutsideSchedule = 0;
  const operatingSpans: Span[] = [];
  const setupSpans: Span[] = [];
  for (const { span, row } of rows) {
    const inside = intersect([span], scheduledSpans);
    const ms = total(inside);
    if (row.time_class === 'operating') operatingOutsideSchedule += span[1] - span[0] - ms;
    if (ms === 0) continue;
    byClass[row.time_class] += ms;
    if (row.time_class === 'setup') setupSpans.push(...inside);
    if (row.oee_treatment === 'operating') {
      operating += ms;
      operatingSpans.push(...inside);
    } else if (row.oee_treatment === 'availability_loss') {
      availabilityLoss += ms;
      const key = row.downtime_category ?? row.time_class;
      losses.set(key, (losses.get(key) ?? 0) + ms);
    } else {
      excluded += ms;
    }
  }
  // Scheduled time not covered by any interval cannot occur (intervals are gap-free), but a
  // calendar window outside the intervals' range is unknown time.
  const covered = operating + availabilityLoss + excluded;
  if (scheduled > covered) {
    const gap = scheduled - covered;
    byClass.unknown += gap;
    availabilityLoss += gap;
    losses.set('unknown', (losses.get('unknown') ?? 0) + gap);
  }
  byClass.not_scheduled = end - start - scheduled;
  return {
    calendar: end - start,
    scheduled,
    plannedProduction: scheduled - excluded,
    operating,
    byClass,
    availabilityLoss,
    excluded,
    losses,
    operatingOutsideSchedule,
    operatingSpans: merge(operatingSpans),
    setupSpans: merge(setupSpans),
    source: 'status',
  };
}

/**
 * Account a bucket of a machine without status data: scheduled calendar windows minus the union
 * of manual stops. Planned manual stops are excluded from planned production time; unplanned ones
 * are availability losses. Returns null without a calendar (no time basis at all).
 */
export function accountFromManual(
  start: number,
  end: number,
  stops: readonly ManualStop[],
  calendar: readonly Span[] | null,
): TimeAccount | null {
  if (!calendar) return null;
  const scheduledSpans = merge(clip(calendar, start, end));
  const scheduled = total(scheduledSpans);
  const planned = merge(stops.filter((s) => s.planned).map((s) => [s.start, s.end] as Span));
  const unplanned = subtract(
    merge(stops.filter((s) => !s.planned).map((s) => [s.start, s.end] as Span)),
    planned,
  );
  const plannedIn = intersect(planned, scheduledSpans);
  const unplannedIn = intersect(unplanned, scheduledSpans);
  const operatingSpans = subtract(scheduledSpans, [...plannedIn, ...unplannedIn]);
  const losses = new Map<string, number>();
  for (const s of stops.filter((x) => !x.planned)) {
    const ms = total(intersect(subtract([[s.start, s.end]], planned), scheduledSpans));
    if (ms > 0) losses.set(s.category, (losses.get(s.category) ?? 0) + ms);
  }
  // Overlapping unplanned stops of different categories: scale so losses sum to the union.
  const lossTotal = total(unplannedIn);
  const raw = [...losses.values()].reduce((a, b) => a + b, 0);
  if (raw > lossTotal && raw > 0) {
    for (const [k, v] of losses) losses.set(k, (v * lossTotal) / raw);
  }
  const byClass = emptyClasses();
  byClass.operating = total(operatingSpans);
  byClass.planned_stop = total(plannedIn);
  byClass.unplanned_stop = lossTotal;
  byClass.not_scheduled = end - start - scheduled;
  return {
    calendar: end - start,
    scheduled,
    plannedProduction: scheduled - byClass.planned_stop,
    operating: byClass.operating,
    byClass,
    availabilityLoss: lossTotal,
    excluded: byClass.planned_stop,
    losses,
    operatingOutsideSchedule: 0,
    operatingSpans,
    setupSpans: [],
    source: 'manual',
  };
}

/** Status changes that open a downtime incident: the classification row says so. */
export type { StatusClassificationRow };
