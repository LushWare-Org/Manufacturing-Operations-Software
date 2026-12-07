/**
 * Server state for Maintenance Management (docs/DEV_SECTIONS/F-maintenance-management.md §3).
 *
 * Every maintenance query is keyed under 'mnt' and every maintenance command invalidates that
 * prefix: one action moves the work order, its breakdown, downtime, costs, the dashboard and the
 * reports together. Technician assignment goes to Workforce (`useAssignTechnician`) and comes back
 * through events, so it also refreshes the maintenance views.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  Availability,
  BacklogRow,
  Breakdown,
  BreakdownDetail,
  ComplianceRow,
  CostReportRow,
  Defect,
  DowntimeEvent,
  DowntimeReportRow,
  EquipmentSummary,
  FailureCode,
  LaborRate,
  LaborSummary,
  MaintenanceDashboard,
  MaintenancePolicy,
  MaintenanceProcedure,
  MaintenanceProcedureDetail,
  MaintenanceReportResult,
  MaintenanceTeam,
  MaintenanceWorkOrder,
  MaintenanceWorkOrderDetail,
  MaterialTransaction,
  PmOccurrence,
  PmPlan,
  PmPlanDetail,
  PmSchedule,
  ReliabilityRow,
  RepeatFailureRow,
  SparePartsView,
  TechnicianRow,
  TimelineEntry,
  TransitionEntry,
  UpcomingMaintenance,
  WorkOrderAssignment,
  WorkOrderCosts,
  WorkOrderReportRow,
  WorkOrderType,
  page,
  type CreateReservationBody,
  type CreateTaskAssignmentBody,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const BASE = '/api/v1/maintenance';

type Params = Record<string, string | number | boolean | null | undefined>;

export const qs = (params: Params) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Maintenance query keyed by organization; enabled only with an active organization. */
export function useMnt<T>(key: unknown[], path: string | null, schema: z.ZodType<T>) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['mnt', organizationId, ...key],
    queryFn: () => api(`${BASE}${path}`, { schema }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

/** Cursor-paged maintenance list ("load more"). */
export function useMntPages<T>(
  key: unknown[],
  path: string,
  params: Params,
  item: z.ZodType<T>,
  enabled = true,
) {
  const { organizationId } = useSession();
  const schema = page(item);
  return useInfiniteQuery({
    queryKey: ['mnt', organizationId, ...key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${BASE}${path}${qs({ ...params, cursor: pageParam })}`, { schema }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface MntCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  version?: number;
}

/** Any maintenance command; refreshes every maintenance view on success. */
export function useMntCommand<T = unknown>(schema: z.ZodType<T> = z.any() as z.ZodType<T>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: MntCommand) =>
      api(`${BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.body ?? {},
        schema,
        command: true,
        version: c.version,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['mnt'] }),
  });
}

/**
 * Assign a technician: a workforce task assignment for the work order (plan §4.4). Workforce
 * checks plant, availability, overlaps and qualifications; the work order becomes `assigned`
 * when maintenance receives the assignment event.
 */
/**
 * Reserve spare parts in Inventory for a work order (plan §4.5). Inventory allocates or reports a
 * shortage; maintenance follows the reservation through its events.
 */
export function useReserveForWorkOrder() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateReservationBody) =>
      api('/api/v1/inventory/reservations', {
        method: 'POST',
        body,
        schema: z.object({ id: z.string(), reservation_number: z.string() }).loose(),
        command: true,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['inv'] });
      void client.invalidateQueries({ queryKey: ['mnt'] });
      setTimeout(() => void client.invalidateQueries({ queryKey: ['mnt'] }), 2500);
    },
  });
}

export function useAssignTechnician() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateTaskAssignmentBody) =>
      api('/api/v1/workforce/task-assignments', {
        method: 'POST',
        body,
        schema: z.any(),
        command: true,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['wf'] });
      // The projection arrives asynchronously: refresh now and once more shortly after.
      void client.invalidateQueries({ queryKey: ['mnt'] });
      setTimeout(() => void client.invalidateQueries({ queryKey: ['mnt'] }), 2500);
    },
  });
}

const items = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

// -- dashboard and configuration -----------------------------------------------------------------
export const useMaintenanceDashboard = (siteId: string | null, days = 30) =>
  useMnt(
    ['dashboard', siteId, days],
    `/dashboard${qs({ site_id: siteId, days })}`,
    MaintenanceDashboard,
  );
