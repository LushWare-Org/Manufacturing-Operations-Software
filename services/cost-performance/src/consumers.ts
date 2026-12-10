/**
 * Event consumers of cost-performance-service (plan §8.2). Facts are idempotent on their source
 * keys (inbox + unique keys), projections are version- or time-guarded; every change that feeds a
 * calculation queues its subject (order, machine-day) for recalculation by the maintenance job.
 *
 *   organization / product-definition / resources state      → reference projections
 *   production order + work order state, production records  → refs, production_output_fact
 *   inventory stock issued / received / reversed, item settings → material_cost_fact, price points, item_cost_ref
 *   workforce employee state, task completed, working time   → employee_ref, labor_time_fact, attendance_time_fact
 *   resources machine status / corrections / meter readings  → machine_status_point, downtime registry, energy
 *   maintenance work orders, labor, materials, costs, downtime → maintenance refs and cost facts, registry links
 *   quality defects                                          → quality_defect_ref
 *   planning schedule published / released                   → schedule_ref, schedule_operation_ref
 *   finance exchange rates, standard costs, period closings,
 *     posted adjustments and overhead (§8.4)                 → the same records, source finance
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BomStateData,
  DowntimeEventData,
  EmployeeStateData,
  FINANCE_EVENTS,
  FINANCE_TOPICS,
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  ItemStateData,
  MACHINE_EVENTS,
  MACHINE_TOPICS,
  MAINTENANCE_EVENTS,
  MAINTENANCE_TOPICS,
  MANUFACTURING_DEFINITION_EVENTS,
  MANUFACTURING_DEFINITION_TOPICS,
  MachineStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  QUALITY_EVENTS,
  QUALITY_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  RoutingStateData,
  SiteStateData,
  StatusIntervalCorrectedData,
  WORKFORCE_EVENTS,
  WORKFORCE_TOPICS,
  WorkCenterStateData,
  WorkOrderStateData,
  WorkstationStateData,
  type CloudEvent,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  EventConsumer,
  referenceHandler,
  upsertReference,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { enqueue, enqueueMachineDays, loadPolicy } from './application/common';
import { onIntervalCorrected, onMaintenanceDowntime, onStatusChange } from './application/downtime';
import { OutboxSink, systemEnv, type Env } from './application/events';
import {
  onFinanceCostAdjustment,
  onFinanceExchangeRate,
  onFinanceOverhead,
  onFinancePeriodClosed,
  onFinanceStandardCost,
} from './application/finance';
import { onSchedulePublished, onScheduleReleased } from './application/schedules';
import { machinesOfWorkstations } from './application/ledger';
import { one, rows } from './infrastructure/sql';
import {
  bomRefTable,
  employeeRefTable,
  itemRefTable,
  machineRefTable,
  productionOrderRefTable,
  routingRefTable,
  siteRefTable,
  workCenterRefTable,
  workOrderRefTable,
  workstationRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'cost_performance.reference-data';
export const PRODUCTION_CONSUMER = 'cost_performance.production';
export const INVENTORY_CONSUMER = 'cost_performance.inventory';
export const WORKFORCE_CONSUMER = 'cost_performance.workforce';
export const RESOURCES_CONSUMER = 'cost_performance.resources';
export const MAINTENANCE_CONSUMER = 'cost_performance.maintenance';
export const QUALITY_CONSUMER = 'cost_performance.quality';
export const PLANNING_CONSUMER = 'cost_performance.planning';
export const FINANCE_CONSUMER = 'cost_performance.finance';

/** Movement types whose order-linked entries are material consumption (rule 4). */
export const MATERIAL_MOVEMENTS = ['production_issue', 'material_issue', 'material_return'];

const dateOrNull = (v: string | null | undefined) => (v ? new Date(v) : null);
const at = (event: CloudEvent) => new Date(event.time);

/** Runs `fn` with a system environment and flushes the events it records through the outbox. */
function withOutbox(
  db: Database,
  fn: (env: Env, event: CloudEvent) => Promise<unknown>,
): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const now = new Date();
    const outbox = new OutboxSink();
    await fn(systemEnv(tx, event.tenantid, now, outbox.sink), event);
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

const plain =
  (fn: (env: Env, event: CloudEvent) => Promise<unknown>): EventHandler =>
  async (event, tx) => {
    await fn(
      systemEnv(tx, event.tenantid, new Date(), () => undefined),
      event,
    );
  };

// -- reference projections -----------------------------------------------------------------------------
export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const s = SiteStateData.parse(data);
  return { code: s.code, name: s.name, timeZone: s.time_zone, status: s.status };
});

export const itemRefHandler = referenceHandler(itemRefTable, (data) => {
  const i = ItemStateData.parse(data);
  return {
    code: i.code,
    name: i.name,
    itemType: i.item_type,
    baseUom: i.base_uom.toUpperCase(),
    status: i.status,
  };
});

export const workCenterRefHandler = referenceHandler(workCenterRefTable, (data) => {
  const w = WorkCenterStateData.parse(data);
  return { siteId: w.site_id, code: w.code, name: w.name, status: w.status };
});

