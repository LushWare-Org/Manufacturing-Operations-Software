/**
 * Approvals (plan §4.9): requests with 1–3 levels for batch release / rejection / rework,
 * deviations and NCR dispositions.
 *
 * Deciding needs quality.approval.decide and the subject's own permission at the plant.
 * Separation of duties: the requester never approves; one person approves at most one level; the
 * inspector who submitted the triggering inspection does not approve it (policy). A request
 * assigned to a person is decided by that person or by an active delegate (recorded as
 * on_behalf_of) — delegation never grants permissions. The final approval executes the decision
 * in the same transaction, in the approver's name.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  workflowSubmissionEvent,
  type ApprovalEngine,
  type WorkflowOutcomeData,
  ApprovalAssignBody,
  ApprovalDecisionBody,
  QUALITY_EVENTS,
  type ApprovalDetail,
  type ApprovalListQuery,
  type ApprovalRequest,
  type ApprovalSubject,
  type BatchDecisionType,
  type Disposition,
  type QualitySeverity,
} from '@mom/contracts';
import { DomainError, PermissionDenied, uuid7 } from '@mom/kernel';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { APPROVAL_PERMISSION, QualityRecord } from '../domain/rules';
import { iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import { decide } from './batches';
import { delegatorsOf } from './catalog';
import {
  changed,
  checkVersion,
  conflict,
  guardedUpdate,
  loadPolicy,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  withConflicts,
  authorize,
  type PolicyRow,
} from './common';
import { commandEnv, SYSTEM_USER, type Env } from './events';
import { applyApprovedDisposition, dispositionNotApproved } from './ncrs';

export interface ApprovalRow {
  id: string;
  tenant_id: string;
  site_id: string;
  request_number: string;
  subject_type: ApprovalSubject;
  subject_id: string;
  lot_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  required_levels: number;
  current_level: number;
  status: ApprovalRequest['status'];
  assigned_to_user_id: string | null;
  requested_by: string;
  requested_at: unknown;
  completed_at: unknown;
  inspection_id: string | null;
  engine: ApprovalEngine;
  version: number;
}

interface DecisionRow {
  id: string;
  request_id: string;
  level: number;
  decision: 'approved' | 'rejected' | 'changes_requested';
  decided_by: string;
  on_behalf_of: string | null;
  comments: string | null;
  decided_at: unknown;
}

/** Approval levels the policy requires for a subject (NCR dispositions by severity). */
export function levelsFor(
  policy: PolicyRow,
  subject: ApprovalSubject,
  severity?: QualitySeverity,
): number {
  if (subject === 'ncr_disposition') {
    return policy.approval_levels.ncr_disposition[severity ?? 'major'] ?? 0;
  }
  return policy.approval_levels[subject];
}

const approvalRecord = (r: ApprovalRow) => QualityRecord.of('approval_request', 'approval', r);

export const approvalRow = (db: Queryable, id: string) =>
  one<ApprovalRow>(db, sql`SELECT * FROM quality.approval_request WHERE id = ${id}`);

