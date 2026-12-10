/**
 * Approval requests (plan §4.1): create (draft or submitted at once), edit while draft or
 * returned, submit / resubmit, withdraw (requester), cancel (manager), comment, record the
 * execution the originating module reports, retry a failed workflow.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WF_REQUEST_ACTIONS,
  WfCommentBody,
  WfCreateRequestBody,
  WfExecutionBody,
  WfRequestActionBody,
  WfUpdateRequestBody,
  type WfCategory,
  type WfPriority,
  type WfSourceModule,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext } from '@mom/service-kit';
import { guard, REQUEST_FROM } from '../domain/record';
import { one } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  denied,
  invalid,
  logActivity,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireSite,
  withConflicts,
} from './common';
import { ensureDefaults } from './defaults';
import {
  loadRequest,
  requestRecord,
  retryInstance,
  startWorkflow,
  stopWorkflow,
  versionSettings,
} from './engine';
import { commandEnv, type Env } from './events';
import { notify } from './notifications';
import type { RequestRow } from './types';
import { requestDetail } from './views';

export interface NewRequest {
  site_id: string;
  title: string;
  description?: string | null;
  category: WfCategory;
  request_type: string;
  priority: WfPriority;
  source_module: WfSourceModule;
  source_type?: string | null;
  source_id?: string | null;
  source_reference?: string | null;
  source_request_key?: string | null;
  department_id?: string | null;
  amount?: string | null;
  currency?: string | null;
  emergency?: boolean;
  context?: Record<string, unknown>;
  attachments?: unknown[];
  due_at?: Date | null;
  execution_required?: boolean;
}

/** Insert a draft request (number, created event, timeline). */
export async function createRequestRow(
  env: Env,
  input: NewRequest,
  who: { requesterId: string; requesterKind: string; onBehalfOf?: string | null },
): Promise<RequestRow> {
  if (input.amount != null && !input.currency) {
    throw invalid('CURRENCY_REQUIRED', 'An amount needs a currency', 'currency');
  }
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'request', 'AR-');
  const r = await one<RequestRow>(
    env.tx,
    sql`INSERT INTO workflow.approval_request (id, tenant_id, site_id, request_number, title, description, category,
          request_type, priority, source_module, source_type, source_id, source_reference, source_request_key,
          requester_id, requester_kind, on_behalf_of, department_id, amount, currency, context, attachments, emergency,
          status, due_at, execution_required, execution_status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${input.title}, ${input.description ?? null},
          ${input.category}, ${input.request_type}, ${input.priority}, ${input.source_module}, ${input.source_type ?? null},
          ${input.source_id ?? null}, ${input.source_reference ?? null}, ${input.source_request_key ?? null},
          ${who.requesterId}, ${who.requesterKind}, ${who.onBehalfOf ?? null}, ${input.department_id ?? null},
          ${input.amount ?? null}, ${input.currency?.toUpperCase() ?? null}, ${JSON.stringify(input.context ?? {})}::jsonb,
          ${JSON.stringify(input.attachments ?? [])}::jsonb, ${input.emergency ?? false}, 'draft', ${input.due_at ?? null},
          ${input.execution_required ?? false}, 'not_required', 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
        RETURNING *`,
  );
  env.sink(
    requestRecord(r!, true)
      .event(
        'created',
        env.now,
        {
          request_id: id,
          request_number: number,
          site_id: input.site_id,
          category: input.category,
          request_type: input.request_type,
          source_module: input.source_module,
          source_type: input.source_type ?? null,
          source_id: input.source_id ?? null,
          source_request_key: input.source_request_key ?? null,
          requester_id: who.requesterId,
          amount: input.amount ?? null,
          currency: input.currency ?? null,
          priority: input.priority,
        },
        input.site_id,
      )
      .transition('create', null, 'draft', env.now),
  );
  await logActivity(env, {
    site_id: input.site_id,
    subject_kind: 'request',
    subject_id: id,
    request_id: id,
    activity_type: 'request.created',
    summary: `${number} created: ${input.title}`,
    details: {
      source_module: input.source_module,
      source_reference: input.source_reference ?? null,
    },
  });
  return r!;
}

/** Load and lock a request; RLS hides other plants (not found). */
async function lockRequest(ctx: CommandContext, id: string): Promise<RequestRow> {
  const r = await loadRequest(ctx.tx, id, true);
  if (!r) throw notFound('REQUEST_NOT_FOUND', 'Approval request not found');
  return r;
}

const isRequester = (ctx: CommandContext, r: RequestRow) => r.requester_id === ctx.principal.id;