export const workstationRefHandler = referenceHandler(workstationRefTable, (data) => {
  const w = WorkstationStateData.parse(data);
  return {
    siteId: w.site_id,
    workCenterId: w.work_center_id,
    productionLineId: w.production_line_id,
    code: w.code,
    name: w.name,
    status: w.status,
  };
});

export const machineRefHandler = referenceHandler(machineRefTable, (data) => {
  const m = MachineStateData.parse(data);
  return {
    siteId: m.site_id,
    machineCode: m.machine_code,
    name: m.name,
    categoryId: m.category_id,
    workCenterId: m.work_center_id,
    productionLineId: m.production_line_id,
    lifecycleStatus: m.lifecycle_status,
    workstations: m.workstations,
  };
});

export const routingRefHandler = referenceHandler(routingRefTable, (data) => {
  const r = RoutingStateData.parse(data);
  return {
    itemId: r.item_id,
    siteId: r.site_id,
    routingNumber: r.routing_number,
    revision: r.revision,
    status: r.status,
    operations: r.operations,
  };
});

export const bomRefHandler = referenceHandler(bomRefTable, (data) => {
  const b = BomStateData.parse(data);
  return {
    itemId: b.item_id,
    siteId: b.site_id,
    bomNumber: b.bom_number,
    revision: b.revision,
    baseQuantity: b.base_quantity,
    status: b.status,
    lines: b.lines,
  };
});

export const employeeRefHandler = referenceHandler(employeeRefTable, (data) => {
  const e = EmployeeStateData.parse(data);
  return {
    employeeNumber: e.employee_number,
    displayName: e.display_name,
    employmentStatus: e.employment_status,
    primarySiteId: e.primary_site_id,
    jobTitleId: e.job_title_id,
    departmentId: e.department_id,
  };
});

// -- production ----------------------------------------------------------------------------------------
export async function onOrderState(env: Env, event: CloudEvent) {
  const o = ProductionOrderStateData.parse(event.data);
  const before = await one<{ version: number }>(
    env.tx,
    sql`SELECT version FROM cost_performance.production_order_ref WHERE id = ${event.aggregateid}`,
  );
  if (before && before.version >= event.aggregateversion) return;
  await upsertReference(env.tx as Tx, productionOrderRefTable, event, () => ({
    siteId: o.site_id,
    orderNumber: o.order_number,
    itemId: o.item_id,
    uom: o.uom,
    status: o.status,
    plannedQuantity: o.planned_quantity,
    releasedQuantity: o.released_quantity,
    finishedGoodQuantity: o.finished_good_quantity,
    scrapQuantity: o.scrap_quantity,
    bomId: o.bom_id,
    routingId: o.routing_id,
    plannedStartAt: dateOrNull(o.planned_start_at),
    plannedEndAt: dateOrNull(o.planned_end_at),
    actualStartAt: dateOrNull(o.actual_start_at),
    actualEndAt: dateOrNull(o.actual_end_at),
  }));
  // only orders that have started can have cost
  if (
    o.actual_start_at ||
    o.status === 'in_progress' ||
    o.status === 'completed' ||
    o.status === 'closed'
  ) {
    await enqueue(env, 'production_order', o.order_id, `order ${o.status}`, {
      siteId: o.site_id,
      delayMs: 5_000,
    });
  }
}

export async function onWorkOrderState(env: Env, event: CloudEvent) {
  const w = WorkOrderStateData.parse(event.data);
  const before = await one<{ version: number }>(
    env.tx,
    sql`SELECT version FROM cost_performance.work_order_ref WHERE id = ${event.aggregateid}`,
  );
  if (before && before.version >= event.aggregateversion) return;
  await upsertReference(env.tx as Tx, workOrderRefTable, event, () => ({
    siteId: w.site_id,
    orderId: w.order_id,
    operationId: w.operation_id,
    workOrderNumber: w.work_order_number,
    workCenterId: w.work_center_id,
    workstationId: w.workstation_id,
    status: w.status,
    plannedQuantity: w.planned_quantity,
    actualStartAt: dateOrNull(w.actual_start_at),
    actualEndAt: dateOrNull(w.actual_end_at),
  }));
  if (w.actual_start_at) {
    await enqueue(env, 'production_order', w.order_id, `work order ${w.status}`, {
      siteId: w.site_id,
      delayMs: 5_000,
    });
  }
}

const RecordData = z.looseObject({
  record_id: z.string(),
  record_type: z.string(),
  order_id: z.string(),
  operation_id: z.string(),
  work_order_id: z.string(),
  workstation_id: z.string().nullish(),
  good_quantity: z.string(),
  scrap_quantity: z.string(),
  rework_quantity: z.string(),
  scrap_reason: z.string().nullish(),
  occurred_at: z.string(),
  reverses_record_id: z.string().nullish(),
  operation_code: z.string().nullish(),
  item_id: z.string().nullish(),
});

