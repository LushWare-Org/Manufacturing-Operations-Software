/** Pure cost & performance rules (plan §4, §11.2): time ledger, OEE, costing, allocation, currency, calendars, schedules, anomalies, lifecycles. */
import { describe, expect, it } from 'vitest';
import { InvalidStateTransition } from '@mom/kernel';
import { allocate } from '../src/domain/allocation';
import { assess, median, severityOf } from '../src/domain/anomaly';
import { checkShifts, shiftWindows } from '../src/domain/calendar';
import { classificationOf, classify, DEFAULT_CLASSIFICATION } from '../src/domain/classification';
import {
  attributeTime,
  energyWithin,
  laborCost,
  machineCost,
  materialVariances,
  reworkEstimate,
  scrapLoss,
} from '../src/domain/costing';
import { KPI_DEFINITIONS } from '../src/domain/kpis';
import { convert, D, sumStrict } from '../src/domain/money';
import { computeOee, oeeLosses } from '../src/domain/oee';
import { reliability } from '../src/domain/reliability';
import { scheduleBasis } from '../src/domain/schedule';
import { adjustmentActions, guard, RATE_FROM, rateActions } from '../src/domain/rules';
import { accountFromManual, accountFromStatus, intervalsFrom } from '../src/domain/time-ledger';
import { buckets, merge, subtract } from '../src/domain/time';

const H = 3_600_000;
const C = classificationOf([]);

describe('time spans', () => {
  it('merges and subtracts', () => {
    expect(
      merge([
        [5, 8],
        [0, 3],
        [2, 4],
      ]),
    ).toEqual([
      [0, 4],
      [5, 8],
    ]);
    expect(
      subtract(
        [[0, 10]],
        [
          [2, 3],
          [5, 7],
        ],
      ),
    ).toEqual([
      [0, 2],
      [3, 5],
      [7, 10],
    ]);
  });

  it('buckets weeks from Monday and months from the first', () => {
    const weeks = buckets('2026-12-02', '2026-12-15', 'week', 'UTC');
    expect(weeks.map((b) => b.label)).toEqual(['W 2026-11-30', 'W 2026-12-07', 'W 2026-12-14']);
    expect(weeks[0]!.start).toBe(Date.parse('2026-12-02T00:00:00Z'));
    expect(buckets('2026-11-20', '2026-12-05', 'month', 'UTC').map((b) => b.label)).toEqual([
      '2026-11',
      '2026-12',
    ]);
  });
});

describe('machine time ledger', () => {
  const points = [
    { at: -1 * H, status: 'running' },
    { at: 2 * H, status: 'unplanned_downtime' },
    { at: 3 * H, status: 'running' },
    { at: 5 * H, status: 'planned_downtime' },
    { at: 6 * H, status: 'running' },
  ];

  it('builds gap-free intervals starting with the status in force', () => {
    const list = intervalsFrom(points, 0, 8 * H);
    expect(list[0]).toEqual({ start: 0, end: 2 * H, status: 'running' });
    expect(list).toHaveLength(5);
    expect(intervalsFrom([], 0, H)).toEqual([{ start: 0, end: H, status: 'unknown' }]);
  });

  it('accounts operating, availability loss and excluded time without double counting', () => {
    const a = accountFromStatus(0, 8 * H, intervalsFrom(points, 0, 8 * H), null, C);
    expect(a.scheduled).toBe(8 * H);
    expect(a.operating).toBe(6 * H);
    expect(a.availabilityLoss).toBe(1 * H);
    expect(a.excluded).toBe(1 * H);
    expect(a.plannedProduction).toBe(7 * H);
    expect(a.losses.get('equipment_breakdown')).toBe(1 * H);
    expect(a.operating + a.availabilityLoss + a.excluded).toBe(a.scheduled);
  });

  it('counts running outside the calendar separately and unknown scheduled time as a loss', () => {
    const a = accountFromStatus(
      0,
      8 * H,
      [{ start: 0, end: 8 * H, status: 'running' }],
      [[2 * H, 6 * H]],
      C,
    );
    expect(a.scheduled).toBe(4 * H);
    expect(a.operating).toBe(4 * H);
    expect(a.operatingOutsideSchedule).toBe(4 * H);
    const u = accountFromStatus(0, 4 * H, [{ start: 0, end: 4 * H, status: 'mystery' }], null, C);
    expect(u.byClass.unknown).toBe(4 * H);
    expect(u.availabilityLoss).toBe(4 * H);
  });

  it('falls back to the calendar minus the union of manual stops', () => {
    const a = accountFromManual(
      0,
      8 * H,
      [
        { start: 1 * H, end: 2 * H, category: 'planned_shutdown', planned: true },
        { start: 3 * H, end: 5 * H, category: 'equipment_breakdown', planned: false },
        { start: 4 * H, end: 6 * H, category: 'material_shortage', planned: false },
      ],
      [[0, 8 * H]],
    )!;
    expect(a.operating).toBe(4 * H);
    expect(a.availabilityLoss).toBe(3 * H);
    expect(a.plannedProduction).toBe(7 * H);
    const lossSum = [...a.losses.values()].reduce((x, y) => x + y, 0);
    expect(lossSum).toBeCloseTo(3 * H);
    expect(accountFromManual(0, H, [], null)).toBeNull();
  });
});

