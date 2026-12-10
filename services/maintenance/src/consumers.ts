/**
 * Event consumers of maintenance-service (plan §8.2). Every handler is idempotent: projections
 * are version- or time-guarded upserts, reactions are keyed by the source's natural ids
 * (assignment id, reservation id, movement id + ledger entry), and the inbox drops redeliveries.
 *
 * Consumed:
 *   mom.organization.site.state.v1                  → site_ref
 *   mom.resources.machine.state.v1                  → machine_ref; retired / disposed → suspend schedules
 *   mom.resources.machine.meter_reading_recorded.v1 → meter_ref (newest reading only) → meter schedules
 *   mom.workforce.employee.state.v1                 → employee_ref
 *   mom.product_definition.item.state.v1            → item_ref
 *   mom.production.production_order.state.v1       → production_order_ref
 *   mom.workforce.task_assignment.*.v1              → work_order_assignment, work order status, labour
 *   mom.inventory.reservation.*.v1                  → material_reservation_link, material status
 *   mom.inventory.stock.{issued,received,scrapped,movement_reversed}.v1 → material_transaction
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  EmployeeStateData,
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  ItemStateData,
  MACHINE_EVENTS,
  MACHINE_TOPICS,
  MachineStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  SiteStateData,
  WORKFORCE_TOPICS,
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
import { applyTaskEvent, TaskEventData } from './application/assignments';
import { OutboxSink, systemEnv, type Env } from './application/events';
import { applyWorkflowOutcome } from './application/workflow-approvals';
import {
  applyReservationEvent,
  applyStockEvent,
  ReservationEventData,
  StockEventData,
} from './application/materials';
import { evaluateMeterSchedules, suspendMachineSchedules } from './application/preventive';
import { one } from './infrastructure/sql';
import {
  employeeRefTable,
  itemRefTable,
  machineRefTable,
  productionOrderRefTable,
  siteRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'maintenance.reference-data';
export const METER_CONSUMER = 'maintenance.meter-readings';
export const WORKFORCE_CONSUMER = 'maintenance.workforce-tasks';
export const INVENTORY_CONSUMER = 'maintenance.inventory';
/** Work order / cost adjustment approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J §13.1). */
export const WORKFLOW_OUTCOME_CONSUMER = 'maintenance.workflow-outcomes';

export const workflowOutcomeHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    react(db, event, tx, async (env) => {
      const d = WorkflowOutcomeData.safeParse(event.data);
      if (d.success) await applyWorkflowOutcome(env, d.data);
    });

export const METER_READING_RECORDED = 'mom.resources.machine.meter_reading_recorded.v1';
const TASK_KINDS = ['assigned', 'changed', 'started', 'paused', 'completed', 'cancelled'] as const;
const RESERVATION_KINDS = [
  'created',
  'allocated',
  'shortage_detected',
  'issued',
  'released',
  'cancelled',
  'expired',
] as const;
const STOCK_TYPES = [
  INVENTORY_EVENTS.STOCK_ISSUED,
  INVENTORY_EVENTS.STOCK_RECEIVED,
  INVENTORY_EVENTS.STOCK_SCRAPPED,
  INVENTORY_EVENTS.STOCK_MOVEMENT_REVERSED,
];
const NOT_MAINTAINABLE = new Set(['retired', 'disposed']);

/** Run a reaction in the event's transaction with a system environment; flush its events. */
async function react(db: Database, event: CloudEvent, tx: Tx, fn: (env: Env) => Promise<void>) {
  const now = new Date();
  const outbox = new OutboxSink();
  await fn(systemEnv(tx, event.tenantid, now, outbox.sink));
  await outbox.flush(tx, db, { tenantId: event.tenantid, correlationId: event.correlationid }, now);
}

// -- reference data ------------------------------------------------------------------------------
export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export const employeeRefHandler = referenceHandler(employeeRefTable, (data) => {
  const e = EmployeeStateData.parse(data);
  return {
    employeeNumber: e.employee_number,
    displayName: e.display_name,
    employmentStatus: e.employment_status,
    primarySiteId: e.primary_site_id,
    siteIds: e.site_ids,
    categoryKind: e.category_kind,
    userId: e.user_id,
  };
});

export const itemRefHandler = referenceHandler(itemRefTable, (data) => {
  const item = ItemStateData.parse(data);
  return {
    code: item.code,
    name: item.name,
    itemType: item.item_type,
    baseUom: item.base_uom.toUpperCase(),
    status: item.status,
  };
});

export const productionOrderRefHandler = referenceHandler(productionOrderRefTable, (data) => {
  const o = ProductionOrderStateData.parse(data);
  return {
    siteId: o.site_id,
    orderNumber: o.order_number,
    itemId: o.item_id,
    uom: o.uom,
    status: o.status,
    finishedGoodQuantity: o.finished_good_quantity,
    actualEndAt: o.actual_end_at ? new Date(o.actual_end_at) : null,
  };
});

/** machine_ref; a machine that is retired or disposed has its active schedules suspended. */
export function machineHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const m = MachineStateData.parse(event.data);
    await upsertReference(tx, machineRefTable, event, () => ({
      siteId: m.site_id,
      machineCode: m.machine_code,
      name: m.name,
      categoryId: m.category_id,
      workCenterId: m.work_center_id,
      productionLineId: m.production_line_id,
      locationId: m.location_id,
      lifecycleStatus: m.lifecycle_status,
    }));
    if (!NOT_MAINTAINABLE.has(m.lifecycle_status)) return;
    // Only the newest snapshot acts (an older redelivery must not suspend anything).
    const current = await one<{ version: number; lifecycle_status: string }>(
      tx,
      sql`SELECT version, lifecycle_status FROM maintenance.machine_ref WHERE id = ${m.machine_id}`,
    );
    if (
      current &&
      (current.version > event.aggregateversion || current.lifecycle_status !== m.lifecycle_status)
    )
      return;
    await react(db, event, tx, (env) => suspendMachineSchedules(env, m.machine_id));
  };
}

