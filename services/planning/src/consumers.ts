/**
 * Event consumers of planning-service (plan §8.2).
 *
 * Consumed:
 *   organization site.state, product-definition item / routing / bom state,
 *   resources work_center / workstation / machine state           → reference projections
 *   resources machine.status_changed / downtime_started / ended   → machine_status_ref; machine_downtime exceptions
 *   production production_order.state                             → production_order_ref; plan progress;
 *                                                                   order_cancelled / order_changed exceptions
 *   production operation.*                                        → operation_progress (time-guarded)
 *   workforce employee.state, employee.planning_profile           → employee_ref, employee_planning_profile
 *   maintenance work_order.*                                      → maintenance_window; maintenance_conflict
 *   maintenance breakdown.*                                       → machine_breakdown exceptions
 *   inventory stock.availability_changed                          → stock_position
 *   inventory reservation.*                                       → order_material_shortage; material_shortage
 *   procurement purchase_order.supply_changed                     → incoming_supply (replaces the PO's lines)
 *   quality inspection.failed, non_conformance.created            → quality_hold exceptions
 *
 * All handlers are idempotent: projections are version- or time-guarded upserts, exceptions dedupe
 * by key and are only raised when published operations are affected.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BomStateData,
  EmployeePlanningProfileData,
  EmployeeStateData,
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
  PROCUREMENT_SUPPLY_CHANGED_EVENT,
  PROCUREMENT_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  PurchaseSupplyData,
  QUALITY_EVENTS,
  QUALITY_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  RoutingStateData,
  SiteStateData,
  WORKFORCE_PLANNING_PROFILE_EVENT,
  WORKFORCE_EVENTS,
  WORKFORCE_TOPICS,
  WorkCenterStateData,
  WorkstationStateData,
  DOWNTIME_STATUSES,
  WORKFLOW_OUTCOME_EVENTS,
  WORKFLOW_TOPICS,
  WorkflowOutcomeData,
  type CloudEvent,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  upsertReference,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { uuid7 } from '@mom/kernel';
import { CLOSED_ORDER } from './application/common';
import { applyPlanOutcome } from './application/plans';
import { applyRevisionOutcome } from './application/revisions';
import { parseKey } from './application/workflow-approvals';
import { OutboxSink, systemEnv, type Env } from './application/events';
import { raiseException, resolveByKey } from './application/exceptions';
import { progressPlans } from './application/plans';
import { one, rows, uuidArray } from './infrastructure/sql';
import {
  bomRefTable,
  employeeRefTable,
  itemRefTable,
  machineRefTable,
  productionOrderRefTable,
  routingRefTable,
  siteRefTable,
  workCenterRefTable,
  workstationRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'planning.reference-data';
export const PRODUCTION_CONSUMER = 'planning.production';
export const RESOURCE_CONSUMER = 'planning.resources';
export const MATERIAL_CONSUMER = 'planning.materials';
export const WORKFORCE_CONSUMER = 'planning.workforce';
export const QUALITY_CONSUMER = 'planning.quality';
/** Plan / revision approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J §13.1). */
export const WORKFLOW_OUTCOME_CONSUMER = 'planning.workflow-outcomes';

/** Procurement topic carrying the supply feed (plan §8.2 / M0). */
export const PROCUREMENT_PURCHASE_ORDER_TOPIC = PROCUREMENT_TOPICS.PO_EVENTS;
/** Workforce topic carrying the planning profile feed. */
export const WORKFORCE_PROFILE_TOPIC = WORKFORCE_TOPICS.EMPLOYEE_EVENTS;
/** Default exposure assumed for an open-ended outage (downtime, breakdown) without a known end. */
const OUTAGE_HOURS = 8;

const at = (event: CloudEvent) => new Date(event.time);
const dateOrNull = (v: string | null | undefined) => (v ? new Date(v) : null);

// -- reference projections -----------------------------------------------------------------------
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
    procurement: i.procurement ?? null,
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
    workstationType: w.workstation_type,
    status: w.status,
    availability: w.availability,
  };
});

export const machineRefHandler = referenceHandler(machineRefTable, (data) => {
  const m = MachineStateData.parse(data);
  return {
    siteId: m.site_id,
    machineCode: m.machine_code,
    name: m.name,
    workCenterId: m.work_center_id,
    productionLineId: m.production_line_id,
    lifecycleStatus: m.lifecycle_status,
    workstationIds: m.workstations.map((w) => w.workstation_id),
  };
});

