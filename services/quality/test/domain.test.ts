/**
 * Pure quality rules (plan §11.2 unit): rounding and exact comparison, evaluation per checkpoint
 * kind, conditional limits, aggregation, sample and inspection results with acceptance numbers and
 * the critical override, sample sizes, plan validation and the state machines.
 */
import { describe, expect, it } from 'vitest';
import { QUALITY_EVENTS } from '@mom/contracts';
import {
  evaluate,
  inspectionOutcome,
  planProblems,
  round,
  sampleSize,
  worst,
  type Criteria,
  type ResultFact,
} from '../src/domain/evaluation';
import {
  BATCH_DECISIONS,
  capaActions,
  checkDecision,
  DISPOSITION_DECISION,
  guard,
  INSPECTION_FROM,
  ncrActions,
  ncrAfterDisposition,
  PLAN_VERSION_FROM,
  QualityRecord,
} from '../src/domain/rules';

const numeric = (over: Partial<Criteria> = {}): Criteria => ({
  evaluation: 'numeric',
  target_value: '10',
  lower_limit: '9.95',
  upper_limit: '10.05',
  lower_conditional_limit: null,
  upper_conditional_limit: null,
  decimals: 2,
  rounding_mode: 'half_up',
  aggregate: 'each',
  min_readings: 1,
  expected_boolean: null,
  allowed_values: [],
  ...over,
});

describe('rounding', () => {
  it('rounds exactly in every mode', () => {
    expect(round('10.045', 2, 'half_up')).toBe('10.05');
    expect(round('10.045', 2, 'half_even')).toBe('10.04');
    expect(round('10.055', 2, 'half_even')).toBe('10.06');
    expect(round('10.049', 2, 'truncate')).toBe('10.04');
    expect(round('-1.005', 2, 'half_up')).toBe('-1.01');
    // No binary floating point: 0.1 + 0.2 style values stay exact.
    expect(round('0.30000000000000004', 2, 'half_up')).toBe('0.3');
  });
});

describe('numeric evaluation', () => {
  it('compares the rounded value inclusively with the limits', () => {
    expect(evaluate(numeric(), { readings: ['10.05'] }).outcome).toBe('pass');
    expect(evaluate(numeric(), { readings: ['9.95'] }).outcome).toBe('pass');
    // 10.054 rounds to 10.05 → pass; 10.055 rounds to 10.06 → fail.
    expect(evaluate(numeric(), { readings: ['10.054'] }).outcome).toBe('pass');
    expect(evaluate(numeric(), { readings: ['10.055'] }).outcome).toBe('fail');
    const e = evaluate(numeric(), { readings: ['10.031'] });
    expect(e).toMatchObject({ value: '10.031', evaluated_value: '10.03', deviation: '0.03' });
  });

  it('treats one-sided limits and conditional bands', () => {
    const min = numeric({ lower_limit: '5', upper_limit: null, target_value: null });
    expect(evaluate(min, { readings: ['1000'] }).outcome).toBe('pass');
    expect(evaluate(min, { readings: ['4.99'] }).outcome).toBe('fail');
    const band = numeric({ lower_conditional_limit: '9.9', upper_conditional_limit: '10.1' });
    expect(evaluate(band, { readings: ['10.08'] }).outcome).toBe('conditional');
    expect(evaluate(band, { readings: ['9.9'] }).outcome).toBe('conditional');
    expect(evaluate(band, { readings: ['10.11'] }).outcome).toBe('fail');
  });

  it('aggregates readings by each or by average', () => {
    const each = numeric({ min_readings: 3 });
    expect(evaluate(each, { readings: ['10', '10.01'] }).outcome).toBeNull();
    expect(evaluate(each, { readings: ['10', '10.01'] }).problem).toMatch(/3 readings/);
    expect(evaluate(each, { readings: ['10', '10.1', '9.9'] }).outcome).toBe('fail');
    const avg = numeric({ min_readings: 3, aggregate: 'average' });
    const e = evaluate(avg, { readings: ['10', '10.1', '9.9'] });
    expect(e).toMatchObject({ outcome: 'pass', value: '10', evaluated_value: '10' });
  });

  it('never passes a missing measurement', () => {
    expect(evaluate(numeric(), { readings: [] })).toMatchObject({ outcome: null });
    expect(evaluate(numeric(), {})).toMatchObject({
      outcome: null,
      problem: 'No reading recorded',
    });
  });
});

