/**
 * Work order and cost adjustment approvals decided in Workflow & Approval
 * (docs/DEV_SECTIONS/J-workflow-approval-management.md §13.1).
 *
 * With the policy's `approval_engine = 'workflow'`, a work order submitted for approval (its type
 * requires one) and a cost adjustment are sent to the workflow service; the local approve /
 * reject actions refuse them. The request key is `<subject>:<id>:<submitted ms>` so a
 * resubmission is a new request and outcomes of older submissions no longer match.
 */
import { sql } from 'drizzle-orm';
import { type WorkflowOutcomeData } from '@mom/contracts';
import { MaintenanceRecord } from '../domain/rules';
import { iso, one } from '../infrastructure/sql';
import { SYSTEM_USER, type Env } from './events';
import {
  getWorkOrderRow,
  transitionWorkOrder,
  workOrderData,
  type WorkOrderRow,
} from './work-order-core';

export type WorkflowSubject = 'work_order' | 'cost_adjustment';

export const requestKey = (subject: WorkflowSubject, id: string, at: unknown) =>
  `${subject}:${id}:${new Date(iso(at)).getTime()}`;

function parseKey(key: string | null) {
  const m = /^(work_order|cost_adjustment):([0-9a-f-]{36}):(\d+)$/i.exec(key ?? '');
  return m ? { subject: m[1] as WorkflowSubject, id: m[2]!, at: Number(m[3]) } : null;
}

const record = (id: string, tenantId: string) =>
  MaintenanceRecord.of('WorkflowRequest', 'workflow_request', { id, tenant_id: tenantId });

function send(
  env: Env,
  id: string,
  siteId: string,
  name: 'submitted' | 'withdrawn' | 'executed',
  data: Record<string, unknown>,
) {
  env.sink(
    record(id, env.tenantId).event(
      name,
      env.now,
      { source_module: 'maintenance', ...data },
      siteId,
    ),
  );
}

export function submitWorkOrder(env: Env, wo: WorkOrderRow) {
  send(env, wo.id, wo.site_id, 'submitted', {
    source_type: 'work_order',
    source_id: wo.id,
    source_reference: wo.wo_number,
    source_request_key: requestKey('work_order', wo.id, env.now),
    site_id: wo.site_id,
    category: 'maintenance',
    request_type: 'work_order',
    title: `${wo.wo_number}: ${wo.title}`.slice(0, 200),
    description: wo.description,
    requester_id: wo.requested_by ?? env.userId,
    priority: wo.priority <= 1 ? 'urgent' : wo.priority === 2 ? 'high' : 'normal',
    emergency: wo.category === 'breakdown' && wo.priority <= 1,
    context: {
      wo_number: wo.wo_number,
      work_order_category: wo.category,
      machine_id: wo.machine_id,
      maintenance_priority: wo.priority,
      requires_shutdown: wo.requires_shutdown,
      production_impact: wo.requires_shutdown ? 'high' : 'low',
      estimated_minutes: wo.estimated_minutes,
      source_type: wo.source_type,
    },
  });
}

export function withdrawWorkOrder(env: Env, wo: WorkOrderRow, reason: string) {
  send(env, wo.id, wo.site_id, 'withdrawn', {
    source_request_key: requestKey('work_order', wo.id, wo.submitted_at),
    reason,
  });
}

export function submitCostAdjustment(
  env: Env,
  e: {
    id: string;
    site_id: string;
    description: string;
    amount: string;
    currency_code: string;
    category: string;
  },
  wo: WorkOrderRow,
) {
  send(env, e.id, e.site_id, 'submitted', {
    source_type: 'cost_adjustment',
    source_id: e.id,
    source_reference: wo.wo_number,
    source_request_key: requestKey('cost_adjustment', e.id, env.now),
    site_id: e.site_id,
    category: 'maintenance',
    request_type: 'cost_adjustment',
    title: `Cost adjustment on ${wo.wo_number}: ${e.description}`.slice(0, 200),
    description: e.description,
    requester_id: env.userId,
    // Authority limits and amount conditions work on the size of the correction.
    amount: e.amount.replace(/^-/, ''),
    currency: e.currency_code,
    context: {
      wo_number: wo.wo_number,
      cost_category: e.category,
      signed_amount: e.amount,
      machine_id: wo.machine_id,
    },
  });
}

