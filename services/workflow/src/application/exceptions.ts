/**
 * Operational exceptions (plan §4.5): raise, assign, acknowledge → investigate → act → resolve →
 * close (reopen, cancel), notes, corrective actions, links, and approval of an exception's
 * handling through the approval engine. Exception types are organization configuration.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WF_EXCEPTION_ACTIONS,
  WfCorrectiveActionBody,
  WfCreateExceptionBody,
  WfExceptionActionBody,
  WfExceptionApprovalBody,
  WfExceptionAssignBody,
  WfExceptionLinkBody,
  WfExceptionNoteBody,
  WfExceptionTypeBody,
  WfUpdateCorrectiveActionBody,
  type WfCorrectiveAction,
  type WfException,
  type WfExceptionDetail,
  type WfExceptionStatus,
  type WfExceptionType,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { EXCEPTION_FROM, EXCEPTION_TARGET, exceptionActions, guard } from '../domain/record';
import { addMinutes } from '../domain/calendar';
import { csv, escapeLike, iso, isoOrNull, one, rows, toDate, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  cursorWhere,
  denied,
  inList,
  invalid,
  logActivity,
  notFound,
  page,
  PERMISSIONS as P,
  reasonRequired,
  requireSite,
  siteZone,
  userRefs,
  withConflicts,
} from './common';
import { roleMatches } from './directory';
import { ensureDefaults } from './defaults';
import { startWorkflow } from './engine';
import { commandEnv, type Env } from './events';
import {
  exceptionEventData,
  exceptionPolicy,
  exceptionRecipients,
  exceptionRecord,
  exceptionType,
  raiseException,
  resolveEscalationsOf,
} from './exception-core';
import { schedule } from './jobs';
import { notify } from './notifications';
import { createRequestRow } from './requests';
import type { ExceptionRow, RequestRow } from './types';
import { escalationViews } from './views';

const FINAL: readonly WfExceptionStatus[] = ['resolved', 'closed', 'cancelled'];

// -- views ---------------------------------------------------------------------------------------
async function exceptionViews(
  db: Queryable,
  list: ExceptionRow[],
  now: Date,
): Promise<WfException[]> {
  const refs = await userRefs(
    db,
    list.map((e) => e.owner_user_id),
  );
  const types = await rows<{ code: string; name: string }>(
    db,
    sql`SELECT code, name FROM workflow.exception_type`,
  );
  const typeName = new Map(types.map((t) => [t.code, t.name]));
  return list.map((e) => ({
    id: e.id,
    exception_number: e.exception_number,
    site_id: e.site_id,
    type_code: e.type_code,
    type_name: typeName.get(e.type_code) ?? e.type_code,
    category: e.category,
    title: e.title,
    description: e.description,
    severity: e.severity,
    priority: e.priority,
    status: e.status,
    source: {
      module: e.source_module,
      type: e.source_type,
      id: e.source_id,
      reference: e.source_reference,
    },
    source_event_type: e.source_event_type,
    owner: refs(e.owner_user_id),
    owner_role_code: e.owner_role_code,
    department_id: e.department_id,
    detected_at: iso(e.detected_at),
    acknowledged_at: isoOrNull(e.acknowledged_at),
    due_at: isoOrNull(e.due_at),
    overdue: !FINAL.includes(e.status) && e.due_at !== null && toDate(e.due_at) < now,
    resolved_at: isoOrNull(e.resolved_at),
    closed_at: isoOrNull(e.closed_at),
    root_cause_category: e.root_cause_category,
    root_cause: e.root_cause,
    resolution: e.resolution,
    escalation_level: e.escalation_level,
    reopen_count: e.reopen_count,
    attachments: e.attachments ?? [],
    allowed_actions: exceptionActions(e.status),
    version: e.version,
    created_at: iso(e.created_at),
  }));
}

export async function listExceptions(
  db: Queryable,
  q: {
    status?: string;
    site_id?: string;
    severity?: string;
    category?: string;
    type_code?: string;
    mine?: boolean;
    overdue?: boolean;
    q?: string;
    cursor?: string;
    limit: number;
  },
  principal: Principal,
  now: Date,
) {
  const statuses = csv(q.status);
  const list = await rows<ExceptionRow>(
    db,
    sql`SELECT * FROM workflow.operational_exception e WHERE ${where([
      statuses.length ? inList(sql`e.status`, statuses) : null,
      q.site_id ? sql`e.site_id = ${q.site_id}` : null,
      q.severity ? inList(sql`e.severity`, csv(q.severity)) : null,
      q.category ? inList(sql`e.category`, csv(q.category)) : null,
      q.type_code ? inList(sql`e.type_code`, csv(q.type_code)) : null,
      q.mine
        ? sql`(e.owner_user_id = ${principal.id} OR (e.owner_user_id IS NULL AND EXISTS (
              SELECT 1 FROM workflow.member_role mr WHERE mr.user_id = ${principal.id} AND ${roleMatches(sql.raw('mr.role_code'), sql.raw('e.owner_role_code'))}
                AND (mr.site_id IS NULL OR mr.site_id = e.site_id))))`
        : null,
      q.overdue
        ? sql`e.due_at < ${now} AND e.status NOT IN ('resolved', 'closed', 'cancelled')`
        : null,
      q.q
        ? sql`(e.exception_number ILIKE ${`%${escapeLike(q.q)}%`} OR e.title ILIKE ${`%${escapeLike(q.q)}%`}
              OR e.source_reference ILIKE ${`%${escapeLike(q.q)}%`})`
        : null,
      cursorWhere(q.cursor, 'created_at', 'e.'),
    ])} ORDER BY e.created_at DESC, e.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (e) => e.created_at);
  return { items: await exceptionViews(db, p.items, now), next_cursor: p.next_cursor };
}

export async function exceptionDetail(
  db: Queryable,
  id: string,
  now: Date,
): Promise<WfExceptionDetail> {
  const e = await one<ExceptionRow>(
    db,
    sql`SELECT * FROM workflow.operational_exception WHERE id = ${id}`,
  );
  if (!e) throw notFound('EXCEPTION_NOT_FOUND', 'Exception not found');
  const [base] = await exceptionViews(db, [e], now);
  const notes = await rows<{
    id: string;
    kind: string;
    author_id: string;
    author_kind: string;
    body: string;
    created_at: unknown;
  }>(
    db,
    sql`SELECT * FROM workflow.exception_note WHERE exception_id = ${id} ORDER BY created_at, id`,
  );
  const actions = await rows<{
    id: string;
    exception_id: string;
    title: string;
    description: string | null;
    assignee_user_id: string | null;
    due_at: unknown;
    status: string;
    result: string | null;
    completed_at: unknown;
    version: number;
  }>(
    db,
    sql`SELECT * FROM workflow.exception_action WHERE exception_id = ${id} ORDER BY created_at, id`,
  );
  const links = await rows<{
    id: string;
    link_type: string;
    target_id: string;
    target_module: string | null;
    target_type: string | null;
    target_reference: string | null;
    created_at: unknown;
  }>(db, sql`SELECT * FROM workflow.exception_link WHERE exception_id = ${id} ORDER BY created_at`);
  const refs = await userRefs(db, [
    ...notes.map((n) => n.author_id),
    ...actions.map((a) => a.assignee_user_id),
  ]);
  return {
    ...base!,
    notes: notes.map((n) => ({
      id: n.id,
      kind: n.kind,
      author: refs(n.author_id)!,
      author_kind: n.author_kind,
      body: n.body,
      created_at: iso(n.created_at),
    })),
    actions: actions.map((a): WfCorrectiveAction => ({
      id: a.id,
      exception_id: a.exception_id,
      title: a.title,
      description: a.description,
      assignee: refs(a.assignee_user_id),
      due_at: isoOrNull(a.due_at),
      status: a.status,
      result: a.result,
      completed_at: isoOrNull(a.completed_at),
      version: a.version,
    })),
    links: links.map((l) => ({ ...l, created_at: iso(l.created_at) })),
    escalations: await escalationViews(
      db,
      await rows(
        db,
        sql`SELECT * FROM workflow.escalation WHERE exception_id = ${id} ORDER BY triggered_at`,
      ),
    ),
  };
}

// -- helpers -------------------------------------------------------------------------------------
async function lockException(ctx: CommandContext, id: string): Promise<ExceptionRow> {
  const e = await one<ExceptionRow>(
    ctx.tx,
    sql`SELECT * FROM workflow.operational_exception WHERE id = ${id} FOR UPDATE`,
  );
  if (!e) throw notFound('EXCEPTION_NOT_FOUND', 'Exception not found');
  return e;
}

async function isOwner(db: Queryable, userId: string, e: ExceptionRow) {
  if (e.owner_user_id) return e.owner_user_id === userId;
  if (!e.owner_role_code) return false;
  return Boolean(
    await one(
      db,
      sql`SELECT 1 FROM workflow.member_role WHERE user_id = ${userId} AND ${roleMatches(sql.raw('role_code'), e.owner_role_code)}
          AND (site_id IS NULL OR site_id = ${e.site_id})`,
    ),
  );
}

/** Managers act on every exception of their plants; owners on their own. */
async function authorizeHandling(ctx: CommandContext, e: ExceptionRow) {
  if (ctx.principal.can(P.EXCEPTION_MANAGE, e.site_id)) return;
  if (
    ctx.principal.can(P.EXCEPTION_CREATE, e.site_id) &&
    (await isOwner(ctx.tx, ctx.principal.id, e))
  )
    return;
  throw denied(
    'NOT_EXCEPTION_OWNER',
    'Only the owner or an exception manager can handle this exception',
  );
}

