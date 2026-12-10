/**
 * Event consumers of resources-service (docs/09 §9.8).
 *
 * Published: mom.resources.{production_line,work_center,workstation}.events.v1,
 *            mom.resources.{work_center,workstation,machine}.state.v1,
 *            mom.resources.{machine,sensor,…}.events.v1
 * Consumed:  mom.organization.site.state.v1       → resources.site_ref projection
 *            mom.organization.department.state.v1 → resources.department_ref projection
 *            mom.production.work_order.events.v1  → equipment timeline and, for machines
 *                                                   in production mode, operational status
 *            mom.maintenance.downtime.events.v1   → status faulted / under_maintenance while
 *                                                   maintenance downtime is open, idle after the
 *                                                   last one ends; equipment timeline
 *            mom.maintenance.{breakdown,work_order}.events.v1 → equipment timeline
 *            mom.planning.schedule.{published,released}.v1 → `reserved` machine availability
 *                                                   periods (source_type planning)
 */
import { and, eq, isNull } from 'drizzle-orm';
import {
  DepartmentStateData,
  DowntimeEventData,
  MAINTENANCE_TOPICS,
  MaintenanceTimelineData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCTION_TOPICS,
  SiteStateData,
  type CloudEvent,
  type OperationalStatus,
} from '@mom/contracts';
import { DomainError, NotFound } from '@mom/kernel';
import {
  EventConsumer,
  referenceHandler,
  type Actor,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { changeStatus, flushEvents, openInterval, timeline } from './application/machine-ops';
import {
  mirrorPublishedSchedule,
  releasePlanningSchedule,
} from './application/planning-reservations';
import { EventStream } from './domain/machine';
import { MachineRepository } from './infrastructure/machine-repositories';
import { assignmentTable, departmentRefTable } from './infrastructure/machine-tables';
import { siteRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'resources.reference-data';
export const PRODUCTION_CONSUMER = 'resources.production-activity';
export const MAINTENANCE_CONSUMER = 'resources.maintenance-activity';
export const PLANNING_CONSUMER = 'resources.planning-reservations';

export const planningScheduleHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    event.type === PLANNING_EVENTS.SCHEDULE_RELEASED
      ? releasePlanningSchedule(event, tx, db)
      : mirrorPublishedSchedule(event, tx, db);

export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export const departmentRefHandler = referenceHandler(departmentRefTable, (data) => {
  const d = DepartmentStateData.parse(data);
  return { siteId: d.site_id, code: d.code, name: d.name, status: d.status };
});

/** Work-order lifecycle events that matter on the equipment timeline. */
const WORK_ORDER_EVENTS = [
  'started',
  'paused',
  'resumed',
  'completed',
  'held',
  'released_hold',
  'cancelled',
  'rejected',
];

/**
 * Production stays authoritative for what ran where (plan §7.1): the machine timeline
 * records it, and machines in `production` status mode follow their workstation's work.
 */
export function productionActivityHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const name = /^mom\.production\.work_order\.([a-z_]+)\.v1$/.exec(event.type)?.[1];
    if (!name || !WORK_ORDER_EVENTS.includes(name)) return;
    const data = event.data as {
      work_order_id?: string;
      work_order_number?: string;
      workstation_id?: string | null;
      from?: string;
      to?: string;
      reason?: string | null;
    };
    if (!data.workstation_id) return;
    const assignments = await tx
      .select({ machineId: assignmentTable.machineId, type: assignmentTable.assignmentType })
      .from(assignmentTable)
      .where(
        and(
          eq(assignmentTable.workstationId, data.workstation_id),
          isNull(assignmentTable.effectiveTo),
        ),
      );
    const at = new Date(event.time);
    const now = new Date();
    const actor: Actor = {
      type: 'system',
      id: String(event.actor.id ?? '00000000-0000-0000-0000-000000000000'),
      name: 'production-activity',
      onbehalfof: null,
    };
    const streams: EventStream[] = [];
    for (const a of assignments.sort((x, y) => x.machineId.localeCompare(y.machineId))) {
      const machine = await new MachineRepository(tx).get(a.machineId, { forUpdate: true });
      const ref = data.work_order_number ?? data.work_order_id ?? null;
      await timeline(tx, {
        machine,
        type: `production.work_order_${name}`,
        summary: `Work order ${ref ?? ''} ${name.replaceAll('_', ' ')}${data.reason ? ` — ${data.reason}` : ''}`,
        details: {
          work_order_id: data.work_order_id,
          from: data.from,
          to: data.to,
          assignment_type: a.type,
        },
        source: 'production',
        sourceReference: ref,
        actorId: null,
        at,
        now,
      });
      if (machine.statusMode !== 'production' || a.type !== 'primary') continue;
      const status: OperationalStatus | null =
        data.to === 'in_progress'
          ? 'running'
          : data.from === 'in_progress'
            ? 'waiting_for_production'
            : null;
      if (!status) continue;
      const stream = EventStream.forMachine(machine);
      streams.push(stream);
      try {
        await changeStatus(
          tx,
          machine,
          stream,
          {
            status,
            source: 'production',
            at,
            actorId: null,
            sourceReference: ref ? `work_order:${ref}` : null,
          },
          now,
        );
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
      }
    }
    await flushEvents(
      tx,
      db.platform,
      streams,
      { tenantId: event.tenantid, actor, correlationId: event.correlationid },
      now,
    );
  };
}

/** The machine, or null when it is not known here (an event from before it was registered). */
async function machineOrNull(tx: Tx, id: string, forUpdate: boolean) {
  try {
    return await new MachineRepository(tx).get(id, { forUpdate });
  } catch (error) {
    if (error instanceof NotFound) return null;
    throw error;
  }
}

