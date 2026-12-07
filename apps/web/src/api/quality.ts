/**
 * Server state for Quality Management (docs/DEV_SECTIONS/G-quality-management.md §7).
 *
 * Every quality query is keyed under 'qa' and every quality command invalidates that prefix: one
 * decision moves the inspection, the batch, approvals, NCRs and the dashboard together. Batch
 * decisions reach inventory asynchronously, so commands on batches also refresh the inventory
 * views once more shortly after.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  ApprovalDelegation,
  ApprovalDetail,
  ApprovalRequest,
  BatchHistory,
  BatchQuality,
  BatchDecision,
  Capa,
  CapaDetail,
  CheckpointTemplate,
  CheckpointType,
  Inspection,
  InspectionDetail,
  InspectionPlan,
  InspectionPlanDetail,
  LotQualitySummary,
  NcrDetail,
  NonConformance,
  PlanCheckpoint,
  PlanResolution,
  PlanVersionDetail,
  QualityCode,
  QualityDashboard,
  QualityDefect,
  QualityPolicy,
  QualityRca,
  QualityReport,
  QualityTransition,
  page,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const BASE = '/api/v1/quality';

type Params = Record<string, string | number | boolean | null | undefined>;

export const qs = (params: Params) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Quality query keyed by organization; enabled only with an active organization. */
export function useQa<T>(key: unknown[], path: string | null, schema: z.ZodType<T>) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['qa', organizationId, ...key],
    queryFn: () => api(`${BASE}${path}`, { schema }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

/** Cursor-paged quality list ("load more"). */
export function useQaPages<T>(
  key: unknown[],
  path: string,
  params: Params,
  item: z.ZodType<T>,
  enabled = true,
) {
  const { organizationId } = useSession();
  const schema = page(item);
  return useInfiniteQuery({
    queryKey: ['qa', organizationId, ...key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${BASE}${path}${qs({ ...params, cursor: pageParam })}`, { schema }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface QaCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  version?: number;
}

/** Any quality command; refreshes every quality view (and inventory's, for batch decisions). */
export function useQaCommand<T = unknown>(schema: z.ZodType<T> = z.any() as z.ZodType<T>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: QaCommand) =>
      api(`${BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.body ?? {},
        schema,
        command: true,
        version: c.version,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['qa'] });
      // Inventory applies instructions asynchronously: refresh once more shortly after.
      setTimeout(() => {
        void client.invalidateQueries({ queryKey: ['qa'] });
        void client.invalidateQueries({ queryKey: ['inv'] });
      }, 2500);
    },
  });
}

const items = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

// -- configuration -------------------------------------------------------------------------------
export const useQualityPolicy = () => useQa(['policy'], '/policy', QualityPolicy);
export const useCheckpointTypes = (status?: string | null) =>
  useQa(['types', status], `/checkpoint-types${qs({ status })}`, items(CheckpointType));
export const useQualityCodes = (codeType?: string | null, status?: string | null) =>
  useQa(
    ['codes', codeType, status],
    `/codes${qs({ code_type: codeType, status })}`,
    items(QualityCode),
  );
export const useCheckpointTemplates = (status?: string | null) =>
  useQa(['templates', status], `/checkpoints${qs({ status })}`, items(CheckpointTemplate));
export const useDelegations = () =>
  useQa(['delegations'], '/delegations', items(ApprovalDelegation));

// -- plans ---------------------------------------------------------------------------------------
export const usePlans = (f: {
  inspectionType?: string | null;
  status?: string | null;
  q?: string;
}) =>
  useQa(
    ['plans', f],
    `/inspection-plans${qs({ inspection_type: f.inspectionType, status: f.status, q: f.q?.trim() })}`,
    items(InspectionPlan),
  );
export const usePlan = (id: string) =>
  useQa(['plan', id], `/inspection-plans/${id}`, InspectionPlanDetail);
