/**
 * Production change requests (plan §4.4): a proposed change to a production order is assessed,
 * approved through the engine and then executed by Production — approval never changes the
 * order. Automatic categories (quantity, schedule, priority, dates, cancellation) are sent to
 * Production as `execution_requested`; Production applies them with its own rules and reports
 * `change_executed` / `change_execution_failed`. Other categories are carried out by people and
 * recorded manually. Unanswered execution requests are retried, then failed, by a timer.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ProductionChangeResultData,
  WF_AUTOMATIC_CHANGES,
  WF_CHANGE_ACTIONS,
  WfChangeActionBody,
  WfCreateChangeBody,
  WfUpdateChangeBody,
  type ChangeExecutionRequestedData,
  type CloudEvent,
  type WfChangeCategory,
  type WfChangeRequest,
  type WfChangeValues,
  type WfImpactAssessment,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { CHANGE_FROM, changeActions, guard, WorkflowRecord } from '../domain/record';
import { csv, iso, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  cursorWhere,
  denied,
  inList,
  invalid,
  logActivity,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  reasonRequired,
  userRefs,
  withConflicts,
} from './common';
import { ensureDefaults } from './defaults';
import { loadRequest, startWorkflow, stopWorkflow } from './engine';
import { commandEnv, type Env } from './events';
import { raiseException } from './exception-core';
import { schedule } from './jobs';
import { notify } from './notifications';
import { createRequestRow, recordExecution } from './requests';
import type { ChangeRow, RequestRow } from './types';

/** How long Production has to answer an execution request before it is sent again. */
export const EXECUTION_TIMEOUT_MINUTES = 30;
export const MAX_EXECUTION_ATTEMPTS = 3;
const CLOSED_ORDER = ['completed', 'closed', 'cancelled'];

interface OrderRef {
  id: string;
  site_id: string;
  order_number: string;
  status: string;
  planned_quantity: string;
  planned_start_at: unknown;
  planned_end_at: unknown;
}

const changeRecord = (c: { id: string; tenant_id: string; version?: number }, created = false) =>
  WorkflowRecord.of('ProductionChangeRequest', 'production_change', c, { created });

const changeData = (c: ChangeRow) => ({
  change_request_id: c.id,
  change_number: c.change_number,
  site_id: c.site_id,
  production_order_id: c.production_order_id,
  order_number: c.order_number,
  change_category: c.change_category,
  status: c.status,
  approval_request_id: c.approval_request_id,
  execution_mode: c.execution_mode,
  risk: c.risk,
});

async function orderRef(db: Queryable, id: string): Promise<OrderRef | null> {
  return one<OrderRef>(
    db,
    sql`SELECT id, site_id, order_number, status, planned_quantity::text, planned_start_at, planned_end_at
        FROM workflow.production_order_ref WHERE id = ${id}`,
  );
}

/** '100.000000' → '100', '12.500' → '12.5' (numeric columns come back at full scale). */
const trimDecimal = (v: string | null) =>
  v === null ? null : v.includes('.') ? v.replace(/0+$/, '').replace(/\.$/, '') : v;

const currentValues = (o: OrderRef | null) =>
  o
    ? {
        status: o.status,
        planned_quantity: trimDecimal(o.planned_quantity),
        planned_start_at: isoOrNull(o.planned_start_at),
        planned_end_at: isoOrNull(o.planned_end_at),
      }
    : {};