export async function requestApproval(
  env: Env,
  input: {
    site_id: string;
    subject_type: ApprovalSubject;
    subject_id: string;
    lot_id: string | null;
    inspection_id: string | null;
    levels: number;
    summary: string;
    payload: Record<string, unknown>;
  },
): Promise<ApprovalRow> {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'approval', 'QA-');
  const engine: ApprovalEngine = (await loadPolicy(env.tx)).approval_engine;
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO quality.approval_request (id, tenant_id, site_id, request_number, subject_type, subject_id, lot_id,
        summary, payload, required_levels, current_level, status, requested_by, requested_at, inspection_id, engine,
        version)
      VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${input.subject_type}, ${input.subject_id},
        ${input.lot_id}, ${input.summary}, ${JSON.stringify(input.payload)}::jsonb, ${Math.min(input.levels, 3)}, 0,
        'pending', ${env.userId}, ${env.now}, ${input.inspection_id}, ${engine}, 1)`),
  );
  const row = (await approvalRow(env.tx, id))!;
  env.sink(
    approvalRecord(row).transition('request', null, 'pending', env.now).event(
      QUALITY_EVENTS.APPROVAL_REQUESTED,
      env.now,
      {
        request_id: id,
        request_number: number,
        subject_type: input.subject_type,
        subject_id: input.subject_id,
        lot_id: input.lot_id,
        required_levels: row.required_levels,
        summary: input.summary,
      },
      input.site_id,
    ),
  );
  if (engine === 'workflow') {
    const p = input.payload as Record<string, unknown>;
    env.sink(
      workflowRequest(row).event(
        workflowSubmissionEvent('quality', 'submitted'),
        env.now,
        {
          source_module: 'quality',
          source_type: input.subject_type,
          source_id: input.subject_id,
          source_reference: number,
          source_request_key: id,
          site_id: input.site_id,
          category: 'quality',
          request_type: input.subject_type,
          title: input.summary.slice(0, 200),
          description: input.summary,
          requester_id: env.userId,
          priority: p.severity === 'critical' ? 'urgent' : 'normal',
          context: {
            approval_number: number,
            local_levels: row.required_levels,
            lot_id: input.lot_id,
            inspection_id: input.inspection_id,
            severity: p.severity ?? null,
            target: p.target ?? null,
            decision: p.decision ?? null,
            disposition: p.disposition ?? null,
            quantity: p.quantity ?? null,
          },
        },
        input.site_id,
      ),
    );
  }
  return row;
}

// -- Workflow & Approval (J §13.1) ----------------------------------------------------------------
const workflowRequest = (r: Pick<ApprovalRow, 'id' | 'tenant_id'>) =>
  QualityRecord.of('WorkflowRequest', 'workflow_request', { id: r.id, tenant_id: r.tenant_id });

function toWorkflow(env: Env, r: ApprovalRow, name: 'withdrawn' | 'executed', data: object) {
  env.sink(
    workflowRequest(r).event(
      workflowSubmissionEvent('quality', name),
      env.now,
      { source_module: 'quality', source_request_key: r.id, ...data },
      r.site_id,
    ),
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Applies a Workflow & Approval outcome to the quality approval it was raised for: approval
 * executes the batch decision or NCR disposition (as a final local approval does) in the final
 * approver's name; anything else closes the request and, for NCR dispositions, sends the
 * disposition back. Stale or repeated outcomes change nothing; an approval whose execution
 * breaks a rule is rolled back, stays pending and is reported to Workflow as failed.
 */
export async function applyWorkflowOutcome(env: Env, d: WorkflowOutcomeData): Promise<void> {
  if (d.source_module !== 'quality' || !d.source_request_key) return;
  if (!UUID.test(d.source_request_key)) return;
  const r = await one<ApprovalRow>(
    env.tx,
    sql`SELECT * FROM quality.approval_request WHERE id = ${d.source_request_key} FOR UPDATE`,
  );
  if (!r || r.engine !== 'workflow' || r.status !== 'pending') return;
  const decidedBy = d.decided_by ?? SYSTEM_USER;
  const decision: DecisionRow['decision'] | null =
    d.outcome === 'approved'
      ? 'approved'
      : d.outcome === 'rejected'
        ? 'rejected'
        : d.outcome === 'returned'
          ? 'changes_requested'
          : null;
  const status = decision ?? 'cancelled';
  const comments = d.reason?.trim() || `${d.outcome} in Workflow & Approval (${d.request_number})`;
  const pending: QualityRecord[] = [];
  try {
    await env.tx.transaction(async (sp) => {
      const inner: Env = { ...env, tx: sp, userId: decidedBy, sink: (x) => pending.push(x) };
      if (decision) {
        await sp.execute(sql`
          INSERT INTO quality.approval_decision (id, tenant_id, site_id, request_id, level, decision, decided_by,
            on_behalf_of, comments, decided_at)
          VALUES (${uuid7()}, ${env.tenantId}, ${r.site_id}, ${r.id},
            ${decision === 'approved' ? r.required_levels : r.current_level + 1}, ${decision}, ${decidedBy},
            NULL, ${comments}, ${env.now})`);
      }
      await sp.execute(sql`
        UPDATE quality.approval_request SET status = ${status},
          current_level = ${decision === 'approved' ? r.required_levels : r.current_level},
          completed_at = ${env.now}, version = version + 1
        WHERE id = ${r.id}`);
      pending.push(
        approvalRecord(r)
          .transition(
            decision === 'approved'
              ? 'approve'
              : decision === 'rejected'
                ? 'reject'
                : decision
                  ? 'request_changes'
                  : 'cancel',
            'pending',
            status,
            env.now,
            comments,
          )
          .event(
            QUALITY_EVENTS.APPROVAL_COMPLETED,
            env.now,
            { ...completedData(r, status, comments), workflow_request_id: d.request_id },
            r.site_id,
          ),
      );
      if (decision === 'approved') await execute(inner, r);
      else if ((r.payload as { target?: string }).target === 'ncr') {
        await dispositionNotApproved(inner, String(r.payload.ncr_id), comments);
      }
    });
  } catch (error) {
    if (!(error instanceof DomainError) || decision !== 'approved') throw error;
    toWorkflow(env, r, 'executed', {
      status: 'failed',
      reference: r.request_number,
      details: error.message,
    });
    return;
  }
  for (const x of pending) env.sink(x);
  if (decision === 'approved') {
    toWorkflow(env, r, 'executed', { status: 'executed', reference: r.request_number });
  }
  if (d.outcome === 'returned') {
    toWorkflow(env, r, 'withdrawn', {
      reason: 'Changes requested; the quality decision went back to its owner',
    });
  }
}

/** Cancel pending requests of the subjects (a hold cancels the pending release, …). */
export async function cancelPendingApprovals(
  env: Env,
  subjectIds: readonly string[],
  reason: string,
) {
  if (subjectIds.length === 0) return;
  const pending = await rows<ApprovalRow>(
    env.tx,
    sql`SELECT * FROM quality.approval_request WHERE subject_id = ANY(${uuidArray([...subjectIds])})
        AND status = 'pending' FOR UPDATE`,
  );
  for (const r of pending) {
    await env.tx.execute(sql`
      UPDATE quality.approval_request SET status = 'cancelled', completed_at = ${env.now}, version = version + 1
      WHERE id = ${r.id}`);
    env.sink(
      approvalRecord(r)
        .transition('cancel', 'pending', 'cancelled', env.now, reason)
        .event(
          QUALITY_EVENTS.APPROVAL_COMPLETED,
          env.now,
          completedData(r, 'cancelled', reason),
          r.site_id,
        ),
    );
    if (r.engine === 'workflow') toWorkflow(env, r, 'withdrawn', { reason });
  }
}

const completedData = (r: ApprovalRow, outcome: string, comments: string | null) => ({
  request_id: r.id,
  request_number: r.request_number,
  subject_type: r.subject_type,
  subject_id: r.subject_id,
  lot_id: r.lot_id,
  outcome,
  comments,
});

// -- deciding ------------------------------------------------------------------------------------
interface Eligibility {
  ok: boolean;
  reason: string | null;
  /** Error code when not ok (a permission code for missing permissions). */
  code: string | null;
  missingPermission: string | null;
  onBehalfOf: string | null;
}

/** Whether `principal` may decide the request now (permissions, separation of duties, assignment). */
export async function eligibility(
  db: Queryable,
  r: ApprovalRow,
  principal: Principal,
  now: Date,
  policy: PolicyRow,
): Promise<Eligibility> {
  const no = (
    reason: string,
    code: string,
    missingPermission: string | null = null,
  ): Eligibility => ({
    ok: false,
    reason,
    code,
    missingPermission,
    onBehalfOf: null,
  });
  if (r.status !== 'pending') {
    return no(`The request is ${r.status.replace('_', ' ')}`, 'INVALID_STATE_TRANSITION');
  }
  if (r.engine === 'workflow') return no('Decided in Workflow & Approval', 'APPROVAL_IN_WORKFLOW');
  for (const permission of [P.APPROVAL_DECIDE, APPROVAL_PERMISSION[r.subject_type]]) {
    if (!principal.can(permission, r.site_id)) {
      return no(`Missing permission ${permission}`, 'PERMISSION_DENIED', permission);
    }
  }
  if (r.requested_by === principal.id) {
    return no('The requester cannot approve the request', 'SELF_APPROVAL');
  }
  const mine = await one(
    db,
    sql`SELECT 1 FROM quality.approval_decision WHERE request_id = ${r.id} AND decided_by = ${principal.id}
        AND decision = 'approved'`,
  );
  if (mine)
    return no('You already approved another level of this request', 'ALREADY_DECIDED_LEVEL');
  if (policy.sod_inspector_cannot_approve && r.inspection_id) {
    const i = await one<{ submitted_by: string | null; started_by: string | null }>(
      db,
      sql`SELECT submitted_by, started_by FROM quality.inspection WHERE id = ${r.inspection_id}`,
    );
    if (i && (i.submitted_by === principal.id || i.started_by === principal.id)) {
      return no('The inspector of the inspection cannot approve its outcome', 'SELF_APPROVAL');
    }
  }
  let onBehalfOf: string | null = null;
  if (r.assigned_to_user_id && r.assigned_to_user_id !== principal.id) {
    const delegators = await delegatorsOf(db, principal.id, r.subject_type, r.site_id, now);
    if (!delegators.includes(r.assigned_to_user_id)) {
      return no('The request is assigned to someone else', 'NOT_ASSIGNED');
    }
    onBehalfOf = r.assigned_to_user_id;
  }
  return { ok: true, reason: null, code: null, missingPermission: null, onBehalfOf };
}

async function lockPending(ctx: CommandContext, id: string) {
  const r = await one<ApprovalRow>(
    ctx.tx,
    sql`SELECT * FROM quality.approval_request WHERE id = ${id} FOR UPDATE`,
  );
  if (!r) throw notFound('APPROVAL_NOT_FOUND', 'Approval request not found');
  checkVersion(ctx, r.version, `Approval request ${r.request_number}`);
  return r;
}

async function requireEligible(ctx: CommandContext, r: ApprovalRow, policy: PolicyRow) {
  const e = await eligibility(ctx.tx, r, ctx.principal, ctx.now, policy);
  if (e.ok) return e;
  if (e.missingPermission) authorize(ctx.principal, e.missingPermission, r.site_id);
  if (e.code === 'NOT_ASSIGNED') {
    throw new PermissionDenied(e.reason!, { code: 'NOT_ASSIGNED' });
  }
  throw conflict(e.code!, e.reason!, r.status !== 'pending' ? { from: r.status } : undefined);
}

async function insertDecision(
  ctx: CommandContext,
  r: ApprovalRow,
  level: number,
  decision: DecisionRow['decision'],
  onBehalfOf: string | null,
  comments: string | null,
) {
  await withConflicts(() =>
    ctx.tx.execute(sql`
      INSERT INTO quality.approval_decision (id, tenant_id, site_id, request_id, level, decision, decided_by,
        on_behalf_of, comments, decided_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${r.site_id}, ${r.id}, ${level}, ${decision}, ${ctx.principal.id},
        ${onBehalfOf}, ${comments}, ${ctx.now})`),
  );
}

/** Execute the approved decision (batch decision or NCR disposition). */
async function execute(env: Env, r: ApprovalRow) {
  const p = r.payload as Record<string, string | null>;
  if (p.target === 'batch') {
    await decide(env, p.batch_id!, p.decision as BatchDecisionType, {
      reason: p.reason ?? r.summary,
      inspection_id: p.inspection_id,
      ncr_id: p.ncr_id,
      approval_request_id: r.id,
    });
  } else if (p.target === 'ncr') {
    await applyApprovedDisposition(env, p.ncr_id!, {
      disposition: p.disposition as Disposition,
      quantity: p.quantity ?? null,
      notes: p.notes ?? '',
      requires_capa: Boolean(r.payload.requires_capa),
      approval_request_id: r.id,
      decided_by: r.requested_by,
    });
  }
}

export const ApproveRequest = defineCommand({
  type: 'quality.ApproveRequest.v1',
  permission: P.APPROVAL_DECIDE,
  schema: z.object({ id: z.uuid(), body: ApprovalDecisionBody }),
  siteId: () => null,
  async handle({ id, body }, ctx) {
    const r = await lockPending(ctx, id);
    const policy = await loadPolicy(ctx.tx);
    const e = await requireEligible(ctx, r, policy);
    const level = r.current_level + 1;
    await insertDecision(ctx, r, level, 'approved', e.onBehalfOf, body.comments ?? null);
    const final = level >= r.required_levels;
    await guardedUpdate(
      ctx.tx,
      'approval_request',
      id,
      r.version,
      sql`current_level = ${level}, status = ${final ? 'approved' : 'pending'},
          completed_at = ${final ? ctx.now : null}, version = version + 1`,
    );
    const rec = approvalRecord(r);
    if (final) {
      rec
        .transition('approve', 'pending', 'approved', ctx.now, body.comments ?? null)
        .event(
          QUALITY_EVENTS.APPROVAL_COMPLETED,
          ctx.now,
          completedData(r, 'approved', body.comments ?? null),
          r.site_id,
        );
      ctx.track(rec);
      await execute(commandEnv(ctx), r);
    } else {
      rec.transition(
        `approve_level_${level}`,
        'pending',
        'pending',
        ctx.now,
        body.comments ?? null,
      );
      ctx.track(rec);
    }
    ctx.audit({
      resourceType: 'approval_request',
      resourceId: id,
      changes: changed({ level, decision: 'approved' }),
    });
    return approvalDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

function closingDecision(decision: 'rejected' | 'changes_requested') {
  return defineCommand({
    type: decision === 'rejected' ? 'quality.RejectRequest.v1' : 'quality.RequestChanges.v1',
    permission: P.APPROVAL_DECIDE,
    schema: z.object({ id: z.uuid(), body: ApprovalDecisionBody }),
    siteId: () => null,
    async handle({ id, body }, ctx) {
      const r = await lockPending(ctx, id);
      const comments = reasonRequired(body.comments, 'comments');
      const e = await requireEligible(ctx, r, await loadPolicy(ctx.tx));
      await insertDecision(ctx, r, r.current_level + 1, decision, e.onBehalfOf, comments);
      await guardedUpdate(
        ctx.tx,
        'approval_request',
        id,
        r.version,
        sql`status = ${decision}, completed_at = ${ctx.now}, version = version + 1`,
      );
      ctx.track(
        approvalRecord(r)
          .transition(
            decision === 'rejected' ? 'reject' : 'request_changes',
            'pending',
            decision,
            ctx.now,
            comments,
          )
          .event(
            QUALITY_EVENTS.APPROVAL_COMPLETED,
            ctx.now,
            completedData(r, decision, comments),
            r.site_id,
          ),
      );
      if ((r.payload as { target?: string }).target === 'ncr') {
        await dispositionNotApproved(commandEnv(ctx), String(r.payload.ncr_id), comments);
      }
      ctx.audit({
        resourceType: 'approval_request',
        resourceId: id,
        changes: changed({ decision, comments }),
      });
      return approvalDetail(ctx.tx, id, ctx.principal, ctx.now);
    },
  });
}

export const RejectRequest = closingDecision('rejected');
export const RequestChanges = closingDecision('changes_requested');

export const CancelRequest = defineCommand({
  type: 'quality.CancelApprovalRequest.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    body: z.object({ reason: z.string().trim().min(1).max(1000) }),
  }),
  async handle({ id, body }, ctx) {
    const r = await lockPending(ctx, id);
    if (r.status !== 'pending') {
      throw conflict('INVALID_STATE_TRANSITION', `The request is ${r.status}`, { from: r.status });
    }
    if (r.requested_by !== ctx.principal.id) authorize(ctx.principal, P.CONFIG_MANAGE, r.site_id);
    const env = commandEnv(ctx);
    await cancelPendingApprovals(env, [r.subject_id], body.reason);
    if ((r.payload as { target?: string }).target === 'ncr') {
      await dispositionNotApproved(env, String(r.payload.ncr_id), body.reason);
    }
    ctx.audit({
      resourceType: 'approval_request',
      resourceId: id,
      changes: changed({ status: 'cancelled' }),
    });
    return approvalDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const AssignRequest = defineCommand({
  type: 'quality.AssignApprovalRequest.v1',
  permission: P.APPROVAL_DECIDE,
  schema: z.object({ id: z.uuid(), body: ApprovalAssignBody }),
  siteId: () => null,
  async handle({ id, body }, ctx) {
    const r = await lockPending(ctx, id);
    authorize(ctx.principal, P.APPROVAL_DECIDE, r.site_id);
    if (r.status !== 'pending') {
      throw conflict('INVALID_STATE_TRANSITION', `The request is ${r.status}`, { from: r.status });
    }
    if (r.engine === 'workflow') {
      throw conflict('APPROVAL_IN_WORKFLOW', 'The request is decided in Workflow & Approval');
    }
    await guardedUpdate(
      ctx.tx,
      'approval_request',
      id,
      r.version,
      sql`assigned_to_user_id = ${body.assigned_to_user_id}, version = version + 1`,
    );
    ctx.audit({ resourceType: 'approval_request', resourceId: id, changes: changed(body) });
    return approvalDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

// -- views ---------------------------------------------------------------------------------------
export const approvalView = (r: ApprovalRow): ApprovalRequest => ({
  id: r.id,
  site_id: r.site_id,
  request_number: r.request_number,
  subject_type: r.subject_type,
  subject_id: r.subject_id,
  lot_id: r.lot_id,
  summary: r.summary,
  payload: r.payload ?? {},
  required_levels: r.required_levels,
  current_level: r.current_level,
  status: r.status,
  assigned_to_user_id: r.assigned_to_user_id,
  requested_by: r.requested_by,
  requested_at: iso(r.requested_at),
  completed_at: isoOrNull(r.completed_at),
  inspection_id: r.inspection_id,
  engine: r.engine,
  version: r.version,
});

export async function approvalDetail(
  db: Queryable,
  id: string,
  principal: Principal,
  now: Date,
): Promise<ApprovalDetail> {
  const r = await approvalRow(db, id);
  if (!r) throw notFound('APPROVAL_NOT_FOUND', 'Approval request not found');
  const decisions = await rows<DecisionRow>(
    db,
    sql`SELECT * FROM quality.approval_decision WHERE request_id = ${id} ORDER BY decided_at, level`,
  );
  const e = await eligibility(db, r, principal, now, await loadPolicy(db));
  return {
    ...approvalView(r),
    decisions: decisions.map((d) => ({
      id: d.id,
      level: d.level,
      decision: d.decision,
      decided_by: d.decided_by,
      on_behalf_of: d.on_behalf_of,
      comments: d.comments,
      decided_at: iso(d.decided_at),
    })),
    can_decide: e.ok,
    blocked_reason: e.reason,
  };
}

export async function listApprovals(
  db: Queryable,
  q: z.output<typeof ApprovalListQuery>,
  options: { mine?: string } = {},
) {
  const after = decodeCursor(q.cursor);
  const list = await rows<ApprovalRow>(
    db,
    sql`SELECT * FROM quality.approval_request WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.status ? sql`status = ${q.status}` : null,
      q.subject_type ? sql`subject_type = ${q.subject_type}` : null,
      q.lot_id ? sql`lot_id = ${q.lot_id}` : null,
      options.mine
        ? sql`(assigned_to_user_id IS NULL OR assigned_to_user_id = ${options.mine})`
        : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: page.map(approvalView),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

/** Pending requests the principal can decide now. */
export async function pendingForMe(db: Queryable, principal: Principal, now: Date) {
  const policy = await loadPolicy(db);
  const list = await rows<ApprovalRow>(
    db,
    sql`SELECT * FROM quality.approval_request WHERE status = 'pending' ORDER BY requested_at LIMIT 200`,
  );
  const out: ApprovalRequest[] = [];
  for (const r of list) {
    if ((await eligibility(db, r, principal, now, policy)).ok) out.push(approvalView(r));
  }
  return out;
}

export const APPROVAL_COMMANDS = [
  ApproveRequest,
  RejectRequest,
  RequestChanges,
  CancelRequest,
  AssignRequest,
];