export const routingRefHandler = referenceHandler(routingRefTable, (data) => {
  const r = RoutingStateData.parse(data);
  return {
    itemId: r.item_id,
    siteId: r.site_id,
    routingNumber: r.routing_number,
    revision: r.revision,
    name: r.name,
    status: r.status,
    operations: r.operations,
    dependencies: r.dependencies,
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
    siteIds: e.site_ids,
    departmentId: e.department_id,
    userId: e.user_id,
  };
});

const orderFields = (o: ProductionOrderStateData) => ({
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
});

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

// -- production ----------------------------------------------------------------------------------
export async function onOrderState(env: Env, event: CloudEvent) {
  const o = ProductionOrderStateData.parse(event.data);
  const before = await one<{ status: string; planned_quantity: string; version: number }>(
    env.tx,
    sql`SELECT status, planned_quantity::text, version FROM planning.production_order_ref WHERE id = ${event.aggregateid}`,
  );
  if (before && before.version >= event.aggregateversion) return; // stale or redelivered snapshot
  await upsertReference(env.tx as Tx, productionOrderRefTable, event, () => orderFields(o));
  await progressPlans(env, o.order_id);
  if (CLOSED_ORDER.includes(o.status)) {
    await resolveByKey(env, `delay:${o.order_id}`, `Order ${o.status}`);
    await resolveByKey(env, `shortage:order:${o.order_id}`, `Order ${o.status}`);
  }
  if (!before) return;
  if (o.status === 'cancelled' && before.status !== 'cancelled') {
    await raiseException(env, {
      site_id: o.site_id,
      exception_type: 'order_cancelled',
      severity: 'high',
      dedupe_key: `order:${o.order_id}:cancelled`,
      source_type: 'production_order',
      source_event_id: event.id,
      source_reference: o.order_number,
      order_ids: [o.order_id],
      message: `Production order ${o.order_number} was cancelled; its scheduled operations still hold capacity`,
    });
  } else if (
    !CLOSED_ORDER.includes(o.status) &&
    Number(before.planned_quantity) !== Number(o.planned_quantity)
  ) {
    await raiseException(env, {
      site_id: o.site_id,
      exception_type: 'order_changed',
      severity: 'medium',
      dedupe_key: `order:${o.order_id}:qty:${o.planned_quantity}`,
      source_type: 'production_order',
      source_event_id: event.id,
      source_reference: o.order_number,
      order_ids: [o.order_id],
      message: `Production order ${o.order_number} quantity changed from ${Number(before.planned_quantity)} to ${Number(o.planned_quantity)}`,
      details: { from: before.planned_quantity, to: o.planned_quantity },
    });
  }
}

const OperationEvent = z.looseObject({
  operation_id: z.string(),
  order_id: z.string(),
  operation_code: z.string(),
  input_quantity: z.string().optional(),
  processed_quantity: z.string().optional(),
  good_quantity: z.string().optional(),
  to: z.string().optional(),
});

const OPERATION_STATUS: Record<string, string> = {
  [PRODUCTION_EVENTS.OPERATION_STARTED]: 'in_progress',
  [PRODUCTION_EVENTS.OPERATION_COMPLETED]: 'completed',
};

