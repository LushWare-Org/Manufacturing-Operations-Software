/**
 * OEE engine (plan §4.3, rule 14). Availability, performance and quality come from one input set;
 * missing inputs give `null` with a diagnostic instead of a misleading number; performance above
 * 100 % is reported as `suspect` (wrong ideal cycle time), never capped.
 *
 *   availability = operating / planned production time
 *   performance  = ideal time (Σ count × ideal cycle) / operating
 *   quality      = good count / total count
 *   OEE          = availability × performance × quality      (fractions)
 */
import { D, type Decimal, div, ratio } from './money';

export interface OeeInput {
  plannedProductionMs: number;
  operatingMs: number;
  scheduledMs: number;
  calendarMs: number;
  totalCount: Decimal;
  goodCount: Decimal;
  /** Σ count × ideal cycle time, ms; null when an ideal cycle time is missing. */
  idealMs: Decimal | null;
}

export interface OeeDiagnostic {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

export interface OeeResult {
  availability: Decimal | null;
  performance: Decimal | null;
  quality: Decimal | null;
  oee: Decimal | null;
  utilization: Decimal | null;
  calendarUtilization: Decimal | null;
  suspect: boolean;
  diagnostics: OeeDiagnostic[];
}

export function computeOee(i: OeeInput): OeeResult {
  const diagnostics: OeeDiagnostic[] = [];
  const planned = D(i.plannedProductionMs);
  const operating = D(i.operatingMs);
  const utilization = i.scheduledMs > 0 ? ratio(operating.dividedBy(i.scheduledMs)) : null;
  const calendarUtilization = i.calendarMs > 0 ? ratio(operating.dividedBy(i.calendarMs)) : null;
  if (i.totalCount.isNegative() || i.goodCount.isNegative() || i.goodCount.gt(i.totalCount)) {
    diagnostics.push({
      code: 'INVALID_COUNTS',
      severity: 'error',
      message: `Counts are inconsistent (good ${i.goodCount.toFixed()} of ${i.totalCount.toFixed()})`,
    });
    return {
      availability: null,
      performance: null,
      quality: null,
      oee: null,
      utilization,
      calendarUtilization,
      suspect: false,
      diagnostics,
    };
  }
  if (planned.lte(0)) {
    if (i.totalCount.gt(0)) {
      diagnostics.push({
        code: 'OUTPUT_WITHOUT_PLANNED_TIME',
        severity: 'warning',
        message: 'Output was recorded but there was no planned production time',
      });
    }
    return {
      availability: null,
      performance: null,
      quality: null,
      oee: null,
      utilization,
      calendarUtilization,
      suspect: false,
      diagnostics,
    };
  }
  const availability = ratio(operating.dividedBy(planned));
  let performance: Decimal | null = null;
  let quality: Decimal | null = null;
  let suspect = false;
  if (operating.isZero()) {
    performance = null;
    if (i.totalCount.gt(0)) {
      diagnostics.push({
        code: 'OUTPUT_WITHOUT_OPERATING',
        severity: 'warning',
        message:
          'Output was recorded while the machine was not running (status data late or wrong)',
      });
    }
  } else if (i.totalCount.isZero()) {
    performance = D(0);
    diagnostics.push({
      code: 'OPERATING_WITHOUT_OUTPUT',
      severity: 'info',
      message: 'The machine ran but no output was recorded',
    });
  } else if (i.idealMs === null) {
    diagnostics.push({
      code: 'MISSING_IDEAL_CYCLE_TIME',
      severity: 'error',
      message: 'No ideal cycle time for some of the output: performance and OEE are not calculated',
    });
  } else {
    performance = ratio(i.idealMs.dividedBy(operating));
    if (performance.gt(1)) {
      suspect = true;
      diagnostics.push({
        code: 'PERFORMANCE_OVER_100',
        severity: 'warning',
        message: `Performance ${performance.times(100).toFixed(1)} % exceeds 100 %: the ideal cycle time is probably too long`,
      });
    }
  }
  if (i.totalCount.gt(0)) quality = ratio(i.goodCount.dividedBy(i.totalCount));
  let oee: Decimal | null = null;
  if (performance !== null && performance.isZero()) oee = D(0);
  else if (performance !== null && quality !== null)
    oee = ratio(availability.times(performance).times(quality));
  return {
    availability,
    performance,
    quality,
    oee,
    utilization,
    calendarUtilization,
    suspect,
    diagnostics,
  };
}

/** Loss seconds by OEE factor (plan §4.3). */
export function oeeLosses(i: OeeInput): {
  availability: number;
  performance: number | null;
  quality: number | null;
} {
  const availability = Math.max(0, i.plannedProductionMs - i.operatingMs);
  if (i.idealMs === null || i.totalCount.isZero()) {
    return {
      availability,
      performance: i.totalCount.isZero() ? i.operatingMs : null,
      quality: null,
    };
  }
  const perUnit = div(i.idealMs, i.totalCount)!;
  const quality = perUnit.times(i.totalCount.minus(i.goodCount)).toNumber();
  const performance = Math.max(0, i.operatingMs - i.idealMs.toNumber());
  return { availability, performance, quality };
}
