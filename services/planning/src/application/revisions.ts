/**
 * Schedule revisions (plan §4.7): a controlled change of a published schedule. A revision
 * reschedules either everything (full) or only the affected operations and their successors
 * (partial; everything else stays pinned at its published placement), stores the proposal as a
 * new version, lists every changed operation with its impact, and is approved (by policy, per
 * revision type) and published like any version. The published history is never overwritten.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateRevisionBody,
  REVISION_ACTIONS,
  RevisionActionBody,
  type RevisionAction,
  type RevisionImpact,
  type ScheduleRevision,
  type ScheduleRevisionDetail,
  type ScheduleRevisionStatus,
  type WorkflowOutcomeData,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { guard, PlanningRecord, REVISION_FROM, revisionActions } from '../domain/rules';
import {
  csv,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  uuidArray,
  where,
  inSequence,
} from '../infrastructure/sql';
import {
  authorize,
  checkSod,
  checkVersion,
  changed,
  conflict,
  cursorWhere,
  findOrders,
  inList,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  reasonRequired,
  withConflicts,
} from './common';
import { pinKey, type Pin } from './context';
import { commandEnv, SYSTEM_USER, type Env } from './events';
import {
  outcomeReason,
  reportExecution,
  submitToWorkflow,
  withdrawFromWorkflow,
} from './workflow-approvals';
import { executeRun, queueRun, type RunScope } from './runs';
import {
  diffOps,
  getSchedule,
  getVersion,
  publishVersion,
  strategyOf,
  validateVersion,
  versionOps,
  versionView,
  type OpRow,
  type ScheduleRow,
} from './schedules';

interface RevisionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  schedule_id: string;
  revision_number: string;
  base_version_id: string;
  proposed_version_id: string;
  revision_type: ScheduleRevision['revision_type'];
  scope: 'partial' | 'full';
  reason: string;
  trigger: Record<string, unknown>;
  exception_ids: string[];
  status: ScheduleRevisionStatus;
  requires_approval: boolean;
  impact: RevisionImpact | null;
  initiated_kind: ScheduleRevision['initiated_kind'];
  submitted_by: string | null;
  submitted_at: unknown;
  approved_by: string | null;
  approved_at: unknown;
  rejected_reason: string | null;
  published_at: unknown;
  approval_engine: 'module' | 'workflow' | null;
  version: number;
  created_at: unknown;
  created_by: string | null;
}

async function getRevision(db: Queryable, id: string, forUpdate = false): Promise<RevisionRow> {
  const r = await one<RevisionRow>(
    db,
    sql`SELECT * FROM planning.schedule_revision WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!r) throw notFound('REVISION_NOT_FOUND', 'Revision not found');
  return r;
}

async function revisionViews(db: Queryable, list: RevisionRow[]): Promise<ScheduleRevision[]> {
  if (list.length === 0) return [];
  const sch = await rows<{ id: string; schedule_number: string }>(
    db,
    sql`SELECT id, schedule_number FROM planning.production_schedule WHERE id = ANY(${uuidArray([...new Set(list.map((r) => r.schedule_id))])})`,
  );
  const num = new Map(sch.map((s) => [s.id, s.schedule_number]));
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    schedule_id: r.schedule_id,
    schedule_number: num.get(r.schedule_id) ?? '?',
    revision_number: r.revision_number,
    base_version_id: r.base_version_id,
    proposed_version_id: r.proposed_version_id,
    revision_type: r.revision_type,
    scope: r.scope,
    reason: r.reason,
    trigger: r.trigger,
    exception_ids: r.exception_ids ?? [],
    status: r.status,
    requires_approval: r.requires_approval,
    impact: r.impact,
    initiated_kind: r.initiated_kind,
    submitted_by: r.submitted_by,
    submitted_at: isoOrNull(r.submitted_at),
    approved_by: r.approved_by,
    approved_at: isoOrNull(r.approved_at),
    rejected_reason: r.rejected_reason,
    published_at: isoOrNull(r.published_at),
    approval_engine: r.approval_engine,
    // Decided in Workflow & Approval: no approve / reject here (J §13.1).
    allowed_actions: revisionActions(r.status).filter(
      (a) => r.approval_engine !== 'workflow' || (a !== 'approve' && a !== 'reject'),
    ),
    version: r.version,
    created_at: iso(r.created_at),
    created_by: r.created_by,
  }));
}

export async function revisionsOf(db: Queryable, scheduleId: string) {
  return revisionViews(
    db,
    await rows<RevisionRow>(
      db,
      sql`SELECT * FROM planning.schedule_revision WHERE schedule_id = ${scheduleId} ORDER BY created_at DESC`,
    ),
  );
}

export async function listRevisions(
  db: Queryable,
  q: { site_id?: string; schedule_id?: string; status?: string; cursor?: string; limit: number },
) {
  const statuses = csv(q.status);
  const list = await rows<RevisionRow>(
    db,
    sql`SELECT * FROM planning.schedule_revision
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.schedule_id ? sql`schedule_id = ${q.schedule_id}` : null,
          statuses.length ? inList(sql`status`, statuses) : null,
          cursorWhere(q.cursor),
        ])}
        ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(await revisionViews(db, list), q.limit, (r) => r.created_at);
}

export async function revisionDetail(db: Queryable, id: string): Promise<ScheduleRevisionDetail> {
  const r = await getRevision(db, id);
  const [view] = await revisionViews(db, [r]);
  const changes = await rows<{
    production_order_id: string;
    order_number: string;
    op_key: string;
    operation_code: string | null;
    change_type: ScheduleRevisionDetail['changes'][number]['change_type'];
    old_values: Record<string, unknown> | null;
    new_values: Record<string, unknown> | null;
    start_shift_minutes: number | null;
    end_shift_minutes: number | null;
  }>(
    db,
    sql`SELECT production_order_id, order_number, op_key, operation_code, change_type, old_values, new_values,
               start_shift_minutes, end_shift_minutes
        FROM planning.schedule_revision_change WHERE revision_id = ${id} ORDER BY order_number, created_at`,
  );
  return {
    ...view!,
    changes,
    proposed_version: await versionView(db, r.proposed_version_id),
    base_version: await versionView(db, r.base_version_id),
  };
}

const revisionRecord = (r: { id: string; tenant_id: string; version?: number }, created = false) =>
  PlanningRecord.of('ScheduleRevision', 'schedule', r, { created });

/** Changes and impact of the proposal against the base; replaces the stored change list. */
async function recordChanges(
  env: Env,
  revisionId: string,
  siteId: string,
  baseId: string,
  proposedId: string,
): Promise<RevisionImpact> {
  const [bo, po] = await inSequence([
    () => versionOps(env.tx, baseId),
    () => versionOps(env.tx, proposedId),
  ]);
  const { changes, orders } = diffOps(bo, po);
  await env.tx.execute(
    sql`DELETE FROM planning.schedule_revision_change WHERE revision_id = ${revisionId}`,
  );
  for (const c of changes) {
    await env.tx.execute(sql`
      INSERT INTO planning.schedule_revision_change (id, tenant_id, site_id, revision_id, production_order_id, order_number,
        op_key, operation_code, change_type, old_values, new_values, start_shift_minutes, end_shift_minutes, created_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${revisionId}, ${c.production_order_id}, ${c.order_number}, ${c.op_key},
        ${c.operation_code}, ${c.change_type}, ${c.old_values ? JSON.stringify(c.old_values) : null}::jsonb,
        ${c.new_values ? JSON.stringify(c.new_values) : null}::jsonb, ${c.start_shift_minutes}, ${c.end_shift_minutes}, ${env.now})`);
  }
  const affected = new Set(changes.map((c) => c.production_order_id));
  const impact: RevisionImpact = {
    computed_at: env.now.toISOString(),
    changed_operations: changes.length,
    orders_affected: affected.size,
    orders_later: orders.filter((o) => (o.delta_minutes ?? 0) > 0).length,
    orders_earlier: orders.filter((o) => (o.delta_minutes ?? 0) < 0).length,
    newly_late_orders: orders
      .filter((o) => o.late_in_target && !o.late_in_base)
      .map((o) => o.order_number),
    resolved_late_orders: orders
      .filter((o) => !o.late_in_target && o.late_in_base)
      .map((o) => o.order_number),
    max_delay_minutes: Math.max(0, ...orders.map((o) => o.delta_minutes ?? 0)),
    resources_changed: new Set(
      changes
        .filter((c) => c.change_type === 'reassigned')
        .flatMap((c) => [c.old_values?.resource_id, c.new_values?.resource_id]),
    ).size,
    orders: orders.filter((o) => affected.has(o.production_order_id)),
  };
  await env.tx.execute(
    sql`UPDATE planning.schedule_revision SET impact = ${JSON.stringify(impact)}::jsonb WHERE id = ${revisionId}`,
  );
  return impact;
}