const reasonOf = (d: WorkflowOutcomeData) =>
  d.reason?.trim() || `${d.outcome} in Workflow & Approval (${d.request_number})`;

/**
 * Applies a Workflow & Approval outcome (J §13.1): approved → approved in the final approver's
 * name; any other outcome → rejected (work orders go back to draft) with the reason. Only the
 * submission the key names is affected; stale or repeated outcomes change nothing.
 */
export async function applyWorkflowOutcome(env: Env, d: WorkflowOutcomeData): Promise<void> {
  if (d.source_module !== 'maintenance') return;
  const key = parseKey(d.source_request_key);
  if (!key) return;
  const by = d.decided_by ?? SYSTEM_USER;
  const approved = d.outcome === 'approved';
  const as: Env = { ...env, userId: by };
  if (key.subject === 'work_order') {
    const wo = await one<WorkOrderRow>(
      env.tx,
      sql`SELECT * FROM maintenance.work_order WHERE id = ${key.id} FOR UPDATE`,
    );
    if (!wo || wo.status !== 'submitted' || wo.approval_engine !== 'workflow') return;
    if (!wo.submitted_at || new Date(iso(wo.submitted_at)).getTime() !== key.at) return;
    await transitionWorkOrder(
      as,
      await getWorkOrderRow(env.tx, wo.id),
      approved ? 'approve' : 'reject',
      {
        reason: approved ? null : reasonOf(d),
        set: approved ? [sql`approved_by = ${by}`, sql`approved_at = ${env.now}`] : [],
        fromWorkflow: true,
        extra: { workflow_request_id: d.request_id, workflow_request_number: d.request_number },
      },
    );
    report(env, d, wo.id, wo.site_id, wo.wo_number, approved);
    if (d.outcome === 'returned') {
      withdrawWorkOrder(env, wo, 'Returned to draft for changes');
    }
    return;
  }
  const e = await one<{
    id: string;
    site_id: string;
    work_order_id: string;
    status: string;
    approval_engine: string | null;
    recorded_at: unknown;
    version: number;
    description: string;
    category: string;
    amount: string;
    currency_code: string;
  }>(env.tx, sql`SELECT * FROM maintenance.cost_entry WHERE id = ${key.id} FOR UPDATE`);
  if (!e || e.status !== 'pending_approval' || e.approval_engine !== 'workflow') return;
  if (new Date(iso(e.recorded_at)).getTime() !== key.at) return;
  const to = approved ? 'approved' : 'rejected';
  await env.tx.execute(sql`
    UPDATE maintenance.cost_entry SET status = ${to}, decided_by = ${by}, decided_at = ${env.now},
      decision_note = ${reasonOf(d)}, version = ${e.version + 1}
    WHERE id = ${e.id}`);
  const wo = await getWorkOrderRow(env.tx, e.work_order_id);
  if (approved) {
    env.sink(
      MaintenanceRecord.of('CostEntry', 'cost', {
        id: e.id,
        tenant_id: env.tenantId,
        version: e.version,
      }).event(
        'recorded',
        env.now,
        {
          ...workOrderData(wo, `Cost adjustment approved: ${e.description}`),
          cost_entry_id: e.id,
          category: e.category,
          amount: e.amount,
          currency_code: e.currency_code,
          adjustment: true,
          workflow_request_id: d.request_id,
        },
        e.site_id,
      ),
    );
  }
  report(env, d, e.id, e.site_id, wo.wo_number, approved);
}

function report(
  env: Env,
  d: WorkflowOutcomeData,
  id: string,
  siteId: string,
  reference: string,
  approved: boolean,
) {
  if (!approved) return;
  send(env, id, siteId, 'executed', {
    source_request_key: d.source_request_key,
    status: 'executed',
    reference,
  });
}
