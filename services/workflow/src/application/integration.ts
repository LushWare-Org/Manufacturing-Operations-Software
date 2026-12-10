/**
 * Module integration contract (plan §8.3): a module asks for an approval by publishing
 * `mom.<module>.workflow_request.submitted.v1`, withdraws it with `…withdrawn.v1` and reports the
 * execution of an approved request with `…executed.v1`. The request key makes every message
 * idempotent: a redelivered submission changes nothing; a submission for a returned request
 * resubmits it with the new values. The outcome goes back on the request events.
 */
import { sql } from 'drizzle-orm';
import {
  WorkflowExecutionReportData,
  WorkflowSubmissionData,
  WorkflowWithdrawalData,
  type CloudEvent,
} from '@mom/contracts';
import { DomainError } from '@mom/kernel';
import { one } from '../infrastructure/sql';
import { logActivity } from './common';
import { ensureDefaults } from './defaults';
import { loadRequest, startWorkflow, stopWorkflow } from './engine';
import type { Env } from './events';
import { raiseException } from './exception-core';
import { createRequestRow, recordExecution } from './requests';
import type { RequestRow } from './types';

async function byKey(env: Env, module: string, key: string): Promise<RequestRow | null> {
  const r = await one<{ id: string }>(
    env.tx,
    sql`SELECT id FROM workflow.approval_request WHERE source_module = ${module} AND source_request_key = ${key}`,
  );
  return r ? loadRequest(env.tx, r.id, true) : null;
}

export async function onSubmission(env: Env, event: CloudEvent): Promise<void> {
  const d = WorkflowSubmissionData.parse(event.data);
  await ensureDefaults(env.tx, env.tenantId, env.now);
  const existing = await byKey(env, d.source_module, d.source_request_key);
  if (existing) {
    if (existing.status !== 'returned') return; // redelivery or already decided
    await env.tx.execute(sql`
      UPDATE workflow.approval_request SET title = ${d.title}, description = ${d.description ?? existing.description},
        amount = ${d.amount ?? existing.amount}, currency = ${d.currency ?? existing.currency},
        context = ${JSON.stringify(d.context ?? existing.context)}::jsonb, version = version + 1, updated_at = ${env.now}
      WHERE id = ${existing.id}`);
    await startWorkflow(env, (await loadRequest(env.tx, existing.id, true))!);
    return;
  }
  const r = await createRequestRow(
    { ...env, userId: d.requester_id, actorKind: 'integration' },
    {
      site_id: d.site_id,
      title: d.title,
      description: d.description ?? null,
      category: d.category,
      request_type: d.request_type,
      priority: d.priority ?? 'normal',
      source_module: d.source_module,
      source_type: d.source_type,
      source_id: d.source_id,
      source_reference: d.source_reference ?? null,
      source_request_key: d.source_request_key,
      department_id: d.department_id ?? null,
      amount: d.amount ?? null,
      currency: d.amount ? (d.currency ?? null) : null,
      emergency: d.emergency ?? false,
      context: d.context ?? {},
      attachments: d.attachments ?? [],
      execution_required: true,
    },
    { requesterId: d.requester_id, requesterKind: 'user' },
  );
  try {
    await startWorkflow(env, r, d.definition_code);
  } catch (error) {
    // no matching workflow (or an inactive one): keep the request as a draft and tell the admins
    if (!(error instanceof DomainError)) throw error;
    await logActivity(env, {
      site_id: r.site_id,
      subject_kind: 'request',
      subject_id: r.id,
      request_id: r.id,
      activity_type: 'request.not_started',
      summary: `${r.request_number} could not start: ${error.message}`,
    });
    await raiseException(env, {
      site_id: r.site_id,
      type_code: 'WORKFLOW_FAILURE',
      title: `No workflow could start for ${r.request_number}`,
      description: `${error.message}. Configure or activate a workflow for ${d.category} / ${d.request_type}, then submit the draft.`,
      source_module: 'workflow',
      source_type: 'approval_request',
      source_id: r.id,
      source_reference: r.request_number,
      dedupe_key: `not-started:${r.id}`,
      status: 'detected',
      link: {
        link_type: 'approval_request',
        target_id: r.id,
        target_reference: r.request_number,
        target_module: 'workflow',
      },
    });
  }
}

export async function onWithdrawal(env: Env, event: CloudEvent): Promise<void> {
  const d = WorkflowWithdrawalData.parse(event.data);
  const r = await byKey(env, d.source_module, d.source_request_key);
  if (!r || ['approved', 'rejected', 'cancelled', 'withdrawn', 'expired'].includes(r.status))
    return;
  await stopWorkflow(env, r, 'withdrawn', d.reason ?? `Withdrawn by ${d.source_module}`);
}

export async function onExecutionReport(env: Env, event: CloudEvent): Promise<void> {
  const d = WorkflowExecutionReportData.parse(event.data);
  const r = await byKey(env, d.source_module, d.source_request_key);
  if (!r || r.status !== 'approved') return;
  await recordExecution(env, r, d.status, d.reference ?? null, d.details ?? null);
}