/** Production records (and their reversals, which carry negated quantities) → output facts. */
export async function onProductionRecord(env: Env, event: CloudEvent) {
  const r = RecordData.parse(event.data);
  const siteId = event.siteid ?? (await orderSite(env, r.order_id));
  if (!siteId) throw new Error(`production record ${r.record_id} without plant`);
  const occurred = new Date(r.occurred_at);
  const inserted = await env.tx.execute(sql`
    INSERT INTO cost_performance.production_output_fact (id, tenant_id, site_id, record_type, order_id, operation_id,
      operation_code, work_order_id, workstation_id, item_id, good_quantity, scrap_quantity, rework_quantity,
      scrap_reason, reverses_record_id, occurred_at, recorded_at)
    VALUES (${r.record_id}, ${env.tenantId}, ${siteId}, ${r.record_type}, ${r.order_id}, ${r.operation_id},
      ${r.operation_code ?? null}, ${r.work_order_id}, ${r.workstation_id ?? null}, ${r.item_id ?? null},
      ${r.good_quantity}, ${r.scrap_quantity}, ${r.rework_quantity}, ${r.scrap_reason ?? null},
      ${r.reverses_record_id ?? null}, ${occurred}, ${env.now})
    ON CONFLICT (id) DO NOTHING`);
  if ((inserted.rowCount ?? 0) === 0) return;
  await enqueue(env, 'production_order', r.order_id, 'production recorded', {
    siteId,
    delayMs: 5_000,
  });
  if (r.workstation_id) {
    for (const m of await machinesOfWorkstations(env.tx, [r.workstation_id])) {
      await enqueueMachineDays(env, m.id, occurred, occurred, 'production recorded');
    }
  }
}

async function orderSite(env: Env, orderId: string) {
  return (
    (
      await one<{ site_id: string }>(
        env.tx,
        sql`SELECT site_id FROM cost_performance.production_order_ref WHERE id = ${orderId}`,
      )
    )?.site_id ?? null
  );
}

// -- inventory -----------------------------------------------------------------------------------------
const StockData = z.looseObject({
  movement_id: z.string(),
  movement_number: z.string().nullish(),
  movement_type: z.string(),
  site_id: z.string(),
  is_reversal: z.boolean().nullish(),
  production_order_id: z.string().nullish(),
  occurred_at: z.string(),
  posted_at: z.string(),
  entries: z
    .array(
      z.looseObject({
        item_id: z.string(),
        location_id: z.string().nullish(),
        lot_id: z.string().nullish(),
        stock_status: z.string().nullish(),
        quantity: z.string(),
        unit_cost: z.string().nullish(),
        value: z.string().nullish(),
      }),
    )
    .default([]),
});

export async function onStockMovement(env: Env, event: CloudEvent) {
  const d = StockData.parse(event.data);
  const occurred = new Date(d.occurred_at);
  const posted = new Date(d.posted_at);
  const key = (i: number, e: (typeof d.entries)[number]) =>
    `${i}|${e.item_id}|${e.location_id ?? ''}|${e.lot_id ?? ''}|${e.stock_status ?? ''}`.slice(
      0,
      200,
    );
  // price history: receipts (and issues) with a unit cost
  for (const [i, e] of d.entries.entries()) {
    if (!e.unit_cost) continue;
    const isReceipt =
      d.movement_type === 'purchase_receipt' && Number(e.quantity) > 0 && !d.is_reversal;
    const isIssue =
      MATERIAL_MOVEMENTS.includes(d.movement_type) && Number(e.quantity) < 0 && !d.is_reversal;
    if (!isReceipt && !isIssue) continue;
    await env.tx.execute(sql`
      INSERT INTO cost_performance.material_price_point (id, tenant_id, site_id, item_id, source, movement_id,
        movement_number, entry_key, unit_cost, quantity, occurred_at, recorded_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${d.site_id}, ${e.item_id}, ${isReceipt ? 'receipt' : 'issue'}, ${d.movement_id},
        ${d.movement_number ?? null}, ${key(i, e)}, ${e.unit_cost}, ${e.quantity.replace('-', '')}, ${occurred}, ${env.now})
      ON CONFLICT (tenant_id, movement_id, entry_key, source) DO NOTHING`);
  }
  if (!d.production_order_id || !MATERIAL_MOVEMENTS.includes(d.movement_type)) return;
  let added = 0;
  for (const [i, e] of d.entries.entries()) {
    const r = await env.tx.execute(sql`
      INSERT INTO cost_performance.material_cost_fact (id, tenant_id, site_id, production_order_id, movement_id,
        movement_number, movement_type, entry_key, is_reversal, item_id, lot_id, quantity, unit_cost, value,
        occurred_at, posted_at, event_id, recorded_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${d.site_id}, ${d.production_order_id}, ${d.movement_id},
        ${d.movement_number ?? null}, ${d.movement_type}, ${key(i, e)}, ${d.is_reversal ?? false}, ${e.item_id},
        ${e.lot_id ?? null}, ${e.quantity}, ${e.unit_cost ?? null}, ${e.value ?? null}, ${occurred}, ${posted},
        ${event.id}, ${env.now})
      ON CONFLICT (tenant_id, movement_id, entry_key) DO NOTHING`);
    added += r.rowCount ?? 0;
  }
  if (added > 0) {
    await enqueue(env, 'production_order', d.production_order_id, `material ${d.movement_type}`, {
      siteId: d.site_id,
      delayMs: 5_000,
    });
  }
}