/** Proposed values must fit the category (automatic categories are executed as given). */
function checkProposal(category: WfChangeCategory, v: WfChangeValues) {
  switch (category) {
    case 'quantity':
      if (!v.planned_quantity || Number(v.planned_quantity) <= 0) {
        throw invalid(
          'QUANTITY_REQUIRED',
          'Propose the new planned quantity (> 0)',
          'proposed_values.planned_quantity',
        );
      }
      break;
    case 'schedule':
    case 'dates':
      if (!v.planned_start_at && !v.planned_end_at) {
        throw invalid(
          'DATES_REQUIRED',
          'Propose a new planned start or end',
          'proposed_values.planned_start_at',
        );
      }
      if (
        v.planned_start_at &&
        v.planned_end_at &&
        new Date(v.planned_end_at) <= new Date(v.planned_start_at)
      ) {
        throw invalid(
          'DATES_INVALID',
          'The planned end must be after the start',
          'proposed_values.planned_end_at',
        );
      }
      break;
    case 'priority':
      if (v.priority === undefined)
        throw invalid('PRIORITY_REQUIRED', 'Propose the new priority', 'proposed_values.priority');
      break;
    case 'cancellation':
      break;
    case 'bom':
      if (!v.bom_id) {
        throw invalid('BOM_REQUIRED', 'Choose the BOM revision to use', 'proposed_values.bom_id');
      }
      break;
    case 'routing':
      if (!v.routing_id) {
        throw invalid(
          'ROUTING_REQUIRED',
          'Choose the routing revision to use',
          'proposed_values.routing_id',
        );
      }
      break;
    case 'machine': {
      const list = v.assignments ?? [];
      if (list.length === 0) {
        throw invalid(
          'ASSIGNMENTS_REQUIRED',
          'Propose at least one work order and its new workstation',
          'proposed_values.assignments',
        );
      }
      if (new Set(list.map((a) => a.work_order_id)).size !== list.length) {
        throw invalid(
          'ASSIGNMENT_DUPLICATE',
          'Each work order can be moved once per change',
          'proposed_values.assignments',
        );
      }
      break;
    }
    default:
      if (!v.description?.trim() && !v.details) {
        throw invalid(
          'CHANGE_DESCRIPTION_REQUIRED',
          'Describe the proposed change',
          'proposed_values.description',
        );
      }
  }
}

/** Impact assessment from the order's projected state (plan §4.4). Blocking checks stop submission. */
export function assess(
  category: WfChangeCategory,
  proposed: WfChangeValues,
  order: OrderRef | null,
  now: Date,
): WfImpactAssessment {
  const checks: WfImpactAssessment['checks'] = [];
  if (!order) {
    checks.push({
      code: 'ORDER_UNKNOWN',
      severity: 'warning',
      message: 'The production order is not known here yet; Production validates on execution',
    });
  } else {
    if (CLOSED_ORDER.includes(order.status)) {
      checks.push({
        code: 'ORDER_CLOSED',
        severity: 'blocking',
        message: `The order is ${order.status}; it cannot change`,
      });
    }
    if (['released', 'in_progress'].includes(order.status) && category === 'quantity') {
      checks.push({
        code: 'ORDER_RELEASED',
        severity: 'warning',
        message: 'The order is released; Production may refuse a quantity change',
      });
    }
    if ((category === 'bom' || category === 'routing') && order.status !== 'draft') {
      checks.push({
        code: 'ORDER_NOT_DRAFT',
        severity: 'warning',
        message: `The order is ${order.status}; Production changes the ${category === 'bom' ? 'BOM' : 'routing'} of draft orders only (reopen it first)`,
      });
    }
    if (order.status === 'in_progress' && category === 'cancellation') {
      checks.push({
        code: 'ORDER_IN_PROGRESS',
        severity: 'warning',
        message: 'Work has started; cancelling leaves recorded production',
      });
    }
    if (
      category === 'quantity' &&
      proposed.planned_quantity &&
      Number(proposed.planned_quantity) === Number(order.planned_quantity)
    ) {
      checks.push({
        code: 'NO_CHANGE',
        severity: 'warning',
        message: 'The proposed quantity equals the current one',
      });
    }
    if (category === 'quantity' && proposed.planned_quantity) {
      const delta =
        (Number(proposed.planned_quantity) - Number(order.planned_quantity)) /
        Math.max(1, Number(order.planned_quantity));
      if (Math.abs(delta) >= 0.25) {
        checks.push({
          code: 'LARGE_CHANGE',
          severity: 'warning',
          message: `Quantity changes by ${Math.round(delta * 100)}%`,
        });
      }
    }
  }
  if (proposed.planned_start_at && new Date(proposed.planned_start_at) < now) {
    checks.push({
      code: 'START_IN_PAST',
      severity: 'warning',
      message: 'The proposed start is in the past',
    });
  }
  return {
    order_status: order?.status ?? null,
    checks,
    execution_mode: WF_AUTOMATIC_CHANGES.includes(category) ? 'automatic' : 'manual',
    assessed_at: now.toISOString(),
  };
}