export const useMaintenancePolicy = () => useMnt(['policy'], '/policy', MaintenancePolicy);
export const useWorkOrderTypes = () =>
  useMnt(['types'], '/work-order-types', z.array(WorkOrderType));
export const useFailureCodes = (codeType?: string | null) =>
  useMnt(['codes', codeType], `/failure-codes${qs({ code_type: codeType })}`, z.array(FailureCode));
export const useLaborRates = () => useMnt(['rates'], '/labor-rates', z.array(LaborRate));
export const useTeams = (siteId?: string | null) =>
  useMnt(['teams', siteId], `/teams${qs({ site_id: siteId })}`, z.array(MaintenanceTeam));
export const useProcedures = (status?: string | null) =>
  useMnt(['procedures', status], `/procedures${qs({ status })}`, items(MaintenanceProcedure));
export const useProcedure = (id: string | null) =>
  useMnt(['procedure', id], id ? `/procedures/${id}` : null, MaintenanceProcedureDetail);

// -- work orders ---------------------------------------------------------------------------------
export interface WorkOrderFilters {
  siteId?: string | null;
  status?: string | null;
  priority?: string | null;
  category?: string | null;
  machineId?: string | null;
  breakdownId?: string | null;
  open?: boolean | null;
  overdue?: boolean | null;
  unassigned?: boolean | null;
  q?: string;
}
export const useWorkOrders = (f: WorkOrderFilters, enabled = true) =>
  useMntPages(
    ['work-orders'],
    '/work-orders',
    {
      site_id: f.siteId,
      status: f.status,
      priority: f.priority,
      category: f.category,
      machine_id: f.machineId,
      breakdown_id: f.breakdownId,
      open: f.open || undefined,
      overdue: f.overdue || undefined,
      unassigned: f.unassigned || undefined,
      q: f.q?.trim(),
    },
    MaintenanceWorkOrder,
    enabled,
  );
export const useWorkOrder = (id: string) =>
  useMnt(['work-order', id], `/work-orders/${id}`, MaintenanceWorkOrderDetail);
export const useWorkOrderHistory = (id: string) =>
  useMnt(['work-order', id, 'history'], `/work-orders/${id}/history`, z.array(TransitionEntry));
export const useWorkOrderLabor = (id: string) =>
  useMnt(['work-order', id, 'labor'], `/work-orders/${id}/labor`, LaborSummary);
export const useWorkOrderParts = (id: string) =>
  useMnt(['work-order', id, 'parts'], `/work-orders/${id}/spare-parts`, SparePartsView);
export const useWorkOrderCosts = (id: string, enabled = true) =>
  useMnt(['work-order', id, 'costs'], enabled ? `/work-orders/${id}/costs` : null, WorkOrderCosts);
export const useAssignments = (f: { siteId?: string | null; mine?: boolean; status?: string }) =>
  useMnt(
    ['assignments', f],
    `/assignments${qs({ site_id: f.siteId, mine: f.mine || undefined, status: f.status })}`,
    items(WorkOrderAssignment),
  );
export const useMaterials = (f: { siteId?: string | null; machineId?: string | null }) =>
  useMnt(
    ['materials', f],
    `/materials${qs({ site_id: f.siteId, machine_id: f.machineId })}`,
    items(MaterialTransaction),
  );

// -- preventive ----------------------------------------------------------------------------------
export const usePlans = (f: { siteId?: string | null; status?: string | null; q?: string }) =>
  useMntPages(
    ['plans'],
    '/preventive-plans',
    { site_id: f.siteId, status: f.status, q: f.q?.trim() },
    PmPlan,
  );
export const usePlan = (id: string) =>
  useMnt(['plan', id], `/preventive-plans/${id}`, PmPlanDetail);
export const useSchedules = (f: { siteId?: string | null; machineId?: string | null }) =>
  useMnt(
    ['schedules', f],
    `/schedules${qs({ site_id: f.siteId, machine_id: f.machineId })}`,
    items(PmSchedule),
  );
export const useUpcoming = (f: {
  siteId?: string | null;
  machineId?: string | null;
  days: number;
}) =>
  useMnt(
    ['upcoming', f],
    `/schedules/upcoming${qs({ site_id: f.siteId, machine_id: f.machineId, days: f.days })}`,
    items(UpcomingMaintenance),
  );
export const useOverduePm = (siteId: string | null) =>
  useMnt(['overdue', siteId], `/schedules/overdue${qs({ site_id: siteId })}`, page(PmOccurrence));