/** Operations to reschedule in a partial revision: the given ones, their successors, blocked ones. */
function partialScope(
  base: readonly OpRow[],
  seeds: Set<string>,
  blocked: readonly { resource_id: string; start: number; end: number }[],
) {
  for (const o of base) {
    if (!o.start_at || !o.end_at || !o.resource_id) continue;
    const s = toDate(o.start_at).getTime();
    const e = toDate(o.end_at).getTime();
    if (blocked.some((b) => b.resource_id === o.resource_id && b.start < e && b.end > s))
      seeds.add(o.id);
  }
  // successors within each order
  let grew = true;
  while (grew) {
    grew = false;
    for (const o of base) {
      if (seeds.has(o.id)) continue;
      if (
        base.some(
          (p) =>
            seeds.has(p.id) &&
            p.production_order_id === o.production_order_id &&
            o.predecessor_keys.includes(p.op_key),
        )
      ) {
        seeds.add(o.id);
        grew = true;
      }
    }
  }
  return seeds;
}

export interface RevisionRequest {
  revision_type: ScheduleRevision['revision_type'];
  scope: 'partial' | 'full';
  reason: string;
  exception_ids: string[];
  operation_ids: string[];
  add_order_ids: string[];
  remove_order_ids: string[];
  blocked_resources: { resource_id: string; start_at: string; end_at: string }[];
  initiated_kind?: 'user' | 'system' | 'agent';
  trigger?: Record<string, unknown>;
}

