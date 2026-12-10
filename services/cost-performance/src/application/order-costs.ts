/**
 * Production order cost calculation (plan §4.2, workflow A) and its read views.
 *
 *   material  = −Σ ledger value of the order's issue / return / reversal entries (inventory currency → base)
 *   labor     = Σ completed task time × effective labor rate (+ burden, shift allowance, overtime premium)
 *   machine   = Σ attributed machine time × machine rate (+ metered energy, tooling per unit)
 *   overhead  = Σ current allocation results;  adjustment = Σ approved adjustments
 *
 * Missing values stay null, raise data-quality issues and lower completeness (rule 3). Scrap loss
 * and rework are analysis lines that never add to the total (rule 9). Results are immutable per run;
 * the newest changed run becomes current.
 */
import { sql } from 'drizzle-orm';
import { type z } from 'zod';
import {
  CalculateOrderCostsBody,
  type CalculationResultSummary,
  type CalculationRunStatus,
  type ComponentAmounts,
  type Completeness,
  type CostClassification,
  type CostComponent,
  type CostType,
  type CpCostLine,
  type LaborVariance,
  type MaterialVariance,
  type ProductionCostDetail,
  type ProductionCostHistoryEntry,
  type ProductionCostListQuery,
  type ProductionCostSummary,
  type Ref,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import {
  attributeTime,
  energyWithin,
  hours,
  laborCost,
  machineCost,
  materialVariances,
  reworkEstimate,
  scrapLoss,
} from '../domain/costing';
import { classify } from '../domain/classification';
import { amount, convert, D, Decimal, div, Dn, fmtN, ZERO } from '../domain/money';
import { CostRecord } from '../domain/rules';
import { accountFromManual, intervalsFrom } from '../domain/time-ledger';
import { intersect, merge, type Span } from '../domain/time';
import {
  day,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  authorize,
  conflict,
  cursorWhere,
  enqueue,
  invalid,
  localDay,
  loadPolicy,
  manyRefs,
  notFound,
  page,
  PERMISSIONS as P,
  refs,
  siteZone,
  syncIssues,
  textList,
  csv,
  type IssueInput,
} from './common';
import { loadClassification } from './config';
import { commandEnv, type Env } from './events';
import {
  energyReadings,
  machinesOfWorkstations,
  machinesWithStatus,
  manualStops,
  primaryMachineOf,
  statusPoints,
} from './ledger';
import { closedPeriodOn } from './periods';
import { loadFx, RateBook } from './rates';
import { finishRun, getRun, startRun, subjectIssues } from './runs';

// -- inputs --------------------------------------------------------------------------------------------
interface OrderRef {
  id: string;
  site_id: string;
  order_number: string;
  item_id: string;
  uom: string;
  status: string;
  planned_quantity: string;
  finished_good_quantity: string;
  scrap_quantity: string;
  bom_id: string | null;
  routing_id: string | null;
  planned_start_at: unknown;
  actual_start_at: unknown;
  actual_end_at: unknown;
  version: number;
}
interface MaterialFact {
  id: string;
  movement_id: string;
  movement_number: string | null;
  movement_type: string;
  item_id: string;
  lot_id: string | null;
  quantity: string;
  unit_cost: string | null;
  value: string | null;
  occurred_at: unknown;
  posted_at: unknown;
}
interface OutputFact {
  operation_id: string;
  operation_code: string | null;
  work_order_id: string;
  workstation_id: string | null;
  good: string;
  scrap: string;
  rework: string;
  first_at: unknown;
  last_at: unknown;
}
interface WorkOrder {
  id: string;
  operation_id: string;
  work_center_id: string;
  workstation_id: string | null;
  actual_start_at: unknown;
  actual_end_at: unknown;
}
interface LaborFact {
  id: string;
  employee_id: string;
  work_order_id: string;
  worked_minutes: number;
  completed_at: unknown;
}
interface RoutingOp {
  id: string;
  operation_code: string;
  work_center_id: string;
  setup_minutes: string;
  run_minutes_per_unit: string;
}
interface BomLine {
  component_item_id: string;
  quantity: string;
  scrap_percentage: string;
  is_optional: boolean;
  uom: string;
}

interface Line {
  cost_type: CostType;
  component: CostComponent;
  classification: CostClassification;
  is_analysis: boolean;
  operation_code: string | null;
  machine_id: string | null;
  workstation_id: string | null;
  employee_id: string | null;
  item_id: string | null;
  lot_id: string | null;
  source_type: string;
  source_id: string | null;
  source_ref: string | null;
  quantity: Decimal | null;
  uom: string | null;
  rate: Decimal | null;
  amount: Decimal | null;
  currency: string;
  method: string;
  rate_id: string | null;
  occurred_at: Date | null;
  notes: string | null;
}

const MATERIAL_MOVEMENTS = [
  'production_issue',
  'material_issue',
  'material_return',
  'production_return',
];
const CANCELLED = ['cancelled', 'rejected'];
const FINISHED = ['completed', 'closed'];

export interface OrderCalcOptions {
  reason: string;
  /** Manual recalculation of an order in a closed period (permission + reason checked by caller). */
  allowClosed?: boolean;
}

export type OrderCalcOutcome =
  | { ok: true; runId: string; status: CalculationRunStatus; changed: boolean }
  | { ok: false; reason: 'ORDER_NOT_FOUND' | 'PERIOD_CLOSED'; period?: string };

/** Line constructor with defaults. */
const line = (
  l: Partial<Line> & Pick<Line, 'component' | 'source_type' | 'method' | 'currency'>,
): Line => ({
  cost_type: 'actual',
  classification: 'direct',
  is_analysis: false,
  operation_code: null,
  machine_id: null,
  workstation_id: null,
  employee_id: null,
  item_id: null,
  lot_id: null,
  source_id: null,
  source_ref: null,
  quantity: null,
  uom: null,
  rate: null,
  amount: null,
  rate_id: null,
  occurred_at: null,
  notes: null,
  ...l,
});

// -- calculation ---------------------------------------------------------------------------------------
export async function calculateOrder(
  env: Env,
  orderId: string,
  options: OrderCalcOptions,
): Promise<OrderCalcOutcome> {
  const order = await one<OrderRef>(
    env.tx,
    sql`SELECT id, site_id, order_number, item_id, uom, status, planned_quantity::text,
          finished_good_quantity::text, scrap_quantity::text, bom_id, routing_id, planned_start_at,
          actual_start_at, actual_end_at, version
        FROM cost_performance.production_order_ref WHERE id = ${orderId}`,
  );
  if (!order) return { ok: false, reason: 'ORDER_NOT_FOUND' };
  const tz = await siteZone(env.tx, order.site_id);
  const policy = await loadPolicy(env.tx);
  const now = env.now.getTime();
  const finishedDay = order.actual_end_at ? localDay(toDate(order.actual_end_at), tz) : null;
  const closed = FINISHED.includes(order.status)
    ? await closedPeriodOn(env.tx, order.site_id, finishedDay)
    : null;
  if (closed && !options.allowClosed) {
    await syncIssues(
      env,
      { siteId: order.site_id, type: 'production_order', id: order.id, runId: null },
      [
        {
          code: 'CLOSED_PERIOD_CHANGE',
          severity: 'warning',
          message: `Source data of order ${order.order_number} changed after period ${closed} was closed; it was not recalculated`,
          details: { period: closed, reason: options.reason },
        },
      ],
      { resolveMissing: false },
    );
    return { ok: false, reason: 'PERIOD_CLOSED', period: closed };
  }

  const runId = await startRun(env, {
    siteId: order.site_id,
    runType: 'production_order_cost',
    subjectType: 'production_order',
    subjectId: order.id,
    reason: options.reason,
    configVersion: policy.version,
  });
  const base = policy.base_currency;
  const [fx, book, classification] = [
    await loadFx(env.tx),
    await RateBook.load(env.tx, order.site_id),
    await loadClassification(env.tx),
  ];
  const issues: IssueInput[] = [];
  const issue = (code: string, severity: IssueInput['severity'], message: string, details = {}) =>
    issues.push({ code, severity, message, details });
  const incomplete = new Set<CostComponent>();
  const lines: Line[] = [];
  const toBase = (value: Decimal | null, currency: string, onDay: string, what: string) => {
    if (value === null) return null;
    const v = convert(value, currency, base, onDay, fx);
    if (v === null) {
      issue(
        'MISSING_EXCHANGE_RATE',
        'error',
        `No exchange rate ${currency} → ${base} on ${onDay} (${what})`,
        {
          from: currency,
          to: base,
          on: onDay,
        },
      );
    }
    return v;
  };
  const dayOf = (v: unknown) => localDay(toDate(v), tz);

  // -- material ------------------------------------------------------------------------------------------
  const materials = await rows<MaterialFact>(
    env.tx,
    sql`SELECT id, movement_id, movement_number, movement_type, item_id, lot_id, quantity::text, unit_cost::text,
          value::text, occurred_at, posted_at
        FROM cost_performance.material_cost_fact
        WHERE production_order_id = ${order.id} AND movement_type = ANY(${textList(MATERIAL_MOVEMENTS)})
        ORDER BY occurred_at, id`,
  );
  const items = await rows<{ id: string; base_uom: string }>(
    env.tx,
    sql`SELECT id, base_uom FROM cost_performance.item_ref
         WHERE id = ANY(${uuidArray([...new Set([order.item_id, ...materials.map((m) => m.item_id)])])})`,
  );
  const uomOf = new Map(items.map((i) => [i.id, i.base_uom]));
  const consumed = new Map<string, { qty: Decimal; cost: Decimal | null }>();
  for (const m of materials) {
    const qty = D(m.quantity).negated();
    const value = Dn(m.value);
    const onDay = dayOf(m.posted_at);
    let cost: Decimal | null = null;
    if (value === null) {
      incomplete.add('material');
      issue(
        'MISSING_MATERIAL_VALUE',
        'error',
        `Movement ${m.movement_number ?? m.movement_id} has no ledger value`,
        {
          movement_id: m.movement_id,
          item_id: m.item_id,
        },
      );
    } else {
      cost = toBase(value.negated(), policy.inventory_currency, onDay, 'material');
      if (cost === null) incomplete.add('material');
    }
    const c = consumed.get(m.item_id) ?? { qty: ZERO, cost: ZERO };
    consumed.set(m.item_id, {
      qty: c.qty.plus(qty),
      cost: c.cost === null || cost === null ? null : c.cost.plus(cost),
    });
    lines.push(
      line({
        component: 'material',
        source_type: 'inventory_movement',
        source_id: m.movement_id,
        source_ref: m.movement_number,
        item_id: m.item_id,
        lot_id: m.lot_id,
        quantity: qty,
        uom: uomOf.get(m.item_id) ?? null,
        rate: Dn(m.unit_cost),
        amount: cost,
        currency: base,
        method: 'ledger_value',
        occurred_at: toDate(m.occurred_at),
      }),
    );
  }
  for (const [itemId, c] of consumed) {
    if (c.qty.isNegative()) {
      issue(
        'NEGATIVE_CONSUMPTION',
        'warning',
        'More material was returned than issued for an item',
        {
          item_id: itemId,
          quantity: c.qty.toFixed(),
        },
      );
    }
  }

  // -- output ----------------------------------------------------------------------------------------------
  const outputs = await rows<OutputFact>(
    env.tx,
    sql`SELECT operation_id, max(operation_code) AS operation_code, work_order_id, max(workstation_id::text)::uuid AS workstation_id,
          sum(good_quantity)::text AS good, sum(scrap_quantity)::text AS scrap, sum(rework_quantity)::text AS rework,
          min(occurred_at) AS first_at, max(occurred_at) AS last_at
        FROM cost_performance.production_output_fact WHERE order_id = ${order.id}
        GROUP BY operation_id, work_order_id`,
  );
  const opCode = new Map(outputs.map((o) => [o.operation_id, o.operation_code]));
  const reworkQty = outputs.reduce((s, o) => s.plus(o.rework), ZERO);
  const good = D(order.finished_good_quantity);
  const scrap = D(order.scrap_quantity);

  // -- work orders and labor ---------------------------------------------------------------------------------
  const workOrders = await rows<WorkOrder>(
    env.tx,
    sql`SELECT id, operation_id, work_center_id, workstation_id, actual_start_at, actual_end_at
          FROM cost_performance.work_order_ref WHERE order_id = ${order.id}`,
  );
  const woById = new Map(workOrders.map((w) => [w.id, w]));
  const labor = workOrders.length
    ? await rows<LaborFact>(
        env.tx,
        sql`SELECT id, employee_id, work_order_id, worked_minutes, completed_at
              FROM cost_performance.labor_time_fact
             WHERE work_order_id = ANY(${uuidArray(workOrders.map((w) => w.id))})
             ORDER BY completed_at, id`,
      )
    : [];
  const employees = new Map(
    (
      await rows<{ id: string; job_title_id: string | null; department_id: string | null }>(
        env.tx,
        sql`SELECT id, job_title_id, department_id FROM cost_performance.employee_ref
             WHERE id = ANY(${uuidArray([...new Set(labor.map((l) => l.employee_id))])})`,
      )
    ).map((e) => [e.id, e]),
  );
  const attendance = labor.length
    ? await rows<{ employee_id: string; work_date: unknown; worked: number; overtime: number }>(
        env.tx,
        sql`SELECT employee_id, work_date, sum(worked_minutes)::int AS worked, sum(overtime_minutes)::int AS overtime
              FROM cost_performance.attendance_time_fact
             WHERE employee_id = ANY(${uuidArray([...new Set(labor.map((l) => l.employee_id))])})
             GROUP BY employee_id, work_date`,
      )
    : [];
  const attendanceOf = new Map(attendance.map((a) => [`${a.employee_id}|${day(a.work_date)}`, a]));
  const laborHoursByOp = new Map<string, Decimal>();
  const laborCostByOp = new Map<string, Decimal | null>();
  const taskMinutes = new Map<string, number>();
  for (const l of labor) {
    const onDay = dayOf(l.completed_at);
    const wo = woById.get(l.work_order_id);
    const code = (wo && opCode.get(wo.operation_id)) ?? null;
    const h = hours(l.worked_minutes * 60_000);
    const key = `${l.employee_id}|${onDay}`;
    taskMinutes.set(key, (taskMinutes.get(key) ?? 0) + l.worked_minutes);
    const att = attendanceOf.get(key);
    const share =
      policy.overtime_premium_enabled && att && att.worked > 0
        ? D(att.overtime).dividedBy(att.worked)
        : ZERO;
    const emp = employees.get(l.employee_id);
    const rate = book.laborFor(
      emp
        ? { id: emp.id, job_title_id: emp.job_title_id, department_id: emp.department_id }
        : { id: l.employee_id, job_title_id: null, department_id: null },
      onDay,
    );
    let cost: Decimal | null = null;
    if (!rate) {
      incomplete.add('labor');
      issue('MISSING_LABOR_RATE', 'error', `No labor rate for an employee on ${onDay}`, {
        employee_id: l.employee_id,
        on: onDay,
      });
    } else {
      const c = laborCost(
        h,
        {
          regularHourly: D(rate.regular_hourly),
          overtimeMultiplier: D(rate.overtime_multiplier),
          shiftAllowanceHourly: D(rate.shift_allowance_hourly),
          employerBurdenPct: D(rate.employer_burden_pct),
        },
        share,
      );
      cost = toBase(c.total, rate.currency, onDay, 'labor');
      if (cost === null) incomplete.add('labor');
    }
    const opKey = code ?? '(unassigned)';
    laborHoursByOp.set(opKey, (laborHoursByOp.get(opKey) ?? ZERO).plus(h));
    const prev = laborCostByOp.has(opKey) ? laborCostByOp.get(opKey)! : ZERO;
    laborCostByOp.set(opKey, prev === null || cost === null ? null : prev.plus(cost));
    lines.push(
      line({
        component: 'labor',
        source_type: 'task_assignment',
        source_id: l.id,
        operation_code: code,
        workstation_id: wo?.workstation_id ?? null,
        employee_id: l.employee_id,
        quantity: h,
        uom: 'h',
        rate: rate ? D(rate.regular_hourly) : null,
        amount: cost,
        currency: base,
        method: 'rate_x_hours',
        rate_id: rate?.id ?? null,
        occurred_at: toDate(l.completed_at),
        notes: share.gt(0) ? `overtime share ${share.times(100).toFixed(1)} %` : null,
      }),
    );
  }
  for (const [key, minutes] of taskMinutes) {
    const att = attendanceOf.get(key);
    if (att && minutes > att.worked) {
      const [employeeId, onDay] = key.split('|');
      issue('LABOR_EXCEEDS_ATTENDANCE', 'warning', `Task time exceeds attended time on ${onDay}`, {
        employee_id: employeeId,
        on: onDay,
        task_minutes: minutes,
        attended_minutes: att.worked,
      });
    }
  }

  // -- machine -------------------------------------------------------------------------------------------------
  const started = workOrders.filter((w) => w.actual_start_at && w.workstation_id);
  const machines = await machinesOfWorkstations(env.tx, [
    ...new Set(started.map((w) => w.workstation_id!)),
  ]);
  let machineFrom = Infinity;
  let machineTo = -Infinity;
  for (const w of started) {
    machineFrom = Math.min(machineFrom, toDate(w.actual_start_at).getTime());
    machineTo = Math.max(machineTo, w.actual_end_at ? toDate(w.actual_end_at).getTime() : now);
  }
  const machineIds = machines.map((m) => m.id);
  const withStatus = await machinesWithStatus(env.tx, machineIds);
  const points = started.length
    ? await statusPoints(env.tx, machineIds, machineFrom, machineTo)
    : new Map();
  const energy = started.length
    ? await energyReadings(env.tx, machineIds, machineFrom, machineTo)
    : new Map();
  const stops = started.length
    ? await manualStops(env.tx, machineIds, machineFrom, machineTo, now)
    : new Map();
  // all work orders sharing these machines' workstations in the window (concurrency split, rule 6)
  const allWs = [...new Set(machines.flatMap((m) => m.workstations.map((w) => w.workstation_id)))];
  const concurrent = started.length
    ? await rows<{
        id: string;
        workstation_id: string;
        actual_start_at: unknown;
        actual_end_at: unknown;
      }>(
        env.tx,
        sql`SELECT id, workstation_id, actual_start_at, actual_end_at FROM cost_performance.work_order_ref
             WHERE workstation_id = ANY(${uuidArray(allWs)}) AND actual_start_at IS NOT NULL
               AND actual_start_at < ${new Date(machineTo)}
               AND COALESCE(actual_end_at, ${env.now}) > ${new Date(machineFrom)}`,
      )
    : [];
  const unitsByWo = new Map(
    outputs.map((o) => [o.work_order_id, D(o.good).plus(o.scrap).plus(o.rework)]),
  );
  const machineHours = new Map<string, Decimal>();
  for (const w of started) {
    const ws = w.workstation_id!;
    const wStart = toDate(w.actual_start_at).getTime();
    const wEnd = w.actual_end_at ? toDate(w.actual_end_at).getTime() : now;
    const primary = primaryMachineOf(ws, machines);
    for (const m of machines.filter((x) => x.workstations.some((s) => s.workstation_id === ws))) {
      let chargeable: Span[];
      let source = 'status';
      if (withStatus.has(m.id)) {
        chargeable = merge(
          intervalsFrom(points.get(m.id) ?? [], wStart, wEnd)
            .filter((i) => {
              const c = classify(classification, i.status);
              return (
                c.time_class === 'operating' ||
                (policy.charge_setup_time && c.time_class === 'setup')
              );
            })
            .map((i) => [i.start, i.end] as Span),
        );
      } else {
        // no status integration: the work order window minus recorded downtime (rule 6 fallback)
        source = 'work_order_window';
        const acc = accountFromManual(wStart, wEnd, stops.get(m.id) ?? [], [[wStart, wEnd]]);
        chargeable = acc ? acc.operatingSpans : [[wStart, wEnd]];
        incomplete.add('machine');
        issue(
          'NO_TIME_DATA',
          'warning',
          `Machine ${m.machine_code} has no status data: the work order window minus recorded downtime was charged`,
          {
            machine_id: m.id,
          },
        );
      }
      const windows = concurrent
        .filter((c) => m.workstations.some((s) => s.workstation_id === c.workstation_id))
        .map((c) => ({
          id: c.id,
          start: toDate(c.actual_start_at).getTime(),
          end: c.actual_end_at ? toDate(c.actual_end_at).getTime() : now,
        }));
      if (!windows.some((x) => x.id === w.id)) windows.push({ id: w.id, start: wStart, end: wEnd });
      const inWindow = intersect(chargeable, [[wStart, wEnd]]);
      const ms = attributeTime(inWindow, windows).get(w.id) ?? 0;
      if (ms <= 0) continue;
      const h = hours(ms);
      const onDay = localDay(wStart, tz);
      const rate = book.machineFor({ id: m.id, work_center_id: m.work_center_id }, onDay);
      const units = m.id === primary ? (unitsByWo.get(w.id) ?? ZERO) : ZERO;
      const code = opCode.get(w.operation_id) ?? null;
      machineHours.set(m.id, (machineHours.get(m.id) ?? ZERO).plus(h));
      let cost: Decimal | null = null;
      let note: string | null = source === 'status' ? null : 'work order window (no status data)';
      if (!rate) {
        incomplete.add('machine');
        issue(
          'MISSING_MACHINE_RATE',
          'error',
          `No machine rate for ${m.machine_code} on ${onDay}`,
          {
            machine_id: m.id,
            on: onDay,
          },
        );
      } else {
        const inside = inWindow.reduce((s, [a, b]) => s + (b - a), 0);
        const kwhAll = energyWithin(energy.get(m.id) ?? [], inWindow);
        const kwh = kwhAll === null || inside === 0 ? kwhAll : kwhAll.times(ms).dividedBy(inside);
        const c = machineCost(h, kwh, units, {
          method: rate.method,
          operatingHourly: D(rate.operating_hourly),
          consumablesHourly: D(rate.consumables_hourly),
          energyRatePerKwh: Dn(rate.energy_rate_per_kwh),
          energyIncluded: rate.energy_included,
          toolingPerUnit: D(rate.tooling_per_unit),
        });
        if (c.energyNote === 'no_meter_data') {
          incomplete.add('machine');
          issue(
            'MISSING_ENERGY_DATA',
            'warning',
            `No energy readings for ${m.machine_code}: energy is not included`,
            {
              machine_id: m.id,
            },
          );
        }
        cost = toBase(c.total, rate.currency, onDay, 'machine');
        if (cost === null) incomplete.add('machine');
        note =
          [
            note,
            c.energy ? `energy ${kwh?.toFixed(3)} kWh` : null,
            c.energyNote === 'included' ? 'energy included in rate' : null,
          ]
            .filter(Boolean)
            .join('; ') || null;
      }
      lines.push(
        line({
          component: 'machine',
          source_type: 'machine_time',
          source_id: w.id,
          operation_code: code,
          machine_id: m.id,
          workstation_id: ws,
          quantity: h,
          uom: 'h',
          rate: rate ? D(rate.operating_hourly).plus(rate.consumables_hourly) : null,
          amount: cost,
          currency: base,
          method: rate?.method === 'hourly' || !rate ? 'rate_x_hours' : rate.method,
          rate_id: rate?.id ?? null,
          occurred_at: new Date(wStart),
          notes: note,
        }),
      );
    }
  }

  // -- overhead (allocations) and adjustments -------------------------------------------------------------------
  const allocations = await rows<{
    id: string;
    pool_id: string;
    run_id: string;
    amount: string;
    classification: CostClassification;
    driver: string;
    driver_quantity: string;
    rate: string;
    description: string;
  }>(
    env.tx,
    sql`SELECT a.id, a.pool_id, a.run_id, a.amount::text, a.classification, a.driver, a.driver_quantity::text,
          a.rate::text, p.description
        FROM cost_performance.allocation_result a JOIN cost_performance.cost_pool p ON p.id = a.pool_id
        WHERE a.order_id = ${order.id} AND a.is_current`,
  );
  const DRIVER_UOM: Record<string, string> = {
    machine_hours: 'h',
    labor_hours: 'h',
    direct_cost: base,
  };
  for (const a of allocations) {
    lines.push(
      line({
        component: 'overhead',
        classification: a.classification,
        source_type: 'allocation',
        source_id: a.run_id,
        source_ref: a.description.slice(0, 100),
        quantity: D(a.driver_quantity),
        // the unit of the driver's quantity; the driver is named in the notes
        uom: DRIVER_UOM[a.driver] ?? order.uom,
        notes: `allocated by ${a.driver.replaceAll('_', ' ')}`,
        rate: D(a.rate),
        amount: D(a.amount),
        currency: base,
        method: 'allocated',
      }),
    );
  }
  const adjustments = await rows<{
    id: string;
    number: string;
    component: CostComponent;
    classification: CostClassification;
    amount: string;
    currency: string;
    decided_at: unknown;
    reason: string;
  }>(
    env.tx,
    sql`SELECT id, number, component, classification, amount::text, currency, decided_at, reason
          FROM cost_performance.cost_adjustment WHERE order_id = ${order.id} AND status = 'approved'`,
  );
  for (const a of adjustments) {
    const onDay = dayOf(a.decided_at ?? env.now);
    const v = toBase(D(a.amount), a.currency, onDay, 'adjustment');
    if (v === null) incomplete.add('adjustment');
    lines.push(
      line({
        component: 'adjustment',
        classification: a.classification,
        source_type: 'cost_adjustment',
        source_id: a.id,
        source_ref: a.number,
        amount: v,
        currency: base,
        method: 'adjustment',
        occurred_at: toDateOrNull(a.decided_at),
        notes: `${a.component}: ${a.reason}`.slice(0, 500),
      }),
    );
  }

  // -- totals --------------------------------------------------------------------------------------------------
  const componentTotal = (c: CostComponent): Decimal | null => {
    const ls = lines.filter((l) => l.component === c && l.cost_type === 'actual' && !l.is_analysis);
    if (ls.length === 0) return null;
    return ls.reduce<Decimal>((s, l) => (l.amount === null ? s : s.plus(l.amount)), ZERO);
  };
  const actual = {
    material: componentTotal('material'),
    labor: componentTotal('labor'),
    machine: componentTotal('machine'),
    overhead: componentTotal('overhead'),
    adjustment: componentTotal('adjustment'),
  };
  const known = Object.values(actual).filter((v): v is Decimal => v !== null);
  const actualTotal = known.length ? known.reduce((s, v) => s.plus(v), ZERO) : null;
  if (actualTotal === null) {
    issue(
      'NO_COST_DATA',
      'info',
      'No material, labor, machine or allocated cost has been recorded for the order yet',
    );
  }

  // -- standard and planned ------------------------------------------------------------------------------------
  const refDay = localDay(toDate(order.actual_start_at ?? order.planned_start_at ?? env.now), tz);
  const std = book.standardFor(order.item_id, refDay);
  let standard: {
    material: Decimal;
    labor: Decimal;
    machine: Decimal;
    overhead: Decimal;
    total: Decimal;
  } | null = null;
  let stdPerUnit: Decimal | null = null;
  if (CANCELLED.includes(order.status)) {
    // cancelled orders keep their incurred cost; there is no standard to compare with
  } else if (!std) {
    issue(
      'MISSING_STANDARD_COST',
      'warning',
      `No active standard cost for the product on ${refDay}`,
      {
        item_id: order.item_id,
        on: refDay,
      },
    );
  } else {
    const conv = (v: string) => toBase(D(v), std.currency, refDay, 'standard cost');
    const parts = [
      conv(std.material_per_unit),
      conv(std.labor_per_unit),
      conv(std.machine_per_unit),
      conv(std.overhead_per_unit),
    ];
    if (parts.every((p) => p !== null)) {
      const [m, l, mc, o] = parts as Decimal[];
      stdPerUnit = m!.plus(l!).plus(mc!).plus(o!);
      standard = {
        material: m!.times(good),
        labor: l!.times(good),
        machine: mc!.times(good),
        overhead: o!.times(good),
        total: stdPerUnit.times(good),
      };
    }
  }

  // standard price of a component: its standard cost, else inventory's standard cost
  const componentIds = new Set<string>(materials.map((m) => m.item_id));
  const bom = order.bom_id
    ? await one<{ base_quantity: string; lines: BomLine[] }>(
        env.tx,
        sql`SELECT base_quantity::text, lines FROM cost_performance.bom_ref WHERE id = ${order.bom_id}`,
      )
    : null;
  for (const l of bom?.lines ?? []) componentIds.add(l.component_item_id);
  const inventoryStd = new Map(
    (
      await rows<{ id: string; standard_cost: string | null }>(
        env.tx,
        sql`SELECT id, standard_cost::text FROM cost_performance.item_cost_ref WHERE id = ANY(${uuidArray([...componentIds])})`,
      )
    ).map((r) => [r.id, r.standard_cost]),
  );
  const stdPrice = (itemId: string): Decimal | null => {
    const s = book.standardFor(itemId, refDay);
    if (s) {
      return convert(
        D(s.material_per_unit)
          .plus(s.labor_per_unit)
          .plus(s.machine_per_unit)
          .plus(s.overhead_per_unit),
        s.currency,
        base,
        refDay,
        fx,
      );
    }
    const inv = inventoryStd.get(itemId);
    return inv ? convert(D(inv), policy.inventory_currency, base, refDay, fx) : null;
  };
  const bomLines = (bom?.lines ?? [])
    .filter((l) => !l.is_optional)
    .map((l) => ({
      itemId: l.component_item_id,
      quantityPerUnit: D(l.quantity)
        .dividedBy(D(bom!.base_quantity).isZero() ? 1 : bom!.base_quantity)
        .times(D(1).plus(D(l.scrap_percentage).dividedBy(100))),
    }));
  const mVar = materialVariances(
    [...consumed].map(([itemId, c]) => ({ itemId, quantity: c.qty, cost: c.cost })),
    bomLines,
    good,
    stdPrice,
  );

  const routing = order.routing_id
    ? await one<{ operations: RoutingOp[] }>(
        env.tx,
        sql`SELECT operations FROM cost_performance.routing_ref WHERE id = ${order.routing_id}`,
      )
    : null;
  const processedByCode = new Map<string, Decimal>();
  for (const o of outputs) {
    const code = o.operation_code ?? '';
    processedByCode.set(
      code,
      (processedByCode.get(code) ?? ZERO).plus(o.good).plus(o.scrap).plus(o.rework),
    );
  }
  const laborVariances: LaborVariance[] = [];
  const opCodes = new Set<string>([
    ...laborHoursByOp.keys(),
    ...(routing?.operations ?? []).map((o) => o.operation_code),
  ]);
  for (const code of opCodes) {
    const op = routing?.operations.find((o) => o.operation_code === code);
    const actualH = laborHoursByOp.get(code) ?? ZERO;
    const processed = processedByCode.get(code) ?? ZERO;
    const stdH =
      op && processed.gt(0)
        ? D(op.setup_minutes).plus(D(op.run_minutes_per_unit).times(processed)).dividedBy(60)
        : null;
    if (actualH.isZero() && (stdH === null || stdH.isZero())) continue;
    const cost = laborCostByOp.has(code) ? laborCostByOp.get(code)! : null;
    laborVariances.push({
      operation_code: code,
      standard_hours: fmtN(stdH?.toDecimalPlaces(4) ?? null),
      actual_hours: actualH.toDecimalPlaces(4).toFixed(),
      efficiency_pct:
        stdH && actualH.gt(0)
          ? stdH.dividedBy(actualH).times(100).toDecimalPlaces(1).toFixed()
          : null,
      actual_cost: fmtN(cost === null ? null : amount(cost)),
    });
  }

  // planned: BOM × planned quantity × standard price; routing hours × plant default rates
  const plannedQty = D(order.planned_quantity);
  let planned: { material: Decimal | null; labor: Decimal | null; machine: Decimal | null } | null =
    null;
  if (bomLines.length || routing) {
    const pm = bomLines.length
      ? bomLines.reduce<Decimal | null>((s, l) => {
          const p = stdPrice(l.itemId);
          return s === null || p === null
            ? null
            : s.plus(l.quantityPerUnit.times(plannedQty).times(p));
        }, ZERO)
      : null;
    let pl: Decimal | null = routing ? ZERO : null;
    let pmc: Decimal | null = routing ? ZERO : null;
    for (const op of routing?.operations ?? []) {
      const h = D(op.setup_minutes)
        .plus(D(op.run_minutes_per_unit).times(plannedQty))
        .dividedBy(60);
      const lr = book.laborFor(null, refDay);
      const mr = book.machineFor(
        { id: '00000000-0000-0000-0000-000000000000', work_center_id: op.work_center_id },
        refDay,
      );
      const lc = lr
        ? toBase(
            h.times(lr.regular_hourly).times(D(1).plus(D(lr.employer_burden_pct).dividedBy(100))),
            lr.currency,
            refDay,
            'planned labor',
          )
        : null;
      const mc = mr
        ? toBase(
            h.times(D(mr.operating_hourly).plus(mr.consumables_hourly)),
            mr.currency,
            refDay,
            'planned machine',
          )
        : null;
      pl = pl === null || lc === null ? null : pl.plus(lc);
      pmc = pmc === null || mc === null ? null : pmc.plus(mc);
    }
    planned = { material: pm, labor: pl, machine: pmc };
  }
  const plannedTotal =
    planned && planned.material !== null && planned.labor !== null && planned.machine !== null
      ? planned.material.plus(planned.labor).plus(planned.machine)
      : null;

  // -- quality loss (analysis lines) -------------------------------------------------------------------------
  const scrapAmount = scrapLoss(actualTotal, good, scrap);
  if (scrapAmount !== null && scrapAmount.gt(0)) {
    lines.push(
      line({
        component: 'scrap_loss',
        classification: 'quality_loss',
        is_analysis: true,
        source_type: 'production_output',
        quantity: scrap,
        uom: order.uom,
        amount: scrapAmount,
        currency: base,
        method: 'loss_share',
        notes: 'Share of the actual cost consumed by scrapped units (already in the total)',
      }),
    );
  }
  let reworkTotal: Decimal | null = reworkQty.gt(0) ? ZERO : D(0);
  for (const o of outputs.filter((x) => D(x.rework).gt(0))) {
    const op = routing?.operations.find((r) => r.operation_code === o.operation_code);
    const lr = book.laborFor(null, refDay);
    const mr = op
      ? book.machineFor(
          { id: '00000000-0000-0000-0000-000000000000', work_center_id: op.work_center_id },
          refDay,
        )
      : null;
    const hourly =
      lr && mr && lr.currency === mr.currency
        ? D(lr.regular_hourly).plus(mr.operating_hourly).plus(mr.consumables_hourly)
        : lr && !mr
          ? D(lr.regular_hourly)
          : null;
    const est = op ? reworkEstimate(D(o.rework), D(op.run_minutes_per_unit), hourly) : null;
    const v = est === null ? null : toBase(est, lr?.currency ?? base, refDay, 'rework');
    reworkTotal = reworkTotal === null || v === null ? null : reworkTotal.plus(v);
    lines.push(
      line({
        cost_type: 'estimated',
        component: 'rework',
        classification: 'quality_loss',
        is_analysis: true,
        source_type: 'production_output',
        source_id: o.work_order_id,
        operation_code: o.operation_code,
        quantity: D(o.rework),
        uom: order.uom,
        rate: hourly,
        amount: v,
        currency: base,
        method: 'estimated',
        notes:
          v === null
            ? 'Not estimated: routing run time or rate missing'
            : 'Estimate: rework units × run time × rates',
      }),
    );
  }

  // -- completeness and persistence --------------------------------------------------------------------------
  const hasErrors = issues.some((i) => i.severity === 'error');
  const completeness: Completeness =
    actualTotal === null ? 'incomplete' : incomplete.size > 0 || hasErrors ? 'partial' : 'complete';
  const costPerUnit = div(actualTotal, good.gt(0) ? good : null);
  const varianceVsStd = actualTotal !== null && standard ? actualTotal.minus(standard.total) : null;
  const varianceVsPlanned =
    actualTotal !== null && plannedTotal !== null ? actualTotal.minus(plannedTotal) : null;
  const activity = [
    ...materials.map((m) => toDate(m.occurred_at).getTime()),
    ...labor.map((l) => toDate(l.completed_at).getTime()),
    ...outputs.flatMap((o) => [toDate(o.first_at).getTime(), toDate(o.last_at).getTime()]),
    ...workOrders.flatMap((w) =>
      [w.actual_start_at, w.actual_end_at].filter(Boolean).map((v) => toDate(v).getTime()),
    ),
  ];
  const activityFrom = activity.length ? new Date(Math.min(...activity)) : null;
  const activityTo = activity.length ? new Date(Math.max(...activity)) : null;
  const a = (v: Decimal | null) => (v === null ? null : amount(v));

  const materialVarianceRows = mVar.map((v) => ({
    item_id: v.itemId,
    substitute: v.substitute,
    actual_quantity: v.actualQuantity.toFixed(),
    standard_quantity: fmtN(v.standardQuantity?.toDecimalPlaces(6) ?? null),
    actual_cost: fmtN(a(v.actualCost)),
    actual_unit_cost: fmtN(v.actualUnitCost?.toDecimalPlaces(6) ?? null),
    standard_price: fmtN(v.standardPrice?.toDecimalPlaces(6) ?? null),
    price_variance: fmtN(a(v.priceVariance)),
    usage_variance: fmtN(a(v.usageVariance)),
  }));
  const result = {
    order_status: order.status,
    currency: base,
    planned_quantity: order.planned_quantity,
    finished_good_quantity: good.toFixed(),
    scrap_quantity: scrap.toFixed(),
    rework_quantity: reworkQty.toFixed(),
    actual: Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, fmtN(a(v))])),
    actual_total: fmtN(a(actualTotal)),
    standard: standard
      ? Object.fromEntries(Object.entries(standard).map(([k, v]) => [k, fmtN(a(v))]))
      : null,
    planned: planned
      ? Object.fromEntries(Object.entries(planned).map(([k, v]) => [k, fmtN(a(v))]))
      : null,
    scrap_loss: fmtN(a(scrapAmount)),
    rework_estimated: fmtN(a(reworkTotal)),
    completeness,
    incomplete: [...incomplete].sort(),
    materialVarianceRows,
    laborVariances,
  };
  const inputs = {
    order: { id: order.id, version: order.version, status: order.status },
    material_facts: materials.length,
    labor_facts: labor.length,
    output_groups: outputs.length,
    work_orders: workOrders.length,
    machines: machineIds,
    rates: [...new Set(lines.map((l) => l.rate_id).filter(Boolean))].sort(),
    standard_cost_id: std?.id ?? null,
    allocations: allocations.map((x) => x.id).sort(),
    adjustments: adjustments.map((x) => x.id).sort(),
    policy_version: policy.version,
    lines: lines.map((l) => [
      l.component,
      l.source_id,
      l.machine_id,
      l.employee_id,
      l.item_id,
      fmtN(l.quantity),
      fmtN(a(l.amount)),
    ]),
    result,
  };
  const status: CalculationRunStatus =
    completeness === 'complete' ? 'completed' : 'partially_completed';
  const issueCount = await syncIssues(
    env,
    { siteId: order.site_id, type: 'production_order', id: order.id, runId },
    issues,
  );
  const outcome = await finishRun(env, runId, { status, inputs, issueCount });
  if (!outcome.changed) return { ok: true, runId, status: 'superseded', changed: false };

  await env.tx.execute(sql`
    UPDATE cost_performance.production_cost_result SET is_current = false WHERE order_id = ${order.id} AND is_current`);
  const resultId = uuid7();
  await env.tx.execute(sql`
    INSERT INTO cost_performance.production_cost_result (id, tenant_id, site_id, run_id, order_id, item_id, is_current,
      order_status, currency, planned_quantity, finished_good_quantity, scrap_quantity, rework_quantity,
      actual_material, actual_labor, actual_machine, actual_overhead, actual_adjustment, actual_total,
      std_material, std_labor, std_machine, std_overhead, std_total,
      planned_material, planned_labor, planned_machine, planned_total,
      cost_per_unit, standard_cost_per_unit, variance_vs_standard, variance_vs_planned, scrap_loss, rework_estimated,
      completeness, incomplete_components, issue_count, material_variances, labor_variances,
      activity_from, activity_to, calculated_at)
    VALUES (${resultId}, ${env.tenantId}, ${order.site_id}, ${runId}, ${order.id}, ${order.item_id}, true,
      ${order.status}, ${base}, ${order.planned_quantity}, ${good.toFixed()}, ${scrap.toFixed()}, ${reworkQty.toFixed()},
      ${fmtN(a(actual.material))}, ${fmtN(a(actual.labor))}, ${fmtN(a(actual.machine))}, ${fmtN(a(actual.overhead))},
      ${fmtN(a(actual.adjustment))}, ${fmtN(a(actualTotal))},
      ${fmtN(a(standard?.material ?? null))}, ${fmtN(a(standard?.labor ?? null))}, ${fmtN(a(standard?.machine ?? null))},
      ${fmtN(a(standard?.overhead ?? null))}, ${fmtN(a(standard?.total ?? null))},
      ${fmtN(a(planned?.material ?? null))}, ${fmtN(a(planned?.labor ?? null))}, ${fmtN(a(planned?.machine ?? null))},
      ${fmtN(a(plannedTotal))},
      ${fmtN(costPerUnit?.toDecimalPlaces(6) ?? null)}, ${fmtN(stdPerUnit?.toDecimalPlaces(6) ?? null)},
      ${fmtN(a(varianceVsStd))}, ${fmtN(a(varianceVsPlanned))}, ${fmtN(a(scrapAmount))}, ${fmtN(a(reworkTotal))},
      ${completeness}, ${textList([...incomplete].sort())}, ${issueCount},
      ${JSON.stringify(materialVarianceRows)}::jsonb, ${JSON.stringify(laborVariances)}::jsonb,
      ${activityFrom}, ${activityTo}, ${env.now})`);
  await insertLines(env, order.site_id, runId, resultId, order.id, lines);

  const record = CostRecord.of('ProductionCost', 'production_cost', {
    id: order.id,
    tenant_id: env.tenantId,
  });
  record.event(
    'calculated',
    env.now,
    {
      order_id: order.id,
      order_number: order.order_number,
      run_id: runId,
      currency: base,
      actual_total: fmtN(a(actualTotal)),
      standard_total: fmtN(a(standard?.total ?? null)),
      planned_total: fmtN(a(plannedTotal)),
      cost_per_unit: fmtN(costPerUnit?.toDecimalPlaces(6) ?? null),
      completeness,
      incomplete_components: [...incomplete].sort(),
    },
    order.site_id,
  );
  if (varianceVsStd !== null && standard && standard.total.gt(0) && completeness === 'complete') {
    const pct = varianceVsStd.dividedBy(standard.total).times(100);
    if (pct.abs().gt(policy.variance_threshold_pct)) {
      record.event(
        'variance_detected',
        env.now,
        {
          order_id: order.id,
          order_number: order.order_number,
          run_id: runId,
          variance: fmtN(a(varianceVsStd)),
          variance_pct: pct.toDecimalPlaces(2).toFixed(),
          threshold_pct: policy.variance_threshold_pct,
        },
        order.site_id,
      );
    }
  }
  env.sink(record);
  return { ok: true, runId, status, changed: true };
}

