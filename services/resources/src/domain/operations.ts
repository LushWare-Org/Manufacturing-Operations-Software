/**
 * Pure operational rules (plan §4.4–§4.9): status decisions, utilization arithmetic,
 * availability windows, meter evaluation, unit conversion and threshold evaluation.
 * No I/O: every function is deterministic for its inputs and unit-tested directly.
 */
import Decimal from 'decimal.js';
import {
  HOUR_METERS,
  MEASUREMENT_TYPES,
  STATUS_CLASS,
  STATUS_CLASSES,
  type LifecycleStatus,
  type MeasurementType,
  type MeterType,
  type OperationalStatus,
  type ReadingType,
  type StatusClass,
  type StatusMode,
  type StatusOutcome,
  type StatusSource,
  type ThresholdType,
  type UtilizationRow,
} from '@mom/contracts';
import { InvalidStateTransition, ValidationFailed } from '@mom/kernel';

// -- status (§4.4) ---------------------------------------------------------------------------------
export const FUTURE_TOLERANCE_MS = 60_000;
const STICKY: readonly OperationalStatus[] = ['faulted', 'under_maintenance'];
const AUTOMATED: readonly StatusSource[] = ['sensor', 'integration', 'production'];

export interface OpenInterval {
  status: OperationalStatus;
  startedAt: Date;
  sourceType: StatusSource;
  reasonCodeId: string | null;
  reason: string | null;
}

export interface StatusRequest {
  status: OperationalStatus;
  source: StatusSource;
  at: Date;
  reasonCodeId: string | null;
  reason: string | null;
}

/**
 * Decide what a status request does. Throws for requests a person must correct
 * (manual/maintenance); returns `stale` / `ignored` for automated signals.
 */
export function decideStatus(input: {
  lifecycle: LifecycleStatus;
  mode: StatusMode;
  open: OpenInterval | null;
  request: StatusRequest;
  now: Date;
}): StatusOutcome {
  const { request: r, open } = input;
  const automated = AUTOMATED.includes(r.source);
  if (r.source !== 'system') {
    if (!['active', 'commissioning'].includes(input.lifecycle)) {
      if (automated) return 'ignored';
      throw new InvalidStateTransition('Only active or commissioning machines change status', {
        code: 'MACHINE_NOT_OPERATIONAL',
        details: { lifecycle_status: input.lifecycle },
      });
    }
    if (r.status === 'unknown') {
      throw new ValidationFailed('Unknown is set by the system only', {
        code: 'STATUS_TIME_INVALID',
        violations: [{ field: 'status', message: 'Not settable', code: 'INVALID' }],
      });
    }
  }
  if ((r.source === 'sensor' || r.source === 'integration') && input.mode !== 'automatic') {
    return 'ignored';
  }
  if (r.source === 'production' && input.mode !== 'production') return 'ignored';

  const tooLate = r.at.getTime() > input.now.getTime() + FUTURE_TOLERANCE_MS;
  const tooEarly = open !== null && r.at.getTime() <= open.startedAt.getTime();
  if (tooLate || tooEarly) {
    if (automated || r.source === 'system') return 'stale';
    throw new ValidationFailed(
      tooLate ? 'The time is in the future' : 'The time must be after the current status started',
      {
        code: 'STATUS_TIME_INVALID',
        violations: [{ field: 'occurred_at', message: 'Invalid time', code: 'INVALID' }],
        details: { current_started_at: open?.startedAt.toISOString() ?? null },
      },
    );
  }
  if (
    open &&
    open.status === r.status &&
    (automated || r.source === 'system' || (open.reasonCodeId ?? null) === r.reasonCodeId)
  ) {
    return 'unchanged';
  }
  if (open && STICKY.includes(open.status) && ['manual', 'maintenance'].includes(open.sourceType)) {
    if (automated) return 'ignored';
    if (r.source === 'manual' && !r.reason?.trim()) {
      throw new ValidationFailed(`A reason is required to leave ${open.status}`, {
        code: 'REASON_REQUIRED',
        violations: [{ field: 'reason', message: 'A reason is required', code: 'REQUIRED' }],
      });
    }
  }
  return 'changed';
}

