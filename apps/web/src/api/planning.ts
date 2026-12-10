/**
 * Server state for Planning & Scheduling (docs/DEV_SECTIONS/I-planning-scheduling.md §3, §7).
 *
 * Every planning query is keyed under 'plan' and every planning command invalidates that prefix:
 * one decision moves the plan, its schedules, the Gantt chart, exceptions and the dashboard
 * together. Responses are typed with the view interfaces of @mom/contracts (the service compiles
 * against the same interfaces; its integration tests check the shapes).
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import type {
  CapacityPlan,
  CapacityPlanDetail,
  ChangeoverRule,
  CompatibilityRule,
  CapacityProfile,
  Gantt,
  KpiReport,
  LaborRequirement,
  MaterialCheck,
  MaterialLine,
  OrderPriority,
  PlanComparison,
  PlanEvaluation,
  PlannableOrder,
  PlanningCalendar,
  PlanningDashboard,
  PlanningException,
  PlanningPolicy,
  PlanningResource,
  PlanProgress,
  PriorityHistoryEntry,
  ProcurementRequest,
  ProductionPlan,
  ProductionPlanDetail,
  ProductionPlanVersion,
  ProductionSchedule,
  ProductionScheduleDetail,
  Reservation,
  ResourceAvailability,
  ScheduleActuals,
  ScheduleRevision,
  ScheduleRevisionDetail,
  ScheduleVersionDetail,
  SchedulingRun,
  SchedulingRunDetail,
  SkillCoverage,
  VersionComparison,
  WorkforceAvailability,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

export const PLAN_BASE = '/api/v1/planning';

type Params = Record<string, string | number | boolean | null | undefined>;

const qs = (params: Params) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** A response typed by a contract interface (not re-validated in the browser). */
const typed = <T>() => z.custom<T>(() => true);
interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

/** Planning query keyed by organization; enabled only with an active organization and a path. */
export function usePlan<T>(key: unknown[], path: string | null, refetchMs?: number) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['plan', organizationId, ...key],
    queryFn: () => api(`${PLAN_BASE}${path}`, { schema: typed<T>() }),
    enabled: Boolean(organizationId) && path !== null,
    refetchInterval: refetchMs,
  });
}

/** Cursor-paged planning list ("load more"). */
export function usePlanPages<T>(key: string, path: string, params: Params, enabled = true) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['plan', organizationId, key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${PLAN_BASE}${path}${qs({ ...params, cursor: pageParam })}`, {
        schema: typed<Paged<T>>(),
      }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface PlanCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  version?: number;
}

/** Any planning command; refreshes every planning view. */
export function usePlanCommand() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: PlanCommand) =>
      api(`${PLAN_BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.method === 'DELETE' ? undefined : (c.body ?? {}),
        schema: typed<{ id?: string; version?: number } & Record<string, unknown>>(),
        command: true,
        version: c.version,
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['plan'] }),
  });
}

/** Read-only POST (simulations and checks that store nothing). */
export const planPost = <T>(path: string, body: unknown) =>
  api(`${PLAN_BASE}${path}`, { method: 'POST', body, schema: typed<T>() });

// -- dashboard and reports -----------------------------------------------------------------------
export const usePlanningDashboard = (siteId: string | null) =>
  usePlan<PlanningDashboard>(['dashboard', siteId], `/dashboard${qs({ site_id: siteId })}`);
export const usePlanningReport = (
  report: string,
  f: { siteId?: string | null; from?: string | null; to?: string | null },
) =>
  usePlan<KpiReport>(
    ['report', report, f],
    `/reports/${report}${qs({ site_id: f.siteId, from: f.from, to: f.to })}`,
  );

// -- configuration -------------------------------------------------------------------------------
export const usePlanningPolicy = () => usePlan<PlanningPolicy>(['policy'], '/policy');
export const useCalendars = (siteId: string | null) =>
  usePlan<PlanningCalendar[]>(['calendars', siteId], `/calendars${qs({ site_id: siteId })}`);
export const useCapacityProfiles = (siteId: string | null) =>
  usePlan<CapacityProfile[]>(['profiles', siteId], `/capacity-profiles${qs({ site_id: siteId })}`);
export const useCompatibilityRules = (siteId: string | null) =>
  usePlan<CompatibilityRule[]>(
    ['compat', siteId],
    `/compatibility-rules${qs({ site_id: siteId })}`,
  );
export const useLaborRequirements = (siteId: string | null) =>
  usePlan<LaborRequirement[]>(['labor', siteId], `/labor-requirements${qs({ site_id: siteId })}`);
