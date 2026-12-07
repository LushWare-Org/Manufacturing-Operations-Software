/**
 * Measurement evaluation (plan §4.3) — pure functions over exact decimals (decimal.js; never JS
 * floats for limits or values).
 *
 *   numeric:     readings → (each | average) → rounded with the checkpoint's decimals and rounding
 *                mode → inclusive comparison with LSL/USL → pass; outside the specification but
 *                inside the conditional limits → conditional; otherwise fail.
 *   boolean:     pass when the value equals the expected value.
 *   categorical: the outcome configured for the selected value.
 *   text, visual, document: the inspector's judgement.
 *
 * A missing measurement is never a pass: it yields `null` (pending).
 */
import Decimal from 'decimal.js';
import type {
  Aggregate,
  EvaluationKind,
  InspectionResult,
  Outcome,
  RoundingMode,
  SampleResult,
} from '@mom/contracts';

export interface Criteria {
  evaluation: EvaluationKind;
  target_value: string | null;
  lower_limit: string | null;
  upper_limit: string | null;
  lower_conditional_limit: string | null;
  upper_conditional_limit: string | null;
  decimals: number;
  rounding_mode: RoundingMode;
  aggregate: Aggregate;
  min_readings: number;
  expected_boolean: boolean | null;
  allowed_values: { value: string; outcome: Outcome }[];
}

export interface EntryValues {
  readings?: readonly string[] | null;
  boolean_value?: boolean | null;
  selected_value?: string | null;
  outcome?: Outcome | null;
}

export interface Evaluation {
  outcome: Outcome | null;
  /** Aggregated raw value (average of readings, or the single reading). */
  value: string | null;
  /** Value after rounding, the one compared with the limits. */
  evaluated_value: string | null;
  deviation: string | null;
  /** Human-readable reason when the entry cannot be evaluated. */
  problem: string | null;
}

const ROUNDING: Record<RoundingMode, Decimal.Rounding> = {
  half_up: Decimal.ROUND_HALF_UP,
  half_even: Decimal.ROUND_HALF_EVEN,
  truncate: Decimal.ROUND_DOWN,
};

const dec = (v: string | null | undefined) =>
  v === null || v === undefined ? null : new Decimal(v);