export const usePlanVersion = (id: string | null) =>
  useQa(['plan-version', id], id ? `/plan-versions/${id}` : null, PlanVersionDetail);
export const usePlanHistory = (id: string) =>
  useQa(['plan', id, 'history'], `/inspection-plans/${id}/history`, items(QualityTransition));
export const usePlanCheckpoints = (id: string | null) =>
  useQa(
    ['plan', id, 'checkpoints'],
    id ? `/inspection-plans/${id}/checkpoints` : null,
    items(PlanCheckpoint),
  );
export const usePlanResolution = (
  p: {
    inspectionType: string;
    siteId?: string | null;
    itemId?: string | null;
    operationCode?: string | null;
    supplierCode?: string | null;
  },
  enabled = true,
) =>
  useQa(
    ['resolution', p],
    enabled
      ? `/plan-resolution${qs({
          inspection_type: p.inspectionType,
          site_id: p.siteId,
          item_id: p.itemId,
          operation_code: p.operationCode,
          supplier_code: p.supplierCode,
        })}`
      : null,
    items(PlanResolution),
  );

// -- inspections ---------------------------------------------------------------------------------
export interface InspectionFilters {
  siteId?: string | null;
  status?: string | null;
  inspectionType?: string | null;
  result?: string | null;
  itemId?: string | null;
  lotId?: string | null;
  orderId?: string | null;
  open?: boolean;
  q?: string;
}
export const useInspections = (f: InspectionFilters, enabled = true) =>
  useQaPages(
    ['inspections'],
    '/inspections',
    {
      site_id: f.siteId,
      status: f.status,
      inspection_type: f.inspectionType,
      result: f.result,
      item_id: f.itemId,
      lot_id: f.lotId,
      production_order_id: f.orderId,
      open: f.open || undefined,
      q: f.q?.trim(),
    },
    Inspection,
    enabled,
  );
export const useInspection = (id: string) =>
  useQa(['inspection', id], `/inspections/${id}`, InspectionDetail);
export const useInspectionHistory = (id: string) =>
  useQa(['inspection', id, 'history'], `/inspections/${id}/history`, items(QualityTransition));

// -- defects, NCR, CAPA --------------------------------------------------------------------------
export const useDefects = (f: {
  siteId?: string | null;
  status?: string | null;
  severity?: string | null;
  inspectionId?: string | null;
  open?: boolean;
  q?: string;
}) =>
  useQaPages(
    ['defects'],
    '/defects',
    {
      site_id: f.siteId,
      status: f.status,
      severity: f.severity,
      inspection_id: f.inspectionId,
      open: f.open || undefined,
      q: f.q?.trim(),
    },
    QualityDefect,
  );
export const useDefect = (id: string) => useQa(['defect', id], `/defects/${id}`, QualityDefect);

export const useNcrs = (f: {
  siteId?: string | null;
  status?: string | null;
  severity?: string | null;
  open?: boolean;
  overdue?: boolean;
  q?: string;
}) =>
  useQaPages(
    ['ncrs'],
    '/non-conformances',
    {
      site_id: f.siteId,
      status: f.status,
      severity: f.severity,
      open: f.open || undefined,
      overdue: f.overdue || undefined,
      q: f.q?.trim(),
    },
    NonConformance,
  );
export const useNcr = (id: string) => useQa(['ncr', id], `/non-conformances/${id}`, NcrDetail);
export const useNcrHistory = (id: string) =>
  useQa(['ncr', id, 'history'], `/non-conformances/${id}/history`, items(QualityTransition));

export const useCapas = (f: {
  siteId?: string | null;
  status?: string | null;
  open?: boolean;
  overdue?: boolean;
  q?: string;
}) =>
  useQaPages(
    ['capas'],
    '/capa',
    {
      site_id: f.siteId,
      status: f.status,
      open: f.open || undefined,
      overdue: f.overdue || undefined,
      q: f.q?.trim(),
    },
    Capa,
  );
