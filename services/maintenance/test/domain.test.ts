/**
 * Pure domain rules of maintenance-service (plan §11.2): work order lifecycle, completion gaps,
 * breakdown milestones, preventive recurrence and compliance, downtime interval arithmetic,
 * reliability KPIs and labour costing.
 */
import { describe, expect, it } from 'vitest';
import {
  availability,
  clip,
  laborCost,
  pickRate,
  reliability,
  subtract,
  totalMs,
  union,
  type RateCandidate,
} from '../src/domain/reliability';
import {
  addMonths,
  compliance,
  evaluateSchedule,
  isOverdue,
  nextCalendarDue,
  nextSeriesDate,
  projectDueDates,
  scheduleProblem,
  type ScheduleState,
} from '../src/domain/recurrence';
import {
  breakdownActions,
  breakdownStatusAfter,
  completionGaps,
  holdMemory,
  measurementResult,
  milestoneViolation,
  workOrderActions,
  workOrderTarget,
  type WorkOrderFacts,
} from '../src/domain/rules';

const wo = (
  status: WorkOrderFacts['status'],
  extra: Partial<WorkOrderFacts> = {},
): WorkOrderFacts => ({
  status,
  status_before_hold: null,
  requires_approval: false,
  requires_inspection: false,
  ...extra,
});

describe('work order lifecycle', () => {
  it('submits straight to approved unless the type needs approval', () => {
    expect(workOrderTarget(wo('draft'), 'submit')).toBe('approved');
    expect(workOrderTarget(wo('draft', { requires_approval: true }), 'submit')).toBe('submitted');
    expect(workOrderTarget(wo('submitted'), 'reject')).toBe('draft');
  });

  it('routes completion through inspection when required, and a failed inspection back to work', () => {
    expect(workOrderTarget(wo('in_progress'), 'complete')).toBe('completed');
    const insp = wo('in_progress', { requires_inspection: true });
    expect(workOrderTarget(insp, 'complete')).toBe('awaiting_inspection');
    expect(workOrderTarget(wo('awaiting_inspection'), 'inspect', { passed: false })).toBe(
      'in_progress',
    );
    expect(workOrderTarget(wo('awaiting_inspection'), 'inspect', { passed: true })).toBe(
      'completed',
    );
  });

  it('refuses transitions from the wrong state with INVALID_STATE_TRANSITION', () => {
    expect(() => workOrderTarget(wo('draft'), 'complete')).toThrow(/Cannot complete/);
    expect(() => workOrderTarget(wo('closed'), 'cancel')).toThrow();
    expect(() => workOrderTarget(wo('completed'), 'start')).toThrow();
  });

  it('remembers the status before a hold and returns to it', () => {
    const scheduled = wo('scheduled');
    expect(holdMemory(scheduled, 'await_parts')).toBe('scheduled');
    expect(workOrderTarget(scheduled, 'await_parts')).toBe('awaiting_parts');
    const waiting = wo('awaiting_parts', { status_before_hold: 'scheduled' });
    // A second wait keeps the first remembered status.
    expect(holdMemory(waiting, 'parts_short')).toBe('scheduled');
    expect(workOrderTarget(waiting, 'parts_ready')).toBe('scheduled');
    expect(holdMemory(waiting, 'resume')).toBeNull();
    expect(workOrderTarget(wo('on_hold', { status_before_hold: 'in_progress' }), 'resume')).toBe(
      'in_progress',
    );
  });

  it('reopens closed work into progress and lists actions per state', () => {
    expect(workOrderTarget(wo('closed'), 'reopen')).toBe('in_progress');
    expect(workOrderActions(wo('completed'))).toEqual(['close']);
    expect(workOrderActions(wo('in_progress'))).toEqual(['hold', 'await_parts', 'complete']);
    expect(workOrderActions(wo('draft'))).toEqual(['submit', 'cancel']);
  });

  it('requires notes, mandatory tasks and failure codes for corrective completion', () => {
    expect(
      completionGaps({
        category: 'breakdown',
        completion_notes: ' ',
        problem_code_id: null,
        remedy_code_id: null,
        open_mandatory_tasks: 2,
      }).map((g) => g.field),
    ).toEqual(['completion_notes', 'tasks', 'problem_code_id', 'remedy_code_id']);
    expect(
      completionGaps({
        category: 'preventive',
        completion_notes: 'Done',
        problem_code_id: null,
        remedy_code_id: null,
        open_mandatory_tasks: 0,
      }),
    ).toEqual([]);
  });

  it('judges measurements against their limits', () => {
    expect(measurementResult('5.2', '5', '6')).toBe('pass');
    expect(measurementResult('4.9', '5', '6')).toBe('fail');
    expect(measurementResult('6.1', '5', null)).toBe('pass');
    expect(measurementResult(null, '5', '6')).toBeNull();
  });
});