export const useChangeoverRules = (siteId: string | null) =>
  usePlan<ChangeoverRule[]>(['changeovers', siteId], `/changeover-rules${qs({ site_id: siteId })}`);
export const usePlanningResources = (siteId: string | null) =>
  usePlan<PlanningResource[]>(
    ['resources', siteId],
    siteId ? `/resources${qs({ site_id: siteId })}` : null,
  );

// -- production plans ----------------------------------------------------------------------------
export const usePlannableOrders = (
  siteId: string | null,
  f: { q?: string; includePlanned?: boolean } = {},
) =>
  usePlan<PlannableOrder[]>(
    ['plannable', siteId, f],
    siteId
      ? `/orders/plannable${qs({ site_id: siteId, q: f.q, include_planned: f.includePlanned })}`
      : null,
  );
export const useProductionPlans = (f: {
  siteId?: string | null;
  status?: string | null;
  q?: string;
  scenarios?: boolean;
  basePlanId?: string | null;
}) =>
  usePlanPages<ProductionPlan>('plans', '/production-plans', {
    site_id: f.siteId,
    status: f.status,
    q: f.q,
    scenarios: f.scenarios,
    base_plan_id: f.basePlanId,
  });
export const useProductionPlan = (id: string | null) =>
  usePlan<ProductionPlanDetail>(['plan', id], id ? `/production-plans/${id}` : null);
export const usePlanVersions = (id: string | null) =>
  usePlan<ProductionPlanVersion[]>(
    ['plan-versions', id],
    id ? `/production-plans/${id}/versions` : null,
  );
export const usePlanProgress = (id: string | null) =>
  usePlan<PlanProgress>(['plan-progress', id], id ? `/production-plans/${id}/progress` : null);
export const usePlanComparison = (id: string | null, other: string | null) =>
  usePlan<PlanComparison>(
    ['plan-compare', id, other],
    id && other ? `/production-plans/${id}/compare${qs({ with: other })}` : null,
  );
export const useLatestEvaluation = (id: string | null) =>
  usePlan<PlanEvaluation | null>(
    ['plan-eval', id],
    id ? `/production-plans/${id}/evaluations/latest` : null,
  );

// -- capacity ------------------------------------------------------------------------------------
export const useCapacityPlans = (siteId: string | null) =>
  usePlanPages<CapacityPlan>('capacity-plans', '/capacity-plans', { site_id: siteId });
export const useCapacityPlan = (id: string | null) =>
  usePlan<CapacityPlanDetail>(['capacity-plan', id], id ? `/capacity-plans/${id}` : null);

// -- resource availability -----------------------------------------------------------------------
const windowParams = (siteId: string, from: string, to: string, workCenterId?: string | null) =>
  qs({ site_id: siteId, from, to, work_center_id: workCenterId });
export const useMachineAvailability = (
  siteId: string | null,
  from: string,
  to: string,
  workCenterId?: string | null,
) =>
  usePlan<ResourceAvailability[]>(
    ['avail-machines', siteId, from, to, workCenterId],
    siteId
      ? `/resource-availability/machines${windowParams(siteId, from, to, workCenterId)}`
      : null,
  );
export const useWorkforceAvailability = (siteId: string | null, from: string, to: string) =>
  usePlan<WorkforceAvailability[]>(
    ['avail-workforce', siteId, from, to],
    siteId ? `/resource-availability/workforce${windowParams(siteId, from, to)}` : null,
  );
export const useSkillCoverage = (siteId: string | null, from: string, to: string) =>
  usePlan<SkillCoverage[]>(
    ['avail-skills', siteId, from, to],
    siteId ? `/resource-availability/skills${windowParams(siteId, from, to)}` : null,
  );
export const useReservations = (f: {
  siteId?: string | null;
  scheduleId?: string | null;
  resourceId?: string | null;
  status?: 'active' | 'released';
}) =>
  usePlan<Reservation[]>(
    ['reservations', f],
    `/resource-availability/reservations${qs({
      site_id: f.siteId,
      schedule_id: f.scheduleId,
      resource_id: f.resourceId,
      status: f.status,
    })}`,
  );
export interface ConflictRow {
  id: string;
  version_id: string;
  schedule_id: string;
  version_status: string;
  scheduled_operation_id: string | null;
  conflict_type: string;
  severity: 'hard' | 'soft';
  resource_type: string | null;
  resource_id: string | null;
  message: string;
}
export const useResourceConflicts = (siteId: string | null) =>
  usePlan<ConflictRow[]>(
    ['conflicts', siteId],
    siteId ? `/resource-availability/conflicts${qs({ site_id: siteId })}` : null,
  );