async function insertLines(
  env: Env,
  siteId: string,
  runId: string,
  resultId: string,
  orderId: string,
  lines: readonly Line[],
) {
  for (let i = 0; i < lines.length; i += 200) {
    const chunk = lines.slice(i, i + 200);
    await env.tx.execute(sql`
      INSERT INTO cost_performance.cost_line (id, tenant_id, site_id, run_id, result_id, order_id, cost_type, component,
        classification, is_analysis, operation_code, machine_id, workstation_id, employee_id, item_id, lot_id,
        source_type, source_id, source_ref, quantity, uom, rate, amount, currency, method, rate_id, occurred_at, notes)
      VALUES ${sql.join(
        chunk.map(
          (
            l,
          ) => sql`(${uuid7()}, ${env.tenantId}, ${siteId}, ${runId}, ${resultId}, ${orderId}, ${l.cost_type},
            ${l.component}, ${l.classification}, ${l.is_analysis}, ${l.operation_code}, ${l.machine_id},
            ${l.workstation_id}, ${l.employee_id}, ${l.item_id}, ${l.lot_id}, ${l.source_type}, ${l.source_id},
            ${l.source_ref}, ${fmtN(l.quantity?.toDecimalPlaces(6) ?? null)}, ${l.uom},
            ${fmtN(l.rate?.toDecimalPlaces(6) ?? null)}, ${fmtN(l.amount === null ? null : amount(l.amount))},
            ${l.currency}, ${l.method}, ${l.rate_id}, ${l.occurred_at}, ${l.notes})`,
        ),
        sql`, `,
      )}`);
  }
}