export const useOccurrences = (f: {
  siteId?: string | null;
  status?: string | null;
  from?: string;
  to?: string;
}) =>
  useMntPages(
    ['occurrences'],
    '/occurrences',
    { site_id: f.siteId, status: f.status, from: f.from, to: f.to, limit: 200 },
    PmOccurrence,
  );

// -- breakdowns, defects, downtime ---------------------------------------------------------------
export const useBreakdowns = (f: {
  siteId?: string | null;
  machineId?: string | null;
  status?: string | null;
  open?: boolean;
  q?: string;
}) =>
  useMntPages(
    ['breakdowns'],
    '/breakdowns',
    {
      site_id: f.siteId,
      machine_id: f.machineId,
      status: f.status,
      open: f.open || undefined,
      q: f.q?.trim(),
    },
    Breakdown,
  );
export const useBreakdown = (id: string) =>
  useMnt(['breakdown', id], `/breakdowns/${id}`, BreakdownDetail);
export const useDefects = (f: { siteId?: string | null; status?: string | null }) =>
  useMntPages(['defects'], '/defects', { site_id: f.siteId, status: f.status }, Defect);
export const useDowntime = (f: {
  siteId?: string | null;
  machineId?: string | null;
  status?: string | null;
  planned?: string | null;
  workOrderId?: string | null;
  breakdownId?: string | null;
  enabled?: boolean;
}) =>
  useMntPages(
    ['downtime'],
    '/downtime-events',
    {
      site_id: f.siteId,
      machine_id: f.machineId,
      status: f.status,
      is_planned: f.planned,
      work_order_id: f.workOrderId,
      breakdown_id: f.breakdownId,
    },
    DowntimeEvent,
    f.enabled ?? true,
  );

// -- equipment and reports -----------------------------------------------------------------------
export const useEquipmentSummary = (machineId: string | null) =>
  useMnt(
    ['equipment', machineId, 'summary'],
    machineId ? `/equipment/${machineId}/summary` : null,
    EquipmentSummary,
  );
export const useEquipmentHistory = (machineId: string | null, kind?: string | null) =>
  useMnt(
    ['equipment', machineId, 'history', kind],
    machineId ? `/equipment/${machineId}/history${qs({ kind })}` : null,
    z.object({ machine_id: z.string(), items: z.array(TimelineEntry) }),
  );
export const useEquipmentAvailability = (machineId: string | null, from?: string, to?: string) =>
  useMnt(
    ['equipment', machineId, 'availability', from, to],
    machineId ? `/equipment/${machineId}/availability${qs({ from, to })}` : null,
    Availability,
  );

export const REPORTS = {
  reliability: { title: 'Reliability (MTBF, MTTR, availability)', row: ReliabilityRow },
  downtime: { title: 'Downtime', row: DowntimeReportRow },
  'preventive-compliance': { title: 'Preventive maintenance compliance', row: ComplianceRow },
  'maintenance-costs': { title: 'Maintenance costs', row: CostReportRow },
  backlog: { title: 'Backlog', row: BacklogRow },
  technicians: { title: 'Technician utilization', row: TechnicianRow },
  'repeat-failures': { title: 'Repeat failures', row: RepeatFailureRow },
  'work-orders': {
    title: 'Work orders (completion, corrective vs planned)',
    row: WorkOrderReportRow,
  },
} as const;
export type ReportName = keyof typeof REPORTS;

export interface ReportParams {
  siteId?: string | null;
  machineId?: string | null;
  category?: string | null;
  from?: string;
  to?: string;
  group?: string | null;
}
export function useMaintenanceReport(name: ReportName, p: ReportParams, enabled = true) {
  return useMnt(
    ['report', name, p],
    enabled
      ? `/reports/${name}${qs({
          site_id: p.siteId,
          machine_id: p.machineId,
          category: p.category,
          from: p.from,
          to: p.to,
          group: p.group,
        })}`
      : null,
    MaintenanceReportResult(REPORTS[name].row as z.ZodType<Record<string, unknown>>),
  );
}

/** Rows → CSV (RFC 4180 quoting); nested objects are flattened with dots. */
export function toCsv(rows: readonly Record<string, unknown>[]): string {
  const flat = rows.map((r) => flatten(r));
  const headers = [...new Set(flat.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => {
    const text = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [headers.join(','), ...flat.map((r) => headers.map((h) => cell(r[h])).join(','))].join(
    '\n',
  );
}
function flatten(value: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flatten(v as Record<string, unknown>, key));
    } else out[key] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}