describe('OEE', () => {
  const base = {
    plannedProductionMs: 7 * H,
    operatingMs: 6 * H,
    scheduledMs: 8 * H,
    calendarMs: 8 * H,
    totalCount: D(100),
    goodCount: D(95),
    idealMs: D(100 * 3 * 60_000),
  };

  it('multiplies availability, performance and quality', () => {
    const r = computeOee(base);
    expect(Number(r.availability)).toBeCloseTo(6 / 7, 5);
    expect(Number(r.performance)).toBeCloseTo(5 / 6, 5);
    expect(r.quality!.toFixed()).toBe('0.95');
    expect(Number(r.oee)).toBeCloseTo((6 / 7) * (5 / 6) * 0.95, 4);
    expect(r.utilization!.toFixed()).toBe('0.75');
    expect(r.suspect).toBe(false);
  });

  it('never invents a value: missing ideal time gives no performance or OEE', () => {
    const r = computeOee({ ...base, idealMs: null });
    expect(r.performance).toBeNull();
    expect(r.oee).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toContain('MISSING_IDEAL_CYCLE_TIME');
  });

  it('flags performance over 100 % as suspect instead of capping it', () => {
    const r = computeOee({ ...base, idealMs: D(7 * H) });
    expect(r.suspect).toBe(true);
    expect(Number(r.performance)).toBeGreaterThan(1);
  });

  it('rejects inconsistent counts and handles no planned time', () => {
    expect(computeOee({ ...base, goodCount: D(120) }).diagnostics[0]!.code).toBe('INVALID_COUNTS');
    const none = computeOee({ ...base, plannedProductionMs: 0 });
    expect(none.availability).toBeNull();
    expect(none.diagnostics[0]!.code).toBe('OUTPUT_WITHOUT_PLANNED_TIME');
  });

  it('splits losses by factor', () => {
    const l = oeeLosses(base);
    expect(l.availability).toBe(H);
    expect(l.performance).toBe(H);
    expect(l.quality).toBeCloseTo(0.25 * H);
  });
});