// -- command ----------------------------------------------------------------------------------------------
const SYNC_LIMIT = 50;

export const CalculateOrderCosts = defineCommand({
  type: 'cost_performance.CalculateOrderCosts.v1',
  permission: null,
  schema: CalculateOrderCostsBody,
  async handle(b, ctx) {
    const env = commandEnv(ctx);
    const reason = b.reason?.trim() || 'manual';
    const out: CalculationResultSummary = { runs: [], queued: 0 };
    if (b.order_ids?.length) {
      for (const id of [...new Set(b.order_ids)].slice(0, SYNC_LIMIT)) {
        const o = await one<{ site_id: string; order_number: string }>(
          ctx.tx,
          sql`SELECT site_id, order_number FROM cost_performance.production_order_ref WHERE id = ${id}`,
        );
        if (!o)
          throw invalid('ORDER_NOT_FOUND', 'Production order not synchronized yet', 'order_ids');
        authorize(ctx.principal, P.CALCULATION_RUN, o.site_id);
        const allowClosed =
          ctx.principal.can(P.PERIOD_RECALCULATE_CLOSED, o.site_id) && Boolean(b.reason?.trim());
        const r = await calculateOrder(env, id, { reason, allowClosed });
        if (!r.ok && r.reason === 'PERIOD_CLOSED') {
          throw conflict(
            'PERIOD_CLOSED',
            `Order ${o.order_number} is in the closed period ${r.period}: recalculating needs the closed-period permission and a reason`,
            { period: r.period },
          );
        }
        if (r.ok) out.runs.push({ id: r.runId, subject_id: id, status: r.status });
      }
      ctx.audit({
        resourceType: 'production_cost',
        resourceId: ctx.tenantId,
        changes: { orders: { from: null, to: b.order_ids as never } },
      });
      return out;
    }
    authorize(ctx.principal, P.CALCULATION_RUN, b.site_id!);
    const from = new Date(Date.parse(`${b.from}T00:00:00Z`) - 14 * 3_600_000);
    const to = new Date(Date.parse(`${b.to}T00:00:00Z`) + 38 * 3_600_000);
    const orders = await rows<{ id: string }>(
      ctx.tx,
      sql`SELECT id FROM cost_performance.production_order_ref
           WHERE site_id = ${b.site_id} AND actual_start_at IS NOT NULL AND actual_start_at < ${to}
             AND COALESCE(actual_end_at, ${ctx.now}) >= ${from}
           LIMIT 5000`,
    );
    for (const o of orders)
      await enqueue(env, 'production_order', o.id, reason, { siteId: b.site_id });
    out.queued = orders.length;
    ctx.audit({
      resourceType: 'production_cost',
      resourceId: b.site_id!,
      changes: {
        queued: { from: null, to: orders.length },
        from: { from: null, to: b.from! },
        to: { from: null, to: b.to! },
      },
    });
    return out;
  },
});

