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
 */
import { and, eq, isNull } from 'drizzle-orm';
import {
  DepartmentStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PRODUCTION_TOPICS,
  SiteStateData,
  type CloudEvent,
  type OperationalStatus,
} from '@mom/contracts';
import { DomainError } from '@mom/kernel';
import {
  EventConsumer,
  referenceHandler,
  type Actor,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { changeStatus, flushEvents, timeline } from './application/machine-ops';
import { EventStream } from './domain/machine';
import { MachineRepository } from './infrastructure/machine-repositories';
import { assignmentTable, departmentRefTable } from './infrastructure/machine-tables';
import { siteRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'resources.reference-data';
export const PRODUCTION_CONSUMER = 'resources.production-activity';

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

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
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
  ];
}