describe('other evaluation kinds', () => {
  it('evaluates boolean, categorical and judgement checkpoints', () => {
    const bool = numeric({ evaluation: 'boolean', expected_boolean: true });
    expect(evaluate(bool, { boolean_value: true }).outcome).toBe('pass');
    expect(evaluate(bool, { boolean_value: false }).outcome).toBe('fail');
    expect(evaluate(bool, {}).outcome).toBeNull();
    const cat = numeric({
      evaluation: 'categorical',
      allowed_values: [
        { value: 'OK', outcome: 'pass' },
        { value: 'MINOR', outcome: 'conditional' },
        { value: 'NOK', outcome: 'fail' },
      ],
    });
    expect(evaluate(cat, { selected_value: 'MINOR' }).outcome).toBe('conditional');
    expect(evaluate(cat, { selected_value: 'OTHER' }).problem).toMatch(/not an allowed value/);
    const visual = numeric({ evaluation: 'visual' });
    expect(evaluate(visual, { outcome: 'fail' }).outcome).toBe('fail');
    expect(evaluate(visual, {}).outcome).toBeNull();
    expect(worst(['pass', 'conditional', 'pass'])).toBe('conditional');
    expect(worst([])).toBe('pass');
  });
});

describe('inspection outcome', () => {
  const fact = (
    sample: number | null,
    outcome: ResultFact['outcome'],
    over: Partial<ResultFact> = {},
  ): ResultFact => ({
    checkpoint_id: over.checkpoint_id ?? 'c1',
    sample_no: sample,
    mandatory: true,
    critical: false,
    outcome,
    ...over,
  });

  it('is pending while a mandatory result is missing', () => {
    const o = inspectionOutcome([fact(1, 'pass'), fact(2, null)], 2, 0);
    expect(o.result).toBe('pending');
    expect(o.missing).toEqual([{ checkpoint_id: 'c1', sample_no: 2 }]);
  });

  it('accepts failures within the acceptance number and fails above it', () => {
    const facts = [fact(1, 'pass'), fact(2, 'fail'), fact(3, 'pass')];
    expect(inspectionOutcome(facts, 3, 1)).toMatchObject({
      result: 'passed',
      defective_samples: 1,
    });
    expect(inspectionOutcome(facts, 3, 0)).toMatchObject({
      result: 'failed',
      defective_samples: 1,
    });
  });

  it('fails on any critical failure regardless of the acceptance number', () => {
    const facts = [fact(1, 'pass'), fact(2, 'fail', { critical: true })];
    expect(inspectionOutcome(facts, 2, 1).result).toBe('failed');
  });

  it('is conditional when a result is conditional, and ignores not-applicable', () => {
    expect(inspectionOutcome([fact(1, 'conditional')], 1, 0).result).toBe('conditional');
    const na = [fact(1, 'pass'), fact(1, 'not_applicable', { checkpoint_id: 'c2' })];
    expect(inspectionOutcome(na, 1, 0).result).toBe('passed');
  });

  it('counts a failed once-per-inspection checkpoint as one defective', () => {
    const facts = [fact(1, 'pass'), fact(null, 'fail', { checkpoint_id: 'doc' })];
    expect(inspectionOutcome(facts, 1, 0)).toMatchObject({
      result: 'failed',
      defective_samples: 1,
    });
  });
});

describe('sample size', () => {
  const rule = (over: object) => ({
    sampling_method: 'fixed' as const,
    sample_size: null,
    sample_percent: null,
    min_sample: null,
    max_sample: null,
    ...over,
  });
  it('applies the method and clamps', () => {
    expect(sampleSize(rule({ sampling_method: 'full' }), '12')).toBe(12);
    expect(sampleSize(rule({ sample_size: 5 }), '100')).toBe(5);
    expect(sampleSize(rule({ sample_size: 5 }), '3')).toBe(3);
    expect(sampleSize(rule({ sampling_method: 'percent', sample_percent: '10' }), '95')).toBe(10);
    expect(sampleSize(rule({ sampling_method: 'sqrt' }), '100')).toBe(11);
    expect(sampleSize(rule({ sampling_method: 'sqrt', max_sample: 8 }), '100')).toBe(8);
    expect(
      sampleSize(rule({ sampling_method: 'percent', sample_percent: '1', min_sample: 4 }), '50'),
    ).toBe(4);
    expect(sampleSize(rule({ sampling_method: 'full' }), '100000')).toBe(500);
    expect(sampleSize(rule({ sampling_method: 'sqrt', min_sample: 2 }), null)).toBe(2);
    expect(sampleSize(rule({ sample_size: 5 }), '2.4')).toBe(3);
  });
});

