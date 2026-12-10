/**
 * Server state for Workforce Management (docs/DEV_SECTIONS/D-workforce-management.md).
 *
 * Every workforce query is keyed under 'wf' and every workforce command invalidates that
 * prefix: one change (a clock-in, an approval, an assignment) moves rosters, attendance,
 * hours, availability and the dashboard together.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  AttendanceDevice,
  AttendanceEvent,
  AttendanceIntegration,
  AttendanceIntegrationWithKey,
  AttendanceRecord,
  AttendanceSyncLog,
  Employee,
  EmployeeAvailability,
  EmployeeAvailabilityTimeline,
  EmployeeCertification,
  EmployeePlanningLoad,
  EmployeeIdentifier,
  EmployeePrivate,
  EmployeeQualificationStatus,
  EmployeeSkill,
  EmployeeWorkstationAssignment,
  EmploymentEvent,
  MyWork,
  QualificationReport,
  RosterEntry,
  Shift,
  ShiftAssignment,
  ShiftInstance,
  ShiftPattern,
  SkillAssessment,
  StateTransition,
  SkillMatrix,
  TaskAssignment,
  TaskTimeLog,
  WorkforceAvailabilityPeriod,
  WorkforceCatalogEntry,
  WorkforceDashboard,
  WorkforceRequirement,
  WorkingTimeAdjustment,
  WorkingTimePolicy,
  WorkingTimeRecord,
  WorkingTimeSummary,
  WorkOrderWorkforce,
  page,
  type WorkforceCatalogKind,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const BASE = '/api/v1/workforce';

export const qs = (params: Record<string, string | number | boolean | null | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Workforce query keyed by organization; enabled only with an active organization. */
export function useWf<T>(key: unknown[], path: string | null, schema: z.ZodType<T>) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['wf', organizationId, ...key],
    queryFn: () => api(`${BASE}${path}`, { schema }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

export interface WfCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  version?: number;
}