// -- views ---------------------------------------------------------------------------------------
async function changeViews(db: Queryable, list: ChangeRow[]): Promise<WfChangeRequest[]> {
  const refs = await userRefs(
    db,
    list.map((c) => c.requested_by),
  );
  const reqIds = list.map((c) => c.approval_request_id).filter((x): x is string => Boolean(x));
  const reqs = reqIds.length
    ? await rows<{ id: string; request_number: string }>(
        db,
        sql`SELECT id, request_number FROM workflow.approval_request WHERE id IN (${sql.join(
          reqIds.map((i) => sql`${i}`),
          sql`, `,
        )})`,
      )
    : [];
  const orders = list.length
    ? await rows<{ id: string; status: string }>(
        db,
        sql`SELECT id, status FROM workflow.production_order_ref WHERE id IN (${sql.join(
          list.map((c) => sql`${c.production_order_id}`),
          sql`, `,
        )})`,
      )
    : [];
  return list.map((c) => ({
    id: c.id,
    change_number: c.change_number,
    site_id: c.site_id,
    production_order: {
      id: c.production_order_id,
      order_number: c.order_number ?? c.production_order_id,
      status: orders.find((o) => o.id === c.production_order_id)?.status ?? null,
    },
    change_category: c.change_category,
    title: c.title,
    description: c.description,
    reason: c.reason,
    current_values: c.current_values,
    proposed_values: c.proposed_values,
    business_impact: c.business_impact,
    impact: c.impact as WfChangeRequest['impact'],
    assessment: c.assessment as WfImpactAssessment | null,
    risk: c.risk,
    attachments: c.attachments ?? [],
    status: c.status,
    approval_request_id: c.approval_request_id,
    approval_request_number:
      reqs.find((r) => r.id === c.approval_request_id)?.request_number ?? null,
    execution_mode: c.execution_mode,
    execution_status: c.execution_status,
    execution_requested_at: isoOrNull(c.execution_requested_at),
    executed_at: isoOrNull(c.executed_at),
    execution_result: c.execution_result,
    requested_by: refs(c.requested_by)!,
    allowed_actions: changeActions(c.status),
    version: c.version,
    created_at: iso(c.created_at),
    updated_at: iso(c.updated_at),
  }));
}

export async function listChanges(
  db: Queryable,
  q: {
    status?: string;
    site_id?: string;
    production_order_id?: string;
    category?: string;
    cursor?: string;
    limit: number;
  },
) {
  const statuses = csv(q.status);
  const list = await rows<ChangeRow>(
    db,
    sql`SELECT * FROM workflow.production_change_request c WHERE ${where([
      statuses.length ? inList(sql`c.status`, statuses) : null,
      q.site_id ? sql`c.site_id = ${q.site_id}` : null,
      q.production_order_id ? sql`c.production_order_id = ${q.production_order_id}` : null,
      q.category ? inList(sql`c.change_category`, csv(q.category)) : null,
      cursorWhere(q.cursor, 'created_at', 'c.'),
    ])} ORDER BY c.created_at DESC, c.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (c) => c.created_at);
  return { items: await changeViews(db, p.items), next_cursor: p.next_cursor };
}

export async function changeDetail(db: Queryable, id: string): Promise<WfChangeRequest> {
  const c = await one<ChangeRow>(
    db,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${id}`,
  );
  if (!c) throw notFound('CHANGE_NOT_FOUND', 'Change request not found');
  return (await changeViews(db, [c]))[0]!;
}

