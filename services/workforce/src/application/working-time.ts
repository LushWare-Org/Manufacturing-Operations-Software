/**
 * Working-time policies, approval and adjustments (plan §3.7, §4.7, §4.11). Calculated values
 * are never edited: corrections are adjustments approved by someone other than the requester.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  DecisionBody,
  RequestAdjustmentBody,
  UpdateWorkingTimePolicyBody,
  WorkingTimePolicyBody,
  type WorkingTimeAdjustment,
  type WorkingTimePolicy,
  type WorkingTimeRecord,
} from '@mom/contracts';
import { Conflict, NotFound, PermissionDenied, uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { CATALOG_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import { dayOrNull, hhmm, iso, isoOrNull, one, rows } from '../infrastructure/sql';
import {
  authorize,
  employeeSummaries,
  guardedUpdate,
  hiddenSummary,
  invalid,
  PERMISSIONS as P,
  reasonRequired,
  requireActiveSite,
  withConflicts,
} from './common';

// -- policies ------------------------------------------------------------------------------------
const POLICY_FIELDS = [
  'name',
  'overtime_basis',
  'daily_regular_minutes',
  'weekly_regular_minutes',
  'night_start',
  'night_end',
  'late_grace_minutes',
  'early_leave_grace_minutes',
  'clock_in_window_minutes',
  'clock_out_window_minutes',
  'missing_clock_out_after_minutes',
  'rounding_minutes',
  'self_clock_allowed',
] as const;

export function policyView(p: Record<string, unknown>): WorkingTimePolicy {
  return {
    id: p.id as string,
    site_id: (p.site_id as string) ?? null,
    code: p.code as string,
    name: p.name as string,
    overtime_basis: p.overtime_basis as WorkingTimePolicy['overtime_basis'],
    daily_regular_minutes: p.daily_regular_minutes as number,
    weekly_regular_minutes: (p.weekly_regular_minutes as number) ?? null,
    night_start: hhmm(p.night_start),
    night_end: hhmm(p.night_end),
    late_grace_minutes: p.late_grace_minutes as number,
    early_leave_grace_minutes: p.early_leave_grace_minutes as number,
    clock_in_window_minutes: p.clock_in_window_minutes as number,
    clock_out_window_minutes: p.clock_out_window_minutes as number,
    missing_clock_out_after_minutes: p.missing_clock_out_after_minutes as number,
    rounding_minutes: p.rounding_minutes as number,
    self_clock_allowed: p.self_clock_allowed as boolean,
    status: p.status as 'active' | 'inactive',
    version: p.version as number,
    created_at: iso(p.created_at),
    updated_at: iso(p.updated_at),
  };
}

const getPolicy = async (db: Queryable, id: string) => {
  const p = await one<
    Record<string, unknown> & {
      id: string;
      tenant_id: string;
      version: number;
      site_id: string | null;
      status: 'active' | 'inactive';
    }
  >(db, sql`SELECT * FROM workforce.working_time_policy WHERE id = ${id}`);
  if (!p) throw new NotFound('Policy not found', { code: 'NOT_FOUND' });
  return p;
};

/** Organization default: catalog managers; plant policy: shift managers of the plant. */
function authorizePolicy(ctx: CommandContext, siteId: string | null) {
  authorize(ctx.principal, siteId ? P.SHIFT_MANAGE : P.CATALOG_MANAGE, siteId);
}

const POLICY_CONFLICTS = {
  uq_working_time_policy_code: { code: 'CODE_EXISTS', message: 'The policy code is already used' },
  uq_working_time_policy_active: {
    code: 'POLICY_EXISTS',
    message: 'An active policy already exists for this scope; deactivate it first',
  },
};

