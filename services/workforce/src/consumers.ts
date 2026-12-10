/**
 * Event consumers of workforce-service (plan §5.5, §7).
 *
 * Published: mom.workforce.{employee,attendance,shift,assignment,...}.events.v1,
 *            mom.workforce.employee.state.v1
 * Consumed (compacted state topics → local projections, version-guarded upserts):
 *   mom.organization.site.state.v1         → workforce.site_ref
 *   mom.organization.department.state.v1   → workforce.department_ref
 *   mom.organization.member.events.v1      → workforce.member_ref (joined / status_changed)
 *   mom.resources.work_center.state.v1     → workforce.work_center_ref
 *   mom.resources.workstation.state.v1     → workforce.workstation_ref
 *   mom.resources.machine.state.v1         → workforce.machine_ref
 *   mom.production.work_order.state.v1     → workforce.work_order_ref; a completed, cancelled or
 *                                            rejected work order closes its open task assignments
 *   mom.planning.schedule.{published,released}.v1 → workforce.planning_employee_reservation
 *                                            (crew bookings of the published schedules)
 */
import { sql } from 'drizzle-orm';
import {
  DepartmentStateData,
  MACHINE_EVENTS,
  MACHINE_TOPICS,
  MachineStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  SiteStateData,
  WorkCenterStateData,
  WorkOrderStateData,
  WorkstationStateData,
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
import { closeWorkOrderAssignments } from './application/assignments';
import { OutboxSink } from './application/events';
import {
  mirrorPublishedSchedule,
  releasePlanningSchedule,
} from './application/planning-reservations';
import {
  departmentRefTable,
  machineRefTable,
  memberRefTable,
  siteRefTable,
  workCenterRefTable,
  workOrderRefTable,
  workstationRefTable,
} from './infrastructure/tables';
import { one } from './infrastructure/sql';

export const REFERENCE_DATA_CONSUMER = 'workforce.reference-data';
export const WORK_ORDER_CONSUMER = 'workforce.work-orders';
export const PLANNING_CONSUMER = 'workforce.planning-reservations';

export const planningScheduleHandler: EventHandler = (event, tx) =>
  event.type === PLANNING_EVENTS.SCHEDULE_RELEASED
    ? releasePlanningSchedule(event, tx)
    : mirrorPublishedSchedule(event, tx);

export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export const departmentRefHandler = referenceHandler(departmentRefTable, (data) => {
  const d = DepartmentStateData.parse(data);
  return { siteId: d.site_id, code: d.code, name: d.name, status: d.status };
});

export const workCenterRefHandler = referenceHandler(workCenterRefTable, (data) => {
  const wc = WorkCenterStateData.parse(data);
  return { siteId: wc.site_id, code: wc.code, name: wc.name, status: wc.status };
});

export const workstationRefHandler = referenceHandler(workstationRefTable, (data) => {
  const ws = WorkstationStateData.parse(data);
  return {
    siteId: ws.site_id,
    workCenterId: ws.work_center_id,
    code: ws.code,
    name: ws.name,
    status: ws.status,
    availability: ws.availability,
  };
});

export const machineRefHandler = referenceHandler(machineRefTable, (data) => {
  const m = MachineStateData.parse(data);
  return {
    siteId: m.site_id,
    machineCode: m.machine_code,
    name: m.name,
    categoryId: m.category_id,
    lifecycleStatus: m.lifecycle_status,
    workstations: m.workstations,
  };
});

/** Membership events carry the user id; `joined` activates, `status_changed` carries `to`. */
export const memberRefHandler: EventHandler = async (event, tx) => {
  const data = event.data as { user_id?: string; to?: string };
  if (!data.user_id) return;
  const name = event.type.split('.').at(-2);
  const status = name === 'joined' ? 'active' : name === 'status_changed' ? data.to : undefined;
  if (!status) return;
  await upsertReference(tx, memberRefTable, event, () => ({ userId: data.user_id, status }));
};

const TERMINAL = new Set(['completed', 'cancelled', 'rejected']);
const toDate = (v: string | null | undefined) => (v ? new Date(v) : null);

export function workOrderHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const wo = WorkOrderStateData.parse(event.data);
    await upsertReference(tx, workOrderRefTable, event, () => ({
      siteId: wo.site_id,
      orderId: wo.order_id,
      orderNumber: wo.order_number ?? null,
      operationId: wo.operation_id,
      workOrderNumber: wo.work_order_number,
      workCenterId: wo.work_center_id,
      workstationId: wo.workstation_id,
      status: wo.status,
      plannedStartAt: toDate(wo.planned_start_at),
      plannedEndAt: toDate(wo.planned_end_at),
      actualStartAt: toDate(wo.actual_start_at),
      actualEndAt: toDate(wo.actual_end_at),
    }));
    if (!TERMINAL.has(wo.status)) return;
    // Only act on the newest snapshot (an older redelivery must not close anything twice).
    const current = await one<{ version: number }>(
      tx,
      sql`SELECT version FROM workforce.work_order_ref WHERE id = ${wo.work_order_id}`,
    );
    if (current && current.version > event.aggregateversion) return;
    const now = new Date();
    const at = toDate(wo.actual_end_at) ?? new Date(event.time);
    const outbox = new OutboxSink();
    const closed = await closeWorkOrderAssignments(
      { tx, tenantId: event.tenantid, now, sink: outbox.sink },
      wo.work_order_id,
      wo.status as 'completed' | 'cancelled' | 'rejected',
      at > now ? now : at,
    );
    if (closed > 0) {
      await outbox.flush(
        tx,
        db,
        { tenantId: event.tenantid, correlationId: event.correlationid },
        now,
      );
    }
  };
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        ORGANIZATION_TOPICS.DEPARTMENT_STATE,
        ORGANIZATION_EVENTS.DEPARTMENT_STATE,
        departmentRefHandler,
      )
      .on(ORGANIZATION_TOPICS.MEMBER_EVENTS, 'mom.organization.member.*', memberRefHandler)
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
    new EventConsumer(db, WORK_ORDER_CONSUMER, options).on(
      PRODUCTION_TOPICS.WORK_ORDER_STATE,
      PRODUCTION_EVENTS.WORK_ORDER_STATE,
      workOrderHandler(db),
    ),
    new EventConsumer(db, PLANNING_CONSUMER, options)
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_PUBLISHED,
        planningScheduleHandler,
      )
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_RELEASED,
        planningScheduleHandler,
      ),
  ];
}