/** Breakdown phases: the machine is faulted until it is being inspected after repair. */
const FAULT_PHASES = new Set(['waiting_technician', 'diagnosis', 'repair', 'waiting_parts']);
/** Maintenance lifecycle events that go on the equipment timeline. */
const MAINTENANCE_TIMELINE = new Set([
  'breakdown.reported',
  'breakdown.restored',
  'breakdown.resolved',
  'breakdown.cancelled',
  'work_order.created',
  'work_order.started',
  'work_order.completed',
  'work_order.closed',
  'work_order.cancelled',
]);

const MAINTENANCE_ACTOR: Actor = {
  type: 'system',
  id: '00000000-0000-0000-0000-000000000000',
  name: 'maintenance-activity',
  onbehalfof: null,
};

/**
 * Maintenance is authoritative for maintenance downtime (plan F §8.3): while a downtime event is
 * open the machine is `faulted` (breakdown phases before inspection) or `under_maintenance`;
 * when the last open maintenance downtime ends it returns to `idle`, unless something else has
 * set its status since. Breakdown and work order milestones go on the equipment timeline.
 */
export function maintenanceActivityHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const match = /^mom\.maintenance\.([a-z_]+)\.([a-z_]+)\.v1$/.exec(event.type);
    if (!match) return;
    const [, entity, name] = match as unknown as [string, string, string];
    const at = new Date(event.time);
    const now = new Date();
    if (entity === 'downtime') {
      const d = DowntimeEventData.safeParse(event.data);
      if (!d.success) return;
      const machine = await machineOrNull(tx, d.data.machine_id, true);
      if (!machine) return;
      const ref = `downtime:${d.data.downtime_number}`;
      let status: OperationalStatus | null = null;
      if (name === 'started' || name === 'phase_changed') {
        status =
          d.data.breakdown_id && d.data.phase && FAULT_PHASES.has(d.data.phase)
            ? 'faulted'
            : 'under_maintenance';
      } else if (name === 'ended' && !d.data.machine_has_open_downtime) {
        // Only undo our own status: a later manual / sensor status stays.
        const open = await openInterval(tx, machine.id);
        if (open?.sourceType === 'maintenance') status = 'idle';
      }
      if (name !== 'phase_changed') {
        await timeline(tx, {
          machine,
          type: `maintenance.downtime_${name}`,
          summary: `${d.data.is_planned ? 'Planned' : 'Unplanned'} maintenance downtime ${d.data.downtime_number} ${name}${
            d.data.duration_minutes !== null ? ` (${d.data.duration_minutes} min)` : ''
          }${d.data.reason ? ` — ${d.data.reason}` : ''}`,
          details: {
            downtime_event_id: d.data.downtime_event_id,
            breakdown_id: d.data.breakdown_id,
            work_order_id: d.data.work_order_id,
            phase: d.data.phase,
          },
          source: 'maintenance',
          sourceReference: d.data.downtime_number,
          actorId: null,
          at,
          now,
        });
      }
      if (!status) return;
      const stream = EventStream.forMachine(machine);
      try {
        await changeStatus(
          tx,
          machine,
          stream,
          { status, source: 'maintenance', at, actorId: null, sourceReference: ref },
          now,
        );
      } catch (error) {
        // Not operational (retired, …) or out of order: the timeline entry is enough.
        if (!(error instanceof DomainError)) throw error;
      }
      await flushEvents(
        tx,
        db.platform,
        [stream],
        { tenantId: event.tenantid, actor: MAINTENANCE_ACTOR, correlationId: event.correlationid },
        now,
      );
      return;
    }
    if (!MAINTENANCE_TIMELINE.has(`${entity}.${name}`)) return;
    const data = MaintenanceTimelineData.safeParse(event.data);
    if (!data.success) return;
    const machine = await machineOrNull(tx, data.data.machine_id, false);
    if (!machine) return;
    await timeline(tx, {
      machine,
      type: `maintenance.${entity}_${name}`,
      summary: data.data.summary,
      details: {
        [`${entity}_id`]: event.aggregateid,
        number: data.data.number,
        status: data.data.status,
      },
      source: 'maintenance',
      sourceReference: data.data.number,
      actorId: null,
      at,
      now,
    });
  };
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const maintenance = new EventConsumer(db, MAINTENANCE_CONSUMER, options);
  for (const topic of [
    MAINTENANCE_TOPICS.DOWNTIME_EVENTS,
    MAINTENANCE_TOPICS.BREAKDOWN_EVENTS,
    MAINTENANCE_TOPICS.WORK_ORDER_EVENTS,
  ]) {
    const entity = topic.split('.')[2];
    maintenance.on(topic, `mom.maintenance.${entity}.*.v1`, maintenanceActivityHandler(db));
  }
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        ORGANIZATION_TOPICS.DEPARTMENT_STATE,
        ORGANIZATION_EVENTS.DEPARTMENT_STATE,
        departmentRefHandler,
      ),
    new EventConsumer(db, PRODUCTION_CONSUMER, options).on(
      PRODUCTION_TOPICS.WORK_ORDER_EVENTS,
      'mom.production.work_order.*.v1',
      productionActivityHandler(db),
    ),
    maintenance,
    new EventConsumer(db, PLANNING_CONSUMER, options)
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_PUBLISHED,
        planningScheduleHandler(db),
      )
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_RELEASED,
        planningScheduleHandler(db),
      ),
  ];
}