describe('breakdown milestones', () => {
  const t0 = new Date('2026-12-01T08:00:00Z');
  const at = (min: number) => new Date(t0.getTime() + min * 60000);
  const base = {
    occurred_at: t0,
    detected_at: at(2),
    reported_at: at(5),
    production_interrupted_at: null,
    response_at: null,
    repair_started_at: null,
    restored_at: null,
    returned_to_operation_at: null,
  };

  it('accepts ordered milestones and rejects out-of-order ones', () => {
    expect(
      milestoneViolation({
        ...base,
        response_at: at(20),
        repair_started_at: at(30),
        restored_at: at(90),
      }),
    ).toBeNull();
    expect(milestoneViolation({ ...base, detected_at: at(-1) })?.field).toBe('detected_at');
    expect(milestoneViolation({ ...base, response_at: at(-10) })?.field).toBe('response_at');
    expect(
      milestoneViolation({ ...base, repair_started_at: at(60), restored_at: at(30) })?.field,
    ).toBe('restored_at');
    expect(milestoneViolation({ ...base, returned_to_operation_at: at(100) })?.field).toBe(
      'returned_to_operation_at',
    );
  });

  it('moves status only forward and offers actions by state', () => {
    expect(breakdownStatusAfter('reported', 'response')).toBe('in_progress');
    expect(breakdownStatusAfter('in_progress', 'restored')).toBe('restored');
    expect(breakdownStatusAfter('restored', 'response')).toBe('restored');
    expect(
      breakdownActions({ status: 'reported', verified_at: null, open_work_orders: 0 }),
    ).toEqual(['milestone', 'create_work_order', 'cancel']);
    expect(
      breakdownActions({ status: 'restored', verified_at: null, open_work_orders: 1 }),
    ).toContain('verify');
    expect(breakdownActions({ status: 'resolved', verified_at: t0, open_work_orders: 1 })).toEqual(
      [],
    );
    expect(breakdownActions({ status: 'resolved', verified_at: t0, open_work_orders: 0 })).toEqual([
      'close',
    ]);
  });
});