/** Creates a revision with its proposed version (also used by agents / the system). */
export async function createRevision(
  env: Env,
  schedule: ScheduleRow,
  b: RevisionRequest,
  strategyOverride: unknown = null,
): Promise<string> {
  if (schedule.is_locked)
    throw conflict('SCHEDULE_LOCKED', `Schedule ${schedule.schedule_number} is locked`);
  if (schedule.status !== 'published' || !schedule.published_version_id) {
    throw conflict(
      'SCHEDULE_NOT_PUBLISHED',
      'Only a published schedule is revised; edit or re-run the draft instead',
    );
  }
  const open = await one(
    env.tx,
    sql`SELECT id FROM planning.schedule_revision WHERE schedule_id = ${schedule.id} AND status IN ('draft', 'pending_approval', 'approved')`,
  );
  if (open)
    throw conflict(
      'REVISION_OPEN',
      'The schedule already has an open revision; finish or cancel it first',
    );
  const base = await getVersion(env.tx, schedule.published_version_id);
  const baseOps = await versionOps(env.tx, base.id);
  const policy = await loadPolicy(env.tx);

  // exceptions
  const exceptions = b.exception_ids.length
    ? await rows<{
        id: string;
        site_id: string;
        status: string;
        resource_type: string | null;
        resource_id: string | null;
        window_start: unknown;
        window_end: unknown;
        affected_operation_ids: string[];
        message: string;
      }>(
        env.tx,
        sql`SELECT id, site_id, status, resource_type, resource_id, window_start, window_end, affected_operation_ids, message
            FROM planning.planning_exception WHERE id = ANY(${uuidArray(b.exception_ids)})`,
      )
    : [];
  if (exceptions.length !== new Set(b.exception_ids).size)
    throw invalid('EXCEPTION_NOT_FOUND', 'A planning exception was not found', 'exception_ids');
  for (const e of exceptions) {
    if (e.site_id !== schedule.site_id)
      throw invalid('WRONG_PLANT', 'An exception belongs to another plant', 'exception_ids');
    if (!['open', 'acknowledged'].includes(e.status))
      throw invalid('EXCEPTION_CLOSED', `An exception is already ${e.status}`, 'exception_ids');
  }
  // blocked windows (given + from exceptions)
  const blocked = b.blocked_resources.map((x) => {
    const s = Date.parse(x.start_at);
    const e = Date.parse(x.end_at);
    if (!(e > s))
      throw invalid(
        'WINDOW_INVALID',
        'A blocked window must end after it starts',
        'blocked_resources',
      );
    return {
      resource_id: x.resource_id,
      start: s,
      end: e,
      label: `Blocked by revision: ${b.reason.slice(0, 80)}`,
    };
  });
  for (const e of exceptions) {
    if (e.resource_id && e.window_start) {
      const s = toDate(e.window_start).getTime();
      const end = e.window_end
        ? toDate(e.window_end).getTime()
        : s + policy.assumed_repair_hours * 3_600_000;
      if (end > s)
        blocked.push({ resource_id: e.resource_id, start: s, end, label: e.message.slice(0, 120) });
    }
  }
  // orders
  const remove = new Set(b.remove_order_ids);
  const baseOrders = [...new Set(baseOps.map((o) => o.production_order_id))];
  for (const id of remove) {
    if (!baseOrders.includes(id))
      throw invalid(
        'ORDER_NOT_IN_SCHEDULE',
        'An order to remove is not in the schedule',
        'remove_order_ids',
      );
  }
  const added = b.add_order_ids.filter((id) => !baseOrders.includes(id));
  if (added.length) {
    const orders = await findOrders(env.tx, added);
    for (const id of added) {
      const o = orders.get(id);
      if (!o || o.site_id !== schedule.site_id)
        throw invalid(
          'ORDER_NOT_FOUND',
          'An order to add was not found in this plant',
          'add_order_ids',
        );
      if (!PLANNABLE_ORDER.includes(o.status))
        throw invalid('ORDER_NOT_PLANNABLE', `${o.order_number} is ${o.status}`, 'add_order_ids');
    }
  }
  const orderIds = [...baseOrders.filter((id) => !remove.has(id)), ...added];
  if (orderIds.length === 0)
    throw invalid('NO_ORDERS', 'The revision would leave the schedule empty', 'remove_order_ids');
  // scope and pins
  const pins: Record<string, Pin> = {};
  if (b.scope === 'partial') {
    for (const id of b.operation_ids) {
      if (!baseOps.some((o) => o.id === id))
        throw invalid(
          'OPERATION_NOT_FOUND',
          'An operation is not in the published version',
          'operation_ids',
        );
    }
    const seeds = new Set([
      ...b.operation_ids,
      ...exceptions.flatMap((e) => e.affected_operation_ids ?? []),
    ]);
    const scope = partialScope(baseOps, seeds, blocked);
    if (scope.size === 0 && added.length === 0 && remove.size === 0) {
      throw invalid(
        'NOTHING_TO_REVISE',
        'A partial revision needs operations, blocked resources, exceptions or orders to add or remove',
        'operation_ids',
      );
    }
    for (const o of baseOps) {
      if (scope.has(o.id) || remove.has(o.production_order_id) || !o.start_at || !o.end_at)
        continue;
      pins[pinKey(o.production_order_id, o.op_key)] = {
        resource:
          o.resource_type && o.resource_id
            ? `${o.resource_type}:${o.resource_id}:${o.slot_no}`
            : null,
        start: toDate(o.start_at).getTime(),
        end: toDate(o.end_at).getTime(),
        reason: 'Unchanged by the partial revision',
      };
    }
  }
  const revisionId = uuid7();
  const runScope: RunScope = { order_ids: orderIds, pins, blocked };
  const runId = await queueRun(env, {
    site_id: schedule.site_id,
    schedule_id: schedule.id,
    base_version_id: base.id,
    plan_id: schedule.plan_id,
    revision_id: revisionId,
    strategy: strategyOf(
      { ...(base.strategy ?? {}), ...((strategyOverride as object | null) ?? {}) },
      policy,
    ),
    horizon_start: toDate(schedule.horizon_start),
    horizon_end: toDate(schedule.horizon_end),
    scope: runScope,
  });
  const run = await executeRun(env, runId);
  if (run.status !== 'completed' || !run.result_version_id) {
    throw conflict(
      'REVISION_RUN_FAILED',
      `Rescheduling failed: ${run.error_message ?? run.status}`,
      { run_id: runId },
    );
  }
  const number = await nextNumber(env.tx, env.tenantId, 'schedule_revision', 'REV-');
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO planning.schedule_revision (id, tenant_id, site_id, schedule_id, revision_number, base_version_id,
        proposed_version_id, revision_type, scope, reason, trigger, exception_ids, status, requires_approval,
        initiated_kind, version, created_at, updated_at, created_by, updated_by)
      VALUES (${revisionId}, ${env.tenantId}, ${schedule.site_id}, ${schedule.id}, ${number}, ${base.id},
        ${run.result_version_id}, ${b.revision_type}, ${b.scope}, ${b.reason},
        ${JSON.stringify({ ...(b.trigger ?? {}), run_id: runId, operation_ids: b.operation_ids, add_order_ids: added, remove_order_ids: [...remove], blocked_resources: b.blocked_resources })}::jsonb,
        ${`{${b.exception_ids.join(',')}}`}::uuid[], 'draft',
        ${policy.revision_types_requiring_approval.includes(b.revision_type)}, ${b.initiated_kind ?? 'user'}, 1,
        ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`),
  );
  await recordChanges(env, revisionId, schedule.site_id, base.id, run.result_version_id);
  if (exceptions.length) {
    await env.tx.execute(sql`
      UPDATE planning.planning_exception SET status = 'revision_created', revision_id = ${revisionId}, version = version + 1,
        updated_at = ${env.now} WHERE id = ANY(${uuidArray(exceptions.map((e) => e.id))})`);
  }
  env.sink(
    revisionRecord({ id: revisionId, tenant_id: env.tenantId }, true).transition(
      'create',
      null,
      'draft',
      env.now,
      b.reason,
    ),
  );
  return revisionId;
}

export const CreateRevision = defineCommand({
  type: 'planning.CreateRevision.v1',
  permission: null,
  schema: z.object({ schedule_id: z.uuid() }).extend(CreateRevisionBody.shape),
  successStatus: 201,
  async handle({ schedule_id, ...b }, ctx) {
    const s = await getSchedule(ctx.tx, schedule_id, true);
    authorize(ctx.principal, P.REVISION_CREATE, s.site_id);
    const id = await createRevision(commandEnv(ctx), s, b);
    ctx.audit({
      resourceType: 'schedule_revision',
      resourceId: id,
      changes: changed({ revision_type: b.revision_type, scope: b.scope, reason: b.reason }),
    });
    return revisionDetail(ctx.tx, id);
  },
});

const PERMISSION: Record<RevisionAction, string> = {
  reschedule: P.REVISION_CREATE,
  simulate: P.REVISION_CREATE,
  submit: P.REVISION_CREATE,
  approve: P.REVISION_APPROVE,
  reject: P.REVISION_APPROVE,
  publish: P.SCHEDULE_PUBLISH,
  cancel: P.REVISION_CREATE,
};

async function reopenExceptions(env: Env, r: RevisionRow) {
  await env.tx.execute(sql`
    UPDATE planning.planning_exception SET status = 'acknowledged', revision_id = NULL, version = version + 1, updated_at = ${env.now}
    WHERE revision_id = ${r.id} AND status = 'revision_created'`);
}

export const RevisionActionCommand = defineCommand({
  type: 'planning.RevisionAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(REVISION_ACTIONS) })
    .extend(RevisionActionBody.shape),
  async handle({ id, action, reason, strategy }, ctx: CommandContext) {
    const r = await getRevision(ctx.tx, id, true);
    authorize(ctx.principal, PERMISSION[action], r.site_id);
    checkVersion(ctx, r.version, `Revision ${r.revision_number}`);
    guard('schedule_revision', action, r.status, REVISION_FROM[action]);
    if ((action === 'approve' || action === 'reject') && r.approval_engine === 'workflow') {
      throw conflict(
        'APPROVAL_IN_WORKFLOW',
        `Revision ${r.revision_number} is decided in Workflow & Approval`,
      );
    }
    const env = commandEnv(ctx);
    const policy = await loadPolicy(ctx.tx);
    const s = await getSchedule(ctx.tx, r.schedule_id, true);
    const v = await getVersion(ctx.tx, r.proposed_version_id, true);
    const why =
      action === 'reject' || action === 'cancel' ? reasonRequired(reason) : reason?.trim() || null;
    let to: ScheduleRevisionStatus = r.status;
    const set = [];
    if (action === 'reschedule' || action === 'simulate') {
      if (action === 'reschedule') {
        const trig = r.trigger as {
          add_order_ids?: string[];
          remove_order_ids?: string[];
          operation_ids?: string[];
          blocked_resources?: RevisionRequest['blocked_resources'];
        };
        // Re-run with the same request (and the new strategy) as a fresh proposal.
        await ctx.tx.execute(
          sql`UPDATE planning.schedule_revision SET status = 'cancelled' WHERE id = ${id}`,
        );
        await ctx.tx.execute(
          sql`UPDATE planning.planning_exception SET status = 'acknowledged', revision_id = NULL WHERE revision_id = ${id}`,
        );
        const newId = await createRevision(
          env,
          s,
          {
            revision_type: r.revision_type,
            scope: r.scope,
            reason: r.reason,
            exception_ids: r.exception_ids ?? [],
            operation_ids: trig.operation_ids ?? [],
            add_order_ids: trig.add_order_ids ?? [],
            remove_order_ids: trig.remove_order_ids ?? [],
            blocked_resources: trig.blocked_resources ?? [],
            initiated_kind: r.initiated_kind,
            trigger: { rescheduled_from: r.revision_number },
          },
          strategy ?? null,
        );
        await ctx.tx.execute(
          sql`UPDATE planning.schedule_version SET status = 'discarded', status_reason = 'Rescheduled', version = version + 1 WHERE id = ${v.id}`,
        );
        ctx.track(
          revisionRecord(r).transition(
            'reschedule',
            r.status,
            'cancelled',
            ctx.now,
            'Rescheduled as a new proposal',
          ),
        );
        ctx.audit({
          resourceType: 'schedule_revision',
          resourceId: id,
          changes: changed({ rescheduled_as: newId }),
        });
        return revisionDetail(ctx.tx, newId);
      }
      await validateVersion(env, s, v);
      await recordChanges(env, id, r.site_id, r.base_version_id, v.id);
    } else if (action === 'submit') {
      const check = await validateVersion(env, s, v);
      if (check.hard > 0)
        throw conflict('HARD_CONFLICTS', `Resolve the ${check.hard} hard conflicts first`);
      to = r.requires_approval ? 'pending_approval' : 'approved';
      set.push(sql`submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now}`);
      if (to === 'approved')
        set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
      else set.push(sql`approval_engine = ${policy.approval_engine}`);
      await ctx.tx.execute(
        sql`UPDATE planning.schedule_version SET status = ${to}, submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now}, version = version + 1 WHERE id = ${v.id}`,
      );
    } else if (action === 'approve') {
      checkSod(policy, r.submitted_by, ctx.principal.id);
      to = 'approved';
      set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
      await ctx.tx.execute(
        sql`UPDATE planning.schedule_version SET status = 'approved', approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}, version = version + 1 WHERE id = ${v.id}`,
      );
    } else if (action === 'reject') {
      to = 'rejected';
      set.push(sql`rejected_reason = ${why}`);
      await ctx.tx.execute(
        sql`UPDATE planning.schedule_version SET status = 'rejected', status_reason = ${why}, version = version + 1 WHERE id = ${v.id}`,
      );
      await reopenExceptions(env, r);
    } else if (action === 'publish') {
      if (s.published_version_id !== r.base_version_id) {
        throw conflict(
          'REVISION_STALE',
          'The schedule was published again since this revision was made; reschedule it',
        );
      }
      await publishVersion(env, s, await getVersion(ctx.tx, v.id), r.id);
      to = 'published';
      set.push(sql`published_at = ${ctx.now}`);
      await ctx.tx.execute(sql`
        UPDATE planning.planning_exception SET status = 'resolved', resolved_by = ${ctx.principal.id}, resolved_at = ${ctx.now},
          resolution = ${`Revision ${r.revision_number} published`}, version = version + 1, updated_at = ${ctx.now}
        WHERE revision_id = ${id} AND status = 'revision_created'`);
    } else if (action === 'cancel') {
      to = 'cancelled';
      await ctx.tx.execute(
        sql`UPDATE planning.schedule_version SET status = 'discarded', status_reason = ${why}, version = version + 1 WHERE id = ${v.id}`,
      );
      await reopenExceptions(env, r);
    }
    await ctx.tx.execute(sql`
      UPDATE planning.schedule_revision SET status = ${to} ${set.length ? sql`, ${sql.join(set, sql`, `)}` : sql``},
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    if (to !== r.status)
      ctx.track(revisionRecord(r).transition(action, r.status, to, ctx.now, why));
    if (action === 'submit' && to === 'pending_approval' && policy.approval_engine === 'workflow') {
      const after = await getRevision(ctx.tx, id);
      const n = await one<{ n: number }>(
        ctx.tx,
        sql`SELECT count(DISTINCT production_order_id)::int AS n FROM planning.schedule_revision_change
            WHERE revision_id = ${id}`,
      );
      submitToWorkflow(env, {
        subject: 'schedule_revision',
        id,
        number: r.revision_number,
        site_id: r.site_id,
        submitted_at: after.submitted_at,
        title: `Schedule revision ${r.revision_number} (${r.revision_type.replace(/_/g, ' ')})`,
        description: r.reason,
        priority: r.revision_type === 'urgent_order' ? 'urgent' : 'normal',
        context: {
          revision_number: r.revision_number,
          revision_type: r.revision_type,
          scope: r.scope,
          affected_orders: n?.n ?? 0,
          initiated_kind: r.initiated_kind,
        },
      });
    }
    if (
      action === 'cancel' &&
      r.status === 'pending_approval' &&
      r.approval_engine === 'workflow'
    ) {
      withdrawFromWorkflow(
        env,
        'schedule_revision',
        id,
        r.site_id,
        r.submitted_at,
        why ?? 'Revision cancelled',
      );
    }
    ctx.audit({
      resourceType: 'schedule_revision',
      resourceId: id,
      changes: { status: { from: r.status, to } },
    });
    return revisionDetail(ctx.tx, id);
  },
});

