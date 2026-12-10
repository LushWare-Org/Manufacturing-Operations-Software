/**
 * Server state for Production Management (docs/DEV_SECTIONS/B-production-management.md):
 * BOMs and routings (product-definition), work centers and workstations (resources),
 * production orders, work orders, records, WIP and the dashboard (production).
 *
 * Every mutation invalidates the production queries it can affect: recording output
 * changes the work order, its operation, the order's progress and WIP at once.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  Bom,
  BomExplosion,
  OrderMaterial,
  OrderOperation,
  OrderProgress,
  ProductionDashboard,
  ProductionLine,
  ProductionOrder,
  ProductionPolicy,
  ProductionRecord,
  ReleaseRequest,
  RecordResult,
  Routing,
  StateTransition,
  ValidationReport,
  WhereUsedEntry,
  WipRow,
  WorkCenter,
  WorkOrder,
  Workstation,
  WorkstationPlanningLoad,
  page,
  type BomLineInput,
  type CreateBomBody,
  type CreateProductionLineBody,
  type CreateProductionOrderBody,
  type CreateRoutingBody,
  type CreateWorkCenterBody,
  type CreateWorkOrderBody,
  type CreateWorkstationBody,
  type DefinitionAction,
  type DefinitionStatus,
  type DuplicateBomBody,
  type DuplicateRoutingBody,
  type OperationAction,
  type OrderAction,
  type RecordProductionBody,
  type ResourceAction,
  type RoutingOperationInput,
  type SetDependenciesBody,
  type UpdateBomBody,
  type UpdateBomLineBody,
  type UpdateProductionLineBody,
  type UpdateProductionOrderBody,
  type UpdateProductionPolicyBody,
  type UpdateRoutingBody,
  type UpdateRoutingOperationBody,
  type UpdateWorkCenterBody,
  type UpdateWorkstationBody,
  type UpdateWorkOrderBody,
  type WipGroupBy,
  type WorkOrderAction,
  type WorkstationAction,
  type WorkstationAvailability,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const query = (params: Record<string, string | number | boolean | null | undefined>) => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
};

/** Query keyed by organization, enabled only with an active organization. */
function useTenantQuery<T>(key: unknown[], fn: () => Promise<T>, enabled = true) {
  const { organizationId } = useSession();
  return useQuery({
    queryKey: [key[0], organizationId, ...key.slice(1)],
    queryFn: fn,
    enabled: Boolean(organizationId) && enabled,
  });
}

function useInvalidatingMutation<V, R>(fn: (variables: V) => Promise<R>, keys: string[]) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () =>
      Promise.all(keys.map((k) => client.invalidateQueries({ queryKey: [k] }))).then(
        () => undefined,
      ),
  });
}

const PRODUCTION_KEYS = [
  'production-orders',
  'production-order',
  'work-orders',
  'production-records',
  'wip',
  'production-dashboard',
];

// -- resources -----------------------------------------------------------------------------------
export function useWorkCenters(siteId?: string | null) {
  return useTenantQuery(
    ['work-centers', siteId],
    async () =>
      (
        await api(`/api/v1/work-centers${query({ site_id: siteId, limit: 500 })}`, {
          schema: page(WorkCenter),
        })
      ).items,
  );
}

export function useWorkstations(
  filters: {
    siteId?: string | null;
    workCenterId?: string | null;
    productionLineId?: string | null;
  } = {},
) {
  return useTenantQuery(
    ['workstations', filters],
    async () =>
      (
        await api(
          `/api/v1/workstations${query({ site_id: filters.siteId, work_center_id: filters.workCenterId, production_line_id: filters.productionLineId, limit: 500 })}`,
          { schema: page(Workstation) },
        )
      ).items,
  );
}

export function useProductionLines(siteId?: string | null) {
  return useTenantQuery(
    ['production-lines', siteId],
    async () =>
      (
        await api(`/api/v1/production-lines${query({ site_id: siteId, limit: 500 })}`, {
          schema: page(ProductionLine),
        })
      ).items,
  );
}