// -- read views --------------------------------------------------------------------------------------------
interface ResultRow {
  id: string;
  site_id: string;
  run_id: string;
  order_id: string;
  item_id: string;
  order_status: string;
  currency: string;
  planned_quantity: string;
  finished_good_quantity: string;
  scrap_quantity: string;
  rework_quantity: string;
  actual_material: string | null;
  actual_labor: string | null;
  actual_machine: string | null;
  actual_overhead: string | null;
  actual_adjustment: string | null;
  actual_total: string | null;
  std_material: string | null;
  std_labor: string | null;
  std_machine: string | null;
  std_overhead: string | null;
  std_total: string | null;
  planned_material: string | null;
  planned_labor: string | null;
  planned_machine: string | null;
  planned_total: string | null;
  cost_per_unit: string | null;
  standard_cost_per_unit: string | null;
  variance_vs_standard: string | null;
  variance_vs_planned: string | null;
  scrap_loss: string | null;
  rework_estimated: string | null;
  completeness: Completeness;
  incomplete_components: string[];
  issue_count: number;
  material_variances: (Omit<MaterialVariance, 'item'> & { item_id: string })[];
  labor_variances: LaborVariance[];
  activity_from: unknown;
  activity_to: unknown;
  calculated_at: unknown;
  order_number: string | null;
}

