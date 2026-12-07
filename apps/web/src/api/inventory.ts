/**
 * Server state for Inventory & Materials Management
 * (docs/DEV_SECTIONS/E-inventory-materials-management.md §7).
 *
 * Every inventory query is keyed under 'inv' and every inventory command invalidates that
 * prefix: one posting moves balances, availability, lots, reservations, consumption, reports and
 * the dashboard together.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  AgingRow,
  AvailabilityCheckResult,
  CompatiblePart,
  LookupResult,
  SerialNumberDetail,
  type AvailabilityCheckBody,
  ConsumptionRecord,
  ConsumptionRecordDetail,
  ConsumptionReportRow,
  ExpiryReportRow,
  InventoryDashboard,
  InventoryItem,
  InventoryItemDetail,
  InventoryLot,
  InventoryPolicy,
  ItemCompatibility,
  ItemSupplier,
  LedgerEntry,
  LotTraceability,
  MaterialReservation,
  MaterialReservationDetail,
  MovementReportRow,
  ReorderRow,
  ReportResult,
  SerialNumber,
  StockAdjustment,
  StockAdjustmentDetail,
  StockBalance,
  StockMovement,
  StockMovementDetail,
  StockSummaryRow,
  StorageLocation,
  TurnoverRow,
  Uom,
  UomConversion,
  ValuationRow,
  VarianceRow,
  Warehouse,
  page,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const BASE = '/api/v1/inventory';

export const qs = (params: Record<string, string | number | boolean | null | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Inventory query keyed by organization; enabled only with an active organization. */
export function useInv<T>(key: unknown[], path: string | null, schema: z.ZodType<T>) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: ['inv', organizationId, ...key],
    queryFn: () => api(`${BASE}${path}`, { schema }),
    enabled: Boolean(organizationId) && path !== null,
  });
}

/** Cursor-paged inventory list ("load more"). */
export function useInvPages<T>(
  key: unknown[],
  path: string,
  params: Record<string, string | number | boolean | null | undefined>,
  item: z.ZodType<T>,
) {
  const { organizationId } = useSession();
  const schema = page(item);
  return useInfiniteQuery({
    queryKey: ['inv', organizationId, ...key, params],
    enabled: Boolean(organizationId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(`${BASE}${path}${qs({ ...params, cursor: pageParam })}`, { schema }),
    getNextPageParam: (last) => last.next_cursor,
  });
}

export interface InvCommand {
  path: string;
  method?: 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  version?: number;
}

/** Any inventory command; refreshes every inventory view on success. */
export function useInvCommand<T = unknown>(schema: z.ZodType<T> = z.any() as z.ZodType<T>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (c: InvCommand) =>
      api(`${BASE}${c.path}`, {
        method: c.method ?? 'POST',
        body: c.body ?? {},
        schema,
        command: true,
        version: c.version,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['inv'] }),
  });
}

// -- dashboard and settings ----------------------------------------------------------------------
export const useInventoryDashboard = (siteId: string | null) =>
  useInv(['dashboard', siteId], `/dashboard${qs({ site_id: siteId })}`, InventoryDashboard);
export const usePolicy = () => useInv(['policy'], '/policy', InventoryPolicy);
export const useUoms = () => useInv(['uoms'], '/uoms', z.array(Uom));
export const useConversions = () =>
  useInv(['conversions'], '/uom-conversions', z.array(UomConversion));
const ConvertResult = z.object({
  item_id: z.string(),
  quantity: z.string(),
  from: z.string(),
  to: z.string(),
  factor: z.string(),
  result: z.string(),
});
/** Unit conversion for one item; runs once item, quantity and source unit are filled. */
export const useConvert = (a: {
  itemId: string | null;
  quantity: string;
  from: string;
  to: string;
}) =>
  useInv(
    ['convert', a],
    a.itemId && a.from.trim() && Number(a.quantity) > 0
      ? `/convert${qs({ item_id: a.itemId, quantity: a.quantity.trim(), from: a.from.trim(), to: a.to.trim() })}`
      : null,
    ConvertResult,
  );