/** Create a production line, or update one when `line` is given. */
export function useSaveProductionLine() {
  return useInvalidatingMutation(
    (
      input:
        | { create: CreateProductionLineBody }
        | { line: ProductionLine; changes: UpdateProductionLineBody },
    ) =>
      'create' in input
        ? api('/api/v1/production-lines', {
            method: 'POST',
            body: input.create,
            schema: ProductionLine,
            command: true,
          })
        : api(`/api/v1/production-lines/${input.line.id}`, {
            method: 'PATCH',
            body: input.changes,
            schema: ProductionLine,
            command: true,
            version: input.line.version,
          }),
    ['production-lines'],
  );
}

export function useProductionLineAction() {
  return useInvalidatingMutation(
    (input: { line: ProductionLine; action: ResourceAction; reason?: string }) =>
      api(`/api/v1/production-lines/${input.line.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: ProductionLine,
        command: true,
        version: input.line.version,
      }),
    ['production-lines'],
  );
}

export function useUpdateWorkCenter() {
  return useInvalidatingMutation(
    (input: { center: WorkCenter; changes: UpdateWorkCenterBody }) =>
      api(`/api/v1/work-centers/${input.center.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: WorkCenter,
        command: true,
        version: input.center.version,
      }),
    ['work-centers'],
  );
}

export function useUpdateWorkstation() {
  return useInvalidatingMutation(
    (input: { station: Workstation; changes: UpdateWorkstationBody }) =>
      api(`/api/v1/workstations/${input.station.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Workstation,
        command: true,
        version: input.station.version,
      }),
    ['workstations', 'work-centers', 'workstation-history'],
  );
}

/** Planning's bookings on a workstation from the published schedules (next 14 days). */
export function useWorkstationPlanningLoad(id: string | null) {
  return useTenantQuery(
    ['workstation-planning-load', id],
    () => api(`/api/v1/workstations/${id}/planning-load`, { schema: WorkstationPlanningLoad }),
    Boolean(id),
  );
}

export function useWorkstationHistory(id: string | null) {
  return useTenantQuery(
    ['workstation-history', id],
    () => api(`/api/v1/workstations/${id}/history`, { schema: z.array(StateTransition) }),
    Boolean(id),
  );
}

export function useCreateWorkCenter() {
  return useInvalidatingMutation(
    (body: CreateWorkCenterBody) =>
      api('/api/v1/work-centers', { method: 'POST', body, schema: WorkCenter, command: true }),
    ['work-centers'],
  );
}

export function useCreateWorkstation() {
  return useInvalidatingMutation(
    (body: CreateWorkstationBody) =>
      api('/api/v1/workstations', { method: 'POST', body, schema: Workstation, command: true }),
    ['workstations', 'work-centers'],
  );
}

export function useWorkCenterAction() {
  return useInvalidatingMutation(
    (input: { center: WorkCenter; action: ResourceAction; reason?: string }) =>
      api(`/api/v1/work-centers/${input.center.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: WorkCenter,
        command: true,
        version: input.center.version,
      }),
    ['work-centers'],
  );
}

