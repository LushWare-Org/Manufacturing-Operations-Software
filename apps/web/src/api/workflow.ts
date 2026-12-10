/**
 * Server state for Workflow & Approval Management (docs/DEV_SECTIONS/J-workflow-approval-management.md).
 *
 * Every workflow query is keyed under 'wf' and every workflow command invalidates that prefix:
 * one decision moves the task list, the request, its timeline, escalations and the dashboard
 * together. Responses are typed with the view interfaces of @mom/contracts. What a user may do
 * comes from the server (`allowed_actions`, `blocked_reasons`); the browser never decides
 * authority, separation of duties or delegation itself.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import type {
  WfActivity,
  WfAuthorityLimit,
  WfAuthorizationCheck,
  WfChangeRequest,
  WfDashboard,
  WfDefinition,
  WfDefinitionDetail,
  WfDelegation,
  WfDirectoryEntry,
  WfEscalation,
  WfEscalationPolicy,
  WfException,
  WfExceptionDetail,
  WfExceptionType,
  WfGraphBody,
  WfKpiReport,
  WfNotification,
  WfRequest,
  WfRequestDetail,
  WfRoleMappingOverview,
  WfSimulation,
  WfSimulateBody,
  WfSodRule,
  WfTask,
  WfTemplate,
  WfValidationIssue,
  WfVersion,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

export const WF_BASE = '/api/v1/workflow';

type Params = Record<string, string | number | boolean | null | undefined>;

export const qs = (params: Params) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

const typed = <T>() => z.custom<T>(() => true);
interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

/** Workflow query keyed by organization; enabled only with an active organization and a path. */
export function useWf<T>(key: unknown[], path: string | null, refetchMs?: number) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['wf', organizationId, ...key],
    queryFn: () => api(`${WF_BASE}${path}`, { schema: typed<T>() }),
    enabled: Boolean(organizationId) && path !== null,
    refetchInterval: refetchMs,
  });
}

/** A workflow list answered as `{ items }`, unwrapped. */
export function useWfItems<T>(key: unknown[], path: string | null) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['wf', organizationId, ...key],
    queryFn: () => api(`${WF_BASE}${path}`, { schema: typed<{ items: T[] }>() }),
    enabled: Boolean(organizationId) && path !== null,
    select: (data) => data.items,
  });
}

/** Cursor-paged workflow list ("load more"). */
export function useWfPages<T>(key: string, path: string, params: Params, enabled = true) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['wf', organizationId, key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${WF_BASE}${path}${qs({ ...params, cursor: pageParam })}`, {
        schema: typed<Paged<T>>(),
      }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface WfCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  version?: number;
}

/** Any workflow command; refreshes every workflow view. */
export function useWfCommand() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: WfCommand) =>
      api(`${WF_BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.method === 'DELETE' ? undefined : (c.body ?? {}),
        schema: typed<{ id?: string; version?: number } & Record<string, unknown>>(),
        command: true,
        version: c.version,
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['wf'] }),
  });
}

/** Read-only POST (validation, simulation, authorization checks: nothing is stored). */
export const wfPost = <T>(path: string, body: unknown) =>
  api(`${WF_BASE}${path}`, { method: 'POST', body, schema: typed<T>() });

// -- overview, reports, history ------------------------------------------------------------------
export interface WfFilter {
  siteId?: string | null;
  category?: string | null;
  module?: string | null;
  from?: string | null;
  to?: string | null;
}
const filterParams = (f: WfFilter) => ({
  site_id: f.siteId,
  category: f.category,
  module: f.module,
  from: f.from,
  to: f.to,
});
export const useWfDashboard = (f: WfFilter) =>
  useWf<WfDashboard>(['dashboard', f], `/dashboard${qs(filterParams(f))}`, 60_000);
export const useWfKpis = (f: WfFilter) =>
  useWf<WfKpiReport>(['kpis', f], `/reports/kpis${qs(filterParams(f))}`);
export const useWfActivity = (f: {
  subjectId?: string | null;
  requestId?: string | null;
  type?: string | null;
}) =>
  useWfPages<WfActivity>('activity', '/activity', {
    subject_id: f.subjectId,
    request_id: f.requestId,
    type: f.type,
  });
export const useWfNotifications = () =>
  useWfItems<WfNotification>(['notifications'], '/notifications');
export const useWfDirectory = (
  f: { q?: string; roleCode?: string | null; siteId?: string | null } = {},
) =>
  useWfItems<WfDirectoryEntry>(
    ['directory', f],
    `/directory${qs({ q: f.q, role_code: f.roleCode, site_id: f.siteId })}`,
  );

// -- requests and tasks --------------------------------------------------------------------------
export const useWfRequests = (f: {
  status?: string | null;
  siteId?: string | null;
  category?: string | null;
  module?: string | null;
  mine?: boolean;
  q?: string;
}) =>
  useWfPages<WfRequest>('requests', '/requests', {
    status: f.status,
    site_id: f.siteId,
    category: f.category,
    source_module: f.module,
    mine: f.mine || undefined,
    q: f.q,
  });
