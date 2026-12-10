/** Dashboard and KPIs (plan §9): computed from the runtime tables, formulas shown with each KPI. */
import { sql } from 'drizzle-orm';
import type { WfDashboard, WfKpi, WfKpiReport } from '@mom/contracts';
import type { Principal, Queryable } from '@mom/service-kit';
import { one, rows, where } from '../infrastructure/sql';
import { inList, userRefs } from './common';
import { requestViews } from './views';
import type { ExceptionRow, RequestRow } from './types';

interface Filter {
  site_id?: string;
  category?: string;
  module?: string;
  from?: string;
  to?: string;
}

const requestFilter = (f: Filter, alias = 'r') => [
  f.site_id ? sql`${sql.raw(alias)}.site_id = ${f.site_id}` : null,
  f.category ? inList(sql.raw(`${alias}.category`), f.category.split(',')) : null,
  f.module ? inList(sql.raw(`${alias}.source_module`), f.module.split(',')) : null,
];

const fixed = (v: unknown, digits = 1) =>
  v === null || v === undefined ? null : Number(v).toFixed(digits);

export async function dashboard(
  db: Queryable,
  f: Filter,
  principal: Principal,
  now: Date,
): Promise<WfDashboard> {
  const counts = await one<Record<string, number>>(
    db,
    sql`SELECT
          count(*) FILTER (WHERE r.status IN ('pending', 'in_progress', 'escalated'))::int AS pending,
          count(*) FILTER (WHERE r.status = 'escalated')::int AS escalated,
          count(*) FILTER (WHERE r.status = 'approved')::int AS approved,
          count(*) FILTER (WHERE r.status = 'rejected')::int AS rejected,
          count(*) FILTER (WHERE r.status = 'returned')::int AS returned
        FROM workflow.approval_request r WHERE ${where(requestFilter(f))}`,
  );
  const overdue = await one<{ n: number }>(
    db,
    sql`SELECT count(DISTINCT t.request_id)::int AS n FROM workflow.approval_task t
        JOIN workflow.approval_request r ON r.id = t.request_id
        WHERE t.status = 'pending' AND t.due_at < ${now} AND ${where(requestFilter(f))}`,
  );
  const mine = await one<{ pending: number; overdue: number }>(
    db,
    sql`SELECT count(*)::int AS pending, count(*) FILTER (WHERE t.due_at < ${now})::int AS overdue
        FROM workflow.approval_task t
        WHERE t.status = 'pending' AND (t.assignee_user_id = ${principal.id} OR ${principal.id} = ANY(t.candidate_user_ids))`,
  );
  const instances = await one<{ running: number; waiting: number; failed: number }>(
    db,
    sql`SELECT count(*) FILTER (WHERE status = 'running')::int AS running,
               count(*) FILTER (WHERE status = 'waiting')::int AS waiting,
               count(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM workflow.workflow_instance i ${f.site_id ? sql`WHERE i.site_id = ${f.site_id}` : sql``}`,
  );
  const exc = await one<{ open: number; critical: number; overdue: number; escalated: number }>(
    db,
    sql`SELECT count(*)::int AS open,
               count(*) FILTER (WHERE severity = 'critical')::int AS critical,
               count(*) FILTER (WHERE due_at < ${now})::int AS overdue,
               count(*) FILTER (WHERE status = 'escalated')::int AS escalated
        FROM workflow.operational_exception e
        WHERE e.status NOT IN ('resolved', 'closed', 'cancelled') ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}`,
  );
  const esc = await one<{ active: number }>(
    db,
    sql`SELECT count(*)::int AS active FROM workflow.escalation e WHERE e.status IN ('active', 'acknowledged')
        ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}`,
  );
  const turnaround = await one<{ h: string | null }>(
    db,
    sql`SELECT avg(EXTRACT(EPOCH FROM (r.outcome_at - r.submitted_at)) / 3600) AS h FROM workflow.approval_request r
        WHERE r.outcome IN ('approved', 'rejected') AND r.submitted_at IS NOT NULL AND r.outcome_at > ${new Date(now.getTime() - 30 * 86_400_000)}
          AND ${where(requestFilter(f))}`,
  );
  const byCategory = await rows<{ category: string; pending: number; decided: number }>(
    db,
    sql`SELECT r.category, count(*) FILTER (WHERE r.status IN ('pending', 'in_progress', 'escalated'))::int AS pending,
               count(*) FILTER (WHERE r.outcome IN ('approved', 'rejected'))::int AS decided
        FROM workflow.approval_request r WHERE ${where(requestFilter(f))} GROUP BY r.category ORDER BY r.category`,
  );
  const recent = await rows<RequestRow>(
    db,
    sql`SELECT * FROM workflow.approval_request r WHERE ${where(requestFilter(f))} ORDER BY r.updated_at DESC LIMIT 10`,
  );
  const critical = await rows<ExceptionRow>(
    db,
    sql`SELECT * FROM workflow.operational_exception e WHERE e.severity = 'critical'
          AND e.status NOT IN ('resolved', 'closed', 'cancelled') ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}
        ORDER BY e.detected_at DESC LIMIT 10`,
  );
  const refs = await userRefs(
    db,
    critical.map((e) => e.owner_user_id),
  );
  return {
    as_of: now.toISOString(),
    requests: {
      pending: counts?.pending ?? 0,
      overdue: overdue?.n ?? 0,
      escalated: counts?.escalated ?? 0,
      approved: counts?.approved ?? 0,
      rejected: counts?.rejected ?? 0,
      returned: counts?.returned ?? 0,
    },
    my_tasks: { pending: mine?.pending ?? 0, overdue: mine?.overdue ?? 0 },
    instances: {
      running: instances?.running ?? 0,
      waiting: instances?.waiting ?? 0,
      failed: instances?.failed ?? 0,
    },
    exceptions: {
      open: exc?.open ?? 0,
      critical: exc?.critical ?? 0,
      overdue: exc?.overdue ?? 0,
      escalated: exc?.escalated ?? 0,
    },
    escalations: { active: esc?.active ?? 0 },
    average_turnaround_hours: fixed(turnaround?.h),
    by_category: byCategory,
    recent: await requestViews(db, recent),
    critical_exceptions: critical.map((e) => ({
      id: e.id,
      exception_number: e.exception_number,
      site_id: e.site_id,
      type_code: e.type_code,
      type_name: e.type_code,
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
      detected_at: new Date(String(e.detected_at)).toISOString(),
      acknowledged_at: null,
      due_at: e.due_at ? new Date(String(e.due_at)).toISOString() : null,
      overdue: e.due_at !== null && new Date(String(e.due_at)) < now,
      resolved_at: null,
      closed_at: null,
      root_cause_category: e.root_cause_category,
      root_cause: e.root_cause,
      resolution: e.resolution,
      escalation_level: e.escalation_level,
      reopen_count: e.reopen_count,
      attachments: [],
      allowed_actions: [],
      version: e.version,
      created_at: new Date(String(e.created_at)).toISOString(),
    })),
  };
}