export async function onOperation(tx: Tx, event: CloudEvent) {
  const d = OperationEvent.parse(event.data);
  const time = at(event);
  const status = d.to ?? OPERATION_STATUS[event.type] ?? null;
  const started =
    event.type === PRODUCTION_EVENTS.OPERATION_STARTED || status === 'in_progress' ? time : null;
  const ended =
    event.type === PRODUCTION_EVENTS.OPERATION_COMPLETED || status === 'completed' ? time : null;
  await tx.execute(sql`
    INSERT INTO planning.operation_progress (id, tenant_id, site_id, order_id, operation_code, status, input_quantity,
      processed_quantity, good_quantity, actual_start_at, actual_end_at, as_of, synced_at)
    VALUES (${d.operation_id}, ${event.tenantid}, ${event.siteid ?? null}, ${d.order_id}, ${d.operation_code},
      ${status ?? 'pending'}, ${d.input_quantity ?? null}, ${d.processed_quantity ?? null}, ${d.good_quantity ?? null},
      ${started}, ${ended}, ${time}, now())
    ON CONFLICT (id) DO UPDATE SET
      status = CASE WHEN ${status}::text IS NULL OR planning.operation_progress.as_of > excluded.as_of
                    THEN planning.operation_progress.status ELSE excluded.status END,
      input_quantity = CASE WHEN planning.operation_progress.as_of > excluded.as_of THEN planning.operation_progress.input_quantity
                            ELSE COALESCE(excluded.input_quantity, planning.operation_progress.input_quantity) END,
      processed_quantity = CASE WHEN planning.operation_progress.as_of > excluded.as_of THEN planning.operation_progress.processed_quantity
                                ELSE COALESCE(excluded.processed_quantity, planning.operation_progress.processed_quantity) END,
      good_quantity = CASE WHEN planning.operation_progress.as_of > excluded.as_of THEN planning.operation_progress.good_quantity
                           ELSE COALESCE(excluded.good_quantity, planning.operation_progress.good_quantity) END,
      actual_start_at = COALESCE(LEAST(planning.operation_progress.actual_start_at, excluded.actual_start_at),
                                 planning.operation_progress.actual_start_at, excluded.actual_start_at),
      actual_end_at = COALESCE(excluded.actual_end_at, planning.operation_progress.actual_end_at),
      as_of = GREATEST(planning.operation_progress.as_of, excluded.as_of),
      synced_at = excluded.synced_at`);
  // mirror on the scheduled operations of published versions, so the Gantt and validation see it
  if (status === 'in_progress' || status === 'completed') {
    await tx.execute(sql`
      UPDATE planning.scheduled_operation o SET status = ${status}, updated_at = now()
      FROM planning.schedule_version v
      WHERE v.id = o.version_id AND v.status = 'published' AND o.production_order_id = ${d.order_id}
        AND o.operation_code = ${d.operation_code} AND o.status IN ('scheduled', 'in_progress')
        AND o.status <> ${status}`);
  }
}

// -- machines ------------------------------------------------------------------------------------
const StatusChanged = z.looseObject({ machine_id: z.string(), to: z.string() });
const DowntimeStarted = z.looseObject({
  machine_id: z.string(),
  machine_code: z.string().optional(),
  status: z.string(),
  reason: z.string().nullable().optional(),
  affected_reservations: z.array(z.looseObject({ end_at: z.string().optional() })).optional(),
});
const DowntimeEnded = z.looseObject({ machine_id: z.string(), to: z.string().optional() });

async function machineSite(tx: Tx, machineId: string) {
  return one<{ site_id: string; machine_code: string }>(
    tx,
    sql`SELECT site_id, machine_code FROM planning.machine_ref WHERE id = ${machineId}`,
  );
}

async function setMachineStatus(tx: Tx, event: CloudEvent, machineId: string, status: string) {
  const time = at(event);
  const down = (DOWNTIME_STATUSES as readonly string[]).includes(status);
  await tx.execute(sql`
    INSERT INTO planning.machine_status_ref (id, tenant_id, status, down_since, as_of, synced_at)
    VALUES (${machineId}, ${event.tenantid}, ${status}, ${down ? time : null}, ${time}, now())
    ON CONFLICT (id) DO UPDATE SET status = excluded.status,
      down_since = CASE WHEN excluded.down_since IS NULL THEN NULL
                        ELSE COALESCE(planning.machine_status_ref.down_since, excluded.down_since) END,
      as_of = excluded.as_of, synced_at = excluded.synced_at
    WHERE planning.machine_status_ref.as_of <= excluded.as_of`);
}

export async function onMachineStatus(env: Env, event: CloudEvent) {
  if (event.type === MACHINE_EVENTS.STATUS_CHANGED) {
    const d = StatusChanged.parse(event.data);
    await setMachineStatus(env.tx as Tx, event, d.machine_id, d.to);
    return;
  }
  if (event.type === MACHINE_EVENTS.DOWNTIME_STARTED) {
    const d = DowntimeStarted.parse(event.data);
    await setMachineStatus(env.tx as Tx, event, d.machine_id, d.status);
    const m = await machineSite(env.tx as Tx, d.machine_id);
    if (!m) return;
    const start = at(event);
    const ends = (d.affected_reservations ?? [])
      .map((r) => (r.end_at ? Date.parse(r.end_at) : NaN))
      .filter(Number.isFinite);
    const end = new Date(Math.max(start.getTime() + OUTAGE_HOURS * 3_600_000, ...ends));
    await raiseException(env, {
      site_id: m.site_id,
      exception_type: 'machine_downtime',
      severity: 'high',
      dedupe_key: `downtime:${d.machine_id}:${start.toISOString()}`,
      source_type: 'machine',
      source_event_id: event.id,
      source_reference: m.machine_code,
      resource_type: 'machine',
      resource_id: d.machine_id,
      window_start: start,
      window_end: end,
      message: `Machine ${m.machine_code} is down (${d.status.replaceAll('_', ' ')})${d.reason ? `: ${d.reason}` : ''}`,
      details: { status: d.status, reported_reservations: d.affected_reservations?.length ?? 0 },
    });
    return;
  }
  if (event.type === MACHINE_EVENTS.DOWNTIME_ENDED) {
    const d = DowntimeEnded.parse(event.data);
    if (d.to) await setMachineStatus(env.tx as Tx, event, d.machine_id, d.to);
    await resolveByKey(env, `downtime:${d.machine_id}:`, 'Machine back in service');
  }
}