export const useWfRequest = (id: string | null) =>
  useWf<WfRequestDetail>(['request', id], id ? `/requests/${id}` : null);
export const useWfRequestHistory = (id: string | null) =>
  useWfItems<WfActivity>(['request-history', id], id ? `/requests/${id}/history` : null);

export const useWfTasks = (f: {
  scope?: 'mine' | 'all';
  status?: string | null;
  siteId?: string | null;
  requestId?: string | null;
  overdue?: boolean;
}) =>
  useWfPages<WfTask>('tasks', '/tasks', {
    scope: f.scope ?? 'mine',
    status: f.status,
    site_id: f.siteId,
    request_id: f.requestId,
    overdue: f.overdue || undefined,
  });
export const useWfTask = (id: string | null) =>
  useWf<WfTask>(['task', id], id ? `/tasks/${id}` : null);
export const checkAuthorization = (taskId: string, decision: string) =>
  wfPost<WfAuthorizationCheck>(`/tasks/${taskId}/authorization-check`, {
    task_id: taskId,
    decision,
  });

// -- definitions ---------------------------------------------------------------------------------
export const useWfTemplates = () => useWfItems<WfTemplate>(['templates'], '/templates');
export const useWfDefinitions = (f: {
  category?: string | null;
  status?: string | null;
  q?: string;
}) =>
  useWf<Paged<WfDefinition>>(
    ['definitions', f],
    `/definitions${qs({ category: f.category, status: f.status, q: f.q, limit: 200 })}`,
  );
export const useWfDefinition = (id: string | null) =>
  useWf<WfDefinitionDetail>(['definition', id], id ? `/definitions/${id}` : null);
export const useWfDraft = (definitionId: string | null) =>
  useWf<WfVersion>(
    ['draft', definitionId],
    definitionId ? `/definitions/${definitionId}/draft` : null,
  );
export const useWfVersion = (id: string | null) =>
  useWf<WfVersion>(['version', id], id ? `/versions/${id}` : null);
export const validateGraph = (graph: WfGraphBody) =>
  wfPost<{ issues: WfValidationIssue[] }>('/definitions/validate', graph);
export const simulateVersion = (versionId: string, body: WfSimulateBody) =>
  wfPost<WfSimulation>(`/versions/${versionId}/simulate`, body);

// -- exceptions and escalations ------------------------------------------------------------------
export const useWfExceptions = (f: {
  status?: string | null;
  siteId?: string | null;
  severity?: string | null;
  category?: string | null;
  mine?: boolean;
  overdue?: boolean;
  q?: string;
}) =>
  useWfPages<WfException>('exceptions', '/exceptions', {
    status: f.status,
    site_id: f.siteId,
    severity: f.severity,
    category: f.category,
    mine: f.mine || undefined,
    overdue: f.overdue || undefined,
    q: f.q,
  });
export const useWfException = (id: string | null) =>
  useWf<WfExceptionDetail>(['exception', id], id ? `/exceptions/${id}` : null);
export const useWfExceptionTypes = () =>
  useWfItems<WfExceptionType>(['exception-types'], '/exception-types');
export const useWfEscalations = (f: {
  status?: string | null;
  siteId?: string | null;
  targetKind?: string | null;
}) =>
  useWfPages<WfEscalation>('escalations', '/escalations', {
    status: f.status,
    site_id: f.siteId,
    target_kind: f.targetKind,
  });
export const useWfPolicies = () =>
  useWfItems<WfEscalationPolicy>(['policies'], '/escalation-policies');

// -- rules, authority, delegation ----------------------------------------------------------------
export const useWfAuthorityLimits = () =>
  useWfItems<WfAuthorityLimit>(['authority-limits'], '/authority-limits');
export const useWfSodRules = () => useWfItems<WfSodRule>(['sod-rules'], '/sod-rules');
export const useWfDelegations = (scope: 'mine' | 'all') =>
  useWfItems<WfDelegation>(['delegations', scope], `/delegations${qs({ scope })}`);

// -- production change requests ------------------------------------------------------------------
export const useWfChanges = (f: {
  status?: string | null;
  siteId?: string | null;
  orderId?: string | null;
  category?: string | null;
}) =>
  useWfPages<WfChangeRequest>('changes', '/change-requests', {
    status: f.status,
    site_id: f.siteId,
    production_order_id: f.orderId,
    category: f.category,
  });
export const useWfChange = (id: string | null) =>
  useWf<WfChangeRequest>(['change', id], id ? `/change-requests/${id}` : null);

// -- role mapping (J §13.3) ----------------------------------------------------------------------
export const useWfRoleMappings = () =>
  useWf<WfRoleMappingOverview>(['role-mappings'], '/role-mappings');
