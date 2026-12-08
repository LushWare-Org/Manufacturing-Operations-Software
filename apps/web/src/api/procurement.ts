/**
 * Server state for Procurement Management (docs/DEV_SECTIONS/H-procurement-management.md §3, §7).
 *
 * Every procurement query is keyed under 'proc' and every procurement command invalidates that
 * prefix: one decision moves the document, approvals, the dashboard and the linked documents
 * together. Goods receipts are posted by inventory asynchronously, so receipt commands refresh
 * procurement and inventory views once more shortly after.
 *
 * Responses are typed with the view interfaces of @mom/contracts (the service compiles against
 * the same interfaces; its integration tests check the shapes).
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import type {
  ApprovalAuthority,
  ApprovalRule,
  ApprovalRuleResolution,
  CommercialTerm,
  DemandSignal,
  Discrepancy,
  ExchangeRate,
  GoodsReceipt,
  GoodsReceiptDetail,
  OpenRequisitionLine,
  PriceHistoryEntry,
  ProcurementApproval,
  ProcurementDashboard,
  ProcurementDelegation,
  ProcurementPolicy,
  ProcurementReport,
  ProcurementReportKind,
  ProcurementTimeline,
  PurchaseCategory,
  PurchaseOrder,
  PurchaseOrderDetail,
  QuotationComparison,
  QuotationDetail,
  ReceivingLine,
  Requisition,
  RequisitionDetail,
  Rfq,
  RfqDetail,
  SourcingDecisionDetail,
  Supplier,
  SupplierCommunication,
  SupplierDelivery,
  SupplierDeliveryDetail,
  SupplierDetail,
  SupplierItem,
  SupplierPerformance,
  TaxCode,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

export const PROC_BASE = '/api/v1/procurement';

type Params = Record<string, string | number | boolean | null | undefined>;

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
interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

/** Procurement query keyed by organization; enabled only with an active organization. */
export function useProc<T>(key: unknown[], path: string | null) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['proc', organizationId, ...key],
    queryFn: () => api(`${PROC_BASE}${path}`, { schema: typed<T>() }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

/** Cursor-paged procurement list ("load more"). */
export function useProcPages<T>(key: string, path: string, params: Params, enabled = true) {
  const { organizationId } = useSession();
  return useInfiniteQuery({
    queryKey: ['proc', organizationId, key, params],
    enabled: enabled && Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${PROC_BASE}${path}${qs({ ...params, cursor: pageParam })}`, {
        schema: typed<Paged<T>>(),
      }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface ProcCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  version?: number;
}

/** Any procurement command; refreshes every procurement view (and inventory's shortly after). */
export function useProcCommand() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: ProcCommand) =>
      api(`${PROC_BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.method === 'DELETE' ? undefined : (c.body ?? {}),
        schema: typed<{ id?: string; version?: number } & Record<string, unknown>>(),
        command: true,
        version: c.version,
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['proc'] });
      // Inventory answers posting instructions asynchronously: refresh once more shortly after.
      setTimeout(() => {
        void client.invalidateQueries({ queryKey: ['proc'] });
        void client.invalidateQueries({ queryKey: ['inv'] });
      }, 2500);
    },
  });
}

// -- dashboard, reports and history -------------------------------------------------------------
export const useProcurementDashboard = (siteId: string | null) =>
  useProc<ProcurementDashboard>(['dashboard', siteId], `/dashboard${qs({ site_id: siteId })}`);
export const useProcurementReport = (
  kind: ProcurementReportKind,
  f: {
    from?: string | null;
    to?: string | null;
    siteId?: string | null;
    supplierId?: string | null;
    categoryId?: string | null;
    departmentId?: string | null;
    itemId?: string | null;
  },
) =>
  useProc<ProcurementReport>(
    ['report', kind, f],
    `/reports/${kind}${qs({
      from: f.from,
      to: f.to,
      site_id: f.siteId,
      supplier_id: f.supplierId,
      category_id: f.categoryId,
      department_id: f.departmentId,
      item_id: f.itemId,
    })}`,
  );