export const RESULT_COLUMNS = sql`r.id, r.site_id, r.run_id, r.order_id, r.item_id, r.order_status, r.currency,
  r.planned_quantity::text, r.finished_good_quantity::text, r.scrap_quantity::text, r.rework_quantity::text,
  r.actual_material::text, r.actual_labor::text, r.actual_machine::text, r.actual_overhead::text,
  r.actual_adjustment::text, r.actual_total::text, r.std_material::text, r.std_labor::text, r.std_machine::text,
  r.std_overhead::text, r.std_total::text, r.planned_material::text, r.planned_labor::text, r.planned_machine::text,
  r.planned_total::text, r.cost_per_unit::text, r.standard_cost_per_unit::text, r.variance_vs_standard::text,
  r.variance_vs_planned::text, r.scrap_loss::text, r.rework_estimated::text, r.completeness,
  r.incomplete_components, r.issue_count, r.material_variances, r.labor_variances, r.activity_from,
  r.activity_to, r.calculated_at, o.order_number`;
export const RESULT_FROM = sql`cost_performance.production_cost_result r
  LEFT JOIN cost_performance.production_order_ref o ON o.id = r.order_id`;

const t = (v: string | null) => (v === null ? null : new Decimal(v).toFixed());
const amounts = (r: ResultRow, prefix: 'actual' | 'std' | 'planned'): ComponentAmounts => {
  const g = (k: string) =>
    t((r as unknown as Record<string, string | null>)[`${prefix}_${k}`] ?? null);
  return {
    material: g('material'),
    labor: g('labor'),
    machine: g('machine'),
    overhead: prefix === 'planned' ? null : g('overhead'),
    adjustment: prefix === 'actual' ? g('adjustment') : null,
    total: g('total'),
  };
};