// -- maintenance ---------------------------------------------------------------------------------
const WorkOrderEvent = z.looseObject({
  work_order_id: z.string(),
  wo_number: z.string(),
  site_id: z.string(),
  machine_id: z.string().nullable(),
  title: z.string().nullable().optional(),
  status: z.string(),
  category: z.string().nullable().optional(),
  planned_start_at: z.string().nullable().optional(),
  planned_end_at: z.string().nullable().optional(),
});
const CLOSED_WORK_ORDER = ['completed', 'closed', 'cancelled', 'rejected'];

export async function onWorkOrder(env: Env, event: CloudEvent) {
  const d = WorkOrderEvent.parse(event.data);
  if (!d.machine_id) return; // not on a machine: no capacity impact
  const time = at(event);
  const start = dateOrNull(d.planned_start_at);
  const end = dateOrNull(d.planned_end_at);
  const r = await env.tx.execute(sql`
    INSERT INTO planning.maintenance_window (id, tenant_id, site_id, machine_id, wo_number, title, status, category,
      planned_start_at, planned_end_at, as_of, synced_at)
    VALUES (${d.work_order_id}, ${event.tenantid}, ${d.site_id}, ${d.machine_id}, ${d.wo_number}, ${d.title ?? null},
      ${d.status}, ${d.category ?? null}, ${start}, ${end}, ${time}, now())
    ON CONFLICT (id) DO UPDATE SET machine_id = excluded.machine_id, title = excluded.title, status = excluded.status,
      category = excluded.category, planned_start_at = excluded.planned_start_at, planned_end_at = excluded.planned_end_at,
      as_of = excluded.as_of, synced_at = excluded.synced_at
    WHERE planning.maintenance_window.as_of <= excluded.as_of`);
  if ((r.rowCount ?? 0) === 0) return; // older than what we have
  const key = `maint:${d.work_order_id}`;
  if (CLOSED_WORK_ORDER.includes(d.status) || !start) {
    await resolveByKey(env, key, `Work order ${d.status}`);
    return;
  }
  const windowEnd = end ?? new Date(start.getTime() + OUTAGE_HOURS * 3_600_000);
  // a window that moved away from the schedule resolves the old exception
  const id = await raiseException(env, {
    site_id: d.site_id,
    exception_type: 'maintenance_conflict',
    severity: d.category === 'corrective' || d.category === 'emergency' ? 'high' : 'medium',
    dedupe_key: key,
    source_type: 'maintenance_work_order',
    source_event_id: event.id,
    source_reference: d.wo_number,
    resource_type: 'machine',
    resource_id: d.machine_id,
    window_start: start,
    window_end: windowEnd,
    message: `Maintenance ${d.wo_number}${d.title ? ` (${d.title})` : ''} overlaps scheduled production`,
    details: { status: d.status, category: d.category ?? null },
  });
  if (!id) await resolveByKey(env, key, 'Maintenance window no longer overlaps the schedule');
}

const BreakdownEvent = z.looseObject({
  breakdown_id: z.string(),
  site_id: z.string(),
  machine_id: z.string(),
  number: z.string(),
  title: z.string(),
  severity: z.string().optional(),
  occurred_at: z.string(),
});

export async function onBreakdown(env: Env, event: CloudEvent) {
  const d = BreakdownEvent.parse(event.data);
  const key = `breakdown:${d.breakdown_id}`;
  if (event.type !== MAINTENANCE_EVENTS.BREAKDOWN_REPORTED) {
    await resolveByKey(env, key, 'Machine restored');
    return;
  }
  const start = new Date(d.occurred_at);
  await raiseException(env, {
    site_id: d.site_id,
    exception_type: 'machine_breakdown',
    severity: d.severity === 'low' ? 'medium' : 'critical',
    dedupe_key: key,
    source_type: 'breakdown',
    source_event_id: event.id,
    source_reference: d.number,
    resource_type: 'machine',
    resource_id: d.machine_id,
    window_start: start,
    window_end: new Date(Math.max(start.getTime(), Date.now()) + OUTAGE_HOURS * 3_600_000),
    message: `Breakdown ${d.number}: ${d.title}`,
    details: { severity: d.severity ?? null },
  });
}