// -- utilization (§4.5) ----------------------------------------------------------------------------
export interface IntervalSlice {
  status: OperationalStatus;
  startedAt: Date;
  endedAt: Date | null;
}

export interface Components {
  seconds: Record<StatusClass, number>;
  calendar: number;
  unplannedStops: number;
  machines: number;
}

export function emptyComponents(): Components {
  const seconds = Object.fromEntries(STATUS_CLASSES.map((c) => [c, 0])) as Record<
    StatusClass,
    number
  >;
  return { seconds, calendar: 0, unplannedStops: 0, machines: 0 };
}

/**
 * Time per status class for one machine in [from, to) clipped to now and to the
 * machine's registration. Time without an interval counts as `unknown`.
 */
export function summarize(
  intervals: readonly IntervalSlice[],
  window: { from: Date; to: Date },
  registeredAt: Date,
  now: Date,
): Components {
  const c = emptyComponents();
  c.machines = 1;
  const start = Math.max(window.from.getTime(), registeredAt.getTime());
  const end = Math.min(window.to.getTime(), now.getTime());
  if (end <= start) return c;
  c.calendar = (end - start) / 1000;
  let covered = 0;
  for (const i of intervals) {
    const s = Math.max(i.startedAt.getTime(), start);
    const e = Math.min(i.endedAt?.getTime() ?? now.getTime(), end);
    if (e <= s) continue;
    const secs = (e - s) / 1000;
    c.seconds[STATUS_CLASS[i.status]] += secs;
    covered += secs;
    if (STATUS_CLASS[i.status] === 'unplanned_stop' && i.startedAt.getTime() >= start) {
      c.unplannedStops += 1;
    }
  }
  c.seconds.unknown += Math.max(0, c.calendar - covered);
  return c;
}

export function addComponents(a: Components, b: Components): Components {
  const out = emptyComponents();
  for (const k of STATUS_CLASSES) out.seconds[k] = a.seconds[k] + b.seconds[k];
  out.calendar = a.calendar + b.calendar;
  out.unplannedStops = a.unplannedStops + b.unplannedStops;
  out.machines = a.machines + b.machines;
  return out;
}

const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);

/** Percentages from summed components (never averages of percentages). */
export function utilizationRow(
  key: string,
  label: string,
  c: Components,
  thresholds: { low: number; high: number },
): UtilizationRow {
  const available = Math.max(0, c.calendar - c.seconds.not_scheduled - c.seconds.unknown);
  const ppt = Math.max(0, available - c.seconds.planned_stop);
  const running = c.seconds.running;
  const utilization = pct(running, available);
  return {
    key,
    label,
    machine_count: c.machines,
    seconds: { ...c.seconds },
    calendar_seconds: c.calendar,
    available_seconds: available,
    planned_production_seconds: ppt,
    unplanned_stop_count: c.unplannedStops,
    utilization_pct: utilization,
    availability_pct: pct(running, ppt),
    calendar_utilization_pct: pct(running, c.calendar - c.seconds.unknown),
    band:
      utilization === null
        ? 'no_data'
        : utilization < thresholds.low
          ? 'low'
          : utilization > thresholds.high
            ? 'high'
            : 'normal',
  };
}

export const UTILIZATION_DEFINITIONS: Record<string, string> = {
  calendar_seconds: 'Window clipped to now and to the machine registration',
  available_seconds: 'Calendar − not scheduled (offline) − unknown',
  planned_production_seconds: 'Available − planned stops',
  utilization_pct: 'Running ÷ available × 100',
  availability_pct: 'Running ÷ planned production time × 100 (time-based OEE availability)',
  calendar_utilization_pct: 'Running ÷ (calendar − unknown) × 100',
};
export const OEE_NOTE =
  'Performance, quality and OEE need ideal cycle times and good counts from production and ' +
  'quality; they are not computed by this module.';