export function useWorkstationAction() {
  return useInvalidatingMutation(
    (input: { station: Workstation; action: WorkstationAction; reason?: string }) =>
      api(`/api/v1/workstations/${input.station.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Workstation,
        command: true,
        version: input.station.version,
      }),
    ['workstations', 'workstation-history'],
  );
}

export function useSetAvailability() {
  return useInvalidatingMutation(
    (input: { station: Workstation; availability: WorkstationAvailability; reason?: string }) =>
      api(`/api/v1/workstations/${input.station.id}/availability`, {
        method: 'POST',
        body: { availability: input.availability, reason: input.reason || null },
        schema: Workstation,
        command: true,
        version: input.station.version,
      }),
    ['workstations', 'workstation-history'],
  );
}

// -- BOMs and routings ---------------------------------------------------------------------------
export interface DefinitionFilters {
  q?: string;
  status?: DefinitionStatus | null;
  itemId?: string | null;
}

export function useBoms(filters: DefinitionFilters, enabled = true) {
  return useTenantQuery(
    ['boms', filters],
    () =>
      api(
        `/api/v1/boms${query({ q: filters.q?.trim(), status: filters.status, item_id: filters.itemId, limit: 200 })}`,
        { schema: page(Bom) },
      ),
    enabled,
  );
}

export function useBom(id: string) {
  return useTenantQuery(['bom', id], () => api(`/api/v1/boms/${id}`, { schema: Bom }));
}

export function useBomRevisions(id: string) {
  return useTenantQuery(['bom', id, 'revisions'], () =>
    api(`/api/v1/boms/${id}/revisions`, { schema: z.array(Bom) }),
  );
}

export function useBomValidation(id: string, enabled: boolean) {
  return useTenantQuery(
    ['bom', id, 'validate'],
    () => api(`/api/v1/boms/${id}/validate`, { schema: ValidationReport }),
    enabled,
  );
}

export function useBomExplosion(id: string, quantity: string) {
  return useTenantQuery(['bom', id, 'explode', quantity], () =>
    api(`/api/v1/boms/${id}/explode${query({ quantity })}`, { schema: BomExplosion }),
  );
}

export function useWhereUsed(itemId: string | null) {
  return useTenantQuery(
    ['where-used', itemId],
    () => api(`/api/v1/items/${itemId}/where-used`, { schema: z.array(WhereUsedEntry) }),
    Boolean(itemId),
  );
}

const BOM_KEYS = ['boms', 'bom', 'where-used'];

export function useCreateBom() {
  return useInvalidatingMutation(
    (body: CreateBomBody) =>
      api('/api/v1/boms', { method: 'POST', body, schema: Bom, command: true }),
    BOM_KEYS,
  );
}

export function useBomLine() {
  return useInvalidatingMutation(
    (
      input: { bom: Bom } & (
        | { add: BomLineInput }
        | { updateLineId: string; changes: UpdateBomLineBody }
        | { removeLineId: string }
      ),
    ) =>
      'add' in input
        ? api(`/api/v1/boms/${input.bom.id}/lines`, {
            method: 'POST',
            body: input.add,
            schema: Bom,
            command: true,
            version: input.bom.version,
          })
        : 'updateLineId' in input
          ? api(`/api/v1/boms/${input.bom.id}/lines/${input.updateLineId}`, {
              method: 'PATCH',
              body: input.changes,
              schema: Bom,
              command: true,
              version: input.bom.version,
            })
          : api(`/api/v1/boms/${input.bom.id}/lines/${input.removeLineId}`, {
              method: 'DELETE',
              schema: Bom,
              command: true,
              version: input.bom.version,
            }),
    BOM_KEYS,
  );
}

export function useBomAction() {
  return useInvalidatingMutation(
    (input: { bom: Bom; action: DefinitionAction; reason?: string }) =>
      api(`/api/v1/boms/${input.bom.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Bom,
        command: true,
        version: input.bom.version,
      }),
    BOM_KEYS,
  );
}