// -- materials -----------------------------------------------------------------------------------
export const useMaterialRequirements = (siteId: string | null, planId?: string | null) =>
  usePlan<MaterialLine[]>(
    ['material-req', siteId, planId],
    siteId ? `/material-planning/requirements${qs({ site_id: siteId, plan_id: planId })}` : null,
  );
export const useMaterialReadiness = (siteId: string | null, planId?: string | null) =>
  usePlan<{ as_of: string; readiness_pct: string | null; orders: MaterialCheck['readiness'] }>(
    ['material-ready', siteId, planId],
    siteId ? `/material-planning/readiness${qs({ site_id: siteId, plan_id: planId })}` : null,
  );
export const useProcurementRequests = (siteId: string | null) =>
  usePlan<ProcurementRequest[]>(
    ['proc-requests', siteId],
    `/material-planning/procurement-requests${qs({ site_id: siteId })}`,
  );

// -- scheduling ----------------------------------------------------------------------------------
export const useRuns = (f: {
  siteId?: string | null;
  scheduleId?: string | null;
  planId?: string | null;
  status?: string | null;
}) =>
  usePlanPages<SchedulingRun>('runs', '/scheduling-runs', {
    site_id: f.siteId,
    schedule_id: f.scheduleId,
    plan_id: f.planId,
    status: f.status,
  });
export const useRun = (id: string | null) =>
  usePlan<SchedulingRunDetail>(['run', id], id ? `/scheduling-runs/${id}` : null, 5000);
export const useSchedules = (f: {
  siteId?: string | null;
  planId?: string | null;
  status?: string | null;
  q?: string;
}) =>
  usePlanPages<ProductionSchedule>('schedules', '/schedules', {
    site_id: f.siteId,
    plan_id: f.planId,
    status: f.status,
    q: f.q,
  });
export const useSchedule = (id: string | null) =>
  usePlan<ProductionScheduleDetail>(['schedule', id], id ? `/schedules/${id}` : null);
export const useGantt = (id: string | null, versionId: string | null, view: string) =>
  usePlan<Gantt>(
    ['gantt', id, versionId, view],
    id ? `/schedules/${id}/gantt${qs({ version_id: versionId, view })}` : null,
  );
export const useScheduleActuals = (id: string | null) =>
  usePlan<ScheduleActuals>(['actuals', id], id ? `/schedules/${id}/actuals` : null);
export const useScheduleVersion = (id: string | null) =>
  usePlan<ScheduleVersionDetail>(['version', id], id ? `/schedule-versions/${id}` : null);
export const useVersionComparison = (base: string | null, target: string | null) =>
  usePlan<VersionComparison>(
    ['version-compare', base, target],
    base && target ? `/schedule-versions/compare${qs({ base, target })}` : null,
  );

// -- revisions -----------------------------------------------------------------------------------
export const useRevisions = (f: {
  siteId?: string | null;
  scheduleId?: string | null;
  status?: string | null;
}) =>
  usePlanPages<ScheduleRevision>('revisions', '/schedule-revisions', {
    site_id: f.siteId,
    schedule_id: f.scheduleId,
    status: f.status,
  });
export const useRevision = (id: string | null) =>
  usePlan<ScheduleRevisionDetail>(['revision', id], id ? `/schedule-revisions/${id}` : null);

// -- priorities ----------------------------------------------------------------------------------
export const usePriorities = (
  siteId: string | null,
  f: { level?: string | null; overridden?: boolean } = {},
) =>
  usePlan<OrderPriority[]>(
    ['priorities', siteId, f],
    siteId
      ? `/production-priorities${qs({ site_id: siteId, level: f.level, overridden: f.overridden })}`
      : null,
  );
export const usePriorityHistory = (orderId: string | null) =>
  usePlan<PriorityHistoryEntry[]>(
    ['priority-history', orderId],
    orderId ? `/production-orders/${orderId}/priority-history` : null,
  );

// -- exceptions ----------------------------------------------------------------------------------
export const useExceptions = (f: {
  siteId?: string | null;
  status?: string | null;
  type?: string | null;
  scheduleId?: string | null;
}) =>
  usePlanPages<PlanningException>('exceptions', '/exceptions', {
    site_id: f.siteId,
    status: f.status,
    type: f.type,
    schedule_id: f.scheduleId,
  });
export const useException = (id: string | null) =>
  usePlan<PlanningException>(['exception', id], id ? `/exceptions/${id}` : null);
