/** Pure planning rules (plan §6, §11.2): time spans, calendars, the scheduling engine and validator, priorities, netting, state machines. */
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { InvalidStateTransition } from '@mom/kernel';
import { SchedulingStrategy, type PriorityWeights } from '@mom/contracts';
import { expandCalendar, weeklyMinutes, type CalendarDef } from '../src/domain/calendar';
import {
  lineRequirement,
  net,
  operationQuantityToMake,
  quantityToMake,
  type Demand,
  type Position,
} from '../src/domain/materials';
import { escalate, factors, levelFromOrderPriority, score } from '../src/domain/priority';
import { guard, PLAN_FROM, planActions, versionActions } from '../src/domain/rules';
import { ListScheduler, topoOrder } from '../src/domain/scheduler/list';
import type {
  ProblemJob,
  ProblemOperation,
  ProblemResource,
  SchedulingProblem,
} from '../src/domain/scheduler/types';
import { validate } from '../src/domain/scheduler/validate';
import { HOUR, MINUTE, merge, subtract, totalMinutes, zoned, type Span } from '../src/domain/time';

const T0 = Date.parse('2026-12-07T00:00:00Z'); // a Monday

describe('time spans', () => {
  it('merges, subtracts and totals', () => {
    const a: Span[] = [
      [0, 10 * MINUTE],
      [5 * MINUTE, 20 * MINUTE],
      [30 * MINUTE, 40 * MINUTE],
    ];
    expect(merge(a)).toEqual([
      [0, 20 * MINUTE],
      [30 * MINUTE, 40 * MINUTE],
    ]);
    expect(subtract(merge(a), [[10 * MINUTE, 35 * MINUTE]])).toEqual([
      [0, 10 * MINUTE],
      [35 * MINUTE, 40 * MINUTE],
    ]);
    expect(totalMinutes(merge(a))).toBe(30);
  });

  it('converts plant-local times across a DST change', () => {
    // Europe/Berlin switches to summer time on 2026-03-29 at 02:00 local.
    expect(new Date(zoned('2026-03-28', '06:00', 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-28T05:00:00.000Z',
    );
    expect(new Date(zoned('2026-03-30', '06:00', 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-30T04:00:00.000Z',
    );
  });
});

describe('calendars', () => {
  const weekdays: CalendarDef = {
    time_zone: 'UTC',
    shifts: [1, 2, 3, 4, 5].map((d) => ({
      day_of_week: d,
      start_time: '06:00',
      end_time: '14:00',
      break_minutes: 30,
    })),
    exceptions: [],
  };

  it('expands weekly shifts minus breaks', () => {
    const week = expandCalendar(weekdays, T0, T0 + 7 * 24 * HOUR);
    expect(totalMinutes(week)).toBe(5 * 450);
    expect(weeklyMinutes(weekdays.shifts)).toBe(5 * 450);
  });

  it('applies closed days, custom hours and extra shifts', () => {
    const cal: CalendarDef = {
      ...weekdays,
      exceptions: [
        {
          exception_date: '2026-12-07',
          exception_type: 'closed',
          start_time: null,
          end_time: null,
          break_minutes: 0,
        },
        {
          exception_date: '2026-12-08',
          exception_type: 'custom_hours',
          start_time: '08:00',
          end_time: '10:00',
          break_minutes: 0,
        },
        {
          exception_date: '2026-12-12',
          exception_type: 'extra_shift',
          start_time: '06:00',
          end_time: '10:00',
          break_minutes: 0,
        },
      ],
    };
    const week = expandCalendar(cal, T0, T0 + 7 * 24 * HOUR);
    expect(totalMinutes(week)).toBe(3 * 450 + 120 + 240);
  });

  it('keeps night shifts that cross midnight', () => {
    const night: CalendarDef = {
      time_zone: 'UTC',
      shifts: [{ day_of_week: 1, start_time: '22:00', end_time: '06:00', break_minutes: 0 }],
      exceptions: [],
    };
    const spans = expandCalendar(night, T0, T0 + 2 * 24 * HOUR);
    expect(spans).toEqual([[T0 + 22 * HOUR, T0 + 30 * HOUR]]);
  });
});

// -- engine ------------------------------------------------------------------------------------
const strategy = (over: Partial<SchedulingStrategy> = {}) => SchedulingStrategy.parse(over);

function resource(id: string, over: Partial<ProblemResource> = {}): ProblemResource {
  return {
    key: `machine:${id}:1`,
    resource_type: 'machine',
    resource_id: id,
    slot_no: 1,
    code: id.toUpperCase(),
    name: id,
    work_center_id: 'wc',
    efficiency: 1,
    schedulable: true,
    working: [[T0, T0 + 10 * 24 * HOUR]],
    blocks: [],
    busy: [],
    ...over,
  };
}

function op(
  key: string,
  minutes: number,
  candidates: string[],
  predecessors: string[] = [],
): ProblemOperation {
  return {
    key,
    code: key,
    name: key,
    sequence: Number(key.replace(/\D/g, '')) || 10,
    work_center_id: 'wc',
    setup_minutes: 0,
    run_minutes_per_unit: minutes,
    quantity: 1,
    predecessors,
    candidates: candidates.map((r) => ({
      resource: r,
      rate_factor: 1,
      setup_minutes: null,
      preferred: false,
    })),
    rejected: [],
    labor: [],
    pinned: null,
    in_progress: false,
  };
}

function job(id: string, ops: ProblemOperation[], over: Partial<ProblemJob> = {}): ProblemJob {
  return {
    order_id: id,
    order_number: id.toUpperCase(),
    item_id: `item-${id}`,
    quantity: 1,
    release_at: null,
    due_at: null,
    priority_level: 'normal',
    priority_rank: 3,
    priority_score: 50,
    created_at: T0,
    material: { ready_at: null, short: false, status: 'ready' },
    operations: ops,
    build_error: null,
    ...over,
  };
}

function problem(
  jobs: ProblemJob[],
  resources: ProblemResource[],
  over: Partial<SchedulingProblem> = {},
): SchedulingProblem {
  return {
    horizon_start: T0,
    horizon_end: T0 + 10 * 24 * HOUR,
    now: T0,
    strategy: strategy(),
    resources,
    jobs,
    employees: [],
    changeovers: [],
    warnings: [],
    ...over,
  };
}

const M1 = 'machine:m1:1';
const M2 = 'machine:m2:1';

describe('list scheduler', () => {
  const engine = new ListScheduler();

  it('orders operations topologically and detects cycles', () => {
    expect(topoOrder([op('o20', 1, [M1], ['o10']), op('o10', 1, [M1])])!.map((o) => o.key)).toEqual(
      ['o10', 'o20'],
    );
    expect(topoOrder([op('o10', 1, [M1], ['o20']), op('o20', 1, [M1], ['o10'])])).toBeNull();
  });

  it('respects precedence and finite capacity, with no hard conflicts', () => {
    const p = problem(
      [
        job('a', [op('o10', 60, [M1]), op('o20', 30, [M2], ['o10'])]),
        job('b', [op('o10', 45, [M1]), op('o20', 30, [M2], ['o10'])]),
      ],
      [resource('m1'), resource('m2')],
    );
    const r = engine.solve(p);
    expect(r.unscheduled).toEqual([]);
    expect(r.assignments).toHaveLength(4);
    const at = (o: string, k: string) =>
      r.assignments.find((x) => x.order_id === o && x.op_key === k)!;
    for (const o of ['a', 'b']) expect(at(o, 'o20').start).toBeGreaterThanOrEqual(at(o, 'o10').end);
    const m1 = r.assignments.filter((x) => x.resource === M1).sort((x, y) => x.start - y.start);
    expect(m1[1]!.start).toBeGreaterThanOrEqual(m1[0]!.end);
    expect(validate(p, r.assignments, r.unscheduled).filter((c) => c.severity === 'hard')).toEqual(
      [],
    );
  });

  it('dispatches by priority', () => {
    const p = problem(
      [
        job('low', [op('o10', 60, [M1])], {
          priority_level: 'low',
          priority_rank: 4,
          priority_score: 10,
        }),
        job('urgent', [op('o10', 60, [M1])], {
          priority_level: 'critical',
          priority_rank: 1,
          priority_score: 99,
        }),
      ],
      [resource('m1')],
    );
    const r = engine.solve(p);
    const start = (o: string) => r.assignments.find((x) => x.order_id === o)!.start;
    expect(start('urgent')).toBeLessThan(start('low'));
  });

  it('works around maintenance blocks and non-working time', () => {
    const p = problem(
      [job('a', [op('o10', 120, [M1])])],
      [
        resource('m1', {
          working: [
            [T0 + 6 * HOUR, T0 + 14 * HOUR],
            [T0 + 30 * HOUR, T0 + 38 * HOUR],
          ],
          blocks: [{ start: T0 + 6 * HOUR, end: T0 + 13 * HOUR, label: 'PM' }],
        }),
      ],
    );
    const r = engine.solve(p);
    const a = r.assignments[0]!;
    // one working hour left on day 1 after the block: the operation spans into day 2
    expect(a.start).toBeGreaterThanOrEqual(T0 + 13 * HOUR);
    expect(a.end).toBe(T0 + 31 * HOUR);
    expect(validate(p, r.assignments).filter((c) => c.severity === 'hard')).toEqual([]);
  });

  it('reports operations without a capable resource as unscheduled', () => {
    const r = engine.solve(problem([job('a', [op('o10', 30, [])])], [resource('m1')]));
    expect(r.assignments).toEqual([]);
    expect(r.unscheduled).toHaveLength(1);
  });

  it('keeps pinned operations where they are', () => {
    const pinned = {
      ...op('o10', 60, [M1]),
      pinned: { resource: M1, start: T0 + 5 * HOUR, end: T0 + 6 * HOUR, reason: 'frozen' },
    };
    const p = problem([job('a', [pinned]), job('b', [op('o10', 60, [M1])])], [resource('m1')]);
    const r = engine.solve(p);
    const a = r.assignments.find((x) => x.order_id === 'a')!;
    expect([a.start, a.end]).toEqual([T0 + 5 * HOUR, T0 + 6 * HOUR]);
    expect(a.pinned).toBe(true);
    expect(validate(p, r.assignments).filter((c) => c.severity === 'hard')).toEqual([]);
  });

  it('schedules backward from the due date', () => {
    const due = T0 + 48 * HOUR;
    const p = problem(
      [job('a', [op('o10', 60, [M1]), op('o20', 60, [M1], ['o10'])], { due_at: due })],
      [resource('m1')],
      { strategy: strategy({ direction: 'backward' }) },
    );
    const r = engine.solve(p);
    const last = r.assignments.find((x) => x.op_key === 'o20')!;
    expect(last.end).toBeLessThanOrEqual(due);
    expect(last.end).toBeGreaterThan(due - 2 * HOUR);
  });

  it('the validator flags overlaps on a resource', () => {
    const p = problem(
      [job('a', [op('o10', 60, [M1])]), job('b', [op('o10', 60, [M1])])],
      [resource('m1')],
    );
    const r = engine.solve(p);
    const moved = r.assignments.map((x) => ({ ...x, start: T0, end: T0 + HOUR }));
    expect(validate(p, moved).some((c) => c.severity === 'hard')).toBe(true);
  });
});

// -- priority ----------------------------------------------------------------------------------
describe('priority', () => {
  const weights: PriorityWeights = {
    level: 40,
    due_date: 20,
    critical_ratio: 15,
    progress: 5,
    age: 5,
    material: 10,
    customer: 5,
  } as PriorityWeights;
  const base = {
    level: 'normal' as const,
    now: T0,
    due_at: T0 + 2 * 24 * HOUR,
    remaining_minutes: 600,
    progress: 0,
    created_at: T0 - 24 * HOUR,
    material_readiness: 1,
    customer_importance: 3,
    horizon_days: 14,
  };

  it('scores urgent, overdue and important orders higher', () => {
    const normal = score(base, weights).score;
    expect(score({ ...base, level: 'critical' }, weights).score).toBeGreaterThan(normal);
    expect(score({ ...base, due_at: T0 - HOUR }, weights).score).toBeGreaterThan(normal);
    expect(score({ ...base, customer_importance: 5 }, weights).score).toBeGreaterThan(normal);
    expect(factors({ ...base, due_at: T0 - HOUR }).due_date).toBe(100);
  });

  it('maps order priorities and escalates one level', () => {
    expect(levelFromOrderPriority(1)).toBe('critical');
    expect(levelFromOrderPriority(3)).toBe('normal');
    expect(levelFromOrderPriority(5)).toBe('low');
    expect(escalate('low')).toBe('normal');
    expect(escalate('critical')).toBe('critical');
  });
});

// -- materials ---------------------------------------------------------------------------------
describe('material netting', () => {
  const D = (n: number | string) => new Decimal(n);
  const item = { id: 'steel', code: 'STEEL', name: 'Steel', uom: 'KG' };
  const items = new Map([['steel', item]]);
  const demand = (
    order: string,
    qty: number,
    need: string,
    over: Partial<Demand> = {},
  ): Demand => ({
    order_id: order,
    order_number: order.toUpperCase(),
    order_item: null,
    item_id: 'steel',
    quantity: D(qty),
    need_date: need,
    reserved: false,
    reported_shortage: null,
    ...over,
  });
  const stock = (available: number): Map<string, Position> =>
    new Map([
      ['steel', { on_hand: D(available), reserved: D(0), available: D(available), as_of: null }],
    ]);

  it('covers demand from stock, then incoming supply in date order', () => {
    const r = net(
      '2026-12-07',
      [demand('a', 60, '2026-12-08'), demand('b', 60, '2026-12-10')],
      stock(80),
      [
        {
          purchase_order_id: 'po',
          po_number: 'PO-1',
          item_id: 'steel',
          quantity: D(50),
          expected_date: '2026-12-09',
        },
      ],
      items,
    );
    const line = r.materials[0]!;
    expect(line.required_quantity).toBe('120');
    expect(line.shortage_quantity).toBe('0');
    expect(line.status).toBe('covered_by_incoming');
    const ready = new Map(r.readiness.map((o) => [o.production_order_id, o]));
    expect(ready.get('a')!.status).toBe('ready');
    expect(ready.get('b')!.ready_date).toBe('2026-12-09');
  });

  it('reports the shortage when stock and supply are not enough', () => {
    const r = net('2026-12-07', [demand('a', 100, '2026-12-08')], stock(30), [], items);
    expect(r.materials[0]!.shortage_quantity).toBe('70');
    expect(r.materials[0]!.status).toBe('partial');
    expect(r.readiness[0]!.status).toBe('short');
    const none = net('2026-12-07', [demand('a', 100, '2026-12-08')], stock(0), [], items);
    expect(none.materials[0]!.status).toBe('short');
  });

  it('treats released orders as reserved unless inventory reported a shortage', () => {
    const r = net(
      '2026-12-07',
      [demand('a', 100, '2026-12-08', { reserved: true })],
      stock(0),
      [],
      items,
    );
    expect(r.materials[0]!.shortage_quantity).toBe('0');
    const s = net(
      '2026-12-07',
      [demand('a', 100, '2026-12-08', { reserved: true, reported_shortage: D(40) })],
      stock(0),
      [],
      items,
    );
    expect(s.materials[0]!.shortage_quantity).toBe('40');
  });

  it('scales BOM lines with scrap', () => {
    // 2 kg per 1 base unit, 10 % scrap, 50 units → 110 kg
    expect(lineRequirement('2', '1', '10', D(50)).toFixed()).toBe('110');
  });
});

// -- state machines ----------------------------------------------------------------------------
describe('quantities to make', () => {
  it('subtracts finished goods from the order, but not again from a plan quantity', () => {
    expect(quantityToMake('40', '25').toFixed()).toBe('15');
    // planned when 25 were done: the plan says 15
    expect(quantityToMake('40', '25', '15').toFixed()).toBe('15');
    // 5 more finished since: 10 left
    expect(quantityToMake('40', '30', '15').toFixed()).toBe('10');
    // a partial plan of an untouched order
    expect(quantityToMake('40', '0', '15').toFixed()).toBe('15');
    // over-planned with a reason: the plan raises the target
    expect(quantityToMake('40', '0', '45').toFixed()).toBe('45');
    expect(quantityToMake('40', '50').toFixed()).toBe('0');
  });

  it('counts what already passed through an operation', () => {
    expect(operationQuantityToMake('40', '25', '0').toFixed()).toBe('15');
    expect(operationQuantityToMake('40', '0', '40').toFixed()).toBe('0');
    expect(operationQuantityToMake('40', '10', '30').toFixed()).toBe('10');
    expect(operationQuantityToMake('40', '25', '0', '15').toFixed()).toBe('15');
  });
});

describe('state rules', () => {
  it('allows only listed transitions', () => {
    expect(planActions('draft', false)).toContain('submit');
    expect(planActions('draft', false)).not.toContain('release');
    expect(() => guard('production_plan', 'release', 'draft', PLAN_FROM.release)).toThrow(
      InvalidStateTransition,
    );
    expect(versionActions('published')).not.toContain('publish');
    expect(versionActions('approved')).toContain('publish');
  });
});