export function useUpdateBom() {
  return useInvalidatingMutation(
    (input: { bom: Bom; changes: UpdateBomBody }) =>
      api(`/api/v1/boms/${input.bom.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Bom,
        command: true,
        version: input.bom.version,
      }),
    BOM_KEYS,
  );
}

export function useDuplicateBom() {
  return useInvalidatingMutation(
    (input: { bom: Bom; body: DuplicateBomBody }) =>
      api(`/api/v1/boms/${input.bom.id}/duplicate`, {
        method: 'POST',
        body: input.body,
        schema: Bom,
        command: true,
      }),
    BOM_KEYS,
  );
}

export function useBomHistory(id: string) {
  return useTenantQuery(['bom', id, 'history'], () =>
    api(`/api/v1/boms/${id}/history`, { schema: z.array(StateTransition) }),
  );
}

export function useNewBomRevision() {
  return useInvalidatingMutation(
    (bom: Bom) =>
      api(`/api/v1/boms/${bom.id}/revisions`, {
        method: 'POST',
        body: {},
        schema: Bom,
        command: true,
      }),
    BOM_KEYS,
  );
}

export function useRoutings(filters: DefinitionFilters, enabled = true) {
  return useTenantQuery(
    ['routings', filters],
    () =>
      api(
        `/api/v1/routings${query({ q: filters.q?.trim(), status: filters.status, item_id: filters.itemId, limit: 200 })}`,
        { schema: page(Routing) },
      ),
    enabled,
  );
}

export function useRouting(id: string) {
  return useTenantQuery(['routing', id], () => api(`/api/v1/routings/${id}`, { schema: Routing }));
}

export function useRoutingRevisions(id: string) {
  return useTenantQuery(['routing', id, 'revisions'], () =>
    api(`/api/v1/routings/${id}/revisions`, { schema: z.array(Routing) }),
  );
}

export function useRoutingValidation(id: string, enabled: boolean) {
  return useTenantQuery(
    ['routing', id, 'validate'],
    () => api(`/api/v1/routings/${id}/validate`, { schema: ValidationReport }),
    enabled,
  );
}

const ROUTING_KEYS = ['routings', 'routing'];

export function useCreateRouting() {
  return useInvalidatingMutation(
    (body: CreateRoutingBody) =>
      api('/api/v1/routings', { method: 'POST', body, schema: Routing, command: true }),
    ROUTING_KEYS,
  );
}

export function useRoutingOperation() {
  return useInvalidatingMutation(
    (
      input: { routing: Routing } & (
        | { add: RoutingOperationInput }
        | { updateOperationId: string; changes: UpdateRoutingOperationBody }
        | { removeOperationId: string }
      ),
    ) =>
      'add' in input
        ? api(`/api/v1/routings/${input.routing.id}/operations`, {
            method: 'POST',
            body: input.add,
            schema: Routing,
            command: true,
            version: input.routing.version,
          })
        : 'updateOperationId' in input
          ? api(`/api/v1/routings/${input.routing.id}/operations/${input.updateOperationId}`, {
              method: 'PATCH',
              body: input.changes,
              schema: Routing,
              command: true,
              version: input.routing.version,
            })
          : api(`/api/v1/routings/${input.routing.id}/operations/${input.removeOperationId}`, {
              method: 'DELETE',
              schema: Routing,
              command: true,
              version: input.routing.version,
            }),
    ROUTING_KEYS,
  );
}

export function useRoutingAction() {
  return useInvalidatingMutation(
    (input: { routing: Routing; action: DefinitionAction; reason?: string }) =>
      api(`/api/v1/routings/${input.routing.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Routing,
        command: true,
        version: input.routing.version,
      }),
    ROUTING_KEYS,
  );
}