// -- inventory -----------------------------------------------------------------------------------
const Availability = z.looseObject({
  site_id: z.string(),
  item_id: z.string(),
  on_hand: z.string(),
  reserved: z.string(),
  available: z.string(),
  restricted: z.string(),
});

export async function onAvailability(tx: Tx, event: CloudEvent) {
  const d = Availability.parse(event.data);
  const time = at(event);
  await tx.execute(sql`
    INSERT INTO planning.stock_position (tenant_id, site_id, item_id, on_hand, reserved, available, restricted, as_of, synced_at)
    VALUES (${event.tenantid}, ${d.site_id}, ${d.item_id}, ${d.on_hand}, ${d.reserved}, ${d.available}, ${d.restricted}, ${time}, now())
    ON CONFLICT (tenant_id, site_id, item_id) DO UPDATE SET on_hand = excluded.on_hand, reserved = excluded.reserved,
      available = excluded.available, restricted = excluded.restricted, as_of = excluded.as_of, synced_at = excluded.synced_at
    WHERE planning.stock_position.as_of <= excluded.as_of`);
}

const ReservationEvent = z.looseObject({
  reservation_id: z.string(),
  production_order_id: z.string().nullable().optional(),
  required_date: z.string().nullable().optional(),
  lines: z
    .array(
      z.looseObject({
        item_id: z.string(),
        item_code: z.string().optional(),
        shortage: z.string().optional(),
      }),
    )
    .optional(),
});

export async function onReservation(env: Env, event: CloudEvent) {
  const d = ReservationEvent.parse(event.data);
  const lines = d.lines ?? [];
  if (event.type === INVENTORY_EVENTS.RESERVATION_SHORTAGE_DETECTED) {
    const siteId = event.siteid;
    if (!siteId) return;
    for (const l of lines) {
      if (!l.shortage) continue;
      await env.tx.execute(sql`
        INSERT INTO planning.order_material_shortage (tenant_id, reservation_id, item_id, site_id, production_order_id,
          shortage_quantity, required_date, detected_at)
        VALUES (${event.tenantid}, ${d.reservation_id}, ${l.item_id}, ${siteId}, ${d.production_order_id ?? null},
          ${l.shortage}, ${d.required_date ?? null}, ${at(event)})
        ON CONFLICT (tenant_id, reservation_id, item_id) DO UPDATE SET shortage_quantity = excluded.shortage_quantity,
          required_date = excluded.required_date, detected_at = excluded.detected_at
        WHERE planning.order_material_shortage.detected_at <= excluded.detected_at`);
    }
    if (!d.production_order_id || lines.length === 0) return;
    const order = await one<{ order_number: string }>(
      env.tx,
      sql`SELECT order_number FROM planning.production_order_ref WHERE id = ${d.production_order_id}`,
    );
    await raiseException(env, {
      site_id: siteId,
      exception_type: 'material_shortage',
      severity: 'high',
      dedupe_key: `shortage:order:${d.production_order_id}:${d.reservation_id}`,
      source_type: 'inventory_reservation',
      source_event_id: event.id,
      source_reference: order?.order_number ?? null,
      item_id: lines[0]!.item_id,
      order_ids: [d.production_order_id],
      message: `Material shortage for order ${order?.order_number ?? d.production_order_id}: ${lines
        .map((l) => `${l.item_code ?? l.item_id} ${Number(l.shortage ?? 0)}`)
        .join(', ')}`,
      details: { reservation_id: d.reservation_id, lines },
    });
    return;
  }
  if (
    event.type === INVENTORY_EVENTS.RESERVATION_ALLOCATED ||
    event.type === INVENTORY_EVENTS.RESERVATION_ISSUED
  ) {
    // allocation covers those items; a remaining shortage is re-announced by shortage_detected
    const items = lines.map((l) => l.item_id);
    if (items.length === 0) return;
    await env.tx.execute(sql`
      DELETE FROM planning.order_material_shortage
      WHERE reservation_id = ${d.reservation_id} AND item_id = ANY(${uuidArray(items)}) AND detected_at <= ${at(event)}`);
  } else {
    await env.tx.execute(
      sql`DELETE FROM planning.order_material_shortage WHERE reservation_id = ${d.reservation_id}`,
    );
  }
  const left = await rows(
    env.tx,
    sql`SELECT 1 FROM planning.order_material_shortage WHERE reservation_id = ${d.reservation_id}`,
  );
  if (left.length === 0 && d.production_order_id) {
    await resolveByKey(
      env,
      `shortage:order:${d.production_order_id}:${d.reservation_id}`,
      'Material allocated or reservation closed',
    );
  }
}