export const usePriceHistory = (f: { itemId?: string | null; supplierId?: string | null }) =>
  useProc<PriceHistoryEntry[]>(
    ['prices', f],
    f.itemId || f.supplierId
      ? `/price-history${qs({ item_id: f.itemId, supplier_id: f.supplierId })}`
      : null,
  );
export const useTimeline = (type: string | null, id: string | null) =>
  useProc<ProcurementTimeline>(
    ['timeline', type, id],
    type && id ? `/timeline${qs({ type, id })}` : null,
  );

// -- configuration -------------------------------------------------------------------------------
export const useProcurementPolicy = () => useProc<ProcurementPolicy>(['policy'], '/policy');
export const useCategories = (status?: string | null) =>
  useProc<PurchaseCategory[]>(['categories', status], `/categories${qs({ status })}`);
export const useTerms = (type?: string | null) =>
  useProc<CommercialTerm[]>(['terms', type], `/terms${qs({ type })}`);
export const useTaxCodes = () => useProc<TaxCode[]>(['tax-codes'], '/tax-codes');
export const useExchangeRates = () => useProc<ExchangeRate[]>(['rates'], '/exchange-rates');
export const useApprovalRules = () => useProc<ApprovalRule[]>(['rules'], '/approval-rules');
/** Which approval rule (or policy default) applies to a document with these attributes. */
export const useApprovalRuleResolve = (params: Params | null) =>
  useProc<ApprovalRuleResolution>(
    ['rule-resolve', params],
    params ? `/approval-rules/resolve${qs(params)}` : null,
  );
export const useApprovalAuthorities = () =>
  useProc<ApprovalAuthority[]>(['authorities'], '/approval-authorities');
export const useProcDelegations = () =>
  useProc<ProcurementDelegation[]>(['delegations'], '/delegations');

// -- suppliers -----------------------------------------------------------------------------------
export const useSuppliers = (f: {
  status?: string | null;
  risk?: string | null;
  orderable?: boolean;
  q?: string;
}) =>
  useProcPages<Supplier>('suppliers', '/suppliers', {
    status: f.status,
    risk_level: f.risk,
    orderable: f.orderable,
    q: f.q?.trim(),
  });
export const useSupplier = (id: string) =>
  useProc<SupplierDetail>(['supplier', id], `/suppliers/${id}`);
export const useSupplierPerformance = (id: string) =>
  useProc<SupplierPerformance>(['supplier', id, 'performance'], `/suppliers/${id}/performance`);
export const useSupplierItems = (f: { supplierId?: string | null; itemId?: string | null }) =>
  useProc<SupplierItem[]>(
    ['supplier-items', f],
    f.supplierId || f.itemId
      ? `/supplier-items${qs({ supplier_id: f.supplierId, item_id: f.itemId })}`
      : null,
  );
export const useCommunications = (f: { supplierId?: string | null; relatedId?: string | null }) =>
  useProc<SupplierCommunication[]>(
    ['communications', f],
    f.supplierId || f.relatedId
      ? `/supplier-communications${qs({ supplier_id: f.supplierId, related_id: f.relatedId })}`
      : null,
  );

// -- demand and requisitions ---------------------------------------------------------------------
export const useDemandSignals = (f: { siteId?: string | null; status?: string | null }) =>
  useProcPages<DemandSignal>('signals', '/demand-signals', {
    site_id: f.siteId,
    status: f.status,
  });
export const useRequisitions = (f: {
  siteId?: string | null;
  status?: string | null;
  mine?: boolean;
  q?: string;
}) =>
  useProcPages<Requisition>('requisitions', '/requisitions', {
    site_id: f.siteId,
    status: f.status,
    mine: f.mine || undefined,
    q: f.q?.trim(),
  });
export const useRequisition = (id: string) =>
  useProc<RequisitionDetail>(['requisition', id], `/requisitions/${id}`);