describe('preventive recurrence', () => {
  const schedule = (s: Partial<ScheduleState> = {}): ScheduleState => ({
    trigger_type: 'calendar',
    frequency: 'monthly',
    interval_count: 1,
    start_on: '2026-01-31',
    basis: 'fixed',
    meter_interval: null,
    meter_tolerance: null,
    meter_lead: null,
    tolerance_before_days: 3,
    tolerance_after_days: 5,
    lead_days: 7,
    last_completed_on: null,
    last_completed_meter: null,
    last_due_on: null,
    ...s,
  });

  it('keeps the anchor day across month ends', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-01-31', 2)).toBe('2026-03-31');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-11-15', 3)).toBe('2027-02-15');
  });

  it('follows the fixed series and never schedules before the last completion', () => {
    expect(nextCalendarDue(schedule())).toBe('2026-01-31');
    expect(nextCalendarDue(schedule({ last_due_on: '2026-01-31' }))).toBe('2026-02-28');
    expect(nextCalendarDue(schedule({ last_due_on: '2026-02-28' }))).toBe('2026-03-31');
    // Done very late (in May): no catch-up burst for March and April.
    expect(
      nextCalendarDue(schedule({ last_due_on: '2026-02-28', last_completed_on: '2026-05-10' })),
    ).toBe('2026-05-31');
    expect(nextSeriesDate('2026-01-05', 'weekly', 2, '2026-01-19', null)).toBe('2026-02-02');
  });

  it('floats from the last completion on a floating basis', () => {
    const s = schedule({
      basis: 'floating',
      frequency: 'days',
      interval_count: 10,
      start_on: '2026-03-01',
    });
    expect(nextCalendarDue(s)).toBe('2026-03-01');
    expect(nextCalendarDue({ ...s, last_completed_on: '2026-03-04' })).toBe('2026-03-14');
  });

  it('generates within the lead time and computes the tolerance window', () => {
    const s = schedule({ last_due_on: '2026-01-31' });
    expect(evaluateSchedule(s, '2026-02-20', null).generate).toBe(false);
    const d = evaluateSchedule(s, '2026-02-21', null);
    expect(d).toMatchObject({ generate: true, reason: 'calendar', due_on: '2026-02-28' });
    expect([d.window_start, d.window_end]).toEqual(['2026-02-25', '2026-03-05']);
  });

  it('triggers on lifetime meter values and on whichever comes first', () => {
    const meter = schedule({
      trigger_type: 'meter',
      meter_interval: '500',
      meter_lead: '50',
      last_completed_meter: '1000',
    });
    expect(evaluateSchedule(meter, '2026-02-01', '1449').generate).toBe(false);
    const hit = evaluateSchedule(meter, '2026-02-01', '1450');
    expect(hit.reason).toBe('meter');
    expect(hit.due_meter?.toString()).toBe('1500');
    expect([hit.window_start, hit.window_end]).toEqual(['2026-02-01', '2026-02-06']);
    const either = schedule({
      trigger_type: 'calendar_or_meter',
      meter_interval: '500',
      last_due_on: '2026-01-31',
    });
    expect(evaluateSchedule(either, '2026-02-02', '600').reason).toBe('meter');
  });

  it('rates compliance by window or meter tolerance and flags overdue occurrences', () => {
    const occ = {
      trigger_reason: 'calendar' as const,
      due_on: '2026-02-28',
      due_meter: null,
      window_start: '2026-02-25',
      window_end: '2026-03-05',
    };
    expect(compliance(occ, '2026-02-24', null, null)).toBe('early');
    expect(compliance(occ, '2026-03-01', null, null)).toBe('on_time');
    expect(compliance(occ, '2026-03-06', null, null)).toBe('late');
    const m = { ...occ, trigger_reason: 'meter' as const, due_on: null, due_meter: '1500' };
    expect(compliance(m, '2026-03-30', '1540', '50')).toBe('on_time');
    expect(compliance(m, '2026-03-30', '1551', '50')).toBe('late');
    expect(isOverdue(occ, '2026-03-05', null, null)).toBe(false);
    expect(isOverdue(occ, '2026-03-06', null, null)).toBe(true);
    expect(isOverdue(m, '2026-03-01', '1551', '50')).toBe(true);
  });

  it('projects calendar dates and validates definitions', () => {
    expect(projectDueDates(schedule(), '2026-01-01', '2026-04-30')).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
    expect(
      scheduleProblem({ trigger_type: 'calendar', frequency: 'monthly', interval_count: 1 })?.field,
    ).toBe('start_on');
    expect(scheduleProblem({ trigger_type: 'meter' })?.field).toBe('meter_id');
    expect(
      scheduleProblem({ trigger_type: 'meter', meter_id: 'x', meter_interval: '10' }),
    ).toBeNull();
  });
});

