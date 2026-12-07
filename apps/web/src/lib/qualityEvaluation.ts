/**
 * Live preview of a checkpoint result while the inspector types (G-quality-management.md §3,
 * inspection execution). Mirrors services/quality/src/domain/evaluation.ts with the same exact
 * decimal arithmetic; the service evaluates again when results are saved and its answer counts.
 */
import Decimal from 'decimal.js';
import type { Outcome, PlanCheckpoint, RoundingMode } from '@mom/contracts';

export interface Preview {
  outcome: Outcome | null;
  /** Rounded value compared with the limits (numeric checkpoints). */
  evaluated: string | null;
  problem: string | null;
}

const ROUNDING: Record<RoundingMode, Decimal.Rounding> = {
  half_up: Decimal.ROUND_HALF_UP,
  half_even: Decimal.ROUND_HALF_EVEN,
  truncate: Decimal.ROUND_DOWN,
};
const NUMBER = /^-?\d{1,16}(\.\d{1,8})?$/;
const dec = (v: string | null) => (v === null ? null : new Decimal(v));
const fmt = (d: Decimal) => {
  const s = d.toFixed();
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};
const round = (c: PlanCheckpoint, v: Decimal) =>
  fmt(v.toDecimalPlaces(c.decimals, ROUNDING[c.rounding_mode]));
const ORDER: Outcome[] = ['pass', 'conditional', 'fail'];
const worst = (o: Outcome[]) =>
  o.reduce<Outcome>((w, x) => (ORDER.indexOf(x) > ORDER.indexOf(w) ? x : w), 'pass');

function compare(c: PlanCheckpoint, rounded: string): Outcome {
  const v = new Decimal(rounded);
  const lsl = dec(c.lower_limit);
  const usl = dec(c.upper_limit);
  if ((lsl === null || v.gte(lsl)) && (usl === null || v.lte(usl))) return 'pass';
  const lcl = dec(c.lower_conditional_limit);
  const ucl = dec(c.upper_conditional_limit);
  if (lsl !== null && v.lt(lsl) && lcl !== null && v.gte(lcl)) return 'conditional';
  if (usl !== null && v.gt(usl) && ucl !== null && v.lte(ucl)) return 'conditional';
  return 'fail';
}

const none = (problem: string | null = null): Preview => ({
  outcome: null,
  evaluated: null,
  problem,
});

export function previewResult(
  c: PlanCheckpoint,
  d: {
    readings?: string;
    boolean_value?: boolean | null;
    selected_value?: string | null;
    outcome?: string | null;
    not_applicable?: boolean;
  },
): Preview | null {
  if (d.not_applicable) return null;
  switch (c.evaluation) {
    case 'numeric': {
      const readings = (d.readings ?? '').split(/[\s,;]+/).filter(Boolean);
      if (readings.length === 0) return null;
      const bad = readings.find((r) => !NUMBER.test(r));
      if (bad) return none(`'${bad}' is not a number`);
      if (readings.length < c.min_readings)
        return none(`${c.min_readings} readings needed, ${readings.length} entered`);
      const values = readings.map((r) => new Decimal(r));
      const mean = values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length);
      const evaluated = round(c, values.length === 1 ? values[0]! : mean);
      const outcome =
        c.aggregate === 'average'
          ? compare(c, evaluated)
          : worst(values.map((v) => compare(c, round(c, v))));
      return { outcome, evaluated, problem: null };
    }
    case 'boolean':
      if (d.boolean_value === null || d.boolean_value === undefined) return null;
      if (c.expected_boolean === null) return none('No expected value');
      return {
        outcome: d.boolean_value === c.expected_boolean ? 'pass' : 'fail',
        evaluated: null,
        problem: null,
      };
    case 'categorical': {
      if (!d.selected_value) return null;
      const option = c.allowed_values.find((a) => a.value === d.selected_value);
      return option
        ? { outcome: option.outcome, evaluated: null, problem: null }
        : none('Not an allowed value');
    }
    default:
      return d.outcome ? { outcome: d.outcome as Outcome, evaluated: null, problem: null } : null;
  }
}