describe('costing', () => {
  it('computes labor with burden, shift allowance and overtime premium', () => {
    const c = laborCost(
      D(8),
      {
        regularHourly: D(20),
        overtimeMultiplier: D(1.5),
        shiftAllowanceHourly: D(1),
        employerBurdenPct: D(20),
      },
      D(0.25),
    );
    expect(c.base.toFixed()).toBe('160');
    expect(c.burden.toFixed()).toBe('32');
    expect(c.shiftAllowance.toFixed()).toBe('8');
    expect(c.overtimePremium.toFixed()).toBe('20');
    expect(c.total.toFixed()).toBe('220');
  });

  it('adds metered energy only when the rate does not include it', () => {
    const rate = {
      method: 'hourly' as const,
      operatingHourly: D(50),
      consumablesHourly: D(5),
      energyRatePerKwh: D(0.2),
      energyIncluded: true,
      toolingPerUnit: D(0.1),
    };
    const included = machineCost(D(2), D(30), D(100), rate);
    expect(included.total.toFixed()).toBe('120');
    expect(included.energyNote).toBe('included');
    const hybrid = machineCost(D(2), D(30), D(100), {
      ...rate,
      method: 'hybrid',
      energyIncluded: false,
    });
    expect(hybrid.energy!.toFixed()).toBe('6');
    expect(hybrid.total.toFixed()).toBe('126');
    const noMeter = machineCost(D(2), null, D(100), {
      ...rate,
      method: 'hybrid',
      energyIncluded: false,
    });
    expect(noMeter.energy).toBeNull();
    expect(noMeter.energyNote).toBe('no_meter_data');
  });

  it('splits machine time equally among concurrent work orders', () => {
    const t = attributeTime(
      [[0, 10]],
      [
        { id: 'a', start: 0, end: 10 },
        { id: 'b', start: 5, end: 10 },
      ],
    );
    expect(t.get('a')).toBe(7.5);
    expect(t.get('b')).toBe(2.5);
  });

  it('apportions energy uniformly between readings', () => {
    expect(energyWithin([{ from: 0, to: 10, kwh: D(10) }], [[0, 5]])!.toFixed()).toBe('5');
    expect(energyWithin([], [[0, 5]])).toBeNull();
  });

  it('splits material variance into price and usage; substitutes are flagged', () => {
    const rows = materialVariances(
      [
        { itemId: 'x', quantity: D(110), cost: D(1210) },
        { itemId: 'y', quantity: D(5), cost: D(50) },
      ],
      [{ itemId: 'x', quantityPerUnit: D(1) }],
      D(100),
      (id) => (id === 'x' ? D(10) : null),
    );
    const x = rows.find((r) => r.itemId === 'x')!;
    expect(x.priceVariance!.toFixed()).toBe('110');
    expect(x.usageVariance!.toFixed()).toBe('100');
    const y = rows.find((r) => r.itemId === 'y')!;
    expect(y.substitute).toBe(true);
    expect(y.priceVariance).toBeNull();
  });

  it('reports scrap loss as a share of actual cost and estimates rework', () => {
    expect(scrapLoss(D(1000), D(90), D(10))!.toFixed()).toBe('100');
    expect(scrapLoss(null, D(90), D(10))).toBeNull();
    expect(reworkEstimate(D(5), D(12), D(60))!.toFixed()).toBe('60');
    expect(reworkEstimate(D(5), D(12), null)).toBeNull();
  });
});

describe('money and currency', () => {
  const rates = [
    { from: 'EUR', to: 'USD', rate: D(1.1), effectiveDate: '2026-01-01' },
    { from: 'EUR', to: 'USD', rate: D(1.2), effectiveDate: '2026-06-01' },
    { from: 'USD', to: 'GBP', rate: D(0.8), effectiveDate: '2026-01-01' },
  ];

  it('converts with the rate effective on the day, or the inverse rate', () => {
    expect(convert(D(100), 'EUR', 'USD', '2026-03-01', rates)!.toFixed()).toBe('110');
    expect(convert(D(100), 'EUR', 'USD', '2026-07-01', rates)!.toFixed()).toBe('120');
    expect(convert(D(80), 'GBP', 'USD', '2026-03-01', rates)!.toFixed()).toBe('100');
    expect(convert(D(1), 'JPY', 'USD', '2026-03-01', rates)).toBeNull();
    expect(convert(D(1), 'EUR', 'USD', '2025-12-31', rates)).toBeNull();
  });

  it('does not turn unknown amounts into zero', () => {
    expect(sumStrict([D(1), null])).toBeNull();
    expect(sumStrict([D(1), D(2)])!.toFixed()).toBe('3');
    expect(D('0.1').plus('0.2').toFixed()).toBe('0.3');
  });
});