describe('plan validation', () => {
  const base = {
    sampling_method: 'fixed' as const,
    sample_size: 5,
    sample_percent: null,
    min_sample: null,
    max_sample: null,
    acceptance_number: 0,
  };
  it('accepts a valid plan and lists every problem of an invalid one', () => {
    expect(planProblems(base, [{ ...numeric(), code: 'OD' }])).toEqual([]);
    const problems = planProblems({ ...base, acceptance_number: 5 }, [
      { ...numeric({ lower_limit: '11', upper_limit: '10' }), code: 'OD' },
      { ...numeric({ lower_limit: null, upper_limit: null }), code: 'LEN' },
      { ...numeric({ lower_conditional_limit: '9.99' }), code: 'ID' },
    ]);
    const text = problems.map((p) => p.message).join(' | ');
    expect(text).toMatch(/acceptance number/);
    expect(text).toMatch(/OD: LSL > USL/);
    expect(text).toMatch(/LEN: a numeric checkpoint needs LSL or USL/);
    expect(text).toMatch(/ID: the lower conditional limit/);
    expect(planProblems(base, []).map((p) => p.field)).toContain('checkpoints');
  });
});

describe('state machines', () => {
  it('guards plan versions and inspections', () => {
    expect(() => guard('plan version', 'approve', 'draft', PLAN_VERSION_FROM.approve)).toThrow(
      /Cannot approve a plan version in state draft/,
    );
    expect(() =>
      guard('inspection', 'submit', 'in_progress', INSPECTION_FROM.submit),
    ).not.toThrow();
    expect(() => guard('inspection', 'record', 'completed', INSPECTION_FROM.record)).toThrow();
    expect(INSPECTION_FROM.reinspect).toEqual(['completed']);
  });

  it('offers NCR and CAPA actions per status', () => {
    expect(ncrActions('reported')).toEqual(['review', 'reject']);
    expect(ncrActions('closed')).toContain('reopen');
    expect(ncrAfterDisposition(true)).toBe('corrective_action_required');
    expect(ncrAfterDisposition(false)).toBe('pending_verification');
    expect(capaActions('pending_verification')).toEqual(['verify']);
    expect(capaActions('closed')).toEqual(['reopen']);
  });

  it('refuses batch decisions from the wrong status or without change', () => {
    expect(checkDecision('awaiting_inspection', 'hold').to).toBe('on_hold');
    expect(() => checkDecision('released', 'release')).toThrow(/already released/);
    expect(() => checkDecision('released', 'accept')).toThrow(/Cannot accept a batch/);
    expect(() => checkDecision('released', 'rework')).toThrow();
    // Automation never releases: an accepted batch waits for a release decision with approval.
    expect(BATCH_DECISIONS.accept.inventory).toBeNull();
    expect(BATCH_DECISIONS.release).toMatchObject({
      inventory: 'available',
      approval: 'batch_release',
    });
    expect(DISPOSITION_DECISION.scrap).toBe('reject');
    expect(DISPOSITION_DECISION.regrade).toBeNull();
  });

  it('records events under the entity prefix', () => {
    const r = QualityRecord.of('Inspection', 'inspection', {
      id: '0190f5a0-0000-7000-8000-000000000001',
      tenant_id: '0190f5a0-0000-7000-8000-000000000002',
      version: 1,
    }).event(QUALITY_EVENTS.INSPECTION_PASSED, new Date(), { ok: true }, null);
    expect(r.pullEvents().map((e) => e.type)).toEqual([QUALITY_EVENTS.INSPECTION_PASSED]);
    expect(() =>
      QualityRecord.of('Inspection', 'inspection', {
        id: '0190f5a0-0000-7000-8000-000000000001',
        tenant_id: '0190f5a0-0000-7000-8000-000000000002',
      }).event(QUALITY_EVENTS.NCR_CREATED, new Date(), {}, null),
    ).toThrow();
  });
});
