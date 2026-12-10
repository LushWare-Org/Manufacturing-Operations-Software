/**
 * Server state for Cost & Performance Management (docs/DEV_SECTIONS/K-cost-performance-management.md
 * §3, §7).
 *
 * Every query is keyed under 'cp' and every command invalidates that prefix: an approved rate, an
 * adjustment or a recalculation moves the order costs, OEE, analyses and the dashboard together.
 * Responses are typed with the view interfaces of @mom/contracts (the service compiles against the
 * same interfaces; its integration tests check the shapes). Amounts arrive as decimal strings and
 * are only formatted for display here, never summed in floating point.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import type {
  AllocationRule,
  AllocationRunDetail,
  CalculationResultSummary,
  CalculationRun,
  CostAdjustment,
  CostGroupRow,
  CostInsight,
  CostPerformanceDashboard,
  CostPeriod,
  CostPolicy,
  CostPool,
  CostTrendPoint,
  CpDowntimeEvent,
  CpExchangeRate,
  CpKpiValue,
  CpReliabilityRow,
  DataQualityIssue,
  DowntimeAnalysis,
  DowntimeReasonCode,
  IdealCycleTime,
  KpiDefinition,
  LaborCostRate,
  LaborCostRow,
  MachinePerformanceRow,
  MachinePeriodResult,
  MachineRate,
  MaintenanceCostAnalysis,
  MaterialCostRow,
  OeeAggregate,
  OeeLossRow,
  OeeTrendPoint,
  PerformanceCalendar,
  PricePoint,
  ProductionCostDetail,
  ProductionCostHistoryEntry,
  ProductionCostSummary,
  QualityCostAnalysis,
  StandardCost,
  StatusClassification,
} from '@mom/contracts';
import { api, ApiError } from './client';
import { authHeaders, ensureFreshToken, getSession, useSession } from './session';

export const CP_BASE = '/api/v1/cost-performance';

export type Params = Record<string, string | number | boolean | null | undefined>;

export const qs = (params: Params) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** A response typed by a contract interface (not re-validated in the browser). */
const typed = <T>() => z.custom<T>(() => true);
export interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

/** Cost & performance query keyed by organization; disabled without an organization or a path. */
export function useCp<T>(key: unknown[], path: string | null) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['cp', organizationId, ...key],
    queryFn: () => api(`${CP_BASE}${path}`, { schema: typed<T>() }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

/** Cursor-paged list ("load more"). */
export function useCpPages<T>(key: string, path: string, params: Params, enabled = true) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['cp', organizationId, key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${CP_BASE}${path}${qs({ ...params, cursor: pageParam })}`, {
        schema: typed<Paged<T>>(),
      }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface CpCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  version?: number;
}

/** Any cost & performance command; refreshes every view of the module. */
export function useCpCommand() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: CpCommand) =>
      api(`${CP_BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.body ?? {},
        schema: typed<{ id?: string; version?: number } & Record<string, unknown>>(),
        command: true,
        version: c.version,
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['cp'] }),
  });
}

/** Plant + period filter shared by the analyses. */
export interface Range {
  site_id?: string | null;
  from?: string | null;
  to?: string | null;
}
const rq = (r: Range, extra: Params = {}) => qs({ ...r, ...extra });

// -- overview --------------------------------------------------------------------------------------
export const useCpDashboard = (r: Range) =>
  useCp<CostPerformanceDashboard>(['dashboard', r], `/dashboard${rq(r)}`);
export const useKpiDefinitions = () =>
  useCp<KpiDefinition[]>(['kpi-definitions'], '/kpi-definitions');
export const useKpiValues = (r: Range) => useCp<CpKpiValue[]>(['kpis', r], `/kpis${rq(r)}`);

// -- production costs -------------------------------------------------------------------------------
export const useOrderCosts = (params: Params) =>
  useCpPages<ProductionCostSummary>('production-costs', '/production-costs', params);
export const useOrderCost = (orderId: string) =>
  useCp<ProductionCostDetail>(['order-cost', orderId], `/production-costs/orders/${orderId}`);
export const useOrderCostHistory = (orderId: string) =>
  useCp<ProductionCostHistoryEntry[]>(
    ['order-cost-history', orderId],
    `/production-costs/orders/${orderId}/history`,
  );
export const useCostTrend = (r: Range, group: 'day' | 'week' | 'month') =>
  useCp<CostTrendPoint[]>(['cost-trend', r, group], `/production-costs/trends${rq(r, { group })}`);
export const useCostByProduct = (r: Range) =>
  useCp<CostGroupRow[]>(['cost-products', r], `/production-costs/products${rq(r)}`);
export const useCostByOperation = (r: Range, enabled = true) =>
  useCp<CostGroupRow[]>(
    ['cost-operations', r],
    enabled ? `/production-costs/operations${rq(r)}` : null,
  );