const kpi = (
  key: string,
  label: string,
  value: string | null,
  unit: string,
  formula: string,
): WfKpi => ({
  key,
  label,
  value,
  unit,
  formula,
});

export async function kpis(db: Queryable, f: Filter, now: Date): Promise<WfKpiReport> {
  const to = f.to ? new Date(f.to) : now;
  const from = f.from ? new Date(f.from) : new Date(to.getTime() - 30 * 86_400_000);
  const rf = where([
    ...requestFilter(f),
    sql`r.submitted_at >= ${from}`,
    sql`r.submitted_at < ${to}`,
  ]);
  const req = await one<Record<string, string | number | null>>(
    db,
    sql`SELECT count(*)::int AS submitted,
          count(*) FILTER (WHERE r.outcome = 'approved')::int AS approved,
          count(*) FILTER (WHERE r.outcome = 'rejected')::int AS rejected,
          count(*) FILTER (WHERE r.outcome IN ('approved', 'rejected'))::int AS decided,
          count(*) FILTER (WHERE r.escalation_level > 0)::int AS escalated,
          count(*) FILTER (WHERE r.outcome = 'expired')::int AS expired,
          avg(EXTRACT(EPOCH FROM (r.outcome_at - r.submitted_at)) / 3600) FILTER (WHERE r.outcome IN ('approved', 'rejected')) AS cycle_hours,
          count(*) FILTER (WHERE r.execution_required AND r.outcome = 'approved')::int AS needs_execution,
          count(*) FILTER (WHERE r.execution_status = 'executed')::int AS executed
        FROM workflow.approval_request r WHERE ${rf}`,
  );
  const returned = await one<{ n: number }>(
    db,
    sql`SELECT count(DISTINCT d.request_id)::int AS n FROM workflow.approval_decision d
        JOIN workflow.approval_request r ON r.id = d.request_id WHERE d.decision_type = 'return' AND ${rf}`,
  );
  const tasks = await one<{
    decided: number;
    on_time: number;
    overdue_open: number;
    delegated: number;
  }>(
    db,
    sql`SELECT count(*) FILTER (WHERE t.status = 'completed')::int AS decided,
          count(*) FILTER (WHERE t.status = 'completed' AND (t.due_at IS NULL OR t.decided_at <= t.due_at))::int AS on_time,
          count(*) FILTER (WHERE t.status = 'pending' AND t.due_at < ${now})::int AS overdue_open,
          count(*) FILTER (WHERE t.status = 'delegated')::int AS delegated
        FROM workflow.approval_task t JOIN workflow.approval_request r ON r.id = t.request_id WHERE ${rf}`,
  );
  const exc = await one<{
    raised: number;
    resolved: number;
    hours: string | null;
    reopened: number;
  }>(
    db,
    sql`SELECT count(*)::int AS raised,
          count(*) FILTER (WHERE e.resolved_at IS NOT NULL)::int AS resolved,
          avg(EXTRACT(EPOCH FROM (e.resolved_at - e.detected_at)) / 3600) FILTER (WHERE e.resolved_at IS NOT NULL) AS hours,
          count(*) FILTER (WHERE e.reopen_count > 0)::int AS reopened
        FROM workflow.operational_exception e
        WHERE e.detected_at >= ${from} AND e.detected_at < ${to} ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}`,
  );
  const changes = await one<{
    submitted: number;
    approved: number;
    executed: number;
    failed: number;
  }>(
    db,
    sql`SELECT count(*) FILTER (WHERE c.status <> 'draft')::int AS submitted,
          count(*) FILTER (WHERE c.status IN ('approved', 'executing', 'executed', 'execution_failed', 'closed'))::int AS approved,
          count(*) FILTER (WHERE c.execution_status = 'executed')::int AS executed,
          count(*) FILTER (WHERE c.execution_status = 'failed')::int AS failed
        FROM workflow.production_change_request c
        WHERE c.created_at >= ${from} AND c.created_at < ${to} ${f.site_id ? sql`AND c.site_id = ${f.site_id}` : sql``}`,
  );
  const pct = (a: unknown, b: unknown) =>
    Number(b) > 0 ? ((Number(a) / Number(b)) * 100).toFixed(1) : null;
  const list: WfKpi[] = [
    kpi(
      'requests_submitted',
      'Requests submitted',
      String(req?.submitted ?? 0),
      'count',
      'requests submitted in the period',
    ),
    kpi(
      'approval_rate',
      'Approval rate',
      pct(req?.approved, req?.decided),
      '%',
      'approved ÷ (approved + rejected)',
    ),
    kpi(
      'rejection_rate',
      'Rejection rate',
      pct(req?.rejected, req?.decided),
      '%',
      'rejected ÷ (approved + rejected)',
    ),
    kpi(
      'return_rate',
      'Returned for rework',
      pct(returned?.n, req?.submitted),
      '%',
      'requests returned at least once ÷ submitted',
    ),
    kpi(
      'cycle_time',
      'Average approval cycle time',
      fixed(req?.cycle_hours),
      'h',
      'avg(outcome time − submission time) of decided requests',
    ),
    kpi(
      'on_time_decisions',
      'Decisions on time',
      pct(tasks?.on_time, tasks?.decided),
      '%',
      'tasks decided by their due time ÷ tasks decided',
    ),
    kpi(
      'escalation_rate',
      'Escalation rate',
      pct(req?.escalated, req?.submitted),
      '%',
      'requests escalated at least once ÷ submitted',
    ),
    kpi(
      'expired',
      'Expired requests',
      String(req?.expired ?? 0),
      'count',
      'requests that ran out of escalation levels',
    ),
    kpi(
      'overdue_tasks',
      'Overdue open tasks',
      String(tasks?.overdue_open ?? 0),
      'count',
      'pending tasks past their due time (now)',
    ),
    kpi(
      'delegation_rate',
      'Delegated tasks',
      pct(tasks?.delegated, Number(tasks?.decided ?? 0) + Number(tasks?.delegated ?? 0)),
      '%',
      'tasks delegated ÷ (decided + delegated)',
    ),
    kpi(
      'execution_rate',
      'Approved requests executed',
      pct(req?.executed, req?.needs_execution),
      '%',
      'executed ÷ approved requests that need execution',
    ),
    kpi(
      'exceptions_raised',
      'Exceptions raised',
      String(exc?.raised ?? 0),
      'count',
      'exceptions detected in the period',
    ),
    kpi(
      'exception_resolution',
      'Exception resolution time',
      fixed(exc?.hours),
      'h',
      'avg(resolved − detected)',
    ),
    kpi(
      'exception_reopen',
      'Exceptions reopened',
      pct(exc?.reopened, exc?.resolved),
      '%',
      'reopened ÷ resolved',
    ),
    kpi(
      'change_success',
      'Change execution success',
      pct(changes?.executed, Number(changes?.executed ?? 0) + Number(changes?.failed ?? 0)),
      '%',
      'executed ÷ (executed + failed) production changes',
    ),
  ];
  const stageTimes = await rows<{ stage: string; average_hours: string; count: number }>(
    db,
    sql`SELECT COALESCE(n.name, n.node_key) AS stage,
          round(avg(EXTRACT(EPOCH FROM (n.completed_at - n.entered_at)) / 3600)::numeric, 1)::text AS average_hours,
          count(*)::int AS count
        FROM workflow.workflow_instance_node n JOIN workflow.workflow_instance i ON i.id = n.instance_id
        JOIN workflow.approval_request r ON r.id = i.request_id
        WHERE n.node_type IN ('approval', 'review') AND n.status = 'completed' AND ${rf}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
  );
  const workload = await rows<{ user_id: string; open_tasks: number; overdue: number }>(
    db,
    sql`SELECT u AS user_id, count(*)::int AS open_tasks, count(*) FILTER (WHERE t.due_at < ${now})::int AS overdue
        FROM workflow.approval_task t, unnest(CASE WHEN t.assignee_user_id IS NOT NULL THEN ARRAY[t.assignee_user_id]
          ELSE t.candidate_user_ids END) AS u
        WHERE t.status = 'pending' ${f.site_id ? sql`AND t.site_id = ${f.site_id}` : sql``}
        GROUP BY u ORDER BY 2 DESC LIMIT 20`,
  );
  const refs = await userRefs(
    db,
    workload.map((w) => w.user_id),
  );
  const byCategory = await rows<{ category: string; count: number }>(
    db,
    sql`SELECT e.category, count(*)::int AS count FROM workflow.operational_exception e
        WHERE e.detected_at >= ${from} AND e.detected_at < ${to} ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}
        GROUP BY 1 ORDER BY 2 DESC`,
  );
  const rootCauses = await rows<{ root_cause_category: string; count: number }>(
    db,
    sql`SELECT e.root_cause_category, count(*)::int AS count FROM workflow.operational_exception e
        WHERE e.root_cause_category IS NOT NULL AND e.detected_at >= ${from} AND e.detected_at < ${to}
          ${f.site_id ? sql`AND e.site_id = ${f.site_id}` : sql``}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
  );
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    kpis: list,
    stage_times: stageTimes,
    workload: workload.map((w) => ({
      user: refs(w.user_id)!,
      open_tasks: w.open_tasks,
      overdue: w.overdue,
    })),
    exceptions_by_category: byCategory,
    root_causes: rootCauses,
  };
}
