/**
 * WIP and dashboard queries (docs/DEV_SECTIONS/B §4.6). Everything is derived from the
 * operation counters and open work orders of active orders (released, in progress, on
 * hold) inside the caller's plant scope (RLS).
 */
import Decimal from 'decimal.js';
import type { ProductionDashboard, WipGroupBy, WipRow } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { Execution } from '../domain/execution';
import { ACTIVE } from '../domain/order';
import { OPEN_WORK_ORDER } from '../domain/work-order';
import {
  OrderRepository,
  ReferenceRepository,
  SnapshotRepository,
  WorkOrderRepository,
} from '../infrastructure/repositories';
import { orderItem, orderView } from './common';

const ZERO = new Decimal(0);

interface Bucket {
  key: string;
  code: string;
  name: string;
  siteId: string | null;
  context: string | null;
  uom: string | null;
  awaiting: Decimal;
  rework: Decimal;
  notStarted: Decimal;
  assignedOpen: Decimal;
  running: number;
  open: number;
  orders: Set<string>;
}

function bucket(
  map: Map<string, Bucket>,
  init: Omit<
    Bucket,
    'awaiting' | 'rework' | 'notStarted' | 'assignedOpen' | 'running' | 'open' | 'orders'
  >,
): Bucket {
  let b = map.get(init.key);
  if (!b) {
    b = {
      ...init,
      awaiting: ZERO,
      rework: ZERO,
      notStarted: ZERO,
      assignedOpen: ZERO,
      running: 0,
      open: 0,
      orders: new Set(),
    };
    map.set(init.key, b);
  }
  return b;
}

function row(b: Bucket): WipRow {
  return {
    key: b.key,
    code: b.code,
    name: b.name,
    site_id: b.siteId,
    context: b.context,
    awaiting_quantity: b.awaiting.toFixed(),
    rework_quantity: b.rework.toFixed(),
    in_process_quantity: b.awaiting.plus(b.rework).toFixed(),
    not_started_quantity: b.notStarted.toFixed(),
    assigned_open_quantity: b.assignedOpen.toFixed(),
    running_work_orders: b.running,
    open_work_orders: b.open,
    orders: b.orders.size,
    uom: b.uom,
  };
}

/** Executions of active orders (optionally one order / one plant). */
async function activeExecutions(
  db: Queryable,
  filter: { siteId?: string; orderId?: string },
): Promise<Execution[]> {
  const orders = filter.orderId
    ? [...(await new OrderRepository(db).byIds([filter.orderId])).values()]
    : await new OrderRepository(db).list({
        limit: 10_000,
        siteId: filter.siteId,
        statuses: ACTIVE,
      });
  const ids = orders.map((o) => o.id);
  const snapshots = new SnapshotRepository(db);
  // One query at a time: a transaction client cannot run queries concurrently.
  const operations = await snapshots.operations(ids);
  const dependencies = await snapshots.dependencies(ids);
  const workOrders = await new WorkOrderRepository(db).byOrders(ids);
  return orders.map(
    (o) =>
      new Execution(
        o,
        operations.filter((op) => op.orderId === o.id),
        dependencies.filter((d) => d.orderId === o.id),
        workOrders.filter((w) => w.orderId === o.id),
      ),
  );
}