// -- procurement supply feed ---------------------------------------------------------------------
export async function onSupply(tx: Tx, event: CloudEvent) {
  const d = PurchaseSupplyData.parse(event.data);
  const asOf = new Date(d.generated_at);
  const newer = await one(
    tx,
    sql`SELECT 1 FROM planning.incoming_supply WHERE purchase_order_id = ${d.purchase_order_id} AND as_of > ${asOf} LIMIT 1`,
  );
  if (newer) return;
  await tx.execute(
    sql`DELETE FROM planning.incoming_supply WHERE purchase_order_id = ${d.purchase_order_id}`,
  );
  for (const l of d.lines) {
    if (!l.item_id || Number(l.outstanding_quantity) <= 0) continue;
    await tx.execute(sql`
      INSERT INTO planning.incoming_supply (id, tenant_id, site_id, purchase_order_id, po_number, supplier_name, item_id, uom,
        outstanding_quantity, expected_date, po_status, as_of, synced_at)
      VALUES (${l.po_line_id ?? uuid7()}, ${event.tenantid}, ${d.site_id}, ${d.purchase_order_id}, ${d.po_number},
        ${d.supplier_name}, ${l.item_id}, ${l.uom.toUpperCase()}, ${l.outstanding_quantity}, ${l.expected_date},
        ${d.status}, ${asOf}, now())`);
  }
}

// -- workforce planning profile ------------------------------------------------------------------
export async function onPlanningProfile(env: Env, event: CloudEvent) {
  const tx = env.tx as Tx;
  const p = EmployeePlanningProfileData.parse(event.data);
  const published = new Date(p.generated_at);
  const applied = await tx.execute(sql`
    INSERT INTO planning.employee_planning_profile (id, tenant_id, primary_site_id, site_ids, employment_status, window_from,
      window_to, skills, certifications, roster, unavailability, published_at, version, synced_at)
    VALUES (${p.employee_id}, ${event.tenantid}, ${p.primary_site_id}, ${uuidArray(p.site_ids)}, ${p.employment_status},
      ${new Date(p.window_from)}, ${new Date(p.window_to)}, ${JSON.stringify(p.skills)}::jsonb,
      ${JSON.stringify(p.certifications)}::jsonb, ${JSON.stringify(p.roster)}::jsonb, ${JSON.stringify(p.unavailability)}::jsonb,
      ${published}, ${event.aggregateversion}, now())
    ON CONFLICT (id) DO UPDATE SET primary_site_id = excluded.primary_site_id, site_ids = excluded.site_ids,
      employment_status = excluded.employment_status, window_from = excluded.window_from, window_to = excluded.window_to,
      skills = excluded.skills, certifications = excluded.certifications, roster = excluded.roster,
      unavailability = excluded.unavailability, published_at = excluded.published_at, version = excluded.version,
      synced_at = excluded.synced_at
    WHERE planning.employee_planning_profile.published_at <= excluded.published_at`);
  if ((applied.rowCount ?? 0) === 0) return; // an older profile: nothing changes
  await checkCrewAbsences(env, event, p);
}

/**
 * Booked crew who will be away (I §12.2): each approved absence of the profile that overlaps the
 * employee's crew assignments in a published schedule raises `workforce_shortage`; an absence
 * that is gone from the profile resolves its exception.
 */