describe('allocation', () => {
  it('distributes the pool and gives the rounding residue to the largest driver', () => {
    const r = allocate(
      D(100),
      [
        { id: 'b', quantity: D(1) },
        { id: 'a', quantity: D(1) },
        { id: 'c', quantity: D(1) },
      ],
      2,
    );
    if (!r.ok) throw new Error('expected allocation');
    expect(r.shares.find((s) => s.id === 'a')!.amount.toFixed()).toBe('33.34');
    expect(r.shares.reduce((s, x) => s.plus(x.amount), D(0)).toFixed()).toBe('100');
  });

  it('refuses without a basis or with negative drivers', () => {
    expect(allocate(D(100), [{ id: 'a', quantity: D(0) }], 2)).toEqual({
      ok: false,
      reason: 'NO_ALLOCATION_BASIS',
    });
    expect(allocate(D(100), [{ id: 'a', quantity: D(-1) }], 2)).toEqual({
      ok: false,
      reason: 'NEGATIVE_DRIVER',
    });
  });
});

describe('calendar', () => {
  it('places overnight shifts on the day they start', () => {
    const w = shiftWindows(
      { shifts: [{ weekday: 1, name: 'Night', start: '22:00', end: '06:00' }], closedDates: [] },
      '2026-12-07',
      '2026-12-07',
      'UTC',
    );
    expect(w).toHaveLength(1);
    expect(new Date(w[0]!.start).toISOString()).toBe('2026-12-07T22:00:00.000Z');
    expect(new Date(w[0]!.end).toISOString()).toBe('2026-12-08T06:00:00.000Z');
  });

  it('skips closed dates and honours the plant time zone', () => {
    const cal = {
      shifts: [{ weekday: 1, name: 'Day', start: '08:00', end: '16:00' }],
      closedDates: ['2026-12-07'],
    };
    expect(shiftWindows(cal, '2026-12-07', '2026-12-07', 'UTC')).toHaveLength(0);
    const colombo = shiftWindows(
      { ...cal, closedDates: [] },
      '2026-12-07',
      '2026-12-07',
      'Asia/Colombo',
    );
    expect(new Date(colombo[0]!.start).toISOString()).toBe('2026-12-07T02:30:00.000Z');
  });

  it('reports overlapping shifts', () => {
    expect(
      checkShifts([
        { weekday: 1, name: 'A', start: '06:00', end: '14:00' },
        { weekday: 1, name: 'B', start: '13:00', end: '21:00' },
      ]),
    ).toHaveLength(1);
    expect(checkShifts([{ weekday: 1, name: 'A', start: '06:00', end: '14:00' }])).toEqual([]);
  });
});

describe('classification, reliability and lifecycles', () => {
  it('treats unmapped statuses as unknown, never as running', () => {
    expect(classify(C, 'something_new').oee_treatment).toBe('availability_loss');
    expect(classify(C, null).time_class).toBe('unknown');
    const custom = classificationOf([
      { ...DEFAULT_CLASSIFICATION[0]!, operational_status: 'idle' },
    ]);
    expect(classify(custom, 'idle').time_class).toBe('operating');
  });

  it('computes MTBF and MTTR only with failures', () => {
    const r = reliability(100 * H, [1 * H, 3 * H]);
    expect(r.mtbfHours!.toFixed()).toBe('50');
    expect(r.mttrHours!.toFixed()).toBe('2');
    expect(reliability(10 * H, []).mtbfHours).toBeNull();
  });

  it('guards lifecycle transitions', () => {
    expect(rateActions('pending_approval')).toEqual(['approve', 'reject']);
    expect(adjustmentActions('approved', false)).toEqual(['reverse']);
    expect(adjustmentActions('approved', true)).toEqual([]);
    expect(() => guard(RATE_FROM, 'approve', 'draft', 'rate')).toThrow(InvalidStateTransition);
  });

  it('documents every KPI with a formula and a source', () => {
    const codes = new Set<string>();
    for (const k of KPI_DEFINITIONS) {
      expect(codes.has(k.code)).toBe(false);
      codes.add(k.code);
      expect(k.formula.length).toBeGreaterThan(0);
      expect(k.sources.length).toBeGreaterThan(0);
    }
    expect(codes.has('total_production_cost')).toBe(true);
  });
});