export const useOpenRequisitionLines = (siteId: string | null, supplierId?: string | null) =>
  useProc<OpenRequisitionLine[]>(
    ['open-req-lines', siteId, supplierId],
    siteId ? `/requisition-lines/open${qs({ site_id: siteId, supplier_id: supplierId })}` : null,
  );

// -- sourcing ------------------------------------------------------------------------------------
export const useRfqs = (f: { siteId?: string | null; status?: string | null; q?: string }) =>
  useProcPages<Rfq>('rfqs', '/rfqs', { site_id: f.siteId, status: f.status, q: f.q?.trim() });
export const useRfq = (id: string) => useProc<RfqDetail>(['rfq', id], `/rfqs/${id}`);
export const useComparison = (id: string, enabled: boolean) =>
  useProc<QuotationComparison>(
    ['rfq', id, 'comparison'],
    enabled ? `/rfqs/${id}/comparison` : null,
  );
export const useQuotation = (id: string | null) =>
  useProc<QuotationDetail>(['quotation', id], id ? `/quotations/${id}` : null);
export const useSourcingDecision = (id: string | null) =>
  useProc<SourcingDecisionDetail>(['decision', id], id ? `/sourcing-decisions/${id}` : null);

// -- approvals -----------------------------------------------------------------------------------
export const useProcApprovals = (f: {
  status?: string | null;
  subjectType?: string | null;
  mine?: boolean;
}) =>
  useProcPages<ProcurementApproval>('approvals', '/approvals', {
    status: f.status,
    subject_type: f.subjectType,
    mine: f.mine || undefined,
  });

// -- purchase orders -----------------------------------------------------------------------------
export const usePurchaseOrders = (f: {
  siteId?: string | null;
  status?: string | null;
  supplierId?: string | null;
  open?: boolean;
  q?: string;
}) =>
  useProcPages<PurchaseOrder>('orders', '/purchase-orders', {
    site_id: f.siteId,
    status: f.status,
    supplier_id: f.supplierId,
    open: f.open || undefined,
    q: f.q?.trim(),
  });
export const usePurchaseOrder = (id: string) =>
  useProc<PurchaseOrderDetail>(['order', id], `/purchase-orders/${id}`);

// -- deliveries and receipts ---------------------------------------------------------------------
export const useDeliveries = (f: {
  siteId?: string | null;
  status?: string | null;
  purchaseOrderId?: string | null;
  delayed?: boolean;
  open?: boolean;
}) =>
  useProcPages<SupplierDelivery>('deliveries', '/deliveries', {
    site_id: f.siteId,
    status: f.status,
    purchase_order_id: f.purchaseOrderId,
    delayed: f.delayed || undefined,
    open: f.open || undefined,
  });
export const useDelivery = (id: string) =>
  useProc<SupplierDeliveryDetail>(['delivery', id], `/deliveries/${id}`);
export const useDiscrepancies = (f: {
  siteId?: string | null;
  status?: string | null;
  purchaseOrderId?: string | null;
}) =>
  useProcPages<Discrepancy>('discrepancies', '/discrepancies', {
    site_id: f.siteId,
    status: f.status,
    purchase_order_id: f.purchaseOrderId,
  });
export const useGoodsReceipts = (f: {
  siteId?: string | null;
  status?: string | null;
  purchaseOrderId?: string | null;
  exceptions?: boolean;
  q?: string;
}) =>
  useProcPages<GoodsReceipt>('receipts', '/goods-receipts', {
    site_id: f.siteId,
    status: f.status,
    purchase_order_id: f.purchaseOrderId,
    exceptions: f.exceptions || undefined,
    q: f.q?.trim(),
  });
export const useGoodsReceipt = (id: string) =>
  useProc<GoodsReceiptDetail>(['receipt', id], `/goods-receipts/${id}`);
export const useReceivingLines = (siteId: string | null, q?: string) =>
  useProc<ReceivingLine[]>(
    ['receiving-lines', siteId, q],
    siteId ? `/receiving-lines${qs({ site_id: siteId, q: q?.trim() })}` : null,
  );