const ItemSettingsData = z.looseObject({
  item_id: z.string(),
  standard_cost: z.string().nullish(),
});

export async function onItemSettings(env: Env, event: CloudEvent) {
  const d = ItemSettingsData.parse(event.data);
  if (d.standard_cost === undefined) return; // producers before the field existed: nothing known
  await env.tx.execute(sql`
    INSERT INTO cost_performance.item_cost_ref (id, tenant_id, standard_cost, as_of, synced_at)
    VALUES (${d.item_id}, ${env.tenantId}, ${d.standard_cost}, ${at(event)}, ${env.now})
    ON CONFLICT (id) DO UPDATE SET standard_cost = excluded.standard_cost, as_of = excluded.as_of,
      synced_at = excluded.synced_at
    WHERE cost_performance.item_cost_ref.as_of <= excluded.as_of`);
}

// -- workforce -----------------------------------------------------------------------------------------
const TaskData = z.looseObject({
  assignment_id: z.string(),
  employee_id: z.string(),
  task_source: z.string().nullish(),
  work_order_id: z.string().nullish(),
  at: z.string(),
  worked_minutes: z.number().int().nullish(),
});

/** One fact per completed assignment, newer events win (time changed after completion). */
export async function onTaskCompleted(env: Env, event: CloudEvent) {
  const d = TaskData.parse(event.data);
  if (!d.work_order_id || d.worked_minutes === null || d.worked_minutes === undefined) return;
  const wo = await one<{ order_id: string; site_id: string }>(
    env.tx,
    sql`SELECT order_id, site_id FROM cost_performance.work_order_ref WHERE id = ${d.work_order_id}`,
  );
  const siteId = event.siteid ?? wo?.site_id;
  if (!siteId) return; // not a production work order known here
  const eventTime = at(event);
  await env.tx.execute(sql`
    INSERT INTO cost_performance.labor_time_fact (id, tenant_id, site_id, employee_id, task_source, work_order_id,
      worked_minutes, completed_at, event_time, recorded_at)
    VALUES (${d.assignment_id}, ${env.tenantId}, ${siteId}, ${d.employee_id}, ${d.task_source ?? null}, ${d.work_order_id},
      ${Math.max(0, d.worked_minutes)}, ${new Date(d.at)}, ${eventTime}, ${env.now})
    ON CONFLICT (id) DO UPDATE SET worked_minutes = excluded.worked_minutes, completed_at = excluded.completed_at,
      event_time = excluded.event_time, recorded_at = excluded.recorded_at
    WHERE cost_performance.labor_time_fact.event_time <= excluded.event_time`);
  if (wo)
    await enqueue(env, 'production_order', wo.order_id, 'task time recorded', {
      siteId,
      delayMs: 5_000,
    });
}

const WorkingTimeData = z.looseObject({
  working_time_record_id: z.string(),
  employee_id: z.string(),
  work_date: z.string(),
  worked_minutes: z.coerce.number().int().default(0),
  regular_minutes: z.coerce.number().int().default(0),
  overtime_minutes: z.coerce.number().int().default(0),
  night_minutes: z.coerce.number().int().default(0),
});

export async function onWorkingTime(env: Env, event: CloudEvent) {
  const d = WorkingTimeData.parse(event.data);
  const siteId =
    event.siteid ??
    (
      await one<{ primary_site_id: string }>(
        env.tx,
        sql`SELECT primary_site_id FROM cost_performance.employee_ref WHERE id = ${d.employee_id}`,
      )
    )?.primary_site_id;
  if (!siteId) return;
  await env.tx.execute(sql`
    INSERT INTO cost_performance.attendance_time_fact (id, tenant_id, site_id, employee_id, work_date, worked_minutes,
      regular_minutes, overtime_minutes, night_minutes, event_time, recorded_at)
    VALUES (${d.working_time_record_id}, ${env.tenantId}, ${siteId}, ${d.employee_id}, ${d.work_date}, ${d.worked_minutes},
      ${d.regular_minutes}, ${d.overtime_minutes}, ${d.night_minutes}, ${at(event)}, ${env.now})
    ON CONFLICT (id) DO UPDATE SET worked_minutes = excluded.worked_minutes, regular_minutes = excluded.regular_minutes,
      overtime_minutes = excluded.overtime_minutes, night_minutes = excluded.night_minutes,
      event_time = excluded.event_time, recorded_at = excluded.recorded_at
    WHERE cost_performance.attendance_time_fact.event_time <= excluded.event_time`);
  // orders with task time of the employee that day use the overtime share
  const orders = await rows<{ order_id: string }>(
    env.tx,
    sql`SELECT DISTINCT w.order_id FROM cost_performance.labor_time_fact l
        JOIN cost_performance.work_order_ref w ON w.id = l.work_order_id
        WHERE l.employee_id = ${d.employee_id} AND l.completed_at >= (${d.work_date}::date - 1)
          AND l.completed_at < (${d.work_date}::date + 2)`,
  );
  for (const o of orders)
    await enqueue(env, 'production_order', o.order_id, 'attendance recorded', {
      siteId,
      delayMs: 5_000,
    });
}