/** Default window: last 7 days up to now. */
export function resolveWindow(
  q: { from?: string; to?: string },
  now: Date,
  defaultDays = 7,
): { from: Date; to: Date } {
  const to = q.to ? new Date(q.to) : now;
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defaultDays * 86_400_000);
  if (to.getTime() <= from.getTime()) {
    throw new ValidationFailed('`to` must be after `from`', {
      code: 'INVALID_RANGE',
      violations: [{ field: 'to', message: 'Must be after from', code: 'INVALID_RANGE' }],
    });
  }
  if (to.getTime() - from.getTime() > 400 * 86_400_000) {
    throw new ValidationFailed('The window is limited to 400 days', {
      code: 'INVALID_RANGE',
      violations: [{ field: 'from', message: 'Window too long', code: 'INVALID_RANGE' }],
    });
  }
  return { from, to };
}

// -- availability (§4.6) ---------------------------------------------------------------------------
export interface Span {
  start: Date;
  end: Date;
}

/** Window minus the given (exclusive) periods, merged and ordered. */
export function freeWindows(window: Span, blocked: readonly Span[]): Span[] {
  const sorted = blocked
    .map((b) => ({
      start: Math.max(b.start.getTime(), window.start.getTime()),
      end: Math.min(b.end.getTime(), window.end.getTime()),
    }))
    .filter((b) => b.end > b.start)
    .sort((a, b) => a.start - b.start);
  const free: Span[] = [];
  let cursor = window.start.getTime();
  for (const b of sorted) {
    if (b.start > cursor) free.push({ start: new Date(cursor), end: new Date(b.start) });
    cursor = Math.max(cursor, b.end);
  }
  if (cursor < window.end.getTime()) free.push({ start: new Date(cursor), end: window.end });
  return free;
}

export const spanSeconds = (spans: readonly Span[]) =>
  spans.reduce((s, w) => s + (w.end.getTime() - w.start.getTime()) / 1000, 0);

// -- meters (§4.7) ---------------------------------------------------------------------------------
export interface MeterFacts {
  meterType: MeterType;
  maxRatePerHour: string | null;
  lifetimeOffset: string;
}

export interface LatestReading {
  id: string;
  value: string;
  lifetimeValue: string;
  recordedAt: Date;
  readingType: ReadingType;
  previous: { value: string; recordedAt: Date; lifetimeValue: string } | null;
}

export interface MeterEvaluation {
  value: string;
  lifetimeValue: string;
  delta: string;
  offset: string;
  isAbnormal: boolean;
  abnormalReason: string | null;
}

function meterError(code: string, message: string, details: Record<string, unknown> = {}) {
  return new ValidationFailed(message, {
    code,
    violations: [{ field: 'value', message, code }],
    details,
  });
}

/**
 * Evaluate a meter reading against the latest one. A `correction` replaces the latest
 * reading, so it is compared with the reading before it.
 */