export const useCapa = (id: string) => useQa(['capa', id], `/capa/${id}`, CapaDetail);
export const useCapaHistory = (id: string) =>
  useQa(['capa', id, 'history'], `/capa/${id}/history`, items(QualityTransition));
export const useRca = (id: string | null) =>
  useQa(['rca', id], id ? `/rca/${id}` : null, QualityRca);

// -- batches and approvals -----------------------------------------------------------------------
export const useBatches = (f: {
  siteId?: string | null;
  status?: string | null;
  sync?: string | null;
  q?: string;
}) =>
  useQaPages(
    ['batches'],
    '/batches',
    { site_id: f.siteId, quality_status: f.status, sync_status: f.sync, q: f.q?.trim() },
    BatchQuality,
  );
export const useBatchStatus = (lotId: string | null, siteId?: string | null) =>
  useQa(
    ['batch', lotId, siteId],
    lotId ? `/batches/${lotId}/status${qs({ site_id: siteId })}` : null,
    z.object({ batches: z.array(BatchQuality), decisions: z.array(BatchDecision) }),
  );
export const useBatchHistory = (lotId: string | null) =>
  useQa(['batch', lotId, 'history'], lotId ? `/batches/${lotId}/history` : null, BatchHistory);

/** Quality overlay of lots (traceability views in inventory). */
export function useLotQualitySummary(lotIds: readonly string[]) {
  const { organizationId } = useSession();
  const ids = [...new Set(lotIds)].sort();
  return useQuery({
    queryKey: ['qa', organizationId, 'lot-summary', ids],
    enabled: Boolean(organizationId) && ids.length > 0,
    queryFn: () =>
      api(`${BASE}/batches/quality-summary`, {
        method: 'POST',
        body: { lot_ids: ids },
        schema: items(LotQualitySummary),
      }),
  });
}

export const useApprovals = (f: {
  siteId?: string | null;
  status?: string | null;
  subjectType?: string | null;
  mine?: boolean;
}) =>
  useQaPages(
    ['approvals'],
    '/approvals',
    { site_id: f.siteId, status: f.status, subject_type: f.subjectType, mine: f.mine || undefined },
    ApprovalRequest,
  );
export const usePendingApprovals = () =>
  useQa(['approvals', 'pending'], '/approvals/pending', items(ApprovalRequest));
export const useApproval = (id: string | null) =>
  useQa(['approval', id], id ? `/approvals/${id}` : null, ApprovalDetail);

// -- dashboard and reports -----------------------------------------------------------------------
export interface QaReportParams {
  siteId?: string | null;
  from?: string;
  to?: string;
  inspectionType?: string | null;
  supplierCode?: string | null;
}
const reportQs = (p: QaReportParams) =>
  qs({
    site_id: p.siteId,
    from: p.from,
    to: p.to,
    inspection_type: p.inspectionType,
    supplier_code: p.supplierCode,
  });
export const useQualityDashboard = (p: QaReportParams) =>
  useQa(['dashboard', p], `/dashboard${reportQs(p)}`, QualityDashboard);

export const QUALITY_REPORTS = {
  'inspection-performance': 'Inspection performance (pass rate, first-pass yield)',
  'defect-analysis': 'Defect analysis (Pareto, DPU, DPMO)',
  'non-conformance': 'Non-conformances (aging, cycle time)',
  'capa-performance': 'CAPA performance (on time, effectiveness)',
  'batch-quality': 'Batch quality (holds, releases, rejections)',
  'supplier-quality': 'Supplier quality (acceptance, defects)',
  'production-quality': 'Production quality (by operation)',
} as const;
export type QualityReportName = keyof typeof QUALITY_REPORTS;
export const useQualityReport = (name: QualityReportName, p: QaReportParams) =>
  useQa(['report', name, p], `/reports/${name}${reportQs(p)}`, QualityReport);