async function checkCrewAbsences(env: Env, event: CloudEvent, p: EmployeePlanningProfileData) {
  const prefix = `absence:${p.employee_id}:`;
  const keys = new Set<string>();
  const who = await one<{ display_name: string }>(
    env.tx,
    sql`SELECT display_name FROM planning.employee_ref WHERE id = ${p.employee_id}`,
  );
  const name = who?.display_name ?? 'A booked employee';
  for (const u of p.unavailability) {
    const start = new Date(u.start_at);
    const end = new Date(u.end_at);
    const key = `${prefix}${start.toISOString()}:${end.toISOString()}`;
    keys.add(key);
    const sites = await rows<{ site_id: string }>(
      env.tx,
      sql`SELECT DISTINCT la.site_id FROM planning.scheduled_labor_assignment la
          JOIN planning.schedule_version v ON v.id = la.version_id AND v.status = 'published'
          WHERE la.employee_id = ${p.employee_id} AND la.start_at < ${end} AND la.end_at > ${start}`,
    );
    for (const { site_id } of sites) {
      await raiseException(env, {
        site_id,
        exception_type: 'workforce_shortage',
        severity: 'high',
        dedupe_key: sites.length > 1 ? `${key}:${site_id}` : key,
        source_type: 'employee',
        source_event_id: event.id,
        source_reference: name,
        resource_type: 'employee',
        resource_id: p.employee_id,
        window_start: start,
        window_end: end,
        message: `${name} is unavailable (${u.type.replaceAll('_', ' ')}) while booked on scheduled operations`,
        details: { absence_type: u.type },
      });
    }
  }
  const open = await rows<{ dedupe_key: string }>(
    env.tx,
    sql`SELECT dedupe_key FROM planning.planning_exception
        WHERE dedupe_key LIKE ${`${prefix}%`} AND status IN ('open', 'acknowledged')`,
  );
  for (const { dedupe_key } of open) {
    const current = [...keys].some((k) => dedupe_key === k || dedupe_key.startsWith(`${k}:`));
    if (!current) await resolveByKey(env, dedupe_key, 'The absence was withdrawn');
  }
}

// -- workstation availability --------------------------------------------------------------------
/**
 * A workstation out of service or unavailable while published operations use it raises
 * `workstation_unavailable` (one open exception per workstation); back in use resolves it.
 */
export async function onWorkstationState(env: Env, event: CloudEvent) {
  await workstationRefHandler(event, env.tx as Tx);
  const w = WorkstationStateData.parse(event.data);
  const prefix = `workstation:${w.workstation_id}:`;
  const usable = w.status === 'active' && w.availability === 'available';
  if (usable) {
    await resolveByKey(env, prefix, `Workstation ${w.code} available again`);
    return;
  }
  const open = await one(
    env.tx,
    sql`SELECT 1 FROM planning.planning_exception
        WHERE dedupe_key LIKE ${`${prefix}%`} AND status IN ('open', 'acknowledged')`,
  );
  if (open) return;
  await raiseException(env, {
    site_id: w.site_id,
    exception_type: 'workstation_unavailable',
    severity: 'high',
    dedupe_key: `${prefix}${at(event).toISOString()}`,
    source_type: 'workstation',
    source_event_id: event.id,
    source_reference: w.code,
    resource_type: 'workstation',
    resource_id: w.workstation_id,
    window_start: at(event),
    window_end: null,
    message: `Workstation ${w.code} is ${w.status === 'active' ? w.availability.replaceAll('_', ' ') : w.status.replaceAll('_', ' ')}`,
    details: { status: w.status, availability: w.availability },
  });
}

// -- quality -------------------------------------------------------------------------------------
const QualityEvent = z.looseObject({
  inspection_id: z.string().nullable().optional(),
  inspection_number: z.string().optional(),
  ncr_id: z.string().optional(),
  ncr_number: z.string().optional(),
  title: z.string().optional(),
  site_id: z.string(),
  production_order_id: z.string().nullable().optional(),
});

export async function onQuality(env: Env, event: CloudEvent) {
  const d = QualityEvent.parse(event.data);
  if (!d.production_order_id) return;
  const isNcr = event.type === QUALITY_EVENTS.NCR_CREATED;
  const ref = isNcr ? (d.ncr_number ?? d.ncr_id) : (d.inspection_number ?? d.inspection_id);
  await raiseException(env, {
    site_id: d.site_id,
    exception_type: 'quality_hold',
    severity: 'high',
    dedupe_key: `quality:${isNcr ? `ncr:${d.ncr_id}` : `inspection:${d.inspection_id}`}`,
    source_type: isNcr ? 'non_conformance' : 'inspection',
    source_event_id: event.id,
    source_reference: ref ?? null,
    order_ids: [d.production_order_id],
    message: isNcr
      ? `Non-conformance ${ref}${d.title ? `: ${d.title}` : ''} on a scheduled order`
      : `Inspection ${ref} failed on a scheduled order`,
  });
}

export const orderStateHandler = (db: Database) => withOutbox(db, onOrderState);
export const machineStatusHandler = (db: Database) => withOutbox(db, onMachineStatus);
export const workOrderHandler = (db: Database) => withOutbox(db, onWorkOrder);
export const breakdownHandler = (db: Database) => withOutbox(db, onBreakdown);
export const reservationHandler = (db: Database) => withOutbox(db, onReservation);
export const qualityHandler = (db: Database) => withOutbox(db, onQuality);
export const operationHandler: EventHandler = (event, tx) => onOperation(tx, event);
export const availabilityHandler: EventHandler = (event, tx) => onAvailability(tx, event);
export const supplyHandler: EventHandler = (event, tx) => onSupply(tx, event);
export const planningProfileHandler = (db: Database) => withOutbox(db, onPlanningProfile);
export const workstationStateHandler = (db: Database) => withOutbox(db, onWorkstationState);

