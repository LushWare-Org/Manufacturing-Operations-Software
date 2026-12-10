/**
 * Planning's employee bookings (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2).
 *
 * Consumer `workforce.planning-reservations` keeps the crew of each published planning schedule
 * beside the employees (`planning_employee_reservation`): a new version replaces the schedule's
 * bookings, a released schedule removes them, and `planning_schedule_mirror` ignores late,
 * older and post-release events. Planning owns the booking; workforce does not turn it into a
 * task assignment (that stays a supervisor's decision) but shows it with what it clashes with:
 * approved absences and exclusive task assignments for other orders.
 */
import { sql } from 'drizzle-orm';
import {
  ScheduleReleasedData,
  SchedulePublishedData,
  type CloudEvent,
  type EmployeePlanningLoad,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Tx } from '@mom/service-kit';
import { one, rows } from '../infrastructure/sql';

const S = 'workforce';

export async function mirrorPublishedSchedule(event: CloudEvent, tx: Tx): Promise<void> {
  const data = SchedulePublishedData.parse(event.data);
  const at = new Date(event.time);
  const now = new Date();
  const newer = await one(
    tx,
    sql`INSERT INTO workforce.planning_schedule_mirror AS m
          (tenant_id, schedule_id, schedule_number, version_no, published_at, released_at, updated_at)
        VALUES (${event.tenantid}, ${data.schedule_id}, ${data.schedule_number}, ${data.version_no}, ${at}, NULL, ${now})
        ON CONFLICT (tenant_id, schedule_id) DO UPDATE
          SET version_no = EXCLUDED.version_no, published_at = EXCLUDED.published_at, updated_at = EXCLUDED.updated_at
          WHERE m.released_at IS NULL AND (m.published_at IS NULL OR m.published_at < EXCLUDED.published_at)
        RETURNING schedule_id`,
  );
  // Older than what is mirrored, or the schedule was released: nothing to do.
  if (!newer) return;
  await removeBookings(tx, event.tenantid, data.schedule_id);
  const crew = data.operations.flatMap((o) => o.crew.map((c) => ({ op: o, c })));
  if (crew.length === 0) return;
  // Only employees of the schedule's plant known here get bookings.
  const known = new Set(
    (
      await rows<{ employee_id: string }>(
        tx,
        sql`SELECT employee_id FROM ${sql.raw(S)}.employee_site
            WHERE tenant_id = ${event.tenantid} AND site_id = ${data.site_id}
              AND employee_id IN (${sql.join(
                [...new Set(crew.map((x) => x.c.employee_id))].map((id) => sql`${id}`),
                sql`, `,
              )})`,
      )
    ).map((r) => r.employee_id),
  );
  for (const { op, c } of crew) {
    if (!known.has(c.employee_id)) continue;
    await tx.execute(sql`
      INSERT INTO workforce.planning_employee_reservation (id, tenant_id, site_id, employee_id, schedule_id,
        schedule_number, version_id, version_no, scheduled_operation_id, production_order_id, order_number,
        operation_code, skill_code, resource_type, resource_id, start_at, end_at, created_at)
      VALUES (${uuid7()}, ${event.tenantid}, ${data.site_id}, ${c.employee_id}, ${data.schedule_id},
        ${data.schedule_number}, ${data.version_id}, ${data.version_no}, ${op.scheduled_operation_id},
        ${op.production_order_id}, ${op.order_number}, ${op.operation_code}, ${c.skill_code},
        ${op.resource_type}, ${op.resource_id}, ${new Date(c.start_at)}, ${new Date(c.end_at)}, ${now})`);
  }
}

export async function releasePlanningSchedule(event: CloudEvent, tx: Tx): Promise<void> {
  const data = ScheduleReleasedData.parse(event.data);
  const released = await one(
    tx,
    sql`INSERT INTO workforce.planning_schedule_mirror AS m
          (tenant_id, schedule_id, schedule_number, version_no, published_at, released_at, updated_at)
        VALUES (${event.tenantid}, ${data.schedule_id}, ${data.schedule_number}, 0, NULL, ${new Date(event.time)}, ${new Date()})
        ON CONFLICT (tenant_id, schedule_id) DO UPDATE
          SET released_at = EXCLUDED.released_at, updated_at = EXCLUDED.updated_at
          WHERE m.released_at IS NULL
        RETURNING schedule_id`,
  );
  if (released) await removeBookings(tx, event.tenantid, data.schedule_id);
}