// -- execution -----------------------------------------------------------------------------------
/** Ask Production to apply an approved automatic change (attempt n). */
async function requestExecution(
  env: Env,
  c: ChangeRow,
  reason: string | null = null,
): Promise<ChangeRow> {
  const attempt = c.execution_attempt + 1;
  const updated = (await one<ChangeRow>(
    env.tx,
    sql`UPDATE workflow.production_change_request SET status = 'executing', execution_status = 'requested',
          execution_attempt = ${attempt}, execution_requested_at = ${env.now}, version = version + 1, updated_at = ${env.now},
          updated_by = ${env.userId}
        WHERE id = ${c.id} RETURNING *`,
  ))!;
  const data: ChangeExecutionRequestedData = {
    change_request_id: c.id,
    change_number: c.change_number,
    approval_request_id: c.approval_request_id,
    site_id: c.site_id,
    production_order_id: c.production_order_id,
    order_number: c.order_number,
    change_category: c.change_category,
    proposed_values: c.proposed_values as ChangeExecutionRequestedData['proposed_values'],
    reason: c.reason,
    requested_by: c.requested_by,
    attempt,
  };
  const rec = changeRecord(updated).event('execution_requested', env.now, data, c.site_id);
  if (c.status !== 'executing') rec.transition('execute', c.status, 'executing', env.now, reason);
  env.sink(rec);
  await schedule(
    env,
    'change_reconcile',
    c.id,
    new Date(env.now.getTime() + EXECUTION_TIMEOUT_MINUTES * 60_000),
    { attempt },
    `change_reconcile:${c.id}:${attempt}`,
  );
  await logActivity(env, {
    site_id: c.site_id,
    subject_kind: 'change_request',
    subject_id: c.id,
    request_id: c.approval_request_id,
    activity_type: 'change.execution_requested',
    summary: `${c.change_number}: execution requested from Production (attempt ${attempt})`,
  });
  return updated;
}

async function markExecuted(
  env: Env,
  c: ChangeRow,
  ok: boolean,
  result: Record<string, unknown>,
  reference: string | null,
) {
  const to = ok ? 'executed' : 'execution_failed';
  const updated = (await one<ChangeRow>(
    env.tx,
    sql`UPDATE workflow.production_change_request SET status = ${to}, execution_status = ${ok ? 'executed' : 'failed'},
          executed_at = ${ok ? env.now : null}, execution_result = ${JSON.stringify(result)}::jsonb, version = version + 1,
          updated_at = ${env.now}, updated_by = ${env.userId}
        WHERE id = ${c.id} RETURNING *`,
  ))!;
  env.sink(
    changeRecord(updated)
      .event(
        ok ? 'executed' : 'execution_failed',
        env.now,
        { ...changeData(updated), result },
        c.site_id,
      )
      .transition(
        ok ? 'executed' : 'execution_failed',
        c.status,
        to,
        env.now,
        ok ? null : String(result.error_message ?? 'failed'),
      ),
  );
  await env.tx.execute(sql`
    UPDATE workflow.workflow_job SET status = 'cancelled', completed_at = ${env.now}
    WHERE target_id = ${c.id} AND job_type = 'change_reconcile' AND status = 'pending'`);
  if (c.approval_request_id) {
    const r = await loadRequest(env.tx, c.approval_request_id, true);
    if (r && r.status === 'approved') {
      await recordExecution(
        env,
        r,
        ok ? 'executed' : 'failed',
        reference ?? c.change_number,
        ok ? null : String(result.error_message ?? ''),
      );
    }
  }
  await logActivity(env, {
    site_id: c.site_id,
    subject_kind: 'change_request',
    subject_id: c.id,
    request_id: c.approval_request_id,
    activity_type: `change.${to}`,
    summary: `${c.change_number} ${ok ? 'executed' : `execution failed: ${String(result.error_message ?? result.error_code ?? '')}`}`,
    details: result,
  });
  await notify(env, {
    recipients: [c.requested_by],
    type: `workflow.change.${to}`,
    title: `Change ${c.change_number} ${ok ? 'executed' : 'failed to execute'}`,
    body: ok ? null : String(result.error_message ?? ''),
    subject_kind: 'change_request',
    subject_id: c.id,
    site_id: c.site_id,
  });
}