export const CreateWorkingTimePolicy = defineCommand({
  type: 'workforce.CreateWorkingTimePolicy.v1',
  permission: null,
  schema: WorkingTimePolicyBody,
  successStatus: 201,
  async handle(body, ctx) {
    authorizePolicy(ctx, body.site_id ?? null);
    if (body.site_id) await requireActiveSite(ctx.tx, body.site_id);
    const id = uuid7();
    const code = body.code.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._/-]*$/.test(code))
      throw invalid('INVALID_CODE', 'Code: letters, digits and . _ / - only', 'code');
    await withConflicts(ctx, POLICY_CONFLICTS, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.working_time_policy (id, tenant_id, site_id, code, ${sql.raw(POLICY_FIELDS.join(', '))},
          status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id ?? null}, ${code},
          ${sql.join(
            POLICY_FIELDS.map((f) => sql`${body[f] ?? null}`),
            sql`, `,
          )},
          'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'working_time_policy', resourceId: id });
    return policyView(await getPolicy(ctx.tx, id));
  },
});

export const UpdateWorkingTimePolicy = defineCommand({
  type: 'workforce.UpdateWorkingTimePolicy.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateWorkingTimePolicyBody }),
  async handle({ id, changes }, ctx) {
    const p = await getPolicy(ctx.tx, id);
    authorizePolicy(ctx, p.site_id);
    const record = WorkforceRecord.existing('WorkingTimePolicy', 'working_time', p);
    ctx.requireVersion(record);
    const fields = POLICY_FIELDS.filter((f) => changes[f] !== undefined);
    record.event(
      'policy_updated',
      ctx.now,
      { policy_id: id, changes: Object.fromEntries(fields.map((f) => [f, changes[f]])) },
      p.site_id,
    );
    const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(
      ctx.tx,
      'working_time_policy',
      id,
      record.persistedVersion,
      sql.join(sets, sql`, `),
    );
    ctx.audit({
      resourceType: 'working_time_policy',
      resourceId: id,
      changes: Object.fromEntries(
        fields.map((f) => [f, { from: p[f] ?? null, to: changes[f] ?? null }]),
      ),
    });
    return policyView(await getPolicy(ctx.tx, id));
  },
});

export const ChangeWorkingTimePolicyStatus = defineCommand({
  type: 'workforce.ChangeWorkingTimePolicyStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const p = await getPolicy(ctx.tx, id);
    authorizePolicy(ctx, p.site_id);
    const record = WorkforceRecord.existing('WorkingTimePolicy', 'working_time', p);
    ctx.requireVersion(record);
    const to = CATALOG_LIFECYCLE.target(p.status, action);
    record
      .event('policy_status_changed', ctx.now, { policy_id: id, from: p.status, to }, p.site_id)
      .transition(action, p.status, to, ctx.now, reason ?? null);
    await withConflicts(ctx, POLICY_CONFLICTS, () =>
      guardedUpdate(
        ctx.tx,
        'working_time_policy',
        id,
        record.persistedVersion,
        sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      ),
    );
    ctx.track(record);
    return policyView(await getPolicy(ctx.tx, id));
  },
});

// -- records -------------------------------------------------------------------------------------
export const WT_SELECT = sql`
  SELECT w.*, a.status AS attendance_status, s.code AS shift_code
  FROM workforce.working_time_record w
  JOIN workforce.attendance_record a ON a.id = w.attendance_record_id
  LEFT JOIN workforce.shift_instance i ON i.id = a.shift_instance_id
  LEFT JOIN workforce.shift s ON s.id = i.shift_id`;

export async function workingTimeViews(
  db: Queryable,
  list: Record<string, unknown>[],
): Promise<WorkingTimeRecord[]> {
  const people = await employeeSummaries(
    db,
    list.map((r) => r.employee_id as string),
  );
  return list.map((r) => ({
    id: r.id as string,
    site_id: r.site_id as string,
    employee: people.get(r.employee_id as string) ?? hiddenSummary(r.employee_id as string),
    attendance_record_id: r.attendance_record_id as string,
    work_date: dayOrNull(r.work_date)!,
    shift_code: (r.shift_code as string) ?? null,
    attendance_status: r.attendance_status as string,
    scheduled_minutes: r.scheduled_minutes as number,
    attended_minutes: r.attended_minutes as number,
    paid_break_minutes: r.paid_break_minutes as number,
    unpaid_break_minutes: r.unpaid_break_minutes as number,
    worked_minutes: r.worked_minutes as number,
    regular_minutes: r.regular_minutes as number,
    overtime_minutes: r.overtime_minutes as number,
    night_minutes: r.night_minutes as number,
    adjustment_minutes: r.adjustment_minutes as number,
    total_minutes: (r.worked_minutes as number) + (r.adjustment_minutes as number),
    status: r.status as 'open' | 'approved',
    approved_by: (r.approved_by as string) ?? null,
    approved_at: isoOrNull(r.approved_at),
    calculated_at: iso(r.calculated_at),
    calculation_version: r.calculation_version as number,
  }));
}