export async function summaries(
  db: Queryable,
  list: ResultRow[],
): Promise<ProductionCostSummary[]> {
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  return list.map((r) => {
    const actualTotal = Dn(r.actual_total);
    const stdTotal = Dn(r.std_total);
    const variance = Dn(r.variance_vs_standard);
    const scrap = Dn(r.scrap_loss);
    const rework = Dn(r.rework_estimated);
    return {
      order_id: r.order_id,
      order_number: r.order_number ?? '?',
      site_id: r.site_id,
      item: item(r.item_id) as Ref,
      order_status: r.order_status,
      currency: r.currency,
      planned_quantity: t(r.planned_quantity)!,
      finished_good_quantity: t(r.finished_good_quantity)!,
      scrap_quantity: t(r.scrap_quantity)!,
      rework_quantity: t(r.rework_quantity)!,
      actual: amounts(r, 'actual'),
      standard: r.std_total === null ? null : amounts(r, 'std'),
      planned:
        r.planned_total === null && r.planned_material === null ? null : amounts(r, 'planned'),
      cost_per_unit: t(r.cost_per_unit),
      standard_cost_per_unit: t(r.standard_cost_per_unit),
      variance_vs_standard: t(r.variance_vs_standard),
      variance_vs_standard_pct:
        variance !== null && stdTotal !== null && stdTotal.gt(0)
          ? variance.dividedBy(stdTotal).times(100).toDecimalPlaces(2).toFixed()
          : null,
      variance_vs_planned: t(r.variance_vs_planned),
      cost_efficiency_pct:
        actualTotal !== null && stdTotal !== null && actualTotal.gt(0)
          ? stdTotal.dividedBy(actualTotal).times(100).toDecimalPlaces(2).toFixed()
          : null,
      scrap_loss: t(r.scrap_loss),
      rework_estimated: t(r.rework_estimated),
      copq: scrap !== null && rework !== null ? scrap.plus(rework).toFixed() : null,
      completeness: r.completeness,
      incomplete_components: r.incomplete_components,
      issue_count: r.issue_count,
      run_id: r.run_id,
      calculated_at: iso(r.calculated_at),
      activity_from: isoOrNull(r.activity_from),
      activity_to: isoOrNull(r.activity_to),
    };
  });
}

