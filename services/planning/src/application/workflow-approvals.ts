/**
 * Plan and schedule-revision approvals decided in Workflow & Approval
 * (docs/DEV_SECTIONS/J-workflow-approval-management.md §13.1).
 *
 * With `approval_engine = 'workflow'` a submitted plan (or a revision pending approval) is sent
 * to the workflow service instead of waiting for a planner's approve / return / reject here. The
 * request key is `<subject>:<id>:<submitted_at ms>`: a resubmission is a new request, and an
 * outcome for an older submission no longer matches. The outcome comes back on the workflow
 * request events and is applied by `applyPlanOutcome` / `applyRevisionOutcome`.
 */
import { type WfCategory, type WorkflowOutcomeData } from '@mom/contracts';
import { PlanningRecord } from '../domain/rules';
import { iso } from '../infrastructure/sql';
import type { Env } from './events';

export type WorkflowSubject = 'production_plan' | 'schedule_revision';

export const requestKey = (subject: WorkflowSubject, id: string, submittedAt: unknown) =>
  `${subject}:${id}:${new Date(iso(submittedAt)).getTime()}`;

/** Splits a request key; null when it is not one of ours. */
export function parseKey(
  key: string | null,
): { subject: WorkflowSubject; id: string; at: number } | null {
  const m = /^(production_plan|schedule_revision):([0-9a-f-]{36}):(\d+)$/i.exec(key ?? '');
  return m ? { subject: m[1] as WorkflowSubject, id: m[2]!, at: Number(m[3]) } : null;
}

const record = (id: string, tenantId: string) =>
  PlanningRecord.of('WorkflowRequest', 'workflow_request', { id, tenant_id: tenantId });

export function submitToWorkflow(
  env: Env,
  input: {
    subject: WorkflowSubject;
    id: string;
    number: string;
    site_id: string;
    submitted_at: unknown;
    title: string;
    description: string | null;
    priority: 'low' | 'normal' | 'high' | 'urgent';
    context: Record<string, unknown>;
  },
) {
  const category: WfCategory = 'planning';
  env.sink(
    record(input.id, env.tenantId).event(
      'submitted',
      env.now,
      {
        source_module: 'planning',
        source_type: input.subject,
        source_id: input.id,
        source_reference: input.number,
        source_request_key: requestKey(input.subject, input.id, input.submitted_at),
        site_id: input.site_id,
        category,
        request_type: input.subject,
        title: input.title.slice(0, 200),
        description: input.description,
        requester_id: env.userId,
        priority: input.priority,
        context: input.context,
      },
      input.site_id,
    ),
  );
}

export function withdrawFromWorkflow(
  env: Env,
  subject: WorkflowSubject,
  id: string,
  siteId: string,
  submittedAt: unknown,
  reason: string,
) {
  env.sink(
    record(id, env.tenantId).event(
      'withdrawn',
      env.now,
      {
        source_module: 'planning',
        source_request_key: requestKey(subject, id, submittedAt),
        reason,
      },
      siteId,
    ),
  );
}

export function reportExecution(
  env: Env,
  d: WorkflowOutcomeData,
  id: string,
  siteId: string,
  reference: string,
  failure: string | null,
) {
  env.sink(
    record(id, env.tenantId).event(
      'executed',
      env.now,
      {
        source_module: 'planning',
        source_request_key: d.source_request_key,
        status: failure ? 'failed' : 'executed',
        reference,
        details: failure,
      },
      siteId,
    ),
  );
}

/** Text for the plan / revision history when Workflow decided. */
export const outcomeReason = (d: WorkflowOutcomeData) =>
  d.reason?.trim() || `${d.outcome} in Workflow & Approval (${d.request_number})`;