// -- items ---------------------------------------------------------------------------------------
export interface InventoryItemFilters {
  q?: string;
  itemType?: string | null;
  siteId?: string | null;
  stockState?: string | null;
}
export const useInventoryItems = (f: InventoryItemFilters) =>
  useInvPages(
    ['items'],
    '/items',
    {
      q: f.q?.trim(),
      item_type: f.itemType,
      site_id: f.siteId,
      stock_state: f.stockState,
      limit: 50,
    },
    InventoryItem,
  );
export const useInventoryItem = (id: string) =>
  useInv(['item', id], `/items/${id}`, InventoryItemDetail);
export const useItemSuppliers = (id: string) =>
  useInv(['item', id, 'suppliers'], `/items/${id}/suppliers`, z.array(ItemSupplier));
export const useItemCompatibility = (id: string) =>
  useInv(['item', id, 'compatibility'], `/items/${id}/compatibility`, z.array(ItemCompatibility));

// -- warehouses ----------------------------------------------------------------------------------
export const useWarehouses = (siteId?: string | null) =>
  useInv(
    ['warehouses', siteId ?? null],
    `/warehouses${qs({ site_id: siteId })}`,
    z.array(Warehouse),
  );
export const useLocations = (warehouseId: string | null) =>
  useInv(
    ['locations', warehouseId],
    warehouseId ? `/warehouses/${warehouseId}/locations` : null,
    z.array(StorageLocation),
  );

// -- stock ---------------------------------------------------------------------------------------
export interface StockFilters {
  siteId?: string | null;
  warehouseId?: string | null;
  locationId?: string | null;
  itemId?: string | null;
  lotId?: string | null;
  status?: string | null;
  q?: string;
}
export const useStock = (f: StockFilters) =>
  useInvPages(
    ['stock'],
    '/stock',
    {
      site_id: f.siteId,
      warehouse_id: f.warehouseId,
      location_id: f.locationId,
      item_id: f.itemId,
      lot_id: f.lotId,
      stock_status: f.status,
      q: f.q?.trim(),
      limit: 100,
    },
    StockBalance,
  );
export const useLedger = (f: {
  siteId?: string | null;
  itemId?: string | null;
  lotId?: string | null;
}) =>
  useInvPages(
    ['ledger'],
    '/ledger',
    { site_id: f.siteId, item_id: f.itemId, lot_id: f.lotId, limit: 100 },
    LedgerEntry,
  );

// -- movements -----------------------------------------------------------------------------------
export interface MovementFilters {
  siteId?: string | null;
  type?: string | null;
  status?: string | null;
  itemId?: string | null;
  reference?: string;
}
export const useMovements = (f: MovementFilters) =>
  useInvPages(
    ['movements'],
    '/movements',
    {
      site_id: f.siteId,
      movement_type: f.type,
      status: f.status,
      item_id: f.itemId,
      reference: f.reference?.trim(),
      limit: 50,
    },
    StockMovement,
  );
export const useMovement = (id: string | null) =>
  useInv(['movement', id], id ? `/movements/${id}` : null, StockMovementDetail);

// -- lots and serials ----------------------------------------------------------------------------
export const useLots = (f: {
  q?: string;
  itemId?: string | null;
  expiry?: string | null;
  status?: string | null;
}) =>
  useInvPages(
    ['lots'],
    '/lots',
    {
      q: f.q?.trim(),
      item_id: f.itemId,
      expiry_state: f.expiry,
      quality_status: f.status,
      limit: 50,
    },
    InventoryLot,
  );
export const useLot = (id: string | null) =>
  useInv(['lot', id], id ? `/lots/${id}` : null, InventoryLot);
export const useTraceability = (id: string | null) =>
  useInv(['lot', id, 'trace'], id ? `/lots/${id}/traceability` : null, LotTraceability);
export const useSerials = (f: { q?: string; itemId?: string | null; status?: string | null }) =>
  useInvPages(
    ['serials'],
    '/serials',
    { q: f.q?.trim(), item_id: f.itemId, status: f.status, limit: 50 },
    SerialNumber,
  );

// -- reservations, consumption, adjustments ------------------------------------------------------
export const useReservations = (f: {
  siteId?: string | null;
  status?: string | null;
  q?: string;
}) =>
  useInvPages(
    ['reservations'],
    '/reservations',
    { site_id: f.siteId, status: f.status, q: f.q?.trim(), limit: 50 },
    MaterialReservation,
  );