/** Any workforce command; refreshes every workforce view on success. */
export function useWfCommand<T = unknown>(schema: z.ZodType<T> = z.any() as z.ZodType<T>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: WfCommand) =>
      api(`${BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.body ?? {},
        schema,
        command: true,
        version: c.version,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['wf'] }),
  });
}

// -- catalogs ------------------------------------------------------------------------------------
export const CATALOG_PATHS: Record<WorkforceCatalogKind, string> = {
  job_title: 'job-titles',
  employee_category: 'employee-categories',
  skill_category: 'skill-categories',
  proficiency_scale: 'proficiency-scales',
  skill: 'skills',
  certification_type: 'certification-types',
};

export function useCatalog(kind: WorkforceCatalogKind, activeOnly = false) {
  return useWf(
    ['catalog', kind, activeOnly],
    `/${CATALOG_PATHS[kind]}${qs({ status: activeOnly ? 'active' : null })}`,
    page(WorkforceCatalogEntry),
  );
}

// -- employees -----------------------------------------------------------------------------------
export interface EmployeeFilters {
  q?: string;
  siteId?: string | null;
  departmentId?: string | null;
  categoryKind?: string | null;
  status?: string | null;
  skillId?: string | null;
  jobTitleId?: string | null;
}

export function useEmployees(filters: EmployeeFilters) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['wf', organizationId, 'employees', filters],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `${BASE}/employees${qs({
          limit: 50,
          q: filters.q?.trim(),
          site_id: filters.siteId,
          department_id: filters.departmentId,
          category_kind: filters.categoryKind,
          status: filters.status,
          skill_id: filters.skillId,
          job_title_id: filters.jobTitleId,
          cursor: pageParam,
        })}`,
        { schema: page(Employee) },
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export const useEmployee = (id: string) => useWf(['employee', id], `/employees/${id}`, Employee);
export const useEmployeePrivate = (id: string, enabled: boolean) =>
  useWf(['employee-private', id], enabled ? `/employees/${id}/private` : null, EmployeePrivate);
export const useIdentifiers = (id: string, enabled: boolean) =>
  useWf(
    ['identifiers', id],
    enabled ? `/employees/${id}/identifiers` : null,
    z.array(EmployeeIdentifier),
  );
export const useEmploymentHistory = (id: string, enabled: boolean) =>
  useWf(
    ['employment-history', id],
    enabled ? `/employees/${id}/employment-history` : null,
    z.array(EmploymentEvent),
  );

export const useEmployeeHistory = (id: string, enabled: boolean) =>
  useWf(
    ['employee-transitions', id],
    enabled ? `/employees/${id}/history` : null,
    z.array(StateTransition),
  );

// -- skills and certifications -------------------------------------------------------------------
export const useEmployeeSkills = (id: string) =>
  useWf(['skills', id], `/employees/${id}/skills`, z.array(EmployeeSkill));
export const useAssessments = (id: string) =>
  useWf(['assessments', id], `/employees/${id}/skill-assessments`, z.array(SkillAssessment));
export const useEmployeeCertifications = (id: string, history = false) =>
  useWf(
    ['certifications', id, history],
    `/employees/${id}/certifications${qs({ include_history: history ? 'true' : null })}`,
    z.array(EmployeeCertification),
  );
export const useQualificationStatus = (id: string) =>
  useWf(
    ['qualification-status', id],
    `/employees/${id}/qualification-status`,
    EmployeeQualificationStatus,
  );
export const useSkillMatrix = (f: {
  siteId?: string | null;
  departmentId?: string | null;
  skillCategoryId?: string | null;
}) =>
  useWf(
    ['skill-matrix', f],
    `/skill-matrix${qs({ site_id: f.siteId, department_id: f.departmentId, skill_category_id: f.skillCategoryId })}`,
    SkillMatrix,
  );
export const useCertifications = (f: {
  siteId?: string | null;
  typeId?: string | null;
  validity?: string | null;
  history?: boolean;
}) =>
  useWf(
    ['certifications-all', f],
    `/certifications${qs({
      site_id: f.siteId,
      certification_type_id: f.typeId,
      validity: f.validity,
      include_history: f.history ? 'true' : null,
    })}`,
    z.array(EmployeeCertification),
  );
export const useExpiringCertifications = (days: number, siteId?: string | null) =>
  useWf(
    ['expiring', days, siteId],
    `/certifications/expiring${qs({ within_days: days, site_id: siteId })}`,
    z.array(EmployeeCertification),
  );
export const useRequirements = (f: {
  siteId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
}) =>
  useWf(
    ['requirements', f],
    `/requirements${qs({ site_id: f.siteId, target_type: f.targetType, target_id: f.targetId })}`,
    z.array(WorkforceRequirement),
  );

export function useQualificationCheck() {
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`${BASE}/qualified-employees`, { method: 'POST', body, schema: QualificationReport }),
  });
}

// -- shifts --------------------------------------------------------------------------------------
export const useShifts = (siteId?: string | null) =>
  useWf(['shifts', siteId], `/shifts${qs({ site_id: siteId })}`, z.array(Shift));
export const usePatterns = (siteId?: string | null) =>
  useWf(['patterns', siteId], `/shift-patterns${qs({ site_id: siteId })}`, z.array(ShiftPattern));
export const useShiftInstances = (siteId: string | null, from: string, to: string) =>
  useWf(
    ['instances', siteId, from, to],
    siteId ? `/shift-instances${qs({ site_id: siteId, from, to })}` : null,
    z.array(ShiftInstance),
  );
export const useRoster = (f: {
  siteId?: string | null;
  from: string;
  to: string;
  employeeId?: string | null;
  shiftId?: string | null;
}) =>
  useWf(
    ['roster', f],
    `/roster${qs({ site_id: f.siteId, from: f.from, to: f.to, employee_id: f.employeeId, shift_id: f.shiftId })}`,
    z.array(RosterEntry),
  );
export const useShiftAssignments = (employeeId: string) =>
  useWf(
    ['shift-assignments', employeeId],
    `/employees/${employeeId}/shift-assignments`,
    z.array(ShiftAssignment),
  );

// -- attendance ----------------------------------------------------------------------------------
export const useAttendance = (f: {
  siteId?: string | null;
  from: string;
  to: string;
  employeeId?: string | null;
  exceptionsOnly?: boolean;
}) =>
  useWf(
    ['attendance', f],
    `/attendance${qs({ site_id: f.siteId, from: f.from, to: f.to, employee_id: f.employeeId, exceptions_only: f.exceptionsOnly ? 'true' : null })}`,
    z.array(AttendanceRecord),
  );
export const useAttendanceEvents = (f: {
  siteId?: string | null;
  employeeId?: string | null;
  from?: string;
  to?: string;
  matchStatus?: string | null;
}) =>
  useWf(
    ['attendance-events', f],
    `/attendance/events${qs({ site_id: f.siteId, employee_id: f.employeeId, from: f.from, to: f.to, match_status: f.matchStatus, limit: 200 })}`,
    page(AttendanceEvent),
  );
export const useDevices = (siteId?: string | null) =>
  useWf(
    ['devices', siteId],
    `/attendance/devices${qs({ site_id: siteId })}`,
    z.array(AttendanceDevice),
  );
export const useIntegrations = (enabled: boolean) =>
  useWf(
    ['integrations'],
    enabled ? '/attendance/integrations' : null,
    z.array(AttendanceIntegration),
  );
export const useSyncLogs = (enabled: boolean) =>
  useWf(['sync-logs'], enabled ? '/attendance/sync-logs' : null, z.array(AttendanceSyncLog));
export { AttendanceIntegrationWithKey };

// -- working time --------------------------------------------------------------------------------
export const useWorkingHours = (f: {
  siteId?: string | null;
  from: string;
  to: string;
  employeeId?: string | null;
  status?: string | null;
}) =>
  useWf(
    ['working-hours', f],
    `/working-hours${qs({ site_id: f.siteId, from: f.from, to: f.to, employee_id: f.employeeId, status: f.status })}`,
    z.array(WorkingTimeRecord),
  );
export const useWorkingSummary = (f: {
  siteId?: string | null;
  from: string;
  to: string;
  group: 'day' | 'week' | 'month';
  employeeId?: string | null;
}) =>
  useWf(
    ['working-summary', f],
    `/working-hours/summary${qs({ site_id: f.siteId, from: f.from, to: f.to, group: f.group, employee_id: f.employeeId })}`,
    WorkingTimeSummary,
  );
export const useAdjustments = (f: {
  siteId?: string | null;
  status?: string | null;
  employeeId?: string | null;
}) =>
  useWf(
    ['adjustments', f],
    `/adjustments${qs({ site_id: f.siteId, status: f.status, employee_id: f.employeeId })}`,
    z.array(WorkingTimeAdjustment),
  );
export const usePolicies = () =>
  useWf(['policies'], '/working-time-policies', z.array(WorkingTimePolicy));

// -- availability --------------------------------------------------------------------------------
export const useAvailabilityBoard = (f: {
  siteId?: string | null;
  from?: string;
  to?: string;
  departmentId?: string | null;
  shiftId?: string | null;
  categoryKind?: string | null;
}) =>
  useWf(
    ['availability', f],
    `/availability${qs({
      site_id: f.siteId,
      from: f.from,
      to: f.to,
      department_id: f.departmentId,
      shift_id: f.shiftId,
      category_kind: f.categoryKind,
    })}`,
    z.array(EmployeeAvailability),
  );
export const useEmployeeAvailability = (employeeId: string, from: string, to: string) =>
  useWf(
    ['employee-availability', employeeId, from, to],
    `/employees/${employeeId}/availability${qs({ from, to })}`,
    EmployeeAvailabilityTimeline,
  );
export const usePeriods = (f: {
  siteId?: string | null;
  employeeId?: string | null;
  status?: string | null;
}) =>
  useWf(
    ['periods', f],
    f.employeeId
      ? `/employees/${f.employeeId}/availability-periods`
      : `/availability-periods${qs({ site_id: f.siteId, approval_status: f.status })}`,
    z.array(WorkforceAvailabilityPeriod),
  );

// -- assignments ---------------------------------------------------------------------------------
export const useWorkstationEmployees = (workstationId: string | null) =>
  useWf(
    ['workstation-employees', workstationId],
    workstationId ? `/workstations/${workstationId}/employees` : null,
    z.array(EmployeeWorkstationAssignment),
  );
export const useEmployeeWorkstations = (employeeId: string) =>
  useWf(
    ['employee-workstations', employeeId],
    `/employees/${employeeId}/workstation-assignments`,
    z.array(EmployeeWorkstationAssignment),
  );
export const useWorkOrderWorkforce = (workOrderId: string | null) =>
  useWf(
    ['wo-workforce', workOrderId],
    workOrderId ? `/work-orders/${workOrderId}/workforce` : null,
    WorkOrderWorkforce,
  );
/** Planning's crew bookings of the employee (published schedules, next 14 days). */
export const useEmployeePlanningLoad = (employeeId: string) =>
  useWf(
    ['employee-planning-load', employeeId],
    `/employees/${employeeId}/planning-load`,
    EmployeePlanningLoad,
  );
export const useEmployeeTasks = (employeeId: string) =>
  useWf(
    ['employee-tasks', employeeId],
    `/employees/${employeeId}/task-assignments`,
    z.array(TaskAssignment),
  );
export interface TaskFilters {
  siteId?: string | null;
  employeeId?: string | null;
  status?: string | null;
  from?: string | null;
  to?: string | null;
}

/** Plant-wide task assignments, newest first, paged by cursor. */
export function useTasks(filters: TaskFilters) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['wf', organizationId, 'tasks', filters],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `${BASE}/task-assignments${qs({
          limit: 100,
          site_id: filters.siteId,
          employee_id: filters.employeeId,
          status: filters.status,
          from: filters.from,
          to: filters.to,
          cursor: pageParam,
        })}`,
        { schema: page(TaskAssignment) },
      ),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export const useTimeLogs = (taskId: string | null) =>
  useWf(
    ['time-logs', taskId],
    taskId ? `/task-assignments/${taskId}/time-logs` : null,
    z.array(TaskTimeLog),
  );

// -- dashboard and self-service ------------------------------------------------------------------
export const useWorkforceDashboard = (f: {
  siteId?: string | null;
  departmentId?: string | null;
  categoryId?: string | null;
}) =>
  useWf(
    ['dashboard', f],
    `/dashboard${qs({ site_id: f.siteId, department_id: f.departmentId, employee_category_id: f.categoryId })}`,
    WorkforceDashboard,
  );
export const useMyWork = () => useWf(['me'], '/me', MyWork);
