/**
 * Planning & Scheduling integration (docs/DEV_SECTIONS/I-planning-scheduling.md §1.3, §8.3).
 *
 *  - Supply feed: per purchase order, the open lines (item, outstanding quantity in the item's base
 *    unit, expected date) published as `mom.procurement.purchase_order.supply_changed.v1` when their digest changes.
 *    An order that is closed, cancelled or fully received is published once more with no lines,
 *    then left alone. Draft and unapproved orders are not supply yet.
 *  - Planning requests: `mom.planning.material.procurement_requested.v1` becomes a
 *    `production_shortage` demand signal (keyed `planning:<request id>`), so it goes through the
 *    normal requisition workflow and approval — planning never creates purchase orders.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { ProcurementRequestedData } from '@mom/contracts';
import { D, fmtNum } from '../domain/money';
import { ProcurementRecord } from '../domain/rules';
import { dayOrNull, rows } from '../infrastructure/sql';
import { recordSignal } from './demand';
import type { Env } from './events';

/** Orders whose open lines are expected supply. */
const SUPPLYING = [
  'approved',
  'issued',
  'acknowledged',
  'partially_confirmed',
  'confirmed',
  'partially_received',
  'on_hold',
];

interface PoRow {
  id: string;
  site_id: string;
  po_number: string;
  status: string;
  supplier_code: string;
  supplier_name: string;
  expected_delivery_date: unknown;
}

interface LineRow {
  id: string;
  purchase_order_id: string;
  item_id: string | null;
  /** The base unit (planning nets in it); the order unit for free-text lines. */
  uom: string;
  /** In the base unit. */
  outstanding: string;
  confirmed_date: unknown;
  original_promised_date: unknown;
  requested_date: unknown;
}

/** Publishes changed supply of one organization; returns how many orders were published. */
export async function publishSupply(env: Env): Promise<number> {
  const orders = await rows<
    PoRow & { feed_digest: string | null; feed_version: number | null; feed_open: boolean | null }
  >(
    env.tx,
    sql`SELECT po.id, po.site_id, po.po_number, po.status, po.supplier_code, po.supplier_name, po.expected_delivery_date,
               f.digest AS feed_digest, f.version AS feed_version, f.is_open AS feed_open
        FROM procurement.purchase_order po
        LEFT JOIN procurement.supply_feed_state f ON f.purchase_order_id = po.id
        WHERE po.status = ANY(${`{${SUPPLYING.join(',')}}`}::text[]) OR f.is_open
        ORDER BY po.id`,
  );
  if (orders.length === 0) return 0;
  const lines = await rows<LineRow>(
    env.tx,
    sql`SELECT l.id, l.purchase_order_id, l.item_id, COALESCE(l.base_uom, l.uom) AS uom,
               (GREATEST(l.quantity - l.cancelled_quantity - l.accepted_quantity, 0)
                 * l.conversion_factor)::text AS outstanding,
               l.confirmed_date, l.original_promised_date, l.requested_date
        FROM procurement.purchase_order_line l
        WHERE l.purchase_order_id = ANY(${`{${orders.map((o) => o.id).join(',')}}`}::uuid[])
          AND l.status IN ('open', 'partially_received')
        ORDER BY l.purchase_order_id, l.line_no`,
  );
  const byOrder = new Map<string, LineRow[]>();
  for (const l of lines)
    byOrder.set(l.purchase_order_id, [...(byOrder.get(l.purchase_order_id) ?? []), l]);
  let published = 0;
  for (const po of orders) {
    const open = SUPPLYING.includes(po.status);
    const content = {
      purchase_order_id: po.id,
      po_number: po.po_number,
      site_id: po.site_id,
      status: po.status,
      supplier_code: po.supplier_code,
      supplier_name: po.supplier_name,
      lines: open
        ? (byOrder.get(po.id) ?? [])
            .filter((l) => Number(l.outstanding) > 0)
            .map((l) => ({
              po_line_id: l.id,
              item_id: l.item_id,
              uom: l.uom,
              outstanding_quantity: fmtNum(D(l.outstanding).toDecimalPlaces(6)),
              expected_date:
                dayOrNull(l.confirmed_date) ??
                dayOrNull(l.original_promised_date) ??
                dayOrNull(l.requested_date) ??
                dayOrNull(po.expected_delivery_date),
            }))
        : [],
    };
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    if (po.feed_digest === digest && po.feed_open === open) continue;
    const version = (po.feed_version ?? 0) + 1;
    await env.tx.execute(sql`
      INSERT INTO procurement.supply_feed_state (tenant_id, purchase_order_id, digest, version, is_open, published_at)
      VALUES (${env.tenantId}, ${po.id}, ${digest}, ${version}, ${open}, ${env.now})
      ON CONFLICT (purchase_order_id) DO UPDATE SET digest = excluded.digest, version = excluded.version,
        is_open = excluded.is_open, published_at = excluded.published_at`);
    env.sink(
      ProcurementRecord.of('PurchaseOrder', 'purchase_order', {
        id: po.id,
        tenant_id: env.tenantId,
        version: version - 1,
      }).event(
        'supply_changed',
        env.now,
        { ...content, generated_at: env.now.toISOString() },
        po.site_id,
      ),
    );
    published += 1;
  }
  return published;
}

/** A planning procurement request becomes a production-shortage demand signal. */
export async function onPlanningRequest(env: Env, data: unknown) {
  const d = ProcurementRequestedData.parse(data);
  if (Number(d.quantity) <= 0) return;
  await recordSignal(env, {
    site_id: d.site_id,
    source_type: 'production_shortage',
    source_key: `planning:${d.request_id}`,
    item_id: d.item_id,
    quantity: d.quantity,
    uom: d.uom,
    needed_by: d.need_date,
    reference_type: 'planning_request',
    reference_id: d.request_id,
    reference_number: d.request_number,
    data: {
      plan_id: d.plan_id,
      production_order_ids: d.production_order_ids,
      item_code: d.item_code,
    },
  });
}