/** Production reported the result of an execution request (stale attempts are ignored). */
export async function onProductionResult(env: Env, event: CloudEvent): Promise<void> {
  const d = ProductionChangeResultData.parse(event.data);
  const c = await one<ChangeRow>(
    env.tx,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${d.change_request_id} FOR UPDATE`,
  );
  if (!c || c.status !== 'executing' || c.execution_attempt !== d.attempt) return;
  const ok = event.type.endsWith('.change_executed.v1');
  await markExecuted(
    env,
    c,
    ok,
    {
      attempt: d.attempt,
      applied: d.applied,
      error_code: d.error_code,
      error_message: d.error_message,
      source_event_id: event.id,
    },
    d.order_number,
  );
}

/** No answer from Production in time: ask again, then give up and raise an exception. */
export async function reconcileChange(env: Env, id: string, attempt: number): Promise<string> {
  const c = await one<ChangeRow>(
    env.tx,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${id} FOR UPDATE`,
  );
  if (!c || c.status !== 'executing' || c.execution_attempt !== attempt) return 'settled';
  if (attempt < MAX_EXECUTION_ATTEMPTS) {
    await requestExecution(env, c, 'No answer from Production; requested again');
    return 'retried';
  }
  await markExecuted(
    env,
    c,
    false,
    { attempt, error_code: 'NO_RESPONSE', error_message: 'Production did not confirm the change' },
    null,
  );
  await raiseException(env, {
    site_id: c.site_id,
    type_code: 'WORKFLOW_FAILURE',
    title: `Change ${c.change_number} was not executed`,
    description: `Production did not confirm the approved change after ${attempt} attempts.`,
    source_module: 'workflow',
    source_type: 'production_change_request',
    source_id: c.id,
    source_reference: c.change_number,
    dedupe_key: `change-execution:${c.id}:${attempt}`,
    status: 'detected',
    link: {
      link_type: 'change_request',
      target_id: c.id,
      target_reference: c.change_number,
      target_module: 'workflow',
    },
  });
  return 'failed';
}

/** The approval of a change request finished (engine hook). */
export async function onChangeApprovalOutcome(
  env: Env,
  r: RequestRow,
  outcome: string,
  reason: string | null,
) {
  const c = await one<ChangeRow>(
    env.tx,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${r.source_id} FOR UPDATE`,
  );
  if (!c || c.status !== 'under_review') return;
  const to =
    outcome === 'approved'
      ? 'approved'
      : outcome === 'returned'
        ? 'returned'
        : outcome === 'rejected' || outcome === 'expired'
          ? 'rejected'
          : 'cancelled';
  const updated = (await one<ChangeRow>(
    env.tx,
    sql`UPDATE workflow.production_change_request SET status = ${to}, version = version + 1, updated_at = ${env.now},
          closed_at = ${to === 'cancelled' ? env.now : null}
        WHERE id = ${c.id} RETURNING *`,
  ))!;
  const rec = changeRecord(updated).transition(
    `approval_${outcome}`,
    c.status,
    to,
    env.now,
    reason,
  );
  if (to === 'approved' || to === 'rejected')
    rec.event(to, env.now, { ...changeData(updated), reason }, c.site_id);
  env.sink(rec);
  await logActivity(env, {
    site_id: c.site_id,
    subject_kind: 'change_request',
    subject_id: c.id,
    request_id: r.id,
    activity_type: `change.${to}`,
    summary: `${c.change_number} ${to}${reason ? `: ${reason}` : ''}`,
  });
  if (to === 'approved' && c.execution_mode === 'automatic') await requestExecution(env, updated);
}

// -- commands ------------------------------------------------------------------------------------
async function lockChange(ctx: CommandContext, id: string): Promise<ChangeRow> {
  const c = await one<ChangeRow>(
    ctx.tx,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${id} FOR UPDATE`,
  );
  if (!c) throw notFound('CHANGE_NOT_FOUND', 'Change request not found');
  return c;
}

