/**
 * Downtime interval arithmetic and reliability KPIs (plan §4.6, §10), labour costing (§4.7).
 * Pure functions: intervals in epoch milliseconds, money in decimal.js.
 */
import Decimal from 'decimal.js';

export interface Span {
  start: number;
  end: number;
}

/** Clip spans to [from, to), dropping empty ones. Open spans (end = null) end at `openEnd`. */
export function clip(
  spans: readonly { start: number; end: number | null }[],
  from: number,
  to: number,
  openEnd: number,
): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const start = Math.max(s.start, from);
    const end = Math.min(s.end ?? openEnd, to);
    if (end > start) out.push({ start, end });
  }
  return out;
}

/** Union of spans (overlaps merged, never double counted). */
export function union(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

export const totalMs = (spans: readonly Span[]) => spans.reduce((t, s) => t + (s.end - s.start), 0);
export const toMinutes = (ms: number) => Math.round(ms / 60000);

/** Time covered by `spans` but not by `minus` (both unioned first). */
export function subtract(spans: readonly Span[], minus: readonly Span[]): Span[] {
  const cut = union(minus);
  const out: Span[] = [];
  for (const s of union(spans)) {
    let pieces: Span[] = [{ ...s }];
    for (const c of cut) {
      pieces = pieces.flatMap((p) => {
        if (c.end <= p.start || c.start >= p.end) return [p];
        const parts: Span[] = [];
        if (c.start > p.start) parts.push({ start: p.start, end: c.start });
        if (c.end < p.end) parts.push({ start: c.end, end: p.end });
        return parts;
      });
    }
    out.push(...pieces);
  }
  return out;
}

export interface DowntimeSpan {
  start: number;
  end: number | null;
  planned: boolean;
  phase: string;
}

export interface AvailabilityResult {
  period_minutes: number;
  planned_minutes: number;
  unplanned_minutes: number;
  availability_percent: string | null;
  by_phase: Record<string, number>;
}

/**
 * Availability = 1 − unplanned ÷ (period − planned) (plan §4.6). Planned and unplanned are each
 * unioned; time that is both counts as planned (the machine was scheduled to be down anyway).
 */
export function availability(
  intervals: readonly DowntimeSpan[],
  from: number,
  to: number,
  now: number,
): AvailabilityResult {
  const openEnd = Math.min(now, to);
  const planned = union(
    clip(
      intervals.filter((i) => i.planned),
      from,
      to,
      openEnd,
    ),
  );
  const unplanned = subtract(
    clip(
      intervals.filter((i) => !i.planned),
      from,
      to,
      openEnd,
    ),
    planned,
  );
  const byPhase: Record<string, number> = {};
  for (const phase of new Set(intervals.map((i) => i.phase))) {
    byPhase[phase] = toMinutes(
      totalMs(
        union(
          clip(
            intervals.filter((i) => i.phase === phase),
            from,
            to,
            openEnd,
          ),
        ),
      ),
    );
  }
  const periodMs = Math.max(0, to - from);
  const plannedMs = totalMs(planned);
  const unplannedMs = totalMs(unplanned);
  const base = periodMs - plannedMs;
  return {
    period_minutes: toMinutes(periodMs),
    planned_minutes: toMinutes(plannedMs),
    unplanned_minutes: toMinutes(unplannedMs),
    availability_percent: base > 0 ? pct(new Decimal(base - unplannedMs).div(base)) : null,
    by_phase: byPhase,
  };
}

/** Percentage with two decimals from a ratio. */
export const pct = (ratio: Decimal.Value): string =>
  new Decimal(ratio).times(100).toDecimalPlaces(2).toFixed(2);
export const pctOf = (part: number, whole: number): string | null =>
  whole > 0 ? pct(new Decimal(part).div(whole)) : null;

export interface FailureFacts {
  occurred_at: number;
  reported_at: number;
  response_at: number | null;
  repair_started_at: number | null;
  restored_at: number | null;
}

export interface ReliabilityResult {
  failures: number;
  operating_minutes: number;
  mtbf_hours: string | null;
  mttr_repair_minutes: string | null;
  mttr_total_minutes: string | null;
  mean_response_minutes: string | null;
  incomplete_records: number;
}

/**
 * MTBF, MTTR (repair and total) and mean response (plan §10). Failures = breakdowns that
 * occurred in the period; MTTR over breakdowns restored in the period; incomplete = restored
 * breakdowns without a repair start, counted so the gap is visible.
 */
export function reliability(
  failures: readonly FailureFacts[],
  from: number,
  to: number,
  downtimeMinutes: number,
): ReliabilityResult {
  const inPeriod = failures.filter((f) => f.occurred_at >= from && f.occurred_at < to);
  const restored = failures.filter(
    (f) => f.restored_at !== null && f.restored_at >= from && f.restored_at < to,
  );
  const repair = restored.filter((f) => f.repair_started_at !== null);
  const responded = failures.filter(
    (f) => f.response_at !== null && f.response_at >= from && f.response_at < to,
  );
  const operating = Math.max(0, toMinutes(to - from) - downtimeMinutes);
  const mean = (values: number[]) =>
    values.length > 0
      ? new Decimal(values.reduce((a, b) => a + b, 0))
          .div(values.length)
          .toDecimalPlaces(1)
          .toFixed(1)
      : null;
  return {
    failures: inPeriod.length,
    operating_minutes: operating,
    mtbf_hours:
      inPeriod.length > 0
        ? new Decimal(operating).div(60).div(inPeriod.length).toDecimalPlaces(2).toFixed(2)
        : null,
    mttr_repair_minutes: mean(repair.map((f) => (f.restored_at! - f.repair_started_at!) / 60000)),
    mttr_total_minutes: mean(restored.map((f) => (f.restored_at! - f.occurred_at) / 60000)),
    mean_response_minutes: mean(responded.map((f) => (f.response_at! - f.reported_at) / 60000)),
    incomplete_records: restored.length - repair.length,
  };
}

// -- labour costing ------------------------------------------------------------------------------
export interface RateCandidate {
  id: string;
  site_id: string | null;
  employee_id: string | null;
  hourly_rate: string;
  valid_from: string;
  valid_to: string | null;
  status: string;
}

/**
 * The rate valid on `day` for the employee at the plant: employee-specific > plant default >
 * organization default; among equals the latest valid_from wins.
 */
export function pickRate(
  rates: readonly RateCandidate[],
  employeeId: string,
  siteId: string,
  day: string,
): RateCandidate | null {
  const valid = rates.filter(
    (r) =>
      r.status === 'active' &&
      r.valid_from <= day &&
      (r.valid_to === null || r.valid_to >= day) &&
      (r.employee_id === null || r.employee_id === employeeId) &&
      (r.site_id === null || r.site_id === siteId),
  );
  const rank = (r: RateCandidate) => (r.employee_id ? 2 : 0) + (r.site_id ? 1 : 0);
  valid.sort((a, b) => rank(b) - rank(a) || b.valid_from.localeCompare(a.valid_from));
  return valid[0] ?? null;
}

/** minutes ÷ 60 × rate, kept at storage precision. */
export const laborCost = (minutes: number, hourlyRate: Decimal.Value): Decimal =>
  new Decimal(hourlyRate).times(minutes).div(60).toDecimalPlaces(6);

export const fmt = (v: Decimal.Value | null | undefined): string => {
  const d = new Decimal(v ?? 0);
  return d.isZero() ? '0' : d.toFixed();
};
export const fmtOrNull = (v: Decimal.Value | null | undefined): string | null =>
  v === null || v === undefined ? null : fmt(v);
export const money = (v: Decimal.Value | null | undefined): string =>
  new Decimal(v ?? 0).toDecimalPlaces(2).toFixed(2);