export const CreateRequest = defineCommand({
  type: 'workflow.CreateRequest.v1',
  successStatus: 201,
  permission: null,
  schema: WfCreateRequestBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.REQUEST_CREATE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    if (b.source_module !== 'manual' && !b.source_id) {
      throw invalid('SOURCE_REQUIRED', 'A module request needs the source record id', 'source_id');
    }
    const env = commandEnv(ctx);
    let r = await withConflicts(() =>
      createRequestRow(
        env,
        { ...b, due_at: b.due_at ? new Date(b.due_at) : null },
        { requesterId: ctx.principal.id, requesterKind: ctx.principal.kind },
      ),
    );
    if (b.submit) r = await startWorkflow(env, r, b.definition_code);
    else if (b.definition_code) {
      // validate the named workflow now so a draft does not fail only at submission
      const d = await one(
        ctx.tx,
        sql`SELECT 1 FROM workflow.workflow_definition WHERE code = ${b.definition_code}`,
      );
      if (!d)
        throw invalid(
          'DEFINITION_NOT_FOUND',
          `Workflow ${b.definition_code} does not exist`,
          'definition_code',
        );
      await ctx.tx.execute(sql`
        UPDATE workflow.approval_request SET context = context || ${JSON.stringify({ _definition_code: b.definition_code })}::jsonb
        WHERE id = ${r.id}`);
    }
    ctx.audit({ resourceType: 'workflow_approval_request', resourceId: r.id });
    return requestDetail(ctx.tx, r.id, ctx.principal, ctx.now);
  },
});