/** Plain decimal text without exponent or trailing zeros. */
export const fmt = (d: Decimal) => {
  const s = d.toFixed();
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

export function round(value: string, decimals: number, mode: RoundingMode): string {
  return fmt(new Decimal(value).toDecimalPlaces(decimals, ROUNDING[mode]));
}

const WORST: Outcome[] = ['pass', 'conditional', 'fail'];
export const worst = (outcomes: readonly Outcome[]): Outcome =>
  outcomes.reduce<Outcome>((w, o) => (WORST.indexOf(o) > WORST.indexOf(w) ? o : w), 'pass');

/** Outcome of one rounded value against the limits. */
export function compare(c: Criteria, rounded: string): Outcome {
  const v = new Decimal(rounded);
  const lsl = dec(c.lower_limit);
  const usl = dec(c.upper_limit);
  if ((lsl === null || v.gte(lsl)) && (usl === null || v.lte(usl))) return 'pass';
  const lcl = dec(c.lower_conditional_limit);
  const ucl = dec(c.upper_conditional_limit);
  const belowSpec = lsl !== null && v.lt(lsl);
  const aboveSpec = usl !== null && v.gt(usl);
  if (belowSpec && lcl !== null && v.gte(lcl)) return 'conditional';
  if (aboveSpec && ucl !== null && v.lte(ucl)) return 'conditional';
  return 'fail';
}

const none = (problem: string | null = null): Evaluation => ({
  outcome: null,
  value: null,
  evaluated_value: null,
  deviation: null,
  problem,
});

export function evaluate(c: Criteria, e: EntryValues): Evaluation {
  switch (c.evaluation) {
    case 'numeric': {
      const readings = (e.readings ?? []).filter((r) => r !== '');
      if (readings.length === 0) return none('No reading recorded');
      if (readings.length < c.min_readings) {
        return none(`${c.min_readings} readings are required, ${readings.length} recorded`);
      }
      const values = readings.map((r) => new Decimal(r));
      const mean = values.reduce((a, b) => a.plus(b), new Decimal(0)).div(values.length);
      const value = values.length === 1 ? values[0]! : mean;
      const evaluated = round(fmt(value), c.decimals, c.rounding_mode);
      const outcome =
        c.aggregate === 'average'
          ? compare(c, evaluated)
          : worst(values.map((r) => compare(c, round(fmt(r), c.decimals, c.rounding_mode))));
      const target = dec(c.target_value);
      return {
        outcome,
        value: fmt(value),
        evaluated_value: evaluated,
        deviation: target ? fmt(new Decimal(evaluated).minus(target)) : null,
        problem: null,
      };
    }
    case 'boolean': {
      if (e.boolean_value === null || e.boolean_value === undefined)
        return none('No value recorded');
      if (c.expected_boolean === null) return none('The checkpoint has no expected value');
      return { ...none(), outcome: e.boolean_value === c.expected_boolean ? 'pass' : 'fail' };
    }
    case 'categorical': {
      if (!e.selected_value) return none('No value selected');
      const option = c.allowed_values.find((a) => a.value === e.selected_value);
      if (!option) return none(`'${e.selected_value}' is not an allowed value`);
      return { ...none(), outcome: option.outcome };
    }
    case 'text':
    case 'visual':
    case 'document':
      if (!e.outcome) return none('A judgement (pass, conditional or fail) is required');
      return { ...none(), outcome: e.outcome };
  }
}

// -- sample and inspection results ---------------------------------------------------------------
export interface ResultFact {
  checkpoint_id: string;
  sample_no: number | null;
  mandatory: boolean;
  critical: boolean;
  /** null = no result yet; 'not_applicable' counts as satisfied but never as a failure. */
  outcome: Outcome | 'not_applicable' | null;
}

export function sampleResult(facts: readonly ResultFact[]): SampleResult {
  if (facts.some((f) => f.mandatory && f.outcome === null)) return 'pending';
  const outcomes = facts
    .map((f) => f.outcome)
    .filter((o): o is Outcome => o !== null && o !== 'not_applicable');
  return outcomes.length === 0 ? 'pass' : worst(outcomes);
}

export interface InspectionOutcome {
  result: InspectionResult;
  defective_samples: number;
  sample_results: Map<number, SampleResult>;
  missing: { checkpoint_id: string; sample_no: number | null }[];
}

/**
 * Inspection result from the current results: pending while a mandatory result is missing;
 * failed on any critical failure or when defectives exceed the acceptance number; conditional when
 * any current result is conditional; passed otherwise. Defectives = failed samples, plus one when a
 * once-per-inspection checkpoint failed.
 */
export function inspectionOutcome(
  facts: readonly ResultFact[],
  sampleSize: number,
  acceptanceNumber: number,
): InspectionOutcome {
  const missing = facts
    .filter((f) => f.mandatory && f.outcome === null)
    .map((f) => ({ checkpoint_id: f.checkpoint_id, sample_no: f.sample_no }));
  const sample_results = new Map<number, SampleResult>();
  for (let n = 1; n <= sampleSize; n += 1) {
    sample_results.set(n, sampleResult(facts.filter((f) => f.sample_no === n)));
  }
  const onceFailed = facts.some((f) => f.sample_no === null && f.outcome === 'fail');
  const defective_samples =
    [...sample_results.values()].filter((r) => r === 'fail').length + (onceFailed ? 1 : 0);
  if (missing.length > 0) return { result: 'pending', defective_samples, sample_results, missing };
  const criticalFail = facts.some((f) => f.critical && f.outcome === 'fail');
  let result: InspectionResult;
  if (criticalFail || defective_samples > acceptanceNumber) result = 'failed';
  // Failures within the acceptance number accept the lot (attribute sampling); the defectives
  // stay visible in defective_samples and sample-level KPIs.
  else if (facts.some((f) => f.outcome === 'conditional')) result = 'conditional';
  else result = 'passed';
  return { result, defective_samples, sample_results, missing };
}

// -- sampling ------------------------------------------------------------------------------------
export const MAX_SAMPLE = 500;

export interface SamplingRule {
  sampling_method: 'full' | 'fixed' | 'percent' | 'sqrt';
  sample_size: number | null;
  sample_percent: string | number | null;
  min_sample: number | null;
  max_sample: number | null;
}

/**
 * Sample size for a lot of `lotQuantity` units (null = unknown, e.g. a manual inspection without a
 * quantity): full → N, fixed → n, percent → ⌈N·p/100⌉, sqrt → ⌈√N⌉ + 1; clamped to
 * [min, max], to N and to MAX_SAMPLE; at least 1.
 */
export function sampleSize(rule: SamplingRule, lotQuantity: string | null): number {
  const n = lotQuantity === null ? null : new Decimal(lotQuantity).ceil().toNumber();
  let size: number;
  switch (rule.sampling_method) {
    case 'full':
      size = n ?? rule.sample_size ?? 1;
      break;
    case 'fixed':
      size = rule.sample_size ?? 1;
      break;
    case 'percent':
      size =
        n === null
          ? (rule.min_sample ?? 1)
          : new Decimal(n)
              .times(rule.sample_percent ?? 100)
              .div(100)
              .ceil()
              .toNumber();
      break;
    case 'sqrt':
      size = n === null ? (rule.min_sample ?? 1) : Math.ceil(Math.sqrt(n)) + 1;
      break;
  }
  if (rule.min_sample !== null) size = Math.max(size, rule.min_sample);
  if (rule.max_sample !== null) size = Math.min(size, rule.max_sample);
  if (n !== null) size = Math.min(size, Math.max(n, 1));
  return Math.max(1, Math.min(size, MAX_SAMPLE));
}

// -- plan validation -----------------------------------------------------------------------------
export interface CheckpointForValidation extends Criteria {
  code: string;
}

/** Problems that keep a plan version from being submitted (empty = valid). */
export function planProblems(
  rule: SamplingRule & { acceptance_number: number },
  checkpoints: readonly CheckpointForValidation[],
): { field: string; message: string }[] {
  const problems: { field: string; message: string }[] = [];
  if (checkpoints.length === 0) {
    problems.push({ field: 'checkpoints', message: 'A plan needs at least one checkpoint' });
  }
  if (rule.sampling_method === 'fixed' && !rule.sample_size) {
    problems.push({ field: 'sample_size', message: 'Fixed sampling needs a sample size' });
  }
  if (rule.sampling_method === 'percent' && !rule.sample_percent) {
    problems.push({ field: 'sample_percent', message: 'Percentage sampling needs a percentage' });
  }
  const size = rule.sampling_method === 'fixed' ? rule.sample_size : rule.max_sample;
  if (size !== null && size !== undefined && rule.acceptance_number >= size) {
    problems.push({
      field: 'acceptance_number',
      message: 'The acceptance number must be smaller than the sample size',
    });
  }
  const codes = new Set<string>();
  for (const c of checkpoints) {
    const at = `checkpoints.${c.code}`;
    if (codes.has(c.code))
      problems.push({ field: at, message: `Checkpoint ${c.code} is listed twice` });
    codes.add(c.code);
    if (c.evaluation === 'numeric') {
      const lsl = dec(c.lower_limit);
      const usl = dec(c.upper_limit);
      const target = dec(c.target_value);
      if (lsl === null && usl === null) {
        problems.push({ field: at, message: `${c.code}: a numeric checkpoint needs LSL or USL` });
      }
      if (lsl && usl && lsl.gt(usl)) problems.push({ field: at, message: `${c.code}: LSL > USL` });
      if (target && ((lsl && target.lt(lsl)) || (usl && target.gt(usl)))) {
        problems.push({ field: at, message: `${c.code}: the target is outside the limits` });
      }
      const lcl = dec(c.lower_conditional_limit);
      const ucl = dec(c.upper_conditional_limit);
      if (lcl && (!lsl || lcl.gt(lsl))) {
        problems.push({
          field: at,
          message: `${c.code}: the lower conditional limit must be below LSL`,
        });
      }
      if (ucl && (!usl || ucl.lt(usl))) {
        problems.push({
          field: at,
          message: `${c.code}: the upper conditional limit must be above USL`,
        });
      }
    }
    if (c.evaluation === 'boolean' && c.expected_boolean === null) {
      problems.push({
        field: at,
        message: `${c.code}: a boolean checkpoint needs an expected value`,
      });
    }
    if (c.evaluation === 'categorical' && !c.allowed_values.some((a) => a.outcome === 'pass')) {
      problems.push({ field: at, message: `${c.code}: at least one allowed value must pass` });
    }
  }
  return problems;
}
