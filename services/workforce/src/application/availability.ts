/**
 * Availability periods (plan §3.8, §4.8): leave, absence, training, temporary unavailability and
 * restrictions. Approved non-restricted periods may not overlap (exclusion constraint).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateEmployeeAvailabilityPeriodBody,
  UpdateEmployeeAvailabilityPeriodBody,
  WORKFORCE_PERIOD_ACTIONS,
  type WorkforceAvailabilityPeriod,
} from '@mom/contracts';
import { NotFound, PermissionDenied, uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { AVAILABILITY_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import { iso, isoOrNull, one, rows } from '../infrastructure/sql';
import {
  authorize,
  CONFLICT_CODES,
  employeeSummaries,
  getEmployee,
  guardedUpdate,
  hiddenSummary,
  invalid,
  PERMISSIONS as P,
  reasonRequired,
  withConflicts,
} from './common';

type PeriodStatus = WorkforceAvailabilityPeriod['approval_status'];

export function periodActions(status: PeriodStatus) {
  return AVAILABILITY_LIFECYCLE.allowedActions(status);
}

export async function periodViews(
  db: Queryable,
  list: Record<string, unknown>[],
): Promise<WorkforceAvailabilityPeriod[]> {
  const people = await employeeSummaries(
    db,
    list.map((p) => p.employee_id as string),
  );
  return list.map((p) => ({
    id: p.id as string,
    site_id: p.site_id as string,
    employee: people.get(p.employee_id as string) ?? hiddenSummary(p.employee_id as string),
    availability_type: p.availability_type as WorkforceAvailabilityPeriod['availability_type'],
    start_at: iso(p.start_at),
    end_at: iso(p.end_at),
    is_planned: p.is_planned as boolean,
    reason: (p.reason as string) ?? null,
    source_type: p.source_type as WorkforceAvailabilityPeriod['source_type'],
    source_reference: (p.source_reference as string) ?? null,
    approval_status: p.approval_status as PeriodStatus,
    decided_by: (p.decided_by as string) ?? null,
    decided_at: isoOrNull(p.decided_at),
    allowed_actions: periodActions(p.approval_status as PeriodStatus),
    version: p.version as number,
    created_at: iso(p.created_at),
    created_by: (p.created_by as string) ?? null,
  }));
}

export async function listPeriods(db: Queryable, condition: SQL) {
  return rows<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.employee_availability_period WHERE ${condition} ORDER BY start_at DESC, id DESC`,
  );
}

const getPeriod = async (db: Queryable, id: string) => {
  const p = await one<
    Record<string, unknown> & {
      id: string;
      tenant_id: string;
      version: number;
      site_id: string;
      employee_id: string;
    }
  >(db, sql`SELECT * FROM workforce.employee_availability_period WHERE id = ${id} FOR UPDATE`);
  if (!p) throw new NotFound('Availability period not found', { code: 'NOT_FOUND' });
  return p;
};

const periodView = async (db: Queryable, id: string) =>
  (await periodViews(db, await listPeriods(db, sql`id = ${id}`)))[0]!;

async function forbidOwnApproval(ctx: CommandContext, employeeId: string) {
  const own = await one(
    ctx.tx,
    sql`SELECT 1 FROM workforce.employee WHERE id = ${employeeId} AND user_id = ${ctx.principal.id}`,
  );
  if (own)
    throw new PermissionDenied('You cannot approve your own absence', { code: 'SELF_APPROVAL' });
}

export const CreateAvailabilityPeriod = defineCommand({
  type: 'workforce.CreateAvailabilityPeriod.v1',
  permission: null,
  schema: CreateEmployeeAvailabilityPeriodBody.extend({ employee_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const siteId = e.primary_site_id;
    authorize(ctx.principal, P.AVAILABILITY_MANAGE, siteId);
    if (['terminated', 'archived'].includes(e.employment_status))
      throw invalid('EMPLOYEE_NOT_ACTIVE', 'The employee has left');
    const start = new Date(body.start_at);
    const end = new Date(body.end_at);
    if (end <= start) throw invalid('INVALID_RANGE', 'The end must be after the start', 'end_at');
    if (body.approve) {
      authorize(ctx.principal, P.AVAILABILITY_APPROVE, siteId);
      await forbidOwnApproval(ctx, e.id);
    }
    const id = uuid7();
    const status: PeriodStatus = body.approve ? 'approved' : 'requested';
    await withConflicts(ctx, CONFLICT_CODES, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.employee_availability_period (id, tenant_id, site_id, employee_id, availability_type, start_at, end_at,
          is_planned, reason, source_type, source_reference, approval_status, decided_by, decided_at, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${siteId}, ${e.id}, ${body.availability_type}, ${start}, ${end}, ${body.is_planned},
          ${body.reason ?? null}, ${body.source_type}, ${body.source_reference ?? null}, ${status},
          ${body.approve ? ctx.principal.id : null}, ${body.approve ? ctx.now : null}, 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.track(
      WorkforceRecord.created('AvailabilityPeriod', 'employee', id, ctx.tenantId).event(
        'availability_changed',
        ctx.now,
        {
          employee_id: e.id,
          period_id: id,
          availability_type: body.availability_type,
          start_at: start.toISOString(),
          end_at: end.toISOString(),
          approval_status: status,
        },
        siteId,
      ),
    );
    return periodView(ctx.tx, id);
  },
});

export const UpdateAvailabilityPeriod = defineCommand({
  type: 'workforce.UpdateAvailabilityPeriod.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateEmployeeAvailabilityPeriodBody }),
  async handle({ id, changes }, ctx) {
    const p = await getPeriod(ctx.tx, id);
    authorize(ctx.principal, P.AVAILABILITY_MANAGE, p.site_id);
    const record = WorkforceRecord.existing('AvailabilityPeriod', 'employee', p);
    ctx.requireVersion(record);
    if (!['requested', 'approved'].includes(p.approval_status as string)) {
      throw invalid('INVALID_STATE_TRANSITION', 'Only requested or approved periods can change');
    }
    const start = changes.start_at ? new Date(changes.start_at) : new Date(iso(p.start_at));
    const end = changes.end_at ? new Date(changes.end_at) : new Date(iso(p.end_at));
    if (end <= start) throw invalid('INVALID_RANGE', 'The end must be after the start', 'end_at');
    const sets: SQL[] = [sql`start_at = ${start}`, sql`end_at = ${end}`];
    if (changes.reason !== undefined) sets.push(sql`reason = ${changes.reason}`);
    if (changes.is_planned !== undefined) sets.push(sql`is_planned = ${changes.is_planned}`);
    record.event(
      'availability_changed',
      ctx.now,
      {
        employee_id: p.employee_id,
        period_id: id,
        start_at: start.toISOString(),
        end_at: end.toISOString(),
      },
      p.site_id,
    );
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await withConflicts(ctx, CONFLICT_CODES, () =>
      guardedUpdate(
        ctx.tx,
        'employee_availability_period',
        id,
        record.persistedVersion,
        sql.join(sets, sql`, `),
      ),
    );
    ctx.track(record);
    return periodView(ctx.tx, id);
  },
});

export const AvailabilityPeriodAction = defineCommand({
  type: 'workforce.AvailabilityPeriodAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(WORKFORCE_PERIOD_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const p = await getPeriod(ctx.tx, id);
    const record = WorkforceRecord.existing('AvailabilityPeriod', 'employee', p);
    ctx.requireVersion(record);
    const from = p.approval_status as PeriodStatus;
    const to = AVAILABILITY_LIFECYCLE.target(from, action);
    if (action === 'cancel') authorize(ctx.principal, P.AVAILABILITY_MANAGE, p.site_id);
    else {
      authorize(ctx.principal, P.AVAILABILITY_APPROVE, p.site_id);
      await forbidOwnApproval(ctx, p.employee_id);
    }
    if (action === 'reject') reasonRequired(reason);
    record
      .event(
        'availability_changed',
        ctx.now,
        { employee_id: p.employee_id, period_id: id, from, to, reason: reason ?? null },
        p.site_id,
      )
      .transition(action, from, to, ctx.now, reason ?? null);
    const decision =
      action === 'cancel'
        ? sql``
        : sql`, decided_by = ${ctx.principal.id}, decided_at = ${ctx.now}`;
    await withConflicts(ctx, CONFLICT_CODES, () =>
      guardedUpdate(
        ctx.tx,
        'employee_availability_period',
        id,
        record.persistedVersion,
        sql`approval_status = ${to} ${decision}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      ),
    );
    ctx.track(record);
    return periodView(ctx.tx, id);
  },
});

/** Approved unavailability (not restrictions) overlapping [from, to). */
export async function blockingPeriod(
  db: Queryable,
  employeeId: string,
  from: Date,
  to: Date | null,
) {
  return one<{ id: string; availability_type: string }>(
    db,
    sql`SELECT id, availability_type FROM workforce.employee_availability_period
        WHERE employee_id = ${employeeId} AND approval_status = 'approved' AND availability_type <> 'restricted'
          AND end_at > ${from} ${to ? sql`AND start_at < ${to}` : sql``}
        ORDER BY start_at LIMIT 1`,
  );
}

export const AVAILABILITY_COMMANDS = [
  CreateAvailabilityPeriod,
  UpdateAvailabilityPeriod,
  AvailabilityPeriodAction,
];