async function removeBookings(tx: Tx, tenantId: string, scheduleId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM workforce.planning_employee_reservation
    WHERE tenant_id = ${tenantId} AND schedule_id = ${scheduleId}`);
}

interface BookingRow {
  id: string;
  schedule_id: string;
  schedule_number: string;
  version_no: number;
  scheduled_operation_id: string;
  production_order_id: string;
  order_number: string;
  operation_code: string | null;
  skill_code: string | null;
  resource_type: string | null;
  resource_id: string | null;
  start_at: Date | string;
  end_at: Date | string;
}

interface ClashRow {
  id: string;
  kind: 'absence' | 'task';
  label: string;
  production_order_id: string | null;
  start_at: Date | string;
  end_at: Date | string;
}

const iso = (v: Date | string) => new Date(v).toISOString();

/** Planning's bookings of an employee between `from` and `to`, with what each clashes with. */
export async function employeePlanningLoad(
  tx: Tx,
  employeeId: string,
  from: Date,
  to: Date,
): Promise<EmployeePlanningLoad> {
  const bookings = await rows<BookingRow>(
    tx,
    sql`SELECT id, schedule_id, schedule_number, version_no, scheduled_operation_id, production_order_id,
          order_number, operation_code, skill_code, resource_type, resource_id, start_at, end_at
        FROM workforce.planning_employee_reservation
        WHERE employee_id = ${employeeId} AND start_at < ${to} AND end_at > ${from}
        ORDER BY start_at, order_number`,
  );
  const span =
    bookings.length === 0
      ? null
      : {
          from: new Date(Math.min(...bookings.map((b) => new Date(b.start_at).getTime()))),
          to: new Date(Math.max(...bookings.map((b) => new Date(b.end_at).getTime()))),
        };
  const clashes = span
    ? await rows<ClashRow>(
        tx,
        sql`SELECT id, 'absence' AS kind, availability_type AS label, NULL::uuid AS production_order_id, start_at, end_at
              FROM workforce.employee_availability_period
             WHERE employee_id = ${employeeId} AND approval_status = 'approved'
               AND availability_type <> 'restricted' AND start_at < ${span.to} AND end_at > ${span.from}
            UNION ALL
            SELECT id, 'task' AS kind, assignment_role AS label, production_order_id,
                   planned_start_at AS start_at, planned_end_at AS end_at
              FROM workforce.employee_task_assignment
             WHERE employee_id = ${employeeId} AND is_exclusive
               AND status IN ('planned', 'in_progress', 'paused')
               AND planned_start_at < ${span.to} AND planned_end_at > ${span.from}`,
      )
    : [];
  const views = bookings.map((b) => {
    const start = new Date(b.start_at).getTime();
    const end = new Date(b.end_at).getTime();
    return {
      id: b.id,
      schedule_id: b.schedule_id,
      schedule_number: b.schedule_number,
      version_no: Number(b.version_no),
      scheduled_operation_id: b.scheduled_operation_id,
      production_order_id: b.production_order_id,
      order_number: b.order_number,
      operation_code: b.operation_code,
      skill_code: b.skill_code,
      resource_type: b.resource_type,
      resource_id: b.resource_id,
      start_at: iso(b.start_at),
      end_at: iso(b.end_at),
      clashes: clashes
        .filter(
          (c) =>
            new Date(c.start_at).getTime() < end &&
            new Date(c.end_at).getTime() > start &&
            // Staffing the same order is the booking being carried out, not a clash.
            c.production_order_id !== b.production_order_id,
        )
        .map((c) => ({
          kind: c.kind,
          id: c.id,
          label: c.label,
          start_at: iso(c.start_at),
          end_at: iso(c.end_at),
        })),
    };
  });
  const minutes = views.reduce(
    (n, b) =>
      n +
      (Math.min(Date.parse(b.end_at), to.getTime()) -
        Math.max(Date.parse(b.start_at), from.getTime())) /
        60_000,
    0,
  );
  return {
    employee_id: employeeId,
    from: from.toISOString(),
    to: to.toISOString(),
    booked_minutes: Math.round(minutes),
    has_clashes: views.some((b) => b.clashes.length > 0),
    bookings: views,
  };
}