/** Downloads the production cost CSV (server-built, permission cost_performance.report.export). */
export async function downloadOrderCostsCsv(params: Params): Promise<void> {
  await ensureFreshToken();
  const response = await fetch(`${CP_BASE}/production-costs/export${qs(params)}`, {
    headers: { accept: 'text/csv', ...authHeaders(getSession(), true) },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      code?: string;
      title?: string;
    } | null;
    throw new ApiError({
      type: 'about:blank',
      title: body?.title ?? 'Export failed',
      status: response.status,
      code: body?.code ?? 'HTTP_ERROR',
    });
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await response.blob());
  a.download = 'production-costs.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

// -- material, labor, maintenance, quality ------------------------------------------------------------
export const useMaterialCosts = (r: Range) =>
  useCp<MaterialCostRow[]>(['material-costs', r], `/material-costs${rq(r)}`);
export const usePriceHistory = (r: Range, itemId: string | null) =>
  useCp<PricePoint[]>(
    ['price-history', r, itemId],
    itemId ? `/material-costs/price-history${rq(r, { item_id: itemId })}` : null,
  );
export const useLaborCosts = (r: Range, by: 'operation' | 'employee' | 'product') =>
  useCp<LaborCostRow[]>(['labor-costs', r, by], `/labor-costs${rq(r, { by })}`);
export const useMaintenanceCosts = (r: Range) =>
  useCp<MaintenanceCostAnalysis>(['maintenance-costs', r], `/maintenance-costs${rq(r)}`);
export const useQualityCosts = (r: Range) =>
  useCp<QualityCostAnalysis>(['quality-costs', r], `/quality-costs${rq(r)}`);

// -- machines, OEE, downtime ------------------------------------------------------------------------
export interface PerfRange extends Range {
  machine_id?: string | null;
  work_center_id?: string | null;
  group?: 'day' | 'week' | 'month';
}
export const useMachinePerformance = (r: PerfRange) =>
  useCp<MachinePerformanceRow[]>(['machine-performance', r], `/machine-performance${rq(r)}`);
export const useMachinePeriods = (machineId: string, r: PerfRange) =>
  useCp<{ summary: MachinePerformanceRow | null; periods: MachinePeriodResult[] }>(
    ['machine-periods', machineId, r],
    `/machine-performance/${machineId}${rq(r)}`,
  );
export const useReliability = (r: PerfRange) =>
  useCp<CpReliabilityRow[]>(['reliability', r], `/machine-performance/reliability${rq(r)}`);
export const useOee = (r: PerfRange) => useCp<OeeAggregate>(['oee', r], `/oee${rq(r)}`);
export const useOeeTrend = (r: PerfRange) =>
  useCp<OeeTrendPoint[]>(['oee-trend', r], `/oee/trends${rq(r)}`);
export const useOeeLosses = (r: PerfRange) =>
  useCp<OeeLossRow[]>(['oee-losses', r], `/oee/loss-analysis${rq(r)}`);
export const useDowntimeEvents = (params: Params) =>
  useCpPages<CpDowntimeEvent>('downtime-events', '/downtime-events', params);
export const useDowntimeEvent = (id: string | null) =>
  useCp<CpDowntimeEvent>(['downtime-event', id], id ? `/downtime-events/${id}` : null);
export const useDowntimeAnalysis = (params: Params) =>
  useCp<DowntimeAnalysis>(['downtime-analysis', params], `/downtime-analysis${qs(params)}`);

// -- allocation, adjustments, rates, periods ----------------------------------------------------------
export const useCostPools = (siteId: string | null) =>
  useCp<CostPool[]>(['cost-pools', siteId], `/cost-pools${qs({ site_id: siteId })}`);
export const useAllocationRules = (siteId: string | null) =>
  useCp<AllocationRule[]>(
    ['allocation-rules', siteId],
    `/allocation-rules${qs({ site_id: siteId })}`,
  );
export const useAllocationRun = (runId: string | null) =>
  useCp<AllocationRunDetail>(['allocation-run', runId], runId ? `/allocation-runs/${runId}` : null);
export const useAdjustments = (params: Params) =>
  useCpPages<CostAdjustment>('cost-adjustments', '/cost-adjustments', params);
export type RateKind = 'labor-rates' | 'machine-rates' | 'standard-costs';
export type AnyRate = LaborCostRate | MachineRate | StandardCost;
export const useRates = <T extends AnyRate>(kind: RateKind, siteId: string | null) =>
  useCp<T[]>(['rates', kind, siteId], `/${kind}${qs({ site_id: siteId })}`);
export const useExchangeRates = () =>
  useCp<CpExchangeRate[]>(['exchange-rates'], '/exchange-rates');
export const usePeriods = (siteId: string | null) =>
  useCp<CostPeriod[]>(['periods', siteId], `/periods${qs({ site_id: siteId })}`);

// -- configuration and runs ----------------------------------------------------------------------------
export const useCostPolicy = () => useCp<CostPolicy>(['policy'], '/policy');
export const useStatusClassifications = () =>
  useCp<StatusClassification[]>(['status-classifications'], '/status-classifications');
export const useCpDowntimeReasons = () =>
  useCp<DowntimeReasonCode[]>(['downtime-reasons'], '/downtime-reasons');
export const usePerformanceCalendar = (siteId: string | null) =>
  useCp<PerformanceCalendar>(['calendar', siteId], siteId ? `/calendars/${siteId}` : null);
export const useIdealCycleTimes = (siteId: string | null) =>
  useCp<IdealCycleTime[]>(
    ['ideal-cycle-times', siteId],
    `/ideal-cycle-times${qs({ site_id: siteId })}`,
  );
export const useCalculationRuns = (params: Params) =>
  useCpPages<CalculationRun>('calculation-runs', '/calculation-runs', params);
export const useCalculationRun = (id: string | null) =>
  useCp<CalculationRun>(['calculation-run', id], id ? `/calculation-runs/${id}` : null);
export const useDataQualityIssues = (params: Params, enabled = true) =>
  useCpPages<DataQualityIssue>('data-quality-issues', '/data-quality-issues', params, enabled);

// -- insights ---------------------------------------------------------------------------------------
export const useInsights = (params: Params, enabled = true) =>
  useCpPages<CostInsight>('insights', '/insights', params, enabled);
export type { CalculationResultSummary };