export function useUpdateRouting() {
  return useInvalidatingMutation(
    (input: { routing: Routing; changes: UpdateRoutingBody }) =>
      api(`/api/v1/routings/${input.routing.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Routing,
        command: true,
        version: input.routing.version,
      }),
    ROUTING_KEYS,
  );
}

/** Replace the whole dependency graph of a network routing. */
export function useSetRoutingDependencies() {
  return useInvalidatingMutation(
    (input: { routing: Routing; body: SetDependenciesBody }) =>
      api(`/api/v1/routings/${input.routing.id}/dependencies`, {
        method: 'PUT',
        body: input.body,
        schema: Routing,
        command: true,
        version: input.routing.version,
      }),
    ROUTING_KEYS,
  );
}

export function useDuplicateRouting() {
  return useInvalidatingMutation(
    (input: { routing: Routing; body: DuplicateRoutingBody }) =>
      api(`/api/v1/routings/${input.routing.id}/duplicate`, {
        method: 'POST',
        body: input.body,
        schema: Routing,
        command: true,
      }),
    ROUTING_KEYS,
  );
}

export function useRoutingHistory(id: string) {
  return useTenantQuery(['routing', id, 'history'], () =>
    api(`/api/v1/routings/${id}/history`, { schema: z.array(StateTransition) }),
  );
}

export function useNewRoutingRevision() {
  return useInvalidatingMutation(
    (routing: Routing) =>
      api(`/api/v1/routings/${routing.id}/revisions`, {
        method: 'POST',
        body: {},
        schema: Routing,
        command: true,
      }),
    ROUTING_KEYS,
  );
}

// -- production orders ---------------------------------------------------------------------------
export interface OrderFilters {
  siteId?: string | null;
  statuses?: string[];
  q?: string;
  delayed?: boolean;
}

export function useProductionOrders(filters: OrderFilters) {
  return useTenantQuery(['production-orders', filters], () =>
    api(
      `/api/v1/production-orders${query({
        site_id: filters.siteId,
        status: filters.statuses?.join(','),
        q: filters.q?.trim(),
        delayed: filters.delayed ? 'true' : undefined,
        limit: 200,
      })}`,
      { schema: page(ProductionOrder) },
    ),
  );
}

export function useProductionOrder(id: string) {
  return useTenantQuery(
    ['production-order', id],
    () => api(`/api/v1/production-orders/${id}`, { schema: ProductionOrder }),
    Boolean(id),
  );
}

function useOrderPart<T>(id: string, part: string, schema: z.ZodType<T>) {
  return useTenantQuery(
    ['production-order', id, part],
    () => api(`/api/v1/production-orders/${id}/${part}`, { schema }),
    Boolean(id),
  );
}

export const useOrderOperations = (id: string) =>
  useOrderPart(id, 'operations', z.array(OrderOperation));
export const useOrderMaterials = (id: string) =>
  useOrderPart(id, 'materials', z.array(OrderMaterial));
export const useOrderWorkOrders = (id: string) =>
  useOrderPart(id, 'work-orders', z.array(WorkOrder));
export const useOrderRecords = (id: string) =>
  useOrderPart(id, 'records', z.array(ProductionRecord));
export const useOrderProgress = (id: string) => useOrderPart(id, 'progress', OrderProgress);
export const useOrderHistory = (id: string) =>
  useOrderPart(id, 'history', z.array(StateTransition));
export const useOrderWip = (id: string) => useOrderPart(id, 'wip', z.array(WipRow));

export function useCreateProductionOrder() {
  return useInvalidatingMutation(
    (body: CreateProductionOrderBody) =>
      api('/api/v1/production-orders', {
        method: 'POST',
        body,
        schema: ProductionOrder,
        command: true,
      }),
    PRODUCTION_KEYS,
  );
}

export function useUpdateProductionOrder() {
  return useInvalidatingMutation(
    (input: { order: ProductionOrder; changes: UpdateProductionOrderBody }) =>
      api(`/api/v1/production-orders/${input.order.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: ProductionOrder,
        command: true,
        version: input.order.version,
      }),
    PRODUCTION_KEYS,
  );
}