// -- resources -----------------------------------------------------------------------------------------
const StatusData = z.looseObject({
  machine_id: z.string(),
  from: z.string().nullish(),
  to: z.string(),
  source_type: z.string().nullish(),
  reason_code_id: z.string().nullish(),
  reason: z.string().nullish(),
});

async function machineSite(env: Env, machineId: string, event: CloudEvent) {
  return (
    event.siteid ??
    (
      await one<{ site_id: string }>(
        env.tx,
        sql`SELECT site_id FROM cost_performance.machine_ref WHERE id = ${machineId}`,
      )
    )?.site_id ??
    null
  );
}

export async function onMachineStatus(env: Env, event: CloudEvent) {
  const d = StatusData.parse(event.data);
  const siteId = await machineSite(env, d.machine_id, event);
  if (!siteId) throw new Error(`machine ${d.machine_id} not synchronized yet`);
  const when = at(event);
  const inserted = await env.tx.execute(sql`
    INSERT INTO cost_performance.machine_status_point (id, tenant_id, site_id, machine_id, at, status, source_type,
      reason_code_id, reason, event_id, recorded_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${d.machine_id}, ${when}, ${d.to}, ${d.source_type ?? null},
      ${d.reason_code_id ?? null}, ${d.reason ?? null}, ${event.id}, ${env.now})
    ON CONFLICT (tenant_id, machine_id, at) DO NOTHING`);
  if ((inserted.rowCount ?? 0) === 0) return;
  await onStatusChange(env, {
    machineId: d.machine_id,
    siteId,
    to: d.to,
    at: when,
    reasonCodeId: d.reason_code_id ?? null,
    reason: d.reason ?? null,
    eventId: event.id,
  });
  // the previous status lasted until now: every day since it started changes
  const prev = await one<{ at: unknown }>(
    env.tx,
    sql`SELECT at FROM cost_performance.machine_status_point WHERE machine_id = ${d.machine_id} AND at < ${when}
         ORDER BY at DESC LIMIT 1`,
  );
  await enqueueMachineDays(
    env,
    d.machine_id,
    prev ? new Date(prev.at as string) : when,
    when,
    'status changed',
  );
}

export async function onIntervalCorrection(env: Env, event: CloudEvent) {
  const d = StatusIntervalCorrectedData.parse(event.data);
  const siteId = await machineSite(env, d.machine_id, event);
  if (!siteId) throw new Error(`machine ${d.machine_id} not synchronized yet`);
  const start = new Date(d.started_at);
  const end = d.ended_at ? new Date(d.ended_at) : null;
  await env.tx.execute(sql`
    INSERT INTO cost_performance.machine_status_point (id, tenant_id, site_id, machine_id, at, status, source_type,
      reason_code_id, reason, event_id, corrected, recorded_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${d.machine_id}, ${start}, ${d.status}, 'correction',
      ${d.reason_code_id}, ${d.reason}, ${event.id}, true, ${env.now})
    ON CONFLICT (tenant_id, machine_id, at) DO UPDATE SET status = excluded.status,
      reason_code_id = excluded.reason_code_id, reason = excluded.reason, corrected = true,
      event_id = excluded.event_id, recorded_at = excluded.recorded_at`);
  await onIntervalCorrected(env, {
    machineId: d.machine_id,
    siteId,
    startedAt: start,
    endedAt: end,
    status: d.status,
    reason: d.reason,
  });
  await enqueueMachineDays(env, d.machine_id, start, end ?? env.now, 'status corrected');
}

const MeterData = z.looseObject({
  machine_id: z.string(),
  meter_id: z.string(),
  meter_code: z.string().nullish(),
  meter_type: z.string(),
  reading_type: z.string(),
  delta: z.union([z.string(), z.number()]).nullish(),
  unit: z.string().nullish(),
});

/** Energy meter consumption (delta since the previous reading) → energy facts. */
export async function onMeterReading(env: Env, event: CloudEvent) {
  const d = MeterData.parse(event.data);
  if (d.meter_type !== 'energy' || d.delta === null || d.delta === undefined) return;
  if (Number(d.delta) < 0) return; // meter replacement / rollover: not consumption
  const siteId = await machineSite(env, d.machine_id, event);
  if (!siteId) return;
  const when = at(event);
  const r = await env.tx.execute(sql`
    INSERT INTO cost_performance.energy_reading_fact (id, tenant_id, site_id, machine_id, meter_id, meter_code,
      reading_type, at, delta, unit, recorded_at)
    VALUES (${event.id}, ${env.tenantId}, ${siteId}, ${d.machine_id}, ${d.meter_id}, ${d.meter_code ?? null},
      ${d.reading_type}, ${when}, ${String(d.delta)}, ${d.unit ?? null}, ${env.now})
    ON CONFLICT (id) DO NOTHING`);
  if ((r.rowCount ?? 0) > 0)
    await enqueueMachineDays(env, d.machine_id, when, when, 'energy reading');
}

// -- maintenance ---------------------------------------------------------------------------------------
const WorkOrderData = z.looseObject({
  work_order_id: z.string(),
  wo_number: z.string(),
  site_id: z.string(),
  machine_id: z.string().nullish(),
  title: z.string().nullish(),
  status: z.string(),
  category: z.string().nullish(),
  source_type: z.string().nullish(),
  breakdown_id: z.string().nullish(),
});