describe('schedule basis', () => {
  const target = { machineId: 'm1', workstationIds: ['ws1'], workCenterId: 'wc1' };
  const op = (type: string | null, id: string | null, start: number, end: number, wc = 'wc1') => ({
    resourceType: type,
    resourceId: id,
    workCenterId: wc,
    start: start * H,
    end: end * H,
  });

  it('unions the operations on the machine and its workstations, clipped to the window', () => {
    const b = scheduleBasis(
      true,
      [
        op('machine', 'm1', 6, 9),
        op('workstation', 'ws1', 8, 11),
        op('machine', 'm2', 0, 24),
        op('machine', 'm1', 22, 26),
      ],
      target,
      0,
      24 * H,
    );
    expect(b).toEqual({
      kind: 'schedule',
      spans: [
        [6 * H, 11 * H],
        [22 * H, 24 * H],
      ],
      operations: 3,
    });
  });

  it('has no scheduled time on a covered day without operations on the machine', () => {
    expect(scheduleBasis(true, [op('machine', 'm2', 6, 9)], target, 0, 24 * H)).toEqual({
      kind: 'schedule',
      spans: [],
      operations: 0,
    });
  });

  it('falls back without a schedule or with work-center-level planning only', () => {
    expect(scheduleBasis(false, [], target, 0, 24 * H)).toEqual({
      kind: 'fallback',
      reason: 'NO_SCHEDULE',
    });
    expect(scheduleBasis(true, [op('work_center', 'wc1', 6, 9)], target, 0, 24 * H)).toEqual({
      kind: 'fallback',
      reason: 'SCHEDULE_NOT_MACHINE_LEVEL',
    });
  });
});

describe('anomaly tests', () => {
  const ds = (...v: (string | number)[]) => v.map((x) => D(x));

  it('takes the median of decimals', () => {
    expect(median(ds(3, 1, 2))!.toFixed()).toBe('2');
    expect(median(ds('1.1', '1.3', '1.2', '1.4'))!.toFixed()).toBe('1.25');
    expect(median([])).toBeNull();
  });

  it('flags a far outlier by robust z-score and practical size', () => {
    const history = ds(10, 10.2, 9.8, 10.1, 9.9, 10.3, 9.7);
    const a = assess(D(15), history, { minSamples: 5, direction: 'both', minPct: D(15) });
    expect(a.flagged).toBe(true);
    expect(a.median!.toFixed()).toBe('10');
    expect(a.deviationPct!.toFixed()).toBe('50');
    expect(a.z!.gt(3.5)).toBe(true);
    expect(severityOf(a)).toBe('warning');
    // statistically unusual but practically small: not flagged
    expect(
      assess(D('10.9'), history, { minSamples: 5, direction: 'both', minPct: D(15) }).flagged,
    ).toBe(false);
  });

  it('respects the direction, the minimum history and a constant history', () => {
    const history = ds(0.8, 0.82, 0.79, 0.81, 0.8, 0.78, 0.83);
    expect(
      assess(D(0.5), history, { minSamples: 7, direction: 'low', minAbsolute: D('0.1') }).flagged,
    ).toBe(true);
    expect(
      assess(D(0.99), history, { minSamples: 7, direction: 'low', minAbsolute: D('0.1') }).flagged,
    ).toBe(false);
    expect(assess(D(0.5), history.slice(0, 3), { minSamples: 7, direction: 'low' }).flagged).toBe(
      false,
    );
    const flat = assess(D(7200), ds(0, 0, 0, 0, 0, 0, 0), {
      minSamples: 7,
      direction: 'high',
      minAbsolute: D(1800),
    });
    expect(flat.z).toBeNull();
    expect(flat.flagged).toBe(true);
    expect(flat.deviationPct).toBeNull();
  });
});
