/**
 * Technician assignment and labour (plan §4.4, §4.7).
 *
 * Workforce owns assignments: the web creates them there (task_source = maintenance,
 * external_reference = work order id, machine, required skills) and workforce enforces plant,
 * availability, overlaps and qualifications. Maintenance projects the workforce events into
 * work_order_assignment (keyed by the workforce id), moves the work order (assigned, in progress)
 * and books labour once per completed assignment from the worked minutes. Acceptance and arrival
 * at the machine are maintenance facts recorded here.
 */
import { sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { z } from 'zod';
import {
  AssignmentActionBody,
  type AssignmentListQuery,
  RecordLaborBody,
  VoidBody,
  type LaborEntry,
  type LaborSummary,
  type WorkOrderAssignment,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { fmt, fmtOrNull, laborCost, pickRate, type RateCandidate } from '../domain/reliability';
import { isBookable, MaintenanceRecord } from '../domain/rules';
import { day, iso, isoOrNull, one, rows, toDate, toDateOrNull, where } from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  conflict,
  csv,
  employeeOfUser,
  employeeRefs,
  guardedUpdate,
  inList,
  invalid,
  loadPolicy,
  localDay,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireEmployee,
  getSite,
} from './common';
import { currentPhase, openDowntime, switchPhase } from './downtime';
import { applyMilestone, getBreakdownRow } from './effects';
import { commandEnv, type Env } from './events';
import { getWorkOrderRow, transitionWorkOrder, type WorkOrderRow } from './work-order-core';

interface AssignmentRow {
  id: string;
  tenant_id: string;
  site_id: string;
  work_order_id: string;
  employee_id: string;
  assignment_role: string;
  planned_start_at: unknown;
  planned_end_at: unknown;
  status: WorkOrderAssignment['status'];
  qualification_status: string | null;
  replaces_assignment_id: string | null;
  accepted_at: unknown;
  accepted_by: string | null;
  arrived_at: unknown;
  actual_start_at: unknown;
  actual_end_at: unknown;
  worked_minutes: number;
  last_event_at: unknown;
  version: number;
  wo_number?: string;
}

const ACTIVE = new Set(['planned', 'in_progress', 'paused']);

async function assignmentRow(db: Queryable, id: string) {
  const a = await one<AssignmentRow>(
    db,
    sql`SELECT a.*, w.wo_number FROM maintenance.work_order_assignment a
        JOIN maintenance.work_order w ON w.id = a.work_order_id WHERE a.id = ${id} FOR UPDATE OF a`,
  );
  if (!a) throw notFound('ASSIGNMENT_NOT_FOUND', 'Assignment not found');
  return a;
}

export async function assignmentViews(
  db: Queryable,
  list: AssignmentRow[],
): Promise<WorkOrderAssignment[]> {
  const emp = await employeeRefs(
    db,
    list.map((a) => a.employee_id),
  );
  return list.map((a) => {
    const open = ACTIVE.has(a.status);
    const actions: ('accept' | 'arrive')[] = [];
    if (open && !a.accepted_at) actions.push('accept');
    if (open && !a.arrived_at) actions.push('arrive');
    return {
      id: a.id,
      work_order_id: a.work_order_id,
      wo_number: a.wo_number ?? '',
      employee: emp(a.employee_id),
      assignment_role: a.assignment_role,
      planned_start_at: isoOrNull(a.planned_start_at),
      planned_end_at: isoOrNull(a.planned_end_at),
      status: a.status,
      qualification_status: a.qualification_status,
      replaces_assignment_id: a.replaces_assignment_id,
      accepted_at: isoOrNull(a.accepted_at),
      arrived_at: isoOrNull(a.arrived_at),
      actual_start_at: isoOrNull(a.actual_start_at),
      actual_end_at: isoOrNull(a.actual_end_at),
      worked_minutes: a.worked_minutes,
      actions,
    };
  });
}

export async function workOrderAssignments(db: Queryable, workOrderId: string) {
  const r = await rows<AssignmentRow>(
    db,
    sql`SELECT a.*, w.wo_number FROM maintenance.work_order_assignment a
        JOIN maintenance.work_order w ON w.id = a.work_order_id
        WHERE a.work_order_id = ${workOrderId} ORDER BY a.created_at`,
  );
  return assignmentViews(db, r);
}

export async function listAssignments(
  db: Queryable,
  q: z.output<typeof AssignmentListQuery>,
  principal: Principal,
) {
  let employeeId = q.employee_id ?? null;
  if (q.mine) {
    const e = await employeeOfUser(db, principal.id);
    if (!e) return { items: [] as WorkOrderAssignment[] };
    employeeId = e.id;
  }
  const statuses = csv(q.status);
  const r = await rows<AssignmentRow>(
    db,
    sql`SELECT a.*, w.wo_number FROM maintenance.work_order_assignment a
        JOIN maintenance.work_order w ON w.id = a.work_order_id
        WHERE ${where([
          q.site_id ? sql`a.site_id = ${q.site_id}` : null,
          employeeId ? sql`a.employee_id = ${employeeId}` : null,
          statuses.length ? inList(sql`a.status`, statuses) : null,
        ])}
        ORDER BY a.planned_start_at NULLS LAST, a.created_at LIMIT ${q.limit}`,
  );
  return { items: await assignmentViews(db, r) };
}

/** The caller is the assigned employee, or may plan work at the plant. */
async function requireOwnOrPlanner(db: Queryable, principal: Principal, a: AssignmentRow) {
  if (principal.can(P.WO_PLAN, a.site_id)) return;
  const own = await employeeOfUser(db, principal.id);
  if (own?.id !== a.employee_id) {
    throw conflict('NOT_ASSIGNEE', 'Only the assigned technician (or a planner) can do this');
  }
}

export const AcceptAssignment = defineCommand({
  type: 'maintenance.AcceptAssignment.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AssignmentActionBody }),
  async handle({ id, body }, ctx) {
    const a = await assignmentRow(ctx.tx, id);
    authorize(ctx.principal, P.WO_EXECUTE, a.site_id);
    await requireOwnOrPlanner(ctx.tx, ctx.principal, a);
    if (!ACTIVE.has(a.status))
      throw conflict('ASSIGNMENT_NOT_ACTIVE', `The assignment is ${a.status}`);
    if (a.accepted_at) throw conflict('ALREADY_ACCEPTED', 'The assignment was already accepted');
    const at = body.at ? new Date(body.at) : ctx.now;
    await guardedUpdate(
      ctx.tx,
      'work_order_assignment',
      id,
      a.version,
      sql`accepted_at = ${at}, accepted_by = ${ctx.principal.id}, version = ${a.version + 1}, updated_at = ${ctx.now}`,
    );
    ctx.audit({
      resourceType: 'work_order_assignment',
      resourceId: id,
      changes: changed({ accepted_at: at.toISOString() }),
    });
    return (await assignmentViews(ctx.tx, [await assignmentRow(ctx.tx, id)]))[0]!;
  },
});

/**
 * Arrival at the machine: the breakdown's response milestone (first arrival only) and its
 * downtime moves from waiting for a technician to diagnosis.
 */
export const ArriveAssignment = defineCommand({
  type: 'maintenance.ArriveAssignment.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AssignmentActionBody }),
  async handle({ id, body }, ctx) {
    const a = await assignmentRow(ctx.tx, id);
    authorize(ctx.principal, P.WO_EXECUTE, a.site_id);
    await requireOwnOrPlanner(ctx.tx, ctx.principal, a);
    if (!ACTIVE.has(a.status))
      throw conflict('ASSIGNMENT_NOT_ACTIVE', `The assignment is ${a.status}`);
    if (a.arrived_at) throw conflict('ALREADY_ARRIVED', 'Arrival was already recorded');
    const at = body.at ? new Date(body.at) : ctx.now;
    if (at > ctx.now) throw invalid('FUTURE_TIME', 'Arrival cannot be in the future', 'at');
    await guardedUpdate(
      ctx.tx,
      'work_order_assignment',
      id,
      a.version,
      sql`arrived_at = ${at}, accepted_at = COALESCE(accepted_at, ${at}),
          accepted_by = COALESCE(accepted_by, ${ctx.principal.id}), version = ${a.version + 1}, updated_at = ${ctx.now}`,
    );
    const wo = await getWorkOrderRow(ctx.tx, a.work_order_id);
    const env = commandEnv(ctx);
    if (wo.breakdown_id) {
      const b = await getBreakdownRow(ctx.tx, wo.breakdown_id, true);
      if (['reported', 'in_progress'].includes(b.status)) {
        await applyMilestone(env, b, 'response', at, {
          onlyIfEmpty: true,
          notes: body.notes,
          source: wo.wo_number,
        });
      }
      for (const d of await openDowntime(ctx.tx, { breakdown_id: wo.breakdown_id })) {
        if ((await currentPhase(ctx.tx, d.id)) === 'waiting_technician') {
          await switchPhase(env, d, 'diagnosis', at, body.notes);
        }
      }
    }
    ctx.audit({
      resourceType: 'work_order_assignment',
      resourceId: id,
      changes: changed({ arrived_at: at.toISOString() }),
    });
    return (await assignmentViews(ctx.tx, [await assignmentRow(ctx.tx, id)]))[0]!;
  },
});

// -- workforce events ----------------------------------------------------------------------------
export const TaskEventData = z.looseObject({
  assignment_id: z.uuid(),
  employee_id: z.uuid(),
  task_source: z.string().nullish(),
  external_reference: z.string().nullish(),
  assignment_role: z.string().nullish(),
  planned_start_at: z.string().nullish(),
  planned_end_at: z.string().nullish(),
  qualification_status: z.string().nullish(),
  replaces_assignment_id: z.uuid().nullish(),
  at: z.string().nullish(),
  reason: z.string().nullish(),
  worked_minutes: z.number().int().nullish(),
});
export type TaskEventData = z.infer<typeof TaskEventData>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Apply a workforce task_assignment event (plan §8.2). Ignored unless it is maintenance work for
 * a known work order; replays and out-of-date events are no-ops (keyed by assignment id,
 * guarded by the event time).
 */
export async function applyTaskEvent(
  env: Env,
  kind: string,
  data: TaskEventData,
  occurredAt: Date,
) {
  if (
    data.task_source !== 'maintenance' ||
    !data.external_reference ||
    !UUID.test(data.external_reference)
  ) {
    return;
  }
  const wo = await one<WorkOrderRow>(
    env.tx,
    sql`SELECT * FROM maintenance.work_order WHERE id = ${data.external_reference} FOR UPDATE`,
  );
  if (!wo) return;
  const at = data.at ? new Date(data.at) : occurredAt;
  if (kind === 'assigned') {
    const inserted = await env.tx.execute(sql`
      INSERT INTO maintenance.work_order_assignment (id, tenant_id, site_id, work_order_id, employee_id, assignment_role,
        planned_start_at, planned_end_at, status, qualification_status, replaces_assignment_id, last_event_at,
        version, created_at, updated_at)
      VALUES (${data.assignment_id}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${data.employee_id},
        ${data.assignment_role ?? 'technician'}, ${data.planned_start_at ?? null}, ${data.planned_end_at ?? null},
        'planned', ${data.qualification_status ?? null}, ${data.replaces_assignment_id ?? null}, ${occurredAt}, 1,
        ${env.now}, ${env.now})
      ON CONFLICT (id) DO NOTHING`);
    if ((inserted.rowCount ?? 0) === 0) return;
    if (['approved', 'planned', 'scheduled'].includes(wo.status)) {
      await transitionWorkOrder(env, wo, 'assign', {
        reason: `Technician assigned in workforce (${data.assignment_id})`,
        extra: { employee_id: data.employee_id, assignment_id: data.assignment_id },
      });
    }
    return;
  }
  const a = await one<AssignmentRow>(
    env.tx,
    sql`SELECT * FROM maintenance.work_order_assignment WHERE id = ${data.assignment_id} FOR UPDATE`,
  );
  if (!a) return;
  if (toDate(a.last_event_at) > occurredAt) return; // an older event delivered late
  const next: Record<string, AssignmentRow['status'] | undefined> = {
    started: 'in_progress',
    paused: 'paused',
    completed: 'completed',
    cancelled: 'cancelled',
  };
  const status = next[kind];
  const sets = [
    sql`last_event_at = ${occurredAt}`,
    sql`version = ${a.version + 1}`,
    sql`updated_at = ${env.now}`,
  ];
  if (kind === 'changed') {
    sets.push(
      sql`planned_start_at = COALESCE(${data.planned_start_at ?? null}::timestamptz, planned_start_at)`,
      sql`planned_end_at = COALESCE(${data.planned_end_at ?? null}::timestamptz, planned_end_at)`,
      sql`assignment_role = COALESCE(${data.assignment_role ?? null}, assignment_role)`,
    );
  }
  if (status) sets.push(sql`status = ${status}`);
  if (kind === 'started') sets.push(sql`actual_start_at = COALESCE(actual_start_at, ${at})`);
  if (kind === 'completed') {
    sets.push(sql`actual_end_at = ${at}`, sql`worked_minutes = ${data.worked_minutes ?? 0}`);
  }
  await env.tx.execute(
    sql`UPDATE maintenance.work_order_assignment SET ${sql.join(sets, sql`, `)} WHERE id = ${a.id}`,
  );

  if (kind === 'started' && ['approved', 'planned', 'scheduled', 'assigned'].includes(wo.status)) {
    await transitionWorkOrder(env, wo, 'task_started', {
      at,
      reason: `Work started in workforce (${a.id})`,
      extra: { employee_id: a.employee_id, assignment_id: a.id },
    });
  }
  if (kind === 'completed' && (data.worked_minutes ?? 0) > 0) {
    const started = toDateOrNull(a.actual_start_at);
    await bookLabor(env, wo, {
      employee_id: a.employee_id,
      assignment_id: a.id,
      source: 'workforce_task',
      started_at: started,
      ended_at: at,
      minutes: data.worked_minutes!,
      labor_type: 'regular',
      work_date: null,
      notes: null,
    });
  }
}

// -- labour --------------------------------------------------------------------------------------
interface LaborRow {
  id: string;
  tenant_id: string;
  site_id: string;
  work_order_id: string;
  employee_id: string;
  assignment_id: string | null;
  source: LaborEntry['source'];
  work_date: unknown;
  started_at: unknown;
  ended_at: unknown;
  minutes: number;
  labor_type: LaborEntry['labor_type'];
  hourly_rate: string | null;
  cost: string | null;
  currency_code: string;
  notes: string | null;
  status: LaborEntry['status'];
  void_reason: string | null;
  recorded_by: string | null;
  recorded_at: unknown;
  version: number;
}

export interface NewLabor {
  employee_id: string;
  assignment_id: string | null;
  source: 'workforce_task' | 'manual';
  started_at: Date | null;
  ended_at: Date | null;
  minutes: number;
  labor_type: 'regular' | 'overtime';
  work_date: string | null;
  notes: string | null;
}

/** Book labour with the rate valid on the work date (rate and cost are snapshotted). */
export async function bookLabor(env: Env, wo: WorkOrderRow, l: NewLabor): Promise<string | null> {
  const site = await getSite(env.tx, wo.site_id);
  const workDate = l.work_date ?? localDay(l.started_at ?? l.ended_at ?? env.now, site?.time_zone);
  const rates = await rows<RateCandidate>(
    env.tx,
    sql`SELECT id, site_id, employee_id, hourly_rate::text AS hourly_rate, valid_from::text AS valid_from,
               valid_to::text AS valid_to, status
        FROM maintenance.labor_rate WHERE status = 'active'`,
  );
  const rate = pickRate(rates, l.employee_id, wo.site_id, workDate);
  const policy = await loadPolicy(env.tx);
  const cost = rate ? laborCost(l.minutes, rate.hourly_rate) : null;
  const id = uuid7();
  const inserted = await env.tx.execute(sql`
    INSERT INTO maintenance.labor_entry (id, tenant_id, site_id, work_order_id, employee_id, assignment_id, source,
      work_date, started_at, ended_at, minutes, labor_type, hourly_rate, cost, currency_code, notes, status,
      recorded_by, recorded_at, version)
    VALUES (${id}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${l.employee_id}, ${l.assignment_id}, ${l.source},
      ${workDate}, ${l.started_at}, ${l.ended_at}, ${l.minutes}, ${l.labor_type}, ${rate?.hourly_rate ?? null},
      ${cost?.toFixed() ?? null}, ${policy.currency_code}, ${l.notes}, 'active', ${env.userId}, ${env.now}, 1)
    ON CONFLICT (assignment_id) WHERE assignment_id IS NOT NULL DO NOTHING`);
  if ((inserted.rowCount ?? 0) === 0) return null; // this assignment's labour is already booked
  env.sink(
    MaintenanceRecord.of(
      'LaborEntry',
      'labor',
      { id, tenant_id: env.tenantId },
      { created: true },
    ).event(
      'recorded',
      env.now,
      {
        labor_entry_id: id,
        work_order_id: wo.id,
        wo_number: wo.wo_number,
        site_id: wo.site_id,
        machine_id: wo.machine_id,
        employee_id: l.employee_id,
        source: l.source,
        work_date: workDate,
        minutes: l.minutes,
        hourly_rate: rate?.hourly_rate ?? null,
        cost: cost?.toFixed() ?? null,
        currency_code: policy.currency_code,
      },
      wo.site_id,
    ),
  );
  return id;
}

async function laborViews(db: Queryable, list: LaborRow[]): Promise<LaborEntry[]> {
  const emp = await employeeRefs(
    db,
    list.map((l) => l.employee_id),
  );
  return list.map((l) => ({
    id: l.id,
    work_order_id: l.work_order_id,
    employee: emp(l.employee_id),
    assignment_id: l.assignment_id,
    source: l.source,
    work_date: day(l.work_date),
    started_at: isoOrNull(l.started_at),
    ended_at: isoOrNull(l.ended_at),
    minutes: l.minutes,
    labor_type: l.labor_type,
    hourly_rate: fmtOrNull(l.hourly_rate),
    cost: fmtOrNull(l.cost),
    currency_code: l.currency_code,
    notes: l.notes,
    status: l.status,
    void_reason: l.void_reason,
    recorded_by: l.recorded_by,
    recorded_at: iso(l.recorded_at),
    version: l.version,
  }));
}

export async function laborSummary(db: Queryable, workOrderId: string): Promise<LaborSummary> {
  const list = await rows<LaborRow>(
    db,
    sql`SELECT * FROM maintenance.labor_entry WHERE work_order_id = ${workOrderId} ORDER BY work_date, recorded_at`,
  );
  const planned = await rows<{ employee_id: string; minutes: number }>(
    db,
    sql`SELECT employee_id,
               COALESCE(sum(EXTRACT(EPOCH FROM (planned_end_at - planned_start_at)) / 60), 0)::int AS minutes
        FROM maintenance.work_order_assignment WHERE work_order_id = ${workOrderId} AND status <> 'cancelled'
        GROUP BY employee_id`,
  );
  const entries = await laborViews(db, list);
  const active = list.filter((l) => l.status === 'active');
  const employees = [
    ...new Set([...planned.map((p) => p.employee_id), ...active.map((l) => l.employee_id)]),
  ];
  const emp = await employeeRefs(db, employees);
  return {
    entries,
    planned_minutes: planned.reduce((t, p) => t + p.minutes, 0),
    actual_minutes: active.reduce((t, l) => t + l.minutes, 0),
    by_employee: employees.map((id) => {
      const own = active.filter((l) => l.employee_id === id);
      const priced = own.every((l) => l.cost !== null);
      return {
        employee: emp(id),
        planned_minutes: planned.find((p) => p.employee_id === id)?.minutes ?? 0,
        actual_minutes: own.reduce((t, l) => t + l.minutes, 0),
        cost: !priced ? null : fmt(own.reduce((t, l) => t.plus(l.cost ?? 0), new Decimal(0))),
      };
    }),
  };
}

export const RecordLabor = defineCommand({
  type: 'maintenance.RecordLabor.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: RecordLaborBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.LABOR_RECORD, wo.site_id);
    if (!isBookable(wo.status) || wo.status === 'draft' || wo.status === 'submitted') {
      throw conflict('WORK_ORDER_CLOSED', `Labour cannot be booked on a ${wo.status} work order`);
    }
    await requireEmployee(ctx.tx, body.employee_id, wo.site_id);
    if (!ctx.principal.can(P.LABOR_MANAGE, wo.site_id)) {
      const own = await employeeOfUser(ctx.tx, ctx.principal.id);
      const assigned = await one<{ id: string }>(
        ctx.tx,
        sql`SELECT id FROM maintenance.work_order_assignment
            WHERE work_order_id = ${id} AND employee_id = ${body.employee_id} AND status <> 'cancelled' LIMIT 1`,
      );
      if (own?.id !== body.employee_id && !assigned) {
        throw conflict(
          'NOT_ASSIGNEE',
          "Recording someone else's labour needs maintenance.labor.manage",
        );
      }
    }
    const started = body.started_at ? new Date(body.started_at) : null;
    const ended = body.ended_at ? new Date(body.ended_at) : null;
    if (started && ended && ended <= started) {
      throw invalid('INVALID_RANGE', 'The end must be after the start', 'ended_at');
    }
    if ((ended ?? started ?? ctx.now) > ctx.now) {
      throw invalid('FUTURE_TIME', 'Labour cannot be booked in the future', 'ended_at');
    }
    const minutes =
      body.minutes ??
      (started && ended ? Math.round((ended.getTime() - started.getTime()) / 60000) : null);
    if (!minutes || minutes <= 0) {
      throw invalid('MINUTES_REQUIRED', 'Give the minutes or a start and end time', 'minutes');
    }
    const entry = await bookLabor(commandEnv(ctx), wo, {
      employee_id: body.employee_id,
      assignment_id: null,
      source: 'manual',
      started_at: started,
      ended_at: ended,
      minutes,
      labor_type: body.labor_type,
      work_date: body.work_date ?? null,
      notes: body.notes ?? null,
    });
    ctx.audit({ resourceType: 'labor_entry', resourceId: entry });
    return laborSummary(ctx.tx, id);
  },
});