async function upsertMaintenanceWorkOrder(env: Env, d: z.output<typeof WorkOrderData>, when: Date) {
  await env.tx.execute(sql`
    INSERT INTO cost_performance.maintenance_work_order_ref (id, tenant_id, site_id, machine_id, wo_number, title, category,
      status, source_type, breakdown_id, as_of, synced_at)
    VALUES (${d.work_order_id}, ${env.tenantId}, ${d.site_id}, ${d.machine_id ?? null}, ${d.wo_number},
      ${d.title?.slice(0, 300) ?? null}, ${d.category ?? null}, ${d.status}, ${d.source_type ?? null},
      ${d.breakdown_id ?? null}, ${when}, ${env.now})
    ON CONFLICT (id) DO UPDATE SET machine_id = excluded.machine_id, title = excluded.title, category = excluded.category,
      status = excluded.status, source_type = excluded.source_type, breakdown_id = excluded.breakdown_id,
      as_of = excluded.as_of, synced_at = excluded.synced_at
    WHERE cost_performance.maintenance_work_order_ref.as_of <= excluded.as_of`);
}

export async function onMaintenanceWorkOrder(env: Env, event: CloudEvent) {
  const d = WorkOrderData.safeParse(event.data);
  if (d.success) await upsertMaintenanceWorkOrder(env, d.data, at(event));
}

const LaborData = z.looseObject({
  labor_entry_id: z.string(),
  work_order_id: z.string(),
  site_id: z.string(),
  machine_id: z.string().nullish(),
  employee_id: z.string().nullish(),
  work_date: z.string().nullish(),
  minutes: z.number().int().nullish(),
  cost: z.string().nullish(),
  currency_code: z.string(),
});

async function costFact(
  env: Env,
  f: {
    siteId: string;
    key: string;
    workOrderId: string;
    machineId: string | null;
    component: string;
    amount: string;
    currency: string;
    at: Date;
    employeeId?: string | null;
    minutes?: number | null;
    adjustment?: boolean;
    description?: string | null;
  },
) {
  await env.tx.execute(sql`
    INSERT INTO cost_performance.maintenance_cost_fact (id, tenant_id, site_id, source_key, work_order_id, machine_id,
      component, amount, currency, incurred_at, employee_id, minutes, is_adjustment, description, recorded_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${f.siteId}, ${f.key.slice(0, 200)}, ${f.workOrderId}, ${f.machineId},
      ${f.component}, ${f.amount}, ${f.currency.toUpperCase().slice(0, 3)}, ${f.at}, ${f.employeeId ?? null},
      ${f.minutes ?? null}, ${f.adjustment ?? false}, ${f.description?.slice(0, 300) ?? null}, ${env.now})
    ON CONFLICT (tenant_id, source_key) DO NOTHING`);
}

export async function onMaintenanceLabor(env: Env, event: CloudEvent) {
  const d = LaborData.parse(event.data);
  if (d.cost === null || d.cost === undefined) return; // no rate in maintenance: hours without cost
  await costFact(env, {
    siteId: d.site_id,
    key: `labor:${d.labor_entry_id}`,
    workOrderId: d.work_order_id,
    machineId: d.machine_id ?? null,
    component: 'labor',
    amount: d.cost,
    currency: d.currency_code,
    at: d.work_date ? new Date(`${d.work_date}T12:00:00Z`) : at(event),
    employeeId: d.employee_id ?? null,
    minutes: d.minutes ?? null,
  });
}

const MaterialsData = WorkOrderData.extend({
  movement_id: z.string(),
  movement_number: z.string().nullish(),
  lines: z.array(
    z.looseObject({ item_id: z.string(), quantity: z.string(), value: z.string().nullish() }),
  ),
});

export async function onMaintenanceMaterials(env: Env, event: CloudEvent) {
  const d = MaterialsData.parse(event.data);
  await upsertMaintenanceWorkOrder(env, d, at(event));
  const policy = await loadPolicy(env.tx);
  for (const [i, l] of d.lines.entries()) {
    if (l.value === null || l.value === undefined) continue;
    const amount =
      (-Number(l.value)).toString() === 'NaN'
        ? null
        : l.value.startsWith('-')
          ? l.value.slice(1)
          : `-${l.value}`;
    if (amount === null) continue;
    await costFact(env, {
      siteId: d.site_id,
      key: `materials:${d.movement_id}:${i}:${l.item_id}`,
      workOrderId: d.work_order_id,
      machineId: d.machine_id ?? null,
      component: 'spare_parts',
      amount,
      currency: policy.inventory_currency,
      at: at(event),
      description: d.movement_number ?? null,
    });
  }
}

const CostData = WorkOrderData.extend({
  cost_entry_id: z.string(),
  category: z.string(),
  amount: z.string(),
  currency_code: z.string(),
  adjustment: z.boolean().nullish(),
});
const COST_COMPONENT: Record<string, string> = {
  consumables: 'consumables',
  contractor: 'external_service',
  service: 'external_service',
  rental: 'other',
  other: 'other',
  labor: 'labor',
  spare_parts: 'spare_parts',
};