export const useReservation = (id: string | null) =>
  useInv(['reservation', id], id ? `/reservations/${id}` : null, MaterialReservationDetail);
export const useItemReservations = (itemId: string) =>
  useInvPages(
    ['item', itemId, 'reservations'],
    `/items/${itemId}/reservations`,
    { limit: 50 },
    MaterialReservation,
  );
export const useSerial = (id: string | null) =>
  useInv(['serial', id], id ? `/serials/${id}` : null, SerialNumberDetail);

/** Every item, lot or serial whose code (or barcode / identifier) is exactly `code`. */
export const useLookup = (code: string) =>
  useInv(
    ['lookup', code],
    code.trim() ? `/lookup${qs({ code: code.trim() })}` : null,
    LookupResult,
  );
/** Spare parts that fit a machine (by machine or its category), with free stock. */
export const useCompatibleParts = (machineId: string | null) =>
  useInv(
    ['compatible-parts', machineId],
    machineId ? `/compatible-parts${qs({ machine_id: machineId })}` : null,
    z.array(CompatiblePart),
  );
/** Free stock against required quantities (a read sent as POST: it carries the lines). */
export function useAvailabilityCheck() {
  return useMutation({
    mutationFn: (body: AvailabilityCheckBody) =>
      api(`${BASE}/availability-check`, {
        method: 'POST',
        body,
        schema: AvailabilityCheckResult,
      }),
  });
}

export const useConsumptionRecords = (f: {
  siteId?: string | null;
  status?: string | null;
  q?: string;
}) =>
  useInvPages(
    ['consumption'],
    '/consumption',
    { site_id: f.siteId, status: f.status, q: f.q?.trim(), limit: 50 },
    ConsumptionRecord,
  );
export const useConsumptionRecord = (id: string | null) =>
  useInv(['consumption', id], id ? `/consumption/${id}` : null, ConsumptionRecordDetail);
export const useAdjustments = (f: { siteId?: string | null; status?: string | null }) =>
  useInvPages(
    ['adjustments'],
    '/adjustments',
    { site_id: f.siteId, status: f.status, limit: 50 },
    StockAdjustment,
  );
export const useAdjustment = (id: string | null) =>
  useInv(['adjustment', id], id ? `/adjustments/${id}` : null, StockAdjustmentDetail);

// -- reports -------------------------------------------------------------------------------------
export const REPORTS = {
  'stock-summary': { label: 'Stock summary', row: StockSummaryRow },
  'stock-valuation': { label: 'Stock valuation', row: ValuationRow },
  'stock-movements': { label: 'Stock movements', row: MovementReportRow },
  'material-consumption': { label: 'Material consumption', row: ConsumptionReportRow },
  expiry: { label: 'Expiry', row: ExpiryReportRow },
  'stock-aging': { label: 'Stock aging', row: AgingRow },
  turnover: { label: 'Turnover', row: TurnoverRow },
  reorder: { label: 'Reorder', row: ReorderRow },
  variance: { label: 'Variance', row: VarianceRow },
} as const;
export type ReportName = keyof typeof REPORTS;

export function useReport<N extends ReportName>(
  name: N,
  params: {
    siteId?: string | null;
    itemType?: string | null;
    from?: string | null;
    to?: string | null;
  },
) {
  return useInv(
    ['report', name, params],
    `/reports/${name}${qs({ site_id: params.siteId, item_type: params.itemType, from: params.from, to: params.to })}`,
    ReportResult(REPORTS[name].row) as unknown as z.ZodType<{
      rows: z.infer<(typeof REPORTS)[N]['row']>[];
      generated_at: string;
      truncated: boolean;
    }>,
  );
}

/** CSV of a report's rows (flattened one level) for download. */
export function toCsv(rows: readonly Record<string, unknown>[]): string {
  const flat = rows.map((r) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
          if (v2 === null || typeof v2 !== 'object')
            out[`${k}.${k2}`] = v2 === null ? '' : String(v2);
        }
      } else if (!Array.isArray(v)) {
        out[k] = v === null || v === undefined ? '' : String(v);
      }
    }
    return out;
  });
  const headers = [...new Set(flat.flatMap((r) => Object.keys(r)))];
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  return [
    headers.join(','),
    ...flat.map((r) => headers.map((h) => esc(r[h] ?? '')).join(',')),
  ].join('\n');
}