export async function listOrderCosts(db: Queryable, q: z.output<typeof ProductionCostListQuery>) {
  const statuses = csv(q.order_status);
  const order =
    q.sort === 'total'
      ? sql`r.actual_total DESC NULLS LAST, r.id DESC`
      : q.sort === 'variance'
        ? sql`abs(r.variance_vs_standard) DESC NULLS LAST, r.id DESC`
        : q.sort === 'unit_cost'
          ? sql`r.cost_per_unit DESC NULLS LAST, r.id DESC`
          : sql`r.calculated_at DESC, r.id DESC`;
  const offset = q.sort === 'recent' ? 0 : Number(q.cursor ?? 0) || 0;
  const list = await rows<ResultRow>(
    db,
    sql`SELECT ${RESULT_COLUMNS} FROM ${RESULT_FROM}
        WHERE ${where([
          sql`r.is_current`,
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          q.item_id ? sql`r.item_id = ${q.item_id}` : null,
          statuses.length ? sql`r.order_status = ANY(${textList(statuses)})` : null,
          q.completeness ? sql`r.completeness = ${q.completeness}` : null,
          q.q ? sql`o.order_number ILIKE ${`%${q.q.replace(/[%_\\]/g, '\\$&')}%`}` : null,
          q.from ? sql`r.activity_to >= ${q.from}::date` : null,
          q.to ? sql`r.activity_from < (${q.to}::date + 1)` : null,
          q.sort === 'recent' ? cursorWhere(q.cursor, 'r.calculated_at') : null,
        ])}
        ORDER BY ${order} LIMIT ${q.limit + 1} OFFSET ${offset}`,
  );
  const views = await summaries(db, list);
  if (q.sort !== 'recent') {
    const more = views.length > q.limit;
    return { items: views.slice(0, q.limit), next_cursor: more ? String(offset + q.limit) : null };
  }
  const withIds = views.map((v, i) => ({ ...v, id: list[i]!.id }));
  const p = page(withIds, q.limit, (v) => v.calculated_at);
  return { items: p.items.map(({ id: _id, ...v }) => v), next_cursor: p.next_cursor };
}