export async function onMaintenanceCost(env: Env, event: CloudEvent) {
  const d = CostData.extend({ category: z.string() }).parse(event.data);
  const wo = WorkOrderData.parse(event.data);
  await upsertMaintenanceWorkOrder(env, wo, at(event));
  await costFact(env, {
    siteId: d.site_id,
    key: `cost:${d.cost_entry_id}`,
    workOrderId: d.work_order_id,
    machineId: d.machine_id ?? null,
    component: COST_COMPONENT[d.category] ?? 'other',
    amount: d.amount,
    currency: d.currency_code,
    at: at(event),
    adjustment: d.adjustment ?? false,
  });
}

export async function onMaintenanceDowntimeEvent(env: Env, event: CloudEvent) {
  const d = DowntimeEventData.parse(event.data);
  await onMaintenanceDowntime(env, d, at(event));
}

// -- quality -------------------------------------------------------------------------------------------
const DefectData = z.looseObject({
  defect_id: z.string(),
  defect_number: z.string().nullish(),
  site_id: z.string(),
  severity: z.string().nullish(),
  title: z.string().nullish(),
  defect_code_id: z.string().nullish(),
  category_code_id: z.string().nullish(),
  item_id: z.string().nullish(),
  lot_id: z.string().nullish(),
  production_order_id: z.string().nullish(),
  operation_code: z.string().nullish(),
  machine_id: z.string().nullish(),
  quantity: z.string().nullish(),
  uom: z.string().nullish(),
  disposition: z.string().nullish(),
  status: z.string().nullish(),
});

export async function onDefect(env: Env, event: CloudEvent) {
  const d = DefectData.parse(event.data);
  const when = at(event);
  const status =
    event.type === QUALITY_EVENTS.DEFECT_DISPOSITIONED ? 'dispositioned' : (d.status ?? 'open');
  await env.tx.execute(sql`
    INSERT INTO cost_performance.quality_defect_ref (id, tenant_id, site_id, defect_number, production_order_id,
      operation_code, machine_id, item_id, lot_id, quantity, uom, disposition, defect_code_id, category_code_id, severity,
      title, status, detected_at, as_of, synced_at)
    VALUES (${d.defect_id}, ${env.tenantId}, ${d.site_id}, ${d.defect_number ?? null}, ${d.production_order_id ?? null},
      ${d.operation_code ?? null}, ${d.machine_id ?? null}, ${d.item_id ?? null}, ${d.lot_id ?? null}, ${d.quantity ?? null},
      ${d.uom ?? null}, ${d.disposition ?? null}, ${d.defect_code_id ?? null}, ${d.category_code_id ?? null},
      ${d.severity ?? null}, ${d.title?.slice(0, 300) ?? null}, ${status}, ${when}, ${when}, ${env.now})
    ON CONFLICT (id) DO UPDATE SET disposition = excluded.disposition, quantity = excluded.quantity,
      status = excluded.status, defect_code_id = excluded.defect_code_id, category_code_id = excluded.category_code_id,
      severity = excluded.severity, title = excluded.title, as_of = excluded.as_of, synced_at = excluded.synced_at
    WHERE cost_performance.quality_defect_ref.as_of <= excluded.as_of`);
}