export const workflowOutcomeHandler = (db: Database) =>
  withOutbox(db, async (env, e) => {
    const d = WorkflowOutcomeData.safeParse(e.data);
    if (!d.success || d.data.source_module !== 'planning') return;
    const key = parseKey(d.data.source_request_key);
    if (!key) return;
    if (key.subject === 'production_plan') await applyPlanOutcome(env, d.data, key.id, key.at);
    else await applyRevisionOutcome(env, d.data, key.id, key.at);
  });

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const outcomes = new EventConsumer(db, WORKFLOW_OUTCOME_CONSUMER, options);
  for (const type of WORKFLOW_OUTCOME_EVENTS) {
    outcomes.on(WORKFLOW_TOPICS.REQUEST_EVENTS, type, workflowOutcomeHandler(db));
  }
  return [
    outcomes,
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
        workstationStateHandler(db),
      )
      .on(MACHINE_TOPICS.MACHINE_STATE, MACHINE_EVENTS.STATE, machineRefHandler),
    new EventConsumer(db, PRODUCTION_CONSUMER, options)
      .on(PRODUCTION_TOPICS.ORDER_STATE, PRODUCTION_EVENTS.ORDER_STATE, orderStateHandler(db))
      .on(PRODUCTION_TOPICS.OPERATION_EVENTS, 'mom.production.operation.*', operationHandler),
    new EventConsumer(db, RESOURCE_CONSUMER, options)
      .on(MACHINE_TOPICS.MACHINE_EVENTS, MACHINE_EVENTS.STATUS_CHANGED, machineStatusHandler(db))
      .on(MACHINE_TOPICS.MACHINE_EVENTS, MACHINE_EVENTS.DOWNTIME_STARTED, machineStatusHandler(db))
      .on(MACHINE_TOPICS.MACHINE_EVENTS, MACHINE_EVENTS.DOWNTIME_ENDED, machineStatusHandler(db))
      .on(
        MAINTENANCE_TOPICS.WORK_ORDER_EVENTS,
        'mom.maintenance.work_order.*',
        workOrderHandler(db),
      )
      .on(
        MAINTENANCE_TOPICS.BREAKDOWN_EVENTS,
        MAINTENANCE_EVENTS.BREAKDOWN_REPORTED,
        breakdownHandler(db),
      )
      .on(
        MAINTENANCE_TOPICS.BREAKDOWN_EVENTS,
        MAINTENANCE_EVENTS.BREAKDOWN_RESTORED,
        breakdownHandler(db),
      )
      .on(
        MAINTENANCE_TOPICS.BREAKDOWN_EVENTS,
        MAINTENANCE_EVENTS.BREAKDOWN_RESOLVED,
        breakdownHandler(db),
      ),
    new EventConsumer(db, MATERIAL_CONSUMER, options)
      .on(
        INVENTORY_TOPICS.STOCK_EVENTS,
        INVENTORY_EVENTS.STOCK_AVAILABILITY_CHANGED,
        availabilityHandler,
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_SHORTAGE_DETECTED,
        reservationHandler(db),
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_ALLOCATED,
        reservationHandler(db),
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_ISSUED,
        reservationHandler(db),
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_RELEASED,
        reservationHandler(db),
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_CANCELLED,
        reservationHandler(db),
      )
      .on(PROCUREMENT_PURCHASE_ORDER_TOPIC, PROCUREMENT_SUPPLY_CHANGED_EVENT, supplyHandler),
    new EventConsumer(db, WORKFORCE_CONSUMER, options)
      .on(WORKFORCE_TOPICS.EMPLOYEE_STATE, WORKFORCE_EVENTS.EMPLOYEE_STATE, employeeRefHandler)
      .on(WORKFORCE_PROFILE_TOPIC, WORKFORCE_PLANNING_PROFILE_EVENT, planningProfileHandler(db)),
    new EventConsumer(db, QUALITY_CONSUMER, options)
      .on(QUALITY_TOPICS.INSPECTION_EVENTS, QUALITY_EVENTS.INSPECTION_FAILED, qualityHandler(db))
      .on(QUALITY_TOPICS.NCR_EVENTS, QUALITY_EVENTS.NCR_CREATED, qualityHandler(db)),
  ];
}