export const CreateChange = defineCommand({
  type: 'workflow.CreateChange.v1',
  successStatus: 201,
  permission: null,
  schema: WfCreateChangeBody,
  async handle(b, ctx) {
    const order = await orderRef(ctx.tx, b.production_order_id);
    if (!order)
      throw invalid('ORDER_NOT_FOUND', 'Production order not found', 'production_order_id');
    authorize(ctx.principal, P.CHANGE_CREATE, order.site_id);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    checkProposal(b.change_category, b.proposed_values);
    const assessment = assess(b.change_category, b.proposed_values, order, ctx.now);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'change', 'PCR-');
    const c = (await withConflicts(() =>
      one<ChangeRow>(
        ctx.tx,
        sql`INSERT INTO workflow.production_change_request (id, tenant_id, site_id, change_number, production_order_id,
              order_number, change_category, title, description, reason, current_values, proposed_values, impact,
              business_impact, assessment, risk, attachments, definition_code, status, execution_mode, execution_status,
              requested_by, version, created_at, updated_at, created_by, updated_by)
            VALUES (${id}, ${ctx.tenantId}, ${order.site_id}, ${number}, ${order.id}, ${order.order_number},
              ${b.change_category}, ${b.title}, ${b.description ?? null}, ${b.reason},
              ${JSON.stringify(currentValues(order))}::jsonb, ${JSON.stringify(b.proposed_values)}::jsonb,
              ${JSON.stringify(b.impact)}::jsonb, ${b.business_impact ?? null}, ${JSON.stringify(assessment)}::jsonb, ${b.risk},
              ${JSON.stringify(b.attachments)}::jsonb, ${b.definition_code ?? null}, 'draft', ${assessment.execution_mode},
              'not_started', ${ctx.principal.id}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
            RETURNING *`,
      ),
    ))!;
    const env = commandEnv(ctx);
    ctx.track(changeRecord(c, true).transition('create', null, 'draft', ctx.now));
    await logActivity(env, {
      site_id: c.site_id,
      subject_kind: 'change_request',
      subject_id: id,
      activity_type: 'change.created',
      summary: `${number}: ${b.change_category.replace(/_/g, ' ')} change of ${order.order_number}`,
    });
    if (b.submit) await submitChange(ctx, c);
    ctx.audit({ resourceType: 'workflow_change_request', resourceId: id });
    return changeDetail(ctx.tx, id);
  },
});