export const VoidLabor = defineCommand({
  type: 'maintenance.VoidLabor.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: VoidBody }),
  async handle({ id, body }, ctx) {
    const l = await one<LaborRow>(
      ctx.tx,
      sql`SELECT * FROM maintenance.labor_entry WHERE id = ${id} FOR UPDATE`,
    );
    if (!l) throw notFound('LABOR_NOT_FOUND', 'Labour entry not found');
    authorize(ctx.principal, P.LABOR_MANAGE, l.site_id);
    checkVersion(ctx, l.version, 'The labour entry');
    if (l.status === 'voided')
      throw conflict('ALREADY_VOIDED', 'The labour entry is already voided');
    const wo = await getWorkOrderRow(ctx.tx, l.work_order_id);
    if (wo.status === 'closed')
      throw conflict('WORK_ORDER_CLOSED', `Work order ${wo.wo_number} is closed`);
    const reason = reasonRequired(body.reason);
    await guardedUpdate(
      ctx.tx,
      'labor_entry',
      id,
      l.version,
      sql`status = 'voided', void_reason = ${reason}, voided_by = ${ctx.principal.id}, voided_at = ${ctx.now},
          version = ${l.version + 1}`,
    );
    ctx.audit({
      resourceType: 'labor_entry',
      resourceId: id,
      changes: changed({ status: 'voided', reason }),
    });
    return laborSummary(ctx.tx, l.work_order_id);
  },
});

export const ASSIGNMENT_COMMANDS = [AcceptAssignment, ArriveAssignment, RecordLabor, VoidLabor];