export type { RevisionRow };

/**
 * A Workflow & Approval outcome for a revision pending approval (J §13.1): approved → approved
 * (and its proposed version) in the final approver's name; any other outcome → rejected with the
 * reason, its exceptions open again. Stale or repeated outcomes change nothing.
 */
export async function applyRevisionOutcome(
  env: Env,
  d: WorkflowOutcomeData,
  id: string,
  at: number,
) {
  const r = await one<RevisionRow>(
    env.tx,
    sql`SELECT * FROM planning.schedule_revision WHERE id = ${id} FOR UPDATE`,
  );
  if (!r || r.status !== 'pending_approval' || r.approval_engine !== 'workflow') return;
  if (!r.submitted_at || new Date(iso(r.submitted_at)).getTime() !== at) return;
  const approved = d.outcome === 'approved';
  const by = d.decided_by ?? SYSTEM_USER;
  const why = outcomeReason(d);
  const to: ScheduleRevisionStatus = approved ? 'approved' : 'rejected';
  if (approved) {
    await env.tx.execute(sql`
      UPDATE planning.schedule_version SET status = 'approved', approved_by = ${by}, approved_at = ${env.now},
        version = version + 1
      WHERE id = ${r.proposed_version_id}`);
  } else {
    await env.tx.execute(sql`
      UPDATE planning.schedule_version SET status = 'rejected', status_reason = ${why}, version = version + 1
      WHERE id = ${r.proposed_version_id}`);
    await reopenExceptions(env, r);
  }
  await env.tx.execute(sql`
    UPDATE planning.schedule_revision SET status = ${to},
      ${approved ? sql`approved_by = ${by}, approved_at = ${env.now}` : sql`rejected_reason = ${why}`},
      version = version + 1, updated_at = ${env.now}, updated_by = ${by}
    WHERE id = ${id}`);
  env.sink(
    revisionRecord(r).transition(approved ? 'approve' : 'reject', r.status, to, env.now, why),
  );
  if (approved) reportExecution(env, d, id, r.site_id, r.revision_number, null);
  else if (d.outcome === 'returned') {
    withdrawFromWorkflow(
      env,
      'schedule_revision',
      id,
      r.site_id,
      r.submitted_at,
      'Rejected for rework',
    );
  }
}