async function wtRecord(db: Queryable, id: string, lock = false) {
  const r = await one<Record<string, unknown>>(
    db,
    sql`${WT_SELECT} WHERE w.id = ${id} ${lock ? sql`FOR UPDATE OF w` : sql``}`,
  );
  if (!r) throw new NotFound('Working-time record not found', { code: 'NOT_FOUND' });
  return r;
}

/** The decider must not be the requester nor the employee concerned (four-eyes). */
async function forbidSelfDecision(
  ctx: CommandContext,
  employeeId: string,
  requestedBy?: string | null,
) {
  if (requestedBy && requestedBy === ctx.principal.id) {
    throw new PermissionDenied('You cannot approve your own request', { code: 'SELF_APPROVAL' });
  }
  const own = await one(
    ctx.tx,
    sql`SELECT 1 FROM workforce.employee WHERE id = ${employeeId} AND user_id = ${ctx.principal.id}`,
  );
  if (own)
    throw new PermissionDenied('You cannot approve your own working time', {
      code: 'SELF_APPROVAL',
    });
}

export const ApproveWorkingTime = defineCommand({
  type: 'workforce.ApproveWorkingTime.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), note: z.string().max(1000).nullish() }),
  async handle({ id, note }, ctx) {
    const r = await wtRecord(ctx.tx, id, true);
    authorize(ctx.principal, P.WORKING_TIME_APPROVE, r.site_id as string);
    await forbidSelfDecision(ctx, r.employee_id as string);
    if (r.status === 'approved')
      throw new Conflict('Already approved', { code: 'RECORD_APPROVED' });
    if (['pending'].includes(r.attendance_status as string)) {
      throw new Conflict('The shift is still running', { code: 'RECORD_NOT_FINAL' });
    }
    await ctx.tx
      .execute(sql`UPDATE workforce.working_time_record SET status = 'approved', approved_by = ${ctx.principal.id},
                             approved_at = ${ctx.now} WHERE id = ${id}`);
    ctx.track(
      WorkforceRecord.existing('WorkingTimeRecord', 'working_time', {
        id,
        tenant_id: ctx.tenantId,
        version: 1,
      })
        .event(
          'approved',
          ctx.now,
          {
            working_time_record_id: id,
            employee_id: r.employee_id,
            work_date: dayOrNull(r.work_date),
            note: note ?? null,
          },
          r.site_id as string,
        )
        .transition('approve', 'open', 'approved', ctx.now, note ?? null),
    );
    return (await workingTimeViews(ctx.tx, [await wtRecord(ctx.tx, id)]))[0]!;
  },
});

// -- adjustments ---------------------------------------------------------------------------------
export async function adjustmentViews(
  db: Queryable,
  list: Record<string, unknown>[],
): Promise<WorkingTimeAdjustment[]> {
  const people = await employeeSummaries(
    db,
    list.map((r) => r.employee_id as string),
  );
  return list.map((a) => ({
    id: a.id as string,
    site_id: a.site_id as string,
    employee: people.get(a.employee_id as string) ?? hiddenSummary(a.employee_id as string),
    working_time_record_id: a.working_time_record_id as string,
    work_date: dayOrNull(a.work_date)!,
    category: a.category as WorkingTimeAdjustment['category'],
    minutes: a.minutes as number,
    reason: a.reason as string,
    status: a.status as WorkingTimeAdjustment['status'],
    requested_by: a.requested_by as string,
    requested_at: iso(a.requested_at),
    decided_by: (a.decided_by as string) ?? null,
    decided_at: isoOrNull(a.decided_at),
    decision_note: (a.decision_note as string) ?? null,
  }));
}

export const ADJUSTMENT_SELECT = sql`
  SELECT j.*, w.work_date FROM workforce.working_time_adjustment j
  JOIN workforce.working_time_record w ON w.id = j.working_time_record_id`;