export const UpdateRequest = defineCommand({
  type: 'workflow.UpdateRequest.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfUpdateRequestBody.shape),
  async handle({ id, ...b }, ctx) {
    const r = await lockRequest(ctx, id);
    if (!isRequester(ctx, r)) authorize(ctx.principal, P.REQUEST_MANAGE, r.site_id);
    else authorize(ctx.principal, P.REQUEST_CREATE, r.site_id);
    checkVersion(ctx, r.version, 'The request');
    guard('approval_request', 'edit', r.status, REQUEST_FROM.edit);
    const amount = b.amount === undefined ? r.amount : b.amount;
    const currency = b.currency === undefined ? r.currency : b.currency;
    if (amount != null && !currency)
      throw invalid('CURRENCY_REQUIRED', 'An amount needs a currency', 'currency');
    await ctx.tx.execute(sql`
      UPDATE workflow.approval_request SET
        title = ${b.title ?? r.title},
        description = ${b.description === undefined ? r.description : b.description},
        priority = ${b.priority ?? r.priority},
        amount = ${amount}, currency = ${currency?.toUpperCase() ?? null},
        context = ${JSON.stringify(b.context ?? r.context)}::jsonb,
        attachments = ${JSON.stringify(b.attachments ?? r.attachments)}::jsonb,
        due_at = ${b.due_at === undefined ? r.due_at : b.due_at ? new Date(b.due_at) : null},
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(requestRecord(r));
    await logActivity(commandEnv(ctx), {
      site_id: r.site_id,
      subject_kind: 'request',
      subject_id: id,
      request_id: id,
      activity_type: 'request.updated',
      summary: `${r.request_number} edited`,
      details: { fields: Object.keys(b) },
    });
    ctx.audit({ resourceType: 'workflow_approval_request', resourceId: id });
    return requestDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const RequestActionCommand = defineCommand({
  type: 'workflow.RequestAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(WF_REQUEST_ACTIONS) })
    .extend(WfRequestActionBody.shape),
  async handle({ id, action, reason }, ctx) {
    const r = await lockRequest(ctx, id);
    checkVersion(ctx, r.version, 'The request');
    guard('approval_request', action, r.status, REQUEST_FROM[action]);
    const env = commandEnv(ctx);
    if (action === 'submit') {
      if (!isRequester(ctx, r)) authorize(ctx.principal, P.REQUEST_MANAGE, r.site_id);
      else authorize(ctx.principal, P.REQUEST_CREATE, r.site_id);
      const code = (r.context?._definition_code as string | undefined) ?? null;
      await withConflicts(() => startWorkflow(env, r, code));
    } else if (action === 'withdraw') {
      if (!isRequester(ctx, r)) {
        throw denied(
          'NOT_REQUESTER',
          'Only the requester can withdraw a request; managers cancel it',
        );
      }
      if (r.version_id && !(await versionSettings(ctx.tx, r.version_id)).allow_withdraw) {
        throw conflict(
          'WITHDRAW_NOT_ALLOWED',
          'This workflow does not allow withdrawing a submitted request',
        );
      }
      await stopWorkflow(env, r, 'withdrawn', reason?.trim() || null);
    } else {
      authorize(ctx.principal, P.REQUEST_MANAGE, r.site_id);
      await stopWorkflow(env, r, 'cancelled', reasonRequired(reason));
    }
    ctx.audit({
      resourceType: 'workflow_approval_request',
      resourceId: id,
      changes: { action: { from: r.status, to: action } },
    });
    return requestDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const AddRequestComment = defineCommand({
  type: 'workflow.AddRequestComment.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfCommentBody.shape),
  async handle({ id, body }, ctx) {
    const r = await lockRequest(ctx, id);
    const participant =
      isRequester(ctx, r) ||
      Boolean(
        await one(
          ctx.tx,
          sql`SELECT 1 FROM workflow.approval_task WHERE request_id = ${id}
              AND (assignee_user_id = ${ctx.principal.id} OR ${ctx.principal.id} = ANY(candidate_user_ids)) LIMIT 1`,
        ),
      );
    if (!participant) authorize(ctx.principal, P.REQUEST_READ, r.site_id);
    // the requester answering an open information request
    const open = isRequester(ctx, r)
      ? await one<{ task_id: string | null; author_id: string }>(
          ctx.tx,
          sql`SELECT task_id, author_id FROM workflow.approval_comment WHERE request_id = ${id}
              AND kind = 'information_request' AND created_at > COALESCE((SELECT max(created_at) FROM workflow.approval_comment
                WHERE request_id = ${id} AND kind = 'information_response'), '-infinity')
              ORDER BY created_at DESC LIMIT 1`,
        )
      : null;
    const kind = open ? 'information_response' : 'comment';
    await ctx.tx.execute(sql`
      INSERT INTO workflow.approval_comment (id, tenant_id, site_id, request_id, task_id, kind, author_id, author_kind,
        body, created_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${r.site_id}, ${id}, ${open?.task_id ?? null}, ${kind}, ${ctx.principal.id},
        ${ctx.principal.kind}, ${body}, ${ctx.now})`);
    const env = commandEnv(ctx);
    await logActivity(env, {
      site_id: r.site_id,
      subject_kind: 'request',
      subject_id: id,
      request_id: id,
      activity_type: `request.${kind}`,
      summary: `${kind === 'comment' ? 'Comment' : 'Information provided'} on ${r.request_number}`,
    });
    if (open) {
      await notify(env, {
        recipients: [open.author_id],
        type: 'workflow.request.information_provided',
        title: `${r.request_number}: the requester answered`,
        body,
        subject_kind: 'request',
        subject_id: id,
        site_id: r.site_id,
      });
    }
    ctx.track(requestRecord(r));
    ctx.audit({ resourceType: 'workflow_approval_request', resourceId: id });
    return requestDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

/** Record whether the originating module carried out an approved request (approval ≠ execution). */
export async function recordExecution(
  env: Env,
  r: RequestRow,
  status: 'executed' | 'failed',
  reference: string | null,
  details: string | null,
): Promise<RequestRow> {
  if (r.status !== 'approved') {
    throw conflict('REQUEST_NOT_APPROVED', 'Only an approved request can record its execution');
  }
  if (r.execution_status === 'executed') return r;
  const updated = await one<RequestRow>(
    env.tx,
    sql`UPDATE workflow.approval_request SET execution_status = ${status}, execution_reference = ${reference},
          execution_details = ${details}, executed_at = ${status === 'executed' ? env.now : null},
          version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
        WHERE id = ${r.id} RETURNING *`,
  );
  env.sink(
    requestRecord(updated!).event(
      'execution_recorded',
      env.now,
      {
        request_id: r.id,
        request_number: r.request_number,
        source_module: r.source_module,
        source_id: r.source_id,
        source_request_key: r.source_request_key,
        execution_status: status,
        reference,
        details,
      },
      r.site_id,
    ),
  );
  await logActivity(env, {
    site_id: r.site_id,
    subject_kind: 'request',
    subject_id: r.id,
    request_id: r.id,
    activity_type: `request.execution_${status}`,
    summary: `${r.request_number} execution ${status}${reference ? ` (${reference})` : ''}`,
  });
  return updated!;
}

export const RecordExecution = defineCommand({
  type: 'workflow.RecordExecution.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfExecutionBody.shape),
  async handle({ id, status, reference, details }, ctx) {
    const r = await lockRequest(ctx, id);
    authorize(ctx.principal, P.REQUEST_MANAGE, r.site_id);
    await recordExecution(commandEnv(ctx), r, status, reference ?? null, details ?? null);
    ctx.audit({ resourceType: 'workflow_approval_request', resourceId: id });
    return requestDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const RetryWorkflow = defineCommand({
  type: 'workflow.RetryWorkflow.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await lockRequest(ctx, id);
    authorize(ctx.principal, P.REQUEST_MANAGE, r.site_id);
    await retryInstance(commandEnv(ctx), r);
    ctx.audit({ resourceType: 'workflow_approval_request', resourceId: id });
    return requestDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});