async function addNote(env: Env, e: ExceptionRow, kind: string, body: string, actorKind?: string) {
  await env.tx.execute(sql`
    INSERT INTO workflow.exception_note (id, tenant_id, site_id, exception_id, kind, author_id, author_kind, body, created_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${e.site_id}, ${e.id}, ${kind}, ${env.userId}, ${actorKind ?? env.actorKind},
      ${body.slice(0, 4000)}, ${env.now})`);
}

const detail = (ctx: CommandContext, id: string) => exceptionDetail(ctx.tx, id, ctx.now);

// -- commands ------------------------------------------------------------------------------------
export const CreateException = defineCommand({
  type: 'workflow.CreateException.v1',
  successStatus: 201,
  permission: null,
  schema: WfCreateExceptionBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.EXCEPTION_CREATE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    const type = await exceptionType(commandEnv(ctx), b.type_code);
    if (!type || !type.active)
      throw invalid('EXCEPTION_TYPE_UNKNOWN', 'Unknown or inactive exception type', 'type_code');
    const { id } = await withConflicts(() =>
      raiseException(commandEnv(ctx), {
        ...b,
        due_at: b.due_at ? new Date(b.due_at) : null,
        status: 'open',
      }),
    );
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

export const AssignException = defineCommand({
  type: 'workflow.AssignException.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).and(WfExceptionAssignBody),
  async handle(b, ctx) {
    const e = await lockException(ctx, b.id);
    authorize(ctx.principal, P.EXCEPTION_MANAGE, e.site_id);
    checkVersion(ctx, e.version, 'The exception');
    if (FINAL.includes(e.status))
      throw conflict(
        'EXCEPTION_CLOSED',
        'A resolved, closed or cancelled exception cannot be reassigned',
      );
    const status = e.status === 'detected' ? 'open' : e.status;
    const updated = await one<ExceptionRow>(
      ctx.tx,
      sql`UPDATE workflow.operational_exception SET owner_user_id = ${b.owner_user_id ?? null},
            owner_role_code = ${b.owner_role_code ?? null},
            due_at = ${b.due_at === undefined ? e.due_at : b.due_at ? new Date(b.due_at) : null},
            priority = ${b.priority ?? e.priority}, severity = ${b.severity ?? e.severity}, status = ${status},
            version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
          WHERE id = ${b.id} RETURNING *`,
    );
    const env = commandEnv(ctx);
    const rec = exceptionRecord(updated!).event(
      'assigned',
      ctx.now,
      exceptionEventData(updated!),
      e.site_id,
    );
    if (status !== e.status) rec.transition('assign', e.status, status, ctx.now);
    ctx.track(rec);
    await logActivity(env, {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: e.id,
      activity_type: 'exception.assigned',
      summary: `${e.exception_number} assigned${b.owner_role_code ? ` to ${b.owner_role_code}` : ''}`,
      details: {
        owner_user_id: b.owner_user_id ?? null,
        owner_role_code: b.owner_role_code ?? null,
      },
    });
    await notify(env, {
      recipients: await exceptionRecipients(env, updated!),
      type: 'workflow.exception.assigned',
      title: `Exception ${e.exception_number} assigned to you: ${e.title}`,
      subject_kind: 'exception',
      subject_id: e.id,
      site_id: e.site_id,
    });
    ctx.audit({ resourceType: 'workflow_exception', resourceId: e.id });
    return detail(ctx, e.id);
  },
});

export const ExceptionActionCommand = defineCommand({
  type: 'workflow.ExceptionAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(WF_EXCEPTION_ACTIONS) })
    .extend(WfExceptionActionBody.shape),
  async handle({ id, action, reason, root_cause_category, root_cause, resolution }, ctx) {
    const e = await lockException(ctx, id);
    await authorizeHandling(ctx, e);
    if (['close', 'reopen', 'cancel'].includes(action))
      authorize(ctx.principal, P.EXCEPTION_MANAGE, e.site_id);
    checkVersion(ctx, e.version, 'The exception');
    guard('exception', action, e.status, EXCEPTION_FROM[action]);
    const to = EXCEPTION_TARGET[action];
    const env = commandEnv(ctx);
    let set = sql`status = ${to}`;
    let why: string | null = reason?.trim() || null;
    switch (action) {
      case 'acknowledge':
        set = sql`${set}, acknowledged_at = COALESCE(acknowledged_at, ${ctx.now})`;
        break;
      case 'resolve': {
        const text = resolution?.trim();
        if (!text)
          throw invalid(
            'RESOLUTION_REQUIRED',
            'Describe how the exception was resolved',
            'resolution',
          );
        why = text;
        set = sql`${set}, resolved_at = ${ctx.now}, resolved_by = ${ctx.principal.id}, resolution = ${text},
          root_cause_category = COALESCE(${root_cause_category ?? null}, root_cause_category),
          root_cause = COALESCE(${root_cause ?? null}, root_cause)`;
        break;
      }
      case 'close': {
        const open = await one(
          ctx.tx,
          sql`SELECT 1 FROM workflow.exception_action WHERE exception_id = ${id} AND status IN ('open', 'in_progress') LIMIT 1`,
        );
        if (open)
          throw conflict(
            'ACTIONS_OPEN',
            'Complete or cancel the open corrective actions before closing',
          );
        set = sql`${set}, closed_at = ${ctx.now}, closed_by = ${ctx.principal.id}`;
        break;
      }
      case 'reopen':
        why = reasonRequired(reason);
        set = sql`${set}, reopen_count = reopen_count + 1, resolved_at = NULL, resolved_by = NULL, closed_at = NULL,
          closed_by = NULL`;
        break;
      case 'cancel':
        why = reasonRequired(reason);
        break;
      default:
        if (root_cause !== undefined || root_cause_category !== undefined) {
          set = sql`${set}, root_cause_category = COALESCE(${root_cause_category ?? null}, root_cause_category),
            root_cause = COALESCE(${root_cause ?? null}, root_cause)`;
        }
    }
    const updated = await one<ExceptionRow>(
      ctx.tx,
      sql`UPDATE workflow.operational_exception SET ${set}, version = version + 1, updated_at = ${ctx.now},
            updated_by = ${ctx.principal.id}
          WHERE id = ${id} RETURNING *`,
    );
    const rec = exceptionRecord(updated!).transition(action, e.status, to, ctx.now, why);
    if (action === 'resolve' || action === 'close' || action === 'reopen') {
      const name = action === 'resolve' ? 'resolved' : action === 'close' ? 'closed' : 'reopened';
      rec.event(name, ctx.now, { ...exceptionEventData(updated!), reason: why }, e.site_id);
    }
    ctx.track(rec);
    if (['resolve', 'close', 'cancel'].includes(action)) await resolveEscalationsOf(env, id);
    if (action === 'reopen') {
      const type = await exceptionType(env, e.type_code);
      const policy = await exceptionPolicy(env, e.severity, type?.escalation_policy_code ?? null);
      if (policy) {
        const due = addMinutes(
          ctx.now,
          policy.response_minutes,
          policy,
          await siteZone(ctx.tx, e.site_id),
        );
        await schedule(
          env,
          'exception_sla',
          id,
          due,
          { level: e.escalation_level + 1 },
          `exception_sla:${id}:reopen:${e.reopen_count + 1}`,
        );
      }
    }
    if (why || root_cause) {
      await addNote(
        env,
        e,
        action === 'resolve' ? 'resolution' : root_cause ? 'root_cause' : 'system',
        `${action}: ${why ?? root_cause}`,
      );
    }
    await logActivity(env, {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: id,
      activity_type: `exception.${action}`,
      summary: `${e.exception_number} ${to.replace(/_/g, ' ')}${why ? `: ${why}` : ''}`,
    });
    if (action === 'resolve' || action === 'reopen') {
      await notify(env, {
        recipients: await exceptionRecipients(env, updated!),
        type: `workflow.exception.${action === 'resolve' ? 'resolved' : 'reopened'}`,
        title: `Exception ${e.exception_number} ${action === 'resolve' ? 'resolved' : 'reopened'}`,
        body: why,
        subject_kind: 'exception',
        subject_id: id,
        site_id: e.site_id,
      });
    }
    ctx.audit({
      resourceType: 'workflow_exception',
      resourceId: id,
      changes: { status: { from: e.status, to } },
    });
    return detail(ctx, id);
  },
});

export const AddExceptionNote = defineCommand({
  type: 'workflow.AddExceptionNote.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfExceptionNoteBody.shape),
  async handle({ id, kind, body }, ctx) {
    const e = await lockException(ctx, id);
    if (
      !ctx.principal.can(P.EXCEPTION_MANAGE, e.site_id) &&
      !ctx.principal.can(P.EXCEPTION_CREATE, e.site_id)
    ) {
      authorize(ctx.principal, P.EXCEPTION_MANAGE, e.site_id);
    }
    const env = commandEnv(ctx);
    await addNote(env, e, kind, body);
    if (kind === 'root_cause') {
      await ctx.tx
        .execute(sql`UPDATE workflow.operational_exception SET root_cause = ${body}, version = version + 1,
        updated_at = ${ctx.now} WHERE id = ${id}`);
    }
    await logActivity(env, {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: id,
      activity_type: `exception.note.${kind}`,
      summary: `${e.exception_number}: ${kind.replace('_', ' ')} added`,
    });
    ctx.track(exceptionRecord(e));
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

export const AddCorrectiveAction = defineCommand({
  type: 'workflow.AddCorrectiveAction.v1',
  successStatus: 201,
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfCorrectiveActionBody.shape),
  async handle({ id, title, description, assignee_user_id, due_at }, ctx) {
    const e = await lockException(ctx, id);
    await authorizeHandling(ctx, e);
    if (FINAL.includes(e.status))
      throw conflict('EXCEPTION_CLOSED', 'The exception is no longer open');
    const env = commandEnv(ctx);
    await ctx.tx.execute(sql`
      INSERT INTO workflow.exception_action (id, tenant_id, site_id, exception_id, title, description, assignee_user_id,
        due_at, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${e.site_id}, ${id}, ${title}, ${description ?? null}, ${assignee_user_id ?? null},
        ${due_at ? new Date(due_at) : null}, 'open', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    await logActivity(env, {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: id,
      activity_type: 'exception.action_added',
      summary: `${e.exception_number}: corrective action "${title}"`,
    });
    if (assignee_user_id) {
      await notify(env, {
        recipients: [assignee_user_id],
        type: 'workflow.exception.action_assigned',
        title: `Corrective action for ${e.exception_number}: ${title}`,
        body: description ?? null,
        subject_kind: 'exception',
        subject_id: id,
        site_id: e.site_id,
      });
    }
    ctx.track(exceptionRecord(e));
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

export const UpdateCorrectiveAction = defineCommand({
  type: 'workflow.UpdateCorrectiveAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfUpdateCorrectiveActionBody.shape),
  async handle({ id, status, result, assignee_user_id, due_at }, ctx) {
    const a = await one<{
      id: string;
      exception_id: string;
      status: string;
      assignee_user_id: string | null;
      version: number;
    }>(
      ctx.tx,
      sql`SELECT id, exception_id, status, assignee_user_id, version FROM workflow.exception_action WHERE id = ${id} FOR UPDATE`,
    );
    if (!a) throw notFound('ACTION_NOT_FOUND', 'Corrective action not found');
    const e = await lockException(ctx, a.exception_id);
    if (a.assignee_user_id !== ctx.principal.id) await authorizeHandling(ctx, e);
    else authorize(ctx.principal, P.EXCEPTION_READ, e.site_id);
    checkVersion(ctx, a.version, 'The corrective action');
    if (status === 'verified' && !ctx.principal.can(P.EXCEPTION_MANAGE, e.site_id)) {
      throw denied(
        'VERIFY_NOT_ALLOWED',
        'Only an exception manager can verify a corrective action',
      );
    }
    const done = status === 'done' || status === 'verified';
    await ctx.tx.execute(sql`
      UPDATE workflow.exception_action SET status = ${status ?? a.status},
        result = COALESCE(${result ?? null}, result),
        assignee_user_id = ${assignee_user_id === undefined ? a.assignee_user_id : assignee_user_id},
        due_at = CASE WHEN ${due_at === undefined} THEN due_at ELSE ${due_at ? new Date(due_at) : null}::timestamptz END,
        completed_at = CASE WHEN ${done} THEN COALESCE(completed_at, ${ctx.now}) ELSE completed_at END,
        completed_by = CASE WHEN ${done} THEN COALESCE(completed_by, ${ctx.principal.id}) ELSE completed_by END,
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    await logActivity(commandEnv(ctx), {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: e.id,
      activity_type: 'exception.action_updated',
      summary: `${e.exception_number}: corrective action ${status ?? 'updated'}`,
    });
    ctx.track(exceptionRecord(e));
    ctx.audit({ resourceType: 'workflow_exception_action', resourceId: id });
    return detail(ctx, e.id);
  },
});

export const AddExceptionLink = defineCommand({
  type: 'workflow.AddExceptionLink.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfExceptionLinkBody.shape),
  async handle({ id, ...l }, ctx) {
    const e = await lockException(ctx, id);
    await authorizeHandling(ctx, e);
    if (l.link_type === 'exception' && l.target_id === id)
      throw invalid('SELF_LINK', 'An exception cannot link to itself', 'target_id');
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO workflow.exception_link (id, tenant_id, site_id, exception_id, link_type, target_id, target_module,
          target_type, target_reference, created_at, created_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${e.site_id}, ${id}, ${l.link_type}, ${l.target_id}, ${l.target_module ?? null},
          ${l.target_type ?? null}, ${l.target_reference ?? null}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.track(exceptionRecord(e));
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

export const RemoveExceptionLink = defineCommand({
  type: 'workflow.RemoveExceptionLink.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), link_id: z.uuid() }),
  async handle({ id, link_id }, ctx) {
    const e = await lockException(ctx, id);
    await authorizeHandling(ctx, e);
    const r = await ctx.tx.execute(
      sql`DELETE FROM workflow.exception_link WHERE id = ${link_id} AND exception_id = ${id}`,
    );
    if ((r.rowCount ?? 0) === 0) throw notFound('LINK_NOT_FOUND', 'Link not found');
    ctx.track(exceptionRecord(e));
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

/** Ask for approval of how an exception is handled (e.g. a costly fix): a normal approval request. */
export const RequestExceptionApproval = defineCommand({
  type: 'workflow.RequestExceptionApproval.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfExceptionApprovalBody.shape),
  async handle({ id, definition_code, title, amount, currency }, ctx) {
    const e = await lockException(ctx, id);
    authorize(ctx.principal, P.EXCEPTION_MANAGE, e.site_id);
    authorize(ctx.principal, P.REQUEST_CREATE, e.site_id);
    if (FINAL.includes(e.status) || e.status === 'pending_approval') {
      throw conflict(
        'EXCEPTION_NOT_OPEN',
        'Only an open exception that is not already awaiting approval can be submitted',
      );
    }
    const env = commandEnv(ctx);
    const n = await one<{ n: number }>(
      ctx.tx,
      sql`SELECT count(*)::int AS n FROM workflow.approval_request WHERE source_module = 'workflow'
          AND source_type = 'operational_exception' AND source_id = ${id}`,
    );
    let r = await createRequestRow(
      env,
      {
        site_id: e.site_id,
        title: title ?? `Approve handling of ${e.exception_number}: ${e.title}`.slice(0, 200),
        description: e.description,
        category: 'exception',
        request_type: e.type_code.toLowerCase(),
        priority: e.priority,
        source_module: 'workflow',
        source_type: 'operational_exception',
        source_id: id,
        source_reference: e.exception_number,
        source_request_key: `exception:${id}:${(n?.n ?? 0) + 1}`,
        amount: amount ?? null,
        currency: currency ?? null,
        context: { severity: e.severity, type_code: e.type_code, root_cause: e.root_cause },
      },
      { requesterId: ctx.principal.id, requesterKind: ctx.principal.kind },
    );
    r = await withConflicts(() => startWorkflow(env, r, definition_code));
    await ctx.tx.execute(sql`
      INSERT INTO workflow.exception_link (id, tenant_id, site_id, exception_id, link_type, target_id, target_module,
        target_type, target_reference, created_at, created_by)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${e.site_id}, ${id}, 'approval_request', ${r.id}, 'workflow', 'approval_request',
        ${r.request_number}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT DO NOTHING`);
    const after = await one<ExceptionRow>(
      ctx.tx,
      sql`SELECT * FROM workflow.operational_exception WHERE id = ${id}`,
    );
    if (
      after &&
      !FINAL.includes(after.status) &&
      r.status !== 'approved' &&
      r.status !== 'rejected'
    ) {
      await ctx.tx
        .execute(sql`UPDATE workflow.operational_exception SET status = 'pending_approval', version = version + 1,
        updated_at = ${ctx.now} WHERE id = ${id}`);
      ctx.track(
        exceptionRecord(e).transition('request_approval', e.status, 'pending_approval', ctx.now),
      );
    }
    ctx.audit({ resourceType: 'workflow_exception', resourceId: id });
    return detail(ctx, id);
  },
});

/** The handling approval of an exception finished: action required (approved) or back to investigation. */
export async function onExceptionApprovalOutcome(
  env: Env,
  r: RequestRow,
  outcome: string,
  reason: string | null,
) {
  const e = await one<ExceptionRow>(
    env.tx,
    sql`SELECT * FROM workflow.operational_exception WHERE id = ${r.source_id} FOR UPDATE`,
  );
  if (!e) return;
  await addNote(
    env,
    e,
    'system',
    `Approval ${r.request_number} ${outcome}${reason ? `: ${reason}` : ''}`,
    'system',
  );
  if (e.status !== 'pending_approval') return;
  const to = outcome === 'approved' ? 'action_required' : 'under_investigation';
  const updated = await one<ExceptionRow>(
    env.tx,
    sql`UPDATE workflow.operational_exception SET status = ${to}, version = version + 1, updated_at = ${env.now}
        WHERE id = ${e.id} RETURNING *`,
  );
  env.sink(
    exceptionRecord(updated!).transition(`approval_${outcome}`, e.status, to, env.now, reason),
  );
  await notify(env, {
    recipients: await exceptionRecipients(env, updated!),
    type: 'workflow.exception.approval_decided',
    title: `Exception ${e.exception_number}: handling ${outcome}`,
    body: reason,
    subject_kind: 'exception',
    subject_id: e.id,
    site_id: e.site_id,
  });
}

// -- exception types -----------------------------------------------------------------------------
const typeView = (t: {
  code: string;
  name: string;
  category: WfExceptionType['category'];
  default_severity: WfExceptionType['default_severity'];
  default_priority: WfExceptionType['default_priority'];
  default_owner_role: string | null;
  escalation_policy_code: string | null;
  resolution_hours: string | null;
  active: boolean;
  version: number;
}): WfExceptionType => ({
  ...t,
  resolution_hours: t.resolution_hours === null ? null : Number(t.resolution_hours),
});

export async function listExceptionTypes(db: Queryable): Promise<WfExceptionType[]> {
  const list = await rows<Parameters<typeof typeView>[0]>(
    db,
    sql`SELECT * FROM workflow.exception_type ORDER BY code`,
  );
  return list.map(typeView);
}

export const PutExceptionType = defineCommand({
  type: 'workflow.PutExceptionType.v1',
  permission: null,
  schema: WfExceptionTypeBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, null);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    if (b.escalation_policy_code) {
      const p = await one(
        ctx.tx,
        sql`SELECT 1 FROM workflow.escalation_policy WHERE code = ${b.escalation_policy_code}`,
      );
      if (!p)
        throw invalid('POLICY_NOT_FOUND', 'Unknown escalation policy', 'escalation_policy_code');
    }
    const before = await one<{ id: string; version: number }>(
      ctx.tx,
      sql`SELECT id, version FROM workflow.exception_type WHERE code = ${b.code} FOR UPDATE`,
    );
    if (before) {
      checkVersion(ctx, before.version, 'The exception type');
      await ctx.tx.execute(sql`
        UPDATE workflow.exception_type SET name = ${b.name}, category = ${b.category}, default_severity = ${b.default_severity},
          default_priority = ${b.default_priority}, default_owner_role = ${b.default_owner_role ?? null},
          escalation_policy_code = ${b.escalation_policy_code ?? null}, resolution_hours = ${b.resolution_hours ?? null},
          active = ${b.active}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${before.id}`);
    } else {
      await ctx.tx.execute(sql`
        INSERT INTO workflow.exception_type (id, tenant_id, code, name, category, default_severity, default_priority,
          default_owner_role, escalation_policy_code, resolution_hours, active, version, created_at, updated_at, created_by, updated_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${b.code}, ${b.name}, ${b.category}, ${b.default_severity}, ${b.default_priority},
          ${b.default_owner_role ?? null}, ${b.escalation_policy_code ?? null}, ${b.resolution_hours ?? null}, ${b.active},
          1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    }
    await logActivity(commandEnv(ctx), {
      site_id: null,
      subject_kind: 'rule',
      subject_id: before?.id ?? uuid7(),
      activity_type: 'config.exception_type',
      summary: `Exception type ${b.code} ${before ? 'updated' : 'created'}`,
    });
    ctx.audit({ resourceType: 'workflow_exception_type', resourceId: before?.id ?? null });
    const t = await one<Parameters<typeof typeView>[0]>(
      ctx.tx,
      sql`SELECT * FROM workflow.exception_type WHERE code = ${b.code}`,
    );
    return typeView(t!);
  },
});