export const UpdateChange = defineCommand({
  type: 'workflow.UpdateChange.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfUpdateChangeBody.shape),
  async handle({ id, ...b }, ctx) {
    const c = await lockChange(ctx, id);
    authorize(ctx.principal, P.CHANGE_CREATE, c.site_id);
    if (c.requested_by !== ctx.principal.id) authorize(ctx.principal, P.REQUEST_MANAGE, c.site_id);
    checkVersion(ctx, c.version, 'The change request');
    guard('production_change_request', 'edit', c.status, CHANGE_FROM.edit);
    const proposed = b.proposed_values ?? (c.proposed_values as WfChangeValues);
    checkProposal(c.change_category, proposed);
    const order = await orderRef(ctx.tx, c.production_order_id);
    const assessment = assess(c.change_category, proposed, order, ctx.now);
    await ctx.tx.execute(sql`
      UPDATE workflow.production_change_request SET title = ${b.title ?? c.title},
        description = ${b.description === undefined ? c.description : b.description}, reason = ${b.reason ?? c.reason},
        proposed_values = ${JSON.stringify(proposed)}::jsonb, current_values = ${JSON.stringify(currentValues(order))}::jsonb,
        business_impact = ${b.business_impact === undefined ? c.business_impact : b.business_impact},
        impact = ${JSON.stringify(b.impact ?? c.impact)}::jsonb, risk = ${b.risk ?? c.risk},
        attachments = ${JSON.stringify(b.attachments ?? c.attachments)}::jsonb, assessment = ${JSON.stringify(assessment)}::jsonb,
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(changeRecord(c));
    ctx.audit({ resourceType: 'workflow_change_request', resourceId: id });
    return changeDetail(ctx.tx, id);
  },
});

async function submitChange(ctx: CommandContext, c: ChangeRow) {
  const env = commandEnv(ctx);
  const order = await orderRef(ctx.tx, c.production_order_id);
  const assessment = assess(c.change_category, c.proposed_values as WfChangeValues, order, ctx.now);
  const blocking = assessment.checks.filter((x) => x.severity === 'blocking');
  if (blocking.length > 0) {
    throw conflict('CHANGE_BLOCKED', blocking.map((x) => x.message).join('; '), {
      checks: blocking,
    });
  }
  await ctx.tx.execute(sql`
    UPDATE workflow.production_change_request SET status = 'under_review', assessment = ${JSON.stringify(assessment)}::jsonb,
      current_values = ${JSON.stringify(currentValues(order))}::jsonb, version = version + 1, updated_at = ${ctx.now}
    WHERE id = ${c.id}`);
  const changed = (await one<ChangeRow>(
    ctx.tx,
    sql`SELECT * FROM workflow.production_change_request WHERE id = ${c.id}`,
  ))!;
  ctx.track(
    changeRecord(changed)
      .event('submitted', ctx.now, changeData(changed), c.site_id)
      .transition('submit', c.status, 'under_review', ctx.now),
  );
  let r: RequestRow | null = c.approval_request_id
    ? await loadRequest(ctx.tx, c.approval_request_id, true)
    : null;
  if (r && r.status === 'returned') {
    await ctx.tx.execute(sql`
      UPDATE workflow.approval_request SET context = context || ${JSON.stringify({ proposed_values: c.proposed_values, risk: c.risk })}::jsonb
      WHERE id = ${r.id}`);
    r = (await loadRequest(ctx.tx, r.id, true))!;
    await startWorkflow(env, r);
    return;
  }
  const impact = c.impact as { cost_amount?: string | null };
  r = await createRequestRow(
    env,
    {
      site_id: c.site_id,
      title: `${c.change_number}: ${c.title}`.slice(0, 200),
      description: c.description ?? c.reason,
      category: 'production_change',
      request_type: c.change_category,
      priority: c.risk === 'critical' ? 'urgent' : c.risk === 'high' ? 'high' : 'normal',
      source_module: 'workflow',
      source_type: 'production_change_request',
      source_id: c.id,
      source_reference: c.change_number,
      source_request_key: `change:${c.id}`,
      context: {
        change_category: c.change_category,
        risk: c.risk,
        order_number: c.order_number,
        order_status: order?.status ?? null,
        current_values: c.current_values,
        proposed_values: c.proposed_values,
        cost_amount: impact.cost_amount ?? null,
        reason: c.reason,
      },
      execution_required: true,
    },
    { requesterId: c.requested_by, requesterKind: ctx.principal.kind },
  );
  await ctx.tx.execute(
    sql`UPDATE workflow.production_change_request SET approval_request_id = ${r.id} WHERE id = ${c.id}`,
  );
  await withConflicts(() => startWorkflow(env, r!, c.definition_code));
}

export const ChangeActionCommand = defineCommand({
  type: 'workflow.ChangeAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(WF_CHANGE_ACTIONS) })
    .extend(WfChangeActionBody.shape),
  async handle({ id, action, reason, result, reference }, ctx) {
    const c = await lockChange(ctx, id);
    checkVersion(ctx, c.version, 'The change request');
    guard('production_change_request', action, c.status, CHANGE_FROM[action]);
    const env = commandEnv(ctx);
    switch (action) {
      case 'submit':
        authorize(ctx.principal, P.CHANGE_CREATE, c.site_id);
        if (c.requested_by !== ctx.principal.id)
          authorize(ctx.principal, P.REQUEST_MANAGE, c.site_id);
        await submitChange(ctx, c);
        break;
      case 'cancel': {
        authorize(ctx.principal, P.CHANGE_CREATE, c.site_id);
        if (c.requested_by !== ctx.principal.id)
          authorize(ctx.principal, P.REQUEST_MANAGE, c.site_id);
        const why = reasonRequired(reason);
        await ctx.tx.execute(sql`
          UPDATE workflow.production_change_request SET status = 'cancelled', closed_at = ${ctx.now}, version = version + 1,
            updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
          WHERE id = ${id}`);
        ctx.track(changeRecord(c).transition('cancel', c.status, 'cancelled', ctx.now, why));
        if (c.approval_request_id) {
          const r = await loadRequest(ctx.tx, c.approval_request_id, true);
          if (
            r &&
            !['approved', 'rejected', 'cancelled', 'withdrawn', 'expired'].includes(r.status)
          ) {
            await stopWorkflow(
              env,
              r,
              r.requester_id === ctx.principal.id ? 'withdrawn' : 'cancelled',
              why,
            );
          }
        }
        break;
      }
      case 'execute': {
        if (ctx.principal.kind === 'agent')
          throw denied('AGENT_CANNOT_EXECUTE', 'AI agents cannot execute production changes');
        authorize(ctx.principal, P.CHANGE_EXECUTE, c.site_id);
        if (c.execution_mode === 'automatic') {
          if (c.status === 'executing' && c.execution_attempt >= MAX_EXECUTION_ATTEMPTS + 2) {
            throw conflict(
              'TOO_MANY_ATTEMPTS',
              'Execution was requested too many times; investigate in Production',
            );
          }
          await requestExecution(env, c, reason?.trim() || 'Execution requested manually');
        } else {
          if (!result)
            throw invalid(
              'RESULT_REQUIRED',
              'Record whether the change was executed or failed',
              'result',
            );
          if (result === 'failed') reasonRequired(reason);
          await markExecuted(
            env,
            c,
            result === 'executed',
            { manual: true, reference: reference ?? null, note: reason ?? null },
            reference ?? null,
          );
        }
        break;
      }
      case 'close':
        authorize(ctx.principal, P.CHANGE_EXECUTE, c.site_id);
        await ctx.tx.execute(sql`
          UPDATE workflow.production_change_request SET status = 'closed', closed_at = ${ctx.now}, version = version + 1,
            updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
          WHERE id = ${id}`);
        ctx.track(
          changeRecord(c)
            .event(
              'closed',
              ctx.now,
              { ...changeData(c), status: 'closed', reason: reason ?? null },
              c.site_id,
            )
            .transition('close', c.status, 'closed', ctx.now, reason ?? null),
        );
        break;
    }
    await logActivity(env, {
      site_id: c.site_id,
      subject_kind: 'change_request',
      subject_id: id,
      request_id: c.approval_request_id,
      activity_type: `change.action.${action}`,
      summary: `${c.change_number}: ${action}${reason ? ` — ${reason}` : ''}`,
    });
    ctx.audit({
      resourceType: 'workflow_change_request',
      resourceId: id,
      changes: { action: { from: c.status, to: action } },
    });
    return changeDetail(ctx.tx, id);
  },
});
