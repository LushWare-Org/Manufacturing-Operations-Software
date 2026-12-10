/**
 * Anomaly tests behind the insights (plan §12.4). Deterministic and explainable: an observation is
 * compared with the subject's own history by a robust z-score (median and median absolute deviation,
 * so a few earlier outliers do not hide a new one), and only flagged when the deviation is also large
 * in practical terms. No learned model: the evidence is the baseline itself.
 *
 *   z = 0.6745 × (x − median) / MAD                       (Iglewicz & Hoaglin; |z| ≥ 3.5 is an outlier)
 *   MAD = 0 (a constant history) → the scale is 1.2533 × mean absolute deviation; still 0 → no z, the
 *   practical threshold alone decides.
 *
 * Decimal arithmetic throughout: observations are money, prices and seconds.
 */
import { D, Decimal } from './money';

export const DETECTOR_VERSION = 'k-1.0';
export const OUTLIER_Z = new Decimal('3.5');

export function median(values: readonly Decimal[]): Decimal | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : s[mid - 1]!.plus(s[mid]!).dividedBy(2);
}

export interface Assessment {
  /** The observation is unusual in both senses: statistically and practically. */
  flagged: boolean;
  n: number;
  observed: Decimal;
  median: Decimal | null;
  /** Robust z-score; null with too little history or no spread at all. */
  z: Decimal | null;
  /** (observed − median) / |median| × 100; null when the median is 0. */
  deviationPct: Decimal | null;
}

export interface Rule {
  /** At least this many earlier observations. */
  minSamples: number;
  /** Which side is a problem. */
  direction: 'high' | 'low' | 'both';
  /** Practical floor: |observed − median| must be at least this (in the unit of the metric). */
  minAbsolute?: Decimal;
  /** Practical floor: |deviation| must be at least this percentage of the median. */
  minPct?: Decimal;
}

export function assess(observed: Decimal, history: readonly Decimal[], rule: Rule): Assessment {
  const n = history.length;
  const med = median(history);
  if (med === null || n < rule.minSamples) {
    return { flagged: false, n, observed, median: med, z: null, deviationPct: null };
  }
  const diff = observed.minus(med);
  const deviations = history.map((h) => h.minus(med).abs());
  let scale = median(deviations)!.dividedBy('0.6745');
  if (scale.isZero()) {
    const mean = deviations.reduce((s, x) => s.plus(x), D(0)).dividedBy(n);
    scale = mean.times('1.2533');
  }
  const z = scale.isZero() ? null : diff.dividedBy(scale);
  const deviationPct = med.isZero() ? null : diff.dividedBy(med.abs()).times(100);
  const sideOk =
    rule.direction === 'both'
      ? !diff.isZero()
      : rule.direction === 'high'
        ? diff.gt(0)
        : diff.lt(0);
  // without spread, any practical deviation from a constant history is unusual
  const statOk = z === null ? !diff.isZero() : z.abs().gte(OUTLIER_Z);
  const absOk = rule.minAbsolute ? diff.abs().gte(rule.minAbsolute) : true;
  const pctOk = rule.minPct ? deviationPct !== null && deviationPct.abs().gte(rule.minPct) : true;
  return { flagged: sideOk && statOk && absOk && pctOk, n, observed, median: med, z, deviationPct };
}

/** warning when far out (|z| ≥ 6 or ≥ 50 % off), info otherwise. */
export function severityOf(a: Assessment): 'warning' | 'info' {
  if (a.z !== null && a.z.abs().gte(6)) return 'warning';
  if (a.deviationPct !== null && a.deviationPct.abs().gte(50)) return 'warning';
  return 'info';
}