// -- meter readings ------------------------------------------------------------------------------
export const MeterReadingData = z.looseObject({
  machine_id: z.uuid(),
  meter_id: z.uuid(),
  meter_code: z.string().nullish(),
  meter_type: z.string().nullish(),
  reading_type: z.string().nullish(),
  value: z.union([z.string(), z.number()]).nullish(),
  lifetime_value: z.union([z.string(), z.number()]),
  unit: z.string().nullish(),
});

/**
 * Keep the newest lifetime value per meter (a late, older reading changes nothing) and evaluate
 * the meter's schedules when it moved forward.
 */
export function meterReadingHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const r = MeterReadingData.parse(event.data);
    const at = new Date(event.time);
    const siteId =
      event.siteid ??
      (
        await one<{ site_id: string }>(
          tx,
          sql`SELECT site_id FROM maintenance.machine_ref WHERE id = ${r.machine_id}`,
        )
      )?.site_id;
    if (!siteId) throw new Error(`Machine ${r.machine_id} of meter ${r.meter_id} is not known yet`);
    const updated = await tx.execute(sql`
      INSERT INTO maintenance.meter_ref (id, tenant_id, site_id, machine_id, meter_code, meter_type, unit, value,
        lifetime_value, last_reading_at, synced_at)
      VALUES (${r.meter_id}, ${event.tenantid}, ${siteId}, ${r.machine_id}, ${r.meter_code ?? null},
        ${r.meter_type ?? null}, ${r.unit ?? null}, ${r.value === null || r.value === undefined ? null : String(r.value)},
        ${String(r.lifetime_value)}, ${at}, now())
      ON CONFLICT (id) DO UPDATE SET
        meter_code = COALESCE(EXCLUDED.meter_code, maintenance.meter_ref.meter_code),
        meter_type = COALESCE(EXCLUDED.meter_type, maintenance.meter_ref.meter_type),
        unit = COALESCE(EXCLUDED.unit, maintenance.meter_ref.unit),
        value = EXCLUDED.value, lifetime_value = EXCLUDED.lifetime_value,
        last_reading_at = EXCLUDED.last_reading_at, synced_at = now()
      WHERE maintenance.meter_ref.last_reading_at <= EXCLUDED.last_reading_at
      RETURNING id`);
    if ((updated.rowCount ?? 0) === 0) return;
    await react(db, event, tx, async (env) => {
      await evaluateMeterSchedules(env, r.meter_id);
    });
  };
}

// -- workforce and inventory ---------------------------------------------------------------------
const kindOf = (type: string) => type.split('.').at(-2) ?? '';

export function taskAssignmentHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const data = TaskEventData.parse(event.data);
    if (data.task_source !== 'maintenance') return;
    await react(db, event, tx, (env) =>
      applyTaskEvent(env, kindOf(event.type), data, new Date(event.time)),
    );
  };
}

export function reservationHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const data = ReservationEventData.parse(event.data);
    await react(db, event, tx, (env) =>
      applyReservationEvent(env, kindOf(event.type), data, new Date(event.time)),
    );
  };
}

export function stockHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const data = StockEventData.safeParse(event.data);
    // Movements without the ledger shape (transfers, status changes) are not maintenance material.
    if (!data.success) return;
    await react(db, event, tx, (env) => applyStockEvent(env, data.data));
  };
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const workforce = new EventConsumer(db, WORKFORCE_CONSUMER, options);
  for (const kind of TASK_KINDS) {
    workforce.on(
      WORKFORCE_TOPICS.TASK_ASSIGNMENT_EVENTS,
      `mom.workforce.task_assignment.${kind}.v1`,
      taskAssignmentHandler(db),
    );
  }
  const inventory = new EventConsumer(db, INVENTORY_CONSUMER, options);
  for (const kind of RESERVATION_KINDS) {
    inventory.on(
      INVENTORY_TOPICS.RESERVATION_EVENTS,
      `mom.inventory.reservation.${kind}.v1`,
      reservationHandler(db),
    );
  }
  for (const type of STOCK_TYPES)
    inventory.on(INVENTORY_TOPICS.STOCK_EVENTS, type, stockHandler(db));
  const outcomes = new EventConsumer(db, WORKFLOW_OUTCOME_CONSUMER, options);
  for (const type of WORKFLOW_OUTCOME_EVENTS) {
    outcomes.on(WORKFLOW_TOPICS.REQUEST_EVENTS, type, workflowOutcomeHandler(db));
  }
  return [
    outcomes,
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(MACHINE_TOPICS.MACHINE_STATE, MACHINE_EVENTS.STATE, machineHandler(db))
      .on(WORKFORCE_TOPICS.EMPLOYEE_STATE, 'mom.workforce.employee.state.v1', employeeRefHandler)
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(PRODUCTION_TOPICS.ORDER_STATE, PRODUCTION_EVENTS.ORDER_STATE, productionOrderRefHandler),
    new EventConsumer(db, METER_CONSUMER, options).on(
      MACHINE_TOPICS.MACHINE_EVENTS,
      METER_READING_RECORDED,
      meterReadingHandler(db),
    ),
    workforce,
    inventory,
  ];
}