const adjustmentView = async (db: Queryable, id: string) => {
  const r = await rows<Record<string, unknown>>(db, sql`${ADJUSTMENT_SELECT} WHERE j.id = ${id}`);
  if (!r[0]) throw new NotFound('Adjustment not found', { code: 'NOT_FOUND' });
  return (await adjustmentViews(db, r))[0]!;
};

export const RequestAdjustment = defineCommand({
  type: 'workforce.RequestWorkingTimeAdjustment.v1',
  permission: null,
  schema: RequestAdjustmentBody,
  successStatus: 201,
  async handle(body, ctx) {
    const r = await wtRecord(ctx.tx, body.working_time_record_id, true);
    authorize(ctx.principal, P.WORKING_TIME_ADJUST, r.site_id as string);
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO workforce.working_time_adjustment (id, tenant_id, site_id, employee_id, working_time_record_id, category,
        minutes, reason, status, requested_by, requested_at)
      VALUES (${id}, ${ctx.tenantId}, ${r.site_id as string}, ${r.employee_id as string}, ${body.working_time_record_id},
        ${body.category}, ${body.minutes}, ${reasonRequired(body.reason)}, 'requested', ${ctx.principal.id}, ${ctx.now})`);
    ctx.track(
      WorkforceRecord.created('WorkingTimeAdjustment', 'working_time', id, ctx.tenantId).event(
        'adjustment_requested',
        ctx.now,
        {
          adjustment_id: id,
          working_time_record_id: body.working_time_record_id,
          employee_id: r.employee_id,
          category: body.category,
          minutes: body.minutes,
        },
        r.site_id as string,
      ),
    );
    return adjustmentView(ctx.tx, id);
  },
});

export const DecideAdjustment = defineCommand({
  type: 'workforce.DecideWorkingTimeAdjustment.v1',
  permission: null,
  schema: DecisionBody.extend({ id: z.uuid(), action: z.enum(['approve', 'reject']) }),
  async handle({ id, action, note }, ctx) {
    const a = await one<Record<string, unknown>>(
      ctx.tx,
      sql`SELECT * FROM workforce.working_time_adjustment WHERE id = ${id} FOR UPDATE`,
    );
    if (!a) throw new NotFound('Adjustment not found', { code: 'NOT_FOUND' });
    authorize(ctx.principal, P.WORKING_TIME_APPROVE, a.site_id as string);
    await forbidSelfDecision(ctx, a.employee_id as string, a.requested_by as string);
    if (a.status !== 'requested')
      throw new Conflict(`The adjustment is ${String(a.status)}`, {
        code: 'INVALID_STATE_TRANSITION',
      });
    if (action === 'reject') reasonRequired(note, 'note');
    const to = action === 'approve' ? 'approved' : 'rejected';
    await ctx.tx
      .execute(sql`UPDATE workforce.working_time_adjustment SET status = ${to}, decided_by = ${ctx.principal.id},
                             decided_at = ${ctx.now}, decision_note = ${note ?? null} WHERE id = ${id}`);
    if (to === 'approved') {
      await ctx.tx
        .execute(sql`UPDATE workforce.working_time_record SET adjustment_minutes = adjustment_minutes + ${a.minutes as number}
                               WHERE id = ${a.working_time_record_id as string}`);
    }
    ctx.track(
      WorkforceRecord.existing('WorkingTimeAdjustment', 'working_time', {
        id,
        tenant_id: ctx.tenantId,
        version: 1,
      })
        .event(
          'adjusted',
          ctx.now,
          {
            adjustment_id: id,
            working_time_record_id: a.working_time_record_id,
            employee_id: a.employee_id,
            status: to,
            minutes: a.minutes,
          },
          a.site_id as string,
        )
        .transition(action, 'requested', to, ctx.now, note ?? null),
    );
    return adjustmentView(ctx.tx, id);
  },
});

export const WORKING_TIME_COMMANDS = [
  CreateWorkingTimePolicy,
  UpdateWorkingTimePolicy,
  ChangeWorkingTimePolicyStatus,
  ApproveWorkingTime,
  RequestAdjustment,
  DecideAdjustment,
];