export async function wip(
  db: Queryable,
  groupBy: WipGroupBy | 'work_center',
  filter: { siteId?: string; orderId?: string },
): Promise<WipRow[]> {
  const executions = await activeExecutions(db, filter);
  const refs = new ReferenceRepository(db);
  const allOps = executions.flatMap((e) => e.operations);
  const allWos = executions
    .flatMap((e) => e.workOrders)
    .filter((w) => OPEN_WORK_ORDER.includes(w.status));
  const centers = await refs.workCenters(allOps.map((o) => o.def.workCenterId));
  const stations = await refs.workstations(
    allWos.flatMap((w) => (w.workstationId ? [w.workstationId] : [])),
  );
  const sites = new Map<string, { code: string; name: string }>();
  for (const id of new Set(executions.map((e) => e.order.siteId))) {
    const site = await refs.site(id);
    if (site) sites.set(id, site);
  }

  const buckets = new Map<string, Bucket>();
  for (const exec of executions) {
    const o = exec.order;
    for (const op of exec.operations) {
      let b: Bucket;
      switch (groupBy) {
        case 'operation':
          b = bucket(buckets, {
            key: op.id,
            code: op.code,
            name: op.def.name,
            siteId: o.siteId,
            context: o.orderNumber,
            uom: o.uom,
          });
          break;
        case 'order':
          b = bucket(buckets, {
            key: o.id,
            code: o.orderNumber,
            name: o.itemName,
            siteId: o.siteId,
            context: o.itemCode,
            uom: o.uom,
          });
          break;
        case 'product':
          b = bucket(buckets, {
            key: o.itemId,
            code: o.itemCode,
            name: o.itemName,
            siteId: null,
            context: null,
            uom: o.uom,
          });
          break;
        case 'plant': {
          const site = sites.get(o.siteId);
          b = bucket(buckets, {
            key: o.siteId,
            code: site?.code ?? '?',
            name: site?.name ?? 'Unknown plant',
            siteId: o.siteId,
            context: null,
            uom: null,
          });
          break;
        }
        case 'work_center': {
          const wc = centers.get(op.def.workCenterId);
          b = bucket(buckets, {
            key: op.def.workCenterId,
            code: wc?.code ?? '?',
            name: wc?.name ?? 'Unknown',
            siteId: o.siteId,
            context: null,
            uom: null,
          });
          break;
        }
        default:
          continue; // workstation rows come from work orders below
      }
      if (exec.isFirst(op)) b.notStarted = b.notStarted.plus(op.queue);
      else b.awaiting = b.awaiting.plus(op.queue);
      b.rework = b.rework.plus(op.reworkQuantity);
      b.orders.add(o.id);
    }
    for (const wo of exec.workOrders) {
      if (!OPEN_WORK_ORDER.includes(wo.status)) continue;
      let b: Bucket | null = null;
      if (groupBy === 'workstation') {
        const ws = wo.workstationId ? stations.get(wo.workstationId) : undefined;
        const wc = centers.get(wo.workCenterId);
        b = bucket(buckets, {
          key: wo.workstationId ?? wo.workCenterId,
          code: ws?.code ?? 'UNASSIGNED',
          name: ws?.name ?? `Not assigned (${wc?.code ?? '?'})`,
          siteId: o.siteId,
          context: wc?.code ?? null,
          uom: null,
        });
        const op = exec.operation(wo.operationId);
        // Units this work order can take now, bounded by what it still has to do.
        b.awaiting = b.awaiting.plus(Decimal.min(op.queue, wo.remaining));
        b.orders.add(o.id);
      } else if (groupBy === 'operation') {
        b = buckets.get(wo.operationId) ?? null;
      } else if (groupBy === 'order') {
        b = buckets.get(o.id) ?? null;
      } else if (groupBy === 'work_center') {
        b = buckets.get(wo.workCenterId) ?? null;
      }
      if (!b) continue;
      b.assignedOpen = b.assignedOpen.plus(wo.remaining);
      b.open += 1;
      if (wo.status === 'in_progress') b.running += 1;
    }
  }
  return [...buckets.values()].map(row).sort((a, b) => a.code.localeCompare(b.code));
}

export async function dashboard(
  db: Queryable,
  siteId: string | undefined,
  now: Date,
): Promise<ProductionDashboard> {
  const orders = new OrderRepository(db);
  const active = await orders.list({ limit: 10_000, siteId, statuses: ACTIVE });
  const delayed = await orders.list({ limit: 50, siteId, delayedAt: now });
  return {
    orders_by_status: await orders.countByStatus(),
    active_orders: active.length,
    delayed_orders: delayed.map((o) => orderView(o, now)),
    active_order_quantities: active.map((o) => ({
      id: o.id,
      order_number: o.orderNumber,
      item: orderItem(o),
      status: o.status,
      planned_quantity: o.plannedQuantity.toFixed(),
      finished_good_quantity: o.finishedGoodQuantity.toFixed(),
      quantity_progress_pct: o.quantityProgressPct,
      is_delayed: o.isDelayed(now),
    })),
    work_orders_by_status: await new WorkOrderRepository(db).countByStatus(),
    wip_by_work_center: await wip(db, 'work_center', { siteId }),
  };
}