describe('downtime and reliability', () => {
  const H = 3_600_000;

  it('unions and subtracts intervals without double counting', () => {
    const u = union([
      { start: 0, end: 2 * H },
      { start: H, end: 3 * H },
      { start: 5 * H, end: 6 * H },
    ]);
    expect(u).toEqual([
      { start: 0, end: 3 * H },
      { start: 5 * H, end: 6 * H },
    ]);
    expect(totalMs(subtract(u, [{ start: 2 * H, end: 5.5 * H }]))).toBe(2.5 * H);
    expect(clip([{ start: -H, end: null }], 0, 10 * H, 4 * H)).toEqual([{ start: 0, end: 4 * H }]);
  });

  it('computes availability from unplanned downtime net of planned time', () => {
    const a = availability(
      [
        { start: 0, end: 2 * H, planned: false, phase: 'repair' },
        { start: H, end: 3 * H, planned: false, phase: 'waiting_parts' },
        { start: 2 * H, end: 4 * H, planned: true, phase: 'planned_maintenance' },
        { start: 9 * H, end: null, planned: false, phase: 'waiting_technician' },
      ],
      0,
      12 * H,
      10 * H,
    );
    // Unplanned union 0–3h and 9–10h (open, clipped at now) minus planned 2–4h → 3h.
    expect(a).toMatchObject({ period_minutes: 720, planned_minutes: 120, unplanned_minutes: 180 });
    expect(a.availability_percent).toBe('70.00'); // 1 − 180 ÷ (720 − 120)
    expect(a.by_phase).toMatchObject({ repair: 120, waiting_parts: 120, waiting_technician: 60 });
  });

  it('derives MTBF, MTTR variants and response, counting incomplete records', () => {
    const f = (occ: number, resp: number | null, rep: number | null, rest: number | null) => ({
      occurred_at: occ * H,
      reported_at: occ * H,
      response_at: resp === null ? null : resp * H,
      repair_started_at: rep === null ? null : rep * H,
      restored_at: rest === null ? null : rest * H,
    });
    const r = reliability([f(1, 1.5, 2, 3), f(10, 10.25, null, 12)], 0, 24 * H, 240);
    expect(r).toMatchObject({
      failures: 2,
      operating_minutes: 1200,
      mtbf_hours: '10.00',
      mttr_repair_minutes: '60.0',
      mttr_total_minutes: '120.0',
      mean_response_minutes: '22.5',
      incomplete_records: 1,
    });
    expect(reliability([], 0, 24 * H, 0).mtbf_hours).toBeNull();
  });

  it('picks the most specific valid labour rate and costs minutes exactly', () => {
    const rate = (r: Partial<RateCandidate>): RateCandidate => ({
      id: 'x',
      site_id: null,
      employee_id: null,
      hourly_rate: '30',
      valid_from: '2026-01-01',
      valid_to: null,
      status: 'active',
      ...r,
    });
    const rates = [
      rate({ id: 'org' }),
      rate({ id: 'site', site_id: 'S', hourly_rate: '35' }),
      rate({ id: 'emp-old', employee_id: 'E', hourly_rate: '40', valid_to: '2026-05-31' }),
      rate({ id: 'emp-new', employee_id: 'E', hourly_rate: '45', valid_from: '2026-06-01' }),
      rate({ id: 'inactive', employee_id: 'E', site_id: 'S', status: 'inactive' }),
    ];
    expect(pickRate(rates, 'E', 'S', '2026-03-01')?.id).toBe('emp-old');
    expect(pickRate(rates, 'E', 'S', '2026-07-01')?.id).toBe('emp-new');
    expect(pickRate(rates, 'F', 'S', '2026-07-01')?.id).toBe('site');
    expect(pickRate(rates, 'F', 'T', '2026-07-01')?.id).toBe('org');
    expect(pickRate(rates, 'F', 'T', '2025-07-01')).toBeNull();
    expect(laborCost(50, '45.5').toFixed()).toBe('37.916667');
  });
});