interface LineRow {
  id: string;
  cost_type: CpCostLine['cost_type'];
  component: CostComponent;
  classification: CostClassification;
  is_analysis: boolean;
  operation_code: string | null;
  machine_id: string | null;
  employee_id: string | null;
  item_id: string | null;
  lot_id: string | null;
  source_type: string;
  source_id: string | null;
  source_ref: string | null;
  quantity: string | null;
  uom: string | null;
  rate: string | null;
  amount: string | null;
  currency: string;
  method: string;
  rate_id: string | null;
  occurred_at: unknown;
  notes: string | null;
}

/**
 * Order cost detail. Without `cost_breakdown.read` only the summary is useful (lines are empty);
 * without `labor_cost.read` labor lines are dropped; without `compensation.view` labor is shown per
 * operation (rule 16).
 */
export async function getOrderCost(
  db: Queryable,
  orderId: string,
  principal: Principal,
  adjustmentsOf: (db: Queryable, orderId: string) => Promise<ProductionCostDetail['adjustments']>,
): Promise<ProductionCostDetail> {
  const r = await one<ResultRow>(
    db,
    sql`SELECT ${RESULT_COLUMNS} FROM ${RESULT_FROM} WHERE r.order_id = ${orderId} AND r.is_current`,
  );
  if (!r) throw notFound('COST_NOT_CALCULATED', 'The order has no cost calculation yet');
  const summary = (await summaries(db, [r]))[0]!;
  const breakdown = principal.can(P.BREAKDOWN_READ, r.site_id);
  const laborVisible = principal.can(P.LABOR_READ, r.site_id);
  const masked = !principal.can(P.COMPENSATION_VIEW, r.site_id);
  let list = breakdown
    ? await rows<LineRow>(
        db,
        sql`SELECT id, cost_type, component, classification, is_analysis, operation_code, machine_id, employee_id,
              item_id, lot_id, source_type, source_id, source_ref, quantity::text, uom, rate::text, amount::text,
              currency, method, rate_id, occurred_at, notes
            FROM cost_performance.cost_line WHERE result_id = ${r.id}
            ORDER BY component, occurred_at NULLS LAST, id`,
      )
    : [];
  if (!laborVisible) list = list.filter((l) => l.component !== 'labor');
  if (masked) {
    const byOp = new Map<string, LineRow>();
    const rest: LineRow[] = [];
    for (const l of list) {
      if (l.component !== 'labor') {
        rest.push(l);
        continue;
      }
      const key = l.operation_code ?? '';
      const g = byOp.get(key);
      if (!g) {
        byOp.set(key, {
          ...l,
          id: `${r.id}:${key}`,
          employee_id: null,
          rate: null,
          rate_id: null,
          source_id: null,
          notes: null,
          source_type: 'operation',
        });
      } else {
        g.quantity = fmtN(D(g.quantity).plus(D(l.quantity)));
        g.amount =
          g.amount === null || l.amount === null ? null : D(g.amount).plus(l.amount).toFixed();
      }
    }
    list = [...rest, ...byOp.values()];
  }
  const { item, machine, employee } = await manyRefs(db, {
    items: [...list.map((l) => l.item_id), ...r.material_variances.map((v) => v.item_id)],
    machines: list.map((l) => l.machine_id),
    employees: masked ? [] : list.map((l) => l.employee_id),
  });
  const lines: CpCostLine[] = list.map((l) => ({
    ...l,
    machine: machine(l.machine_id),
    employee: masked ? null : employee(l.employee_id),
    item: item(l.item_id),
    quantity: t(l.quantity),
    rate: t(l.rate),
    amount: t(l.amount),
    occurred_at: isoOrNull(l.occurred_at),
  }));
  for (const l of lines) delete (l as unknown as Record<string, unknown>).machine_id;
  for (const l of lines) delete (l as unknown as Record<string, unknown>).employee_id;
  for (const l of lines) delete (l as unknown as Record<string, unknown>).item_id;
  return {
    ...summary,
    lines,
    material_variances: breakdown
      ? r.material_variances.map(({ item_id, ...v }) => ({ ...v, item: item(item_id) as Ref }))
      : [],
    labor_variances: laborVisible ? r.labor_variances : [],
    labor_masked: masked,
    issues: await subjectIssues(db, 'production_order', orderId),
    run: await getRun(db, r.run_id),
    adjustments: await adjustmentsOf(db, orderId),
  };
}

export async function orderHistory(
  db: Queryable,
  orderId: string,
): Promise<ProductionCostHistoryEntry[]> {
  const list = await rows<{
    run_id: string;
    status: ProductionCostHistoryEntry['status'];
    reason: string | null;
    started_at: unknown;
    completed_at: unknown;
    is_current: boolean | null;
    actual_total: string | null;
    cost_per_unit: string | null;
    completeness: Completeness | null;
    input_digest: string | null;
  }>(
    db,
    sql`SELECT c.id AS run_id, c.status, c.reason, c.started_at, c.completed_at, r.is_current, r.actual_total::text,
          r.cost_per_unit::text, r.completeness, c.input_digest
        FROM cost_performance.calculation_run c
        LEFT JOIN cost_performance.production_cost_result r ON r.run_id = c.id
        WHERE c.run_type = 'production_order_cost' AND c.subject_id = ${orderId}
        ORDER BY c.started_at DESC LIMIT 100`,
  );
  return list.map((x) => ({
    run_id: x.run_id,
    status: x.status,
    reason: x.reason,
    calculated_at: iso(x.completed_at ?? x.started_at),
    is_current: Boolean(x.is_current),
    actual_total: t(x.actual_total),
    cost_per_unit: t(x.cost_per_unit),
    completeness: x.completeness ?? 'incomplete',
    input_digest: x.input_digest,
  }));
}

/** The plant of an order (for authorization); null when not synchronized. */
export const orderSite = async (db: Queryable, orderId: string) =>
  (
    await one<{ site_id: string }>(
      db,
      sql`SELECT site_id FROM cost_performance.production_order_ref WHERE id = ${orderId}`,
    )
  )?.site_id ?? null;
