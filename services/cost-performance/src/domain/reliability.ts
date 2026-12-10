/**
 * Reliability (plan §4.5): MTBF = operating time / failures, MTTR = repair time / failures, where
 * failures are closed unplanned equipment breakdowns in the period.
 */
import { D, type Decimal } from './money';

export interface Reliability {
  failures: number;
  operatingHours: Decimal;
  repairHours: Decimal;
  mtbfHours: Decimal | null;
  mttrHours: Decimal | null;
}

export function reliability(
  operatingMs: number,
  repairDurationsMs: readonly number[],
): Reliability {
  const failures = repairDurationsMs.length;
  const operatingHours = D(operatingMs).dividedBy(3_600_000);
  const repairHours = D(repairDurationsMs.reduce((s, v) => s + v, 0)).dividedBy(3_600_000);
  return {
    failures,
    operatingHours,
    repairHours,
    mtbfHours: failures > 0 ? operatingHours.dividedBy(failures) : null,
    mttrHours: failures > 0 ? repairHours.dividedBy(failures) : null,
  };
}