export function useOrderAction() {
  return useInvalidatingMutation(
    (input: { order: ProductionOrder; action: OrderAction; reason?: string }) =>
      api(`/api/v1/production-orders/${input.order.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: ProductionOrder,
        command: true,
        version: input.order.version,
      }),
    PRODUCTION_KEYS,
  );
}

// -- release approval (J §13.1) -------------------------------------------------------------------
export function useProductionPolicy() {
  return useTenantQuery(['production-policy'], () =>
    api('/api/v1/production/policy', { schema: ProductionPolicy }),
  );
}

export function useUpdateProductionPolicy() {
  return useInvalidatingMutation(
    (input: { version: number; body: UpdateProductionPolicyBody }) =>
      api('/api/v1/production/policy', {
        method: 'PUT',
        body: input.body,
        schema: ProductionPolicy,
        command: true,
        version: input.version,
      }),
    ['production-policy'],
  );
}

/** The order's latest release request; null when its release never needed one. */
export const useReleaseRequest = (id: string) =>
  useOrderPart(id, 'release-request', z.object({ release_request: ReleaseRequest.nullable() }));

export function useReleaseRequestAction() {
  return useInvalidatingMutation(
    (input: {
      request: ReleaseRequest;
      action: 'approve' | 'reject' | 'cancel';
      comments?: string;
    }) =>
      api(`/api/v1/production-orders/${input.request.order_id}/release-request/${input.action}`, {
        method: 'POST',
        body: { comments: input.comments || null },
        schema: ReleaseRequest,
        command: true,
      }),
    PRODUCTION_KEYS,
  );
}

export function useOperationAction() {
  return useInvalidatingMutation(
    (input: { operation: OrderOperation; action: OperationAction; reason?: string }) =>
      api(
        `/api/v1/production-orders/${input.operation.order_id}/operations/${input.operation.id}/${input.action}`,
        {
          method: 'POST',
          body: { reason: input.reason || null },
          schema: z.object({ order: ProductionOrder }),
          command: true,
          version: input.operation.version,
        },
      ),
    PRODUCTION_KEYS,
  );
}

// -- work orders and records ---------------------------------------------------------------------
export interface WorkOrderFilters {
  siteId?: string | null;
  workCenterId?: string | null;
  workstationId?: string | null;
  queue?: boolean;
}

export function useWorkOrders(filters: WorkOrderFilters) {
  return useTenantQuery(['work-orders', filters], () =>
    api(
      `/api/v1/work-orders${query({
        site_id: filters.siteId,
        work_center_id: filters.workCenterId,
        workstation_id: filters.workstationId,
        queue: filters.queue ? 'true' : undefined,
        limit: 500,
      })}`,
      { schema: page(WorkOrder) },
    ),
  );
}

export function useCreateWorkOrder() {
  return useInvalidatingMutation(
    (body: CreateWorkOrderBody) =>
      api('/api/v1/work-orders', { method: 'POST', body, schema: WorkOrder, command: true }),
    PRODUCTION_KEYS,
  );
}

export function useUpdateWorkOrder() {
  return useInvalidatingMutation(
    (input: { workOrder: WorkOrder; changes: UpdateWorkOrderBody }) =>
      api(`/api/v1/work-orders/${input.workOrder.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: WorkOrder,
        command: true,
        version: input.workOrder.version,
      }),
    PRODUCTION_KEYS,
  );
}

/** Hand a user-dated work order's dates back to planning (schedule slot, else the order's). */
export function useFollowPlanning() {
  return useInvalidatingMutation(
    (workOrder: WorkOrder) =>
      api(`/api/v1/work-orders/${workOrder.id}/follow-planning`, {
        method: 'POST',
        body: {},
        schema: WorkOrder,
        command: true,
        version: workOrder.version,
      }),
    PRODUCTION_KEYS,
  );
}

export function useWorkOrderAction() {
  return useInvalidatingMutation(
    (input: { workOrder: WorkOrder; action: WorkOrderAction; reason?: string }) =>
      api(`/api/v1/work-orders/${input.workOrder.id}/${input.action.replace('_', '-')}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: WorkOrder,
        command: true,
        version: input.workOrder.version,
      }),
    PRODUCTION_KEYS,
  );
}

/**
 * Record output. The caller passes the idempotency key of the dialog: a retry after a
 * network error replays the same command instead of counting the units twice.
 */
export function useRecordProduction() {
  return useInvalidatingMutation(
    (input: { workOrderId: string; body: RecordProductionBody; idempotencyKey: string }) =>
      api(`/api/v1/work-orders/${input.workOrderId}/records`, {
        method: 'POST',
        body: input.body,
        schema: RecordResult,
        command: true,
        idempotencyKey: input.idempotencyKey,
      }),
    PRODUCTION_KEYS,
  );
}

export function useReverseRecord() {
  return useInvalidatingMutation(
    (input: { record: ProductionRecord; reason: string }) =>
      api(`/api/v1/production-records/${input.record.id}/reverse`, {
        method: 'POST',
        body: { reason: input.reason },
        schema: RecordResult,
        command: true,
      }),
    PRODUCTION_KEYS,
  );
}

// -- WIP and dashboard ---------------------------------------------------------------------------
export function useWip(groupBy: WipGroupBy, siteId?: string | null) {
  return useTenantQuery(['wip', groupBy, siteId], () =>
    api(`/api/v1/wip${query({ group_by: groupBy, site_id: siteId })}`, { schema: z.array(WipRow) }),
  );
}

export function useProductionDashboard(siteId?: string | null) {
  return useTenantQuery(['production-dashboard', siteId], () =>
    api(`/api/v1/production/dashboard${query({ site_id: siteId })}`, {
      schema: ProductionDashboard,
    }),
  );
}