export function evaluateMeterReading(input: {
  meter: MeterFacts;
  latest: LatestReading | null;
  type: ReadingType;
  value: string;
  at: Date;
  now: Date;
  reason: string | null;
}): MeterEvaluation {
  const value = new Decimal(input.value);
  if (value.isNegative()) throw meterError('METER_DECREASED', 'Meter values cannot be negative');
  if (input.at.getTime() > input.now.getTime() + FUTURE_TOLERANCE_MS) {
    throw meterError('READING_OUT_OF_ORDER', 'The reading time is in the future');
  }
  if (['reset', 'replacement', 'correction'].includes(input.type) && !input.reason?.trim()) {
    throw new ValidationFailed(`A reason is required for a ${input.type}`, {
      code: 'REASON_REQUIRED',
      violations: [{ field: 'reason', message: 'A reason is required', code: 'REQUIRED' }],
    });
  }
  let offset = new Decimal(input.meter.lifetimeOffset);
  let base: { value: Decimal; lifetime: Decimal; at: Date } | null = null;

  if (input.type === 'correction') {
    if (!input.latest) {
      throw meterError('READING_NOT_LATEST', 'There is no reading to correct');
    }
    if (input.latest.readingType !== 'reading' && input.latest.readingType !== 'correction') {
      throw meterError('READING_NOT_LATEST', 'Resets and replacements cannot be corrected');
    }
    const prev = input.latest.previous;
    base = prev
      ? {
          value: new Decimal(prev.value),
          lifetime: new Decimal(prev.lifetimeValue),
          at: prev.recordedAt,
        }
      : null;
  } else if (input.latest) {
    base = {
      value: new Decimal(input.latest.value),
      lifetime: new Decimal(input.latest.lifetimeValue),
      at: input.latest.recordedAt,
    };
    if (input.at.getTime() <= input.latest.recordedAt.getTime()) {
      throw meterError('READING_OUT_OF_ORDER', 'The reading must be newer than the latest one', {
        latest_recorded_at: input.latest.recordedAt.toISOString(),
      });
    }
  }

  if (input.type === 'reset' || input.type === 'replacement') {
    // The old meter's last value moves into the offset, so the lifetime stays continuous.
    if (base) offset = base.lifetime.minus(value);
    return {
      value: value.toFixed(),
      lifetimeValue: value.plus(offset).toFixed(),
      delta: '0',
      offset: offset.toFixed(),
      isAbnormal: false,
      abnormalReason: null,
    };
  }

  if (base && value.lessThan(base.value)) {
    throw meterError('METER_DECREASED', 'The meter value cannot decrease; record a reset', {
      latest_value: base.value.toFixed(),
    });
  }
  const delta = base ? value.minus(base.value) : new Decimal(0);
  let isAbnormal = false;
  let abnormalReason: string | null = null;
  if (base && delta.greaterThan(0)) {
    const hours = Math.max((input.at.getTime() - base.at.getTime()) / 3_600_000, 1e-9);
    const rate = delta.dividedBy(hours);
    if (HOUR_METERS.includes(input.meter.meterType) && rate.greaterThan('1.0001')) {
      throw meterError(
        'METER_RATE_IMPOSSIBLE',
        'An hour meter cannot advance faster than wall-clock time',
        { rate_per_hour: rate.toDecimalPlaces(4).toFixed() },
      );
    }
    if (input.meter.maxRatePerHour && rate.greaterThan(input.meter.maxRatePerHour)) {
      isAbnormal = true;
      abnormalReason = `Rate ${rate.toDecimalPlaces(2).toFixed()}/h exceeds ${input.meter.maxRatePerHour}/h`;
    }
  }
  return {
    value: value.toFixed(),
    lifetimeValue: value.plus(offset).toFixed(),
    delta: delta.toFixed(),
    offset: offset.toFixed(),
    isAbnormal,
    abnormalReason,
  };
}

// -- units and thresholds (§4.8, §4.9) -------------------------------------------------------------
/** The unit a sensor of this type stores (canonical, or its own for "other"). */
export function sensorUnit(
  type: MeasurementType,
  declared: string | null | undefined,
): string | null {
  const def = MEASUREMENT_TYPES[type];
  if (def.kind === 'text') return null;
  return def.unit ?? declared ?? null;
}

/** Convert `value` in `unit` to the sensor's unit; throws UNIT_INVALID if not convertible. */
export function toSensorUnit(
  type: MeasurementType,
  target: string | null,
  value: string,
  unit: string | null | undefined,
): string {
  if (!unit || unit === target) return new Decimal(value).toFixed();
  const def = MEASUREMENT_TYPES[type];
  const conv = (def.conversions as Record<string, { factor: string; offset?: string }>)[unit];
  if (!conv || def.unit !== target) {
    throw new ValidationFailed(`Unit ${unit} cannot be converted to ${target ?? 'none'}`, {
      code: 'UNIT_INVALID',
    });
  }
  return new Decimal(value)
    .times(conv.factor)
    .plus(conv.offset ?? '0')
    .toDecimalPlaces(6)
    .toFixed();
}

export interface ThresholdFacts {
  id: string;
  thresholdType: ThresholdType;
  value: string;
}

export const breaches = (t: ThresholdFacts, value: string) =>
  t.thresholdType === 'max'
    ? new Decimal(value).greaterThan(t.value)
    : new Decimal(value).lessThan(t.value);

/** The more extreme of two values for a threshold direction. */
export const peakOf = (type: ThresholdType, a: string, b: string) =>
  type === 'max' ? Decimal.max(a, b).toFixed() : Decimal.min(a, b).toFixed();