// -- wiring ----------------------------------------------------------------------------------------------
export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const maintenance = new EventConsumer(db, MAINTENANCE_CONSUMER, options)
    .on(
      MAINTENANCE_TOPICS.WORK_ORDER_EVENTS,
      'mom.maintenance.work_order.*',
      plain(onMaintenanceWorkOrder),
    )
    .on(
      MAINTENANCE_TOPICS.LABOR_EVENTS,
      MAINTENANCE_EVENTS.LABOR_RECORDED,
      plain(onMaintenanceLabor),
    )
    .on(
      MAINTENANCE_TOPICS.MATERIALS_EVENTS,
      MAINTENANCE_EVENTS.MATERIALS_CONSUMED,
      plain(onMaintenanceMaterials),
    )
    .on(MAINTENANCE_TOPICS.COST_EVENTS, MAINTENANCE_EVENTS.COST_RECORDED, plain(onMaintenanceCost));
  for (const type of [
    MAINTENANCE_EVENTS.DOWNTIME_STARTED,
    MAINTENANCE_EVENTS.DOWNTIME_PHASE_CHANGED,
    MAINTENANCE_EVENTS.DOWNTIME_ENDED,
  ]) {
    maintenance.on(
      MAINTENANCE_TOPICS.DOWNTIME_EVENTS,
      type,
      withOutbox(db, onMaintenanceDowntimeEvent),
    );
  }
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(
        MANUFACTURING_DEFINITION_TOPICS.ROUTING_STATE,
        MANUFACTURING_DEFINITION_EVENTS.ROUTING_STATE,
        routingRefHandler,
      )
      .on(
        MANUFACTURING_DEFINITION_TOPICS.BOM_STATE,
        MANUFACTURING_DEFINITION_EVENTS.BOM_STATE,
        bomRefHandler,
      )
      .on(
        RESOURCES_TOPICS.WORK_CENTER_STATE,
        RESOURCES_EVENTS.WORK_CENTER_STATE,
        workCenterRefHandler,
      )
      .on(
        RESOURCES_TOPICS.WORKSTATION_STATE,
        RESOURCES_EVENTS.WORKSTATION_STATE,
        workstationRefHandler,
      )
      .on(MACHINE_TOPICS.MACHINE_STATE, MACHINE_EVENTS.STATE, machineRefHandler),
    new EventConsumer(db, PRODUCTION_CONSUMER, options)
      .on(PRODUCTION_TOPICS.ORDER_STATE, PRODUCTION_EVENTS.ORDER_STATE, plain(onOrderState))
      .on(
        PRODUCTION_TOPICS.WORK_ORDER_STATE,
        PRODUCTION_EVENTS.WORK_ORDER_STATE,
        plain(onWorkOrderState),
      )
      .on(
        PRODUCTION_TOPICS.RECORD_EVENTS,
        PRODUCTION_EVENTS.RECORD_RECORDED,
        plain(onProductionRecord),
      )
      .on(
        PRODUCTION_TOPICS.RECORD_EVENTS,
        PRODUCTION_EVENTS.RECORD_REVERSED,
        plain(onProductionRecord),
      ),
    new EventConsumer(db, INVENTORY_CONSUMER, options)
      .on(INVENTORY_TOPICS.STOCK_EVENTS, INVENTORY_EVENTS.STOCK_ISSUED, plain(onStockMovement))
      .on(INVENTORY_TOPICS.STOCK_EVENTS, INVENTORY_EVENTS.STOCK_RECEIVED, plain(onStockMovement))
      .on(
        INVENTORY_TOPICS.STOCK_EVENTS,
        INVENTORY_EVENTS.STOCK_MOVEMENT_REVERSED,
        plain(onStockMovement),
      )
      .on(
        INVENTORY_TOPICS.ITEM_EVENTS,
        INVENTORY_EVENTS.ITEM_SETTINGS_UPDATED,
        plain(onItemSettings),
      ),
    new EventConsumer(db, WORKFORCE_CONSUMER, options)
      .on(WORKFORCE_TOPICS.EMPLOYEE_STATE, WORKFORCE_EVENTS.EMPLOYEE_STATE, employeeRefHandler)
      .on(
        WORKFORCE_TOPICS.TASK_ASSIGNMENT_EVENTS,
        WORKFORCE_EVENTS.TASK_COMPLETED,
        plain(onTaskCompleted),
      )
      .on(
        WORKFORCE_TOPICS.WORKING_TIME_EVENTS,
        WORKFORCE_EVENTS.WORKING_TIME_RECORDED,
        plain(onWorkingTime),
      ),
    new EventConsumer(db, RESOURCES_CONSUMER, options)
      .on(
        MACHINE_TOPICS.MACHINE_EVENTS,
        MACHINE_EVENTS.STATUS_CHANGED,
        withOutbox(db, onMachineStatus),
      )
      .on(
        MACHINE_TOPICS.MACHINE_EVENTS,
        MACHINE_EVENTS.STATUS_INTERVAL_CORRECTED,
        withOutbox(db, onIntervalCorrection),
      )
      .on(
        MACHINE_TOPICS.MACHINE_EVENTS,
        MACHINE_EVENTS.METER_READING_RECORDED,
        plain(onMeterReading),
      ),
    maintenance,
    new EventConsumer(db, QUALITY_CONSUMER, options)
      .on(QUALITY_TOPICS.DEFECT_EVENTS, QUALITY_EVENTS.DEFECT_DETECTED, plain(onDefect))
      .on(QUALITY_TOPICS.DEFECT_EVENTS, QUALITY_EVENTS.DEFECT_DISPOSITIONED, plain(onDefect)),
    new EventConsumer(db, PLANNING_CONSUMER, options)
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_PUBLISHED,
        plain(onSchedulePublished),
      )
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_RELEASED,
        plain(onScheduleReleased),
      ),
    new EventConsumer(db, FINANCE_CONSUMER, options)
      .on(
        FINANCE_TOPICS.EXCHANGE_RATE_EVENTS,
        FINANCE_EVENTS.EXCHANGE_RATE_UPDATED,
        plain(onFinanceExchangeRate),
      )
      .on(
        FINANCE_TOPICS.STANDARD_COST_EVENTS,
        FINANCE_EVENTS.STANDARD_COST_UPDATED,
        withOutbox(db, onFinanceStandardCost),
      )
      .on(
        FINANCE_TOPICS.PERIOD_EVENTS,
        FINANCE_EVENTS.PERIOD_CLOSED,
        withOutbox(db, onFinancePeriodClosed),
      )
      .on(
        FINANCE_TOPICS.COST_ADJUSTMENT_EVENTS,
        FINANCE_EVENTS.COST_ADJUSTMENT_POSTED,
        withOutbox(db, onFinanceCostAdjustment),
      )
      .on(FINANCE_TOPICS.OVERHEAD_EVENTS, FINANCE_EVENTS.OVERHEAD_POSTED, plain(onFinanceOverhead)),
  ];
}
