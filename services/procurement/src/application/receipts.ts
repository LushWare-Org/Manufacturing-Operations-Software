/**
 * Goods receipts (plan §4.8, §8.2). Receiving records what physically arrived against a purchase
 * order (and optionally a delivery): received, accepted, rejected, damaged and missing quantities,
 * lots, serials and the put-away location. Validation enforces the over-delivery tolerance (above
 * it only with procurement.receipt.over_receive and a reason) and raises discrepancies. Posting
 * never touches stock directly: it publishes a posting instruction
 * (mom.procurement.goods_receipt.posting_requested.v1) that inventory-service applies
 * idempotently (external id = receipt id) and answers with
 * mom.inventory.stock.procurement_receipt_processed.v1; only then do the PO quantities change.
 * Reversals follow the same request / answer pattern. Unanswered instructions are re-sent by the
 * job until the attempt limit, then the receipt shows a posting exception.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateGoodsReceiptBody,
  type GoodsReceiptListQuery,
  type GoodsReceiptLineInput,
  type OpenReceivingLinesQuery,
  ReplaceGoodsReceiptLinesBody,
  ReverseGoodsReceiptBody,
  ValidateGoodsReceiptBody,
  type GoodsReceipt,
  type GoodsReceiptDetail,
  type GoodsReceiptPostingData,
  type GoodsReceiptStatus,
  type ProcurementReceiptProcessedData,
  type ReceiptPostingLine,
  type ReceivingLine,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import {
  D,
  fmtNum,
  fmtNumOrNull,
  netUnitPrice,
  outstanding,
  priceToBase,
  receivableLimit,
  ZERO,
} from '../domain/money';
import {
  guard,
  PO_FROM,
  ProcurementRecord,
  RECEIPT_FROM,
  receiptActions,
  RECEIVABLE_PO,
  type ReceiptAction,
} from '../domain/rules';
import {
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkVersion,
  codeNames,
  conflict,
  employeeViews,
  findItems,
  guardedUpdate,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireEmployee,
  siteDay,
  touch,
} from './common';
import {
  discrepancyViews,
  DSC_COLS,
  getDelivery,
  insertDiscrepancy,
  rollUpDelivery,
  type DiscrepancyRow,
} from './deliveries';
import { commandEnv, type Env } from './events';
import {
  getPo,
  lineBaseline,
  pendingReceiptQuantities,
  poLines,
  rollUpPo,
  type PoLineRow,
  type PoRow,
} from './orders';

export interface ReceiptRow {
  id: string;
  tenant_id: string;
  site_id: string;
  receipt_number: string;
  purchase_order_id: string;
  supplier_id: string;
  delivery_id: string | null;
  status: GoodsReceiptStatus;
  received_at: unknown;
  received_by_employee_id: string | null;
  delivery_note_number: string | null;
  packing_list_number: string | null;
  carrier: string | null;
  notes: string | null;
  over_receipt_reason: string | null;
  validated_by: string | null;
  validated_at: unknown;
  posting_attempts: number;
  posting_requested_at: unknown;
  posted_at: unknown;
  inventory_movement_id: string | null;
  inventory_movement_number: string | null;
  posting_error_code: string | null;
  posting_error: string | null;
  reversal_reason: string | null;
  reversal_requested_at: unknown;
  reversal_movement_id: string | null;
  reversal_movement_number: string | null;
  reversed_at: unknown;
  cancel_reason: string | null;
  version: number;
  created_at: unknown;
}
export interface ReceiptLineRow {
  id: string;
  goods_receipt_id: string;
  po_line_id: string;
  line_no: number;
  item_id: string | null;
  uom: string;
  delivery_note_quantity: string | null;
  received_quantity: string;
  accepted_quantity: string;
  rejected_quantity: string;
  damaged_quantity: string;
  missing_quantity: string;
  location_id: string | null;
  lot_number: string | null;
  supplier_lot_number: string | null;
  manufactured_on: string | null;
  expires_on: string | null;
  serial_numbers: string[];
  unit_cost_base: string | null;
  rejection_reason: string | null;
  notes: string | null;
  inventory_lot_id: string | null;
  inventory_status: string | null;
  quality_result: string | null;
  quality_reference: string | null;
}
const COLS =
  sql.raw(`id, tenant_id, site_id, receipt_number, purchase_order_id, supplier_id, delivery_id, status,
  received_at, received_by_employee_id, delivery_note_number, packing_list_number, carrier, notes, over_receipt_reason,
  validated_by, validated_at, posting_attempts, posting_requested_at, posted_at, inventory_movement_id,
  inventory_movement_number, posting_error_code, posting_error, reversal_reason, reversal_requested_at,
  reversal_movement_id, reversal_movement_number, reversed_at, cancel_reason, version, created_at`);
const LINE_COLS =
  sql.raw(`id, goods_receipt_id, po_line_id, line_no, item_id, uom, delivery_note_quantity::text,
  received_quantity::text, accepted_quantity::text, rejected_quantity::text, damaged_quantity::text,
  missing_quantity::text, location_id, lot_number, supplier_lot_number, manufactured_on::text, expires_on::text,
  serial_numbers, unit_cost_base::text, rejection_reason, notes, inventory_lot_id, inventory_status, quality_result,
  quality_reference`);

export const getReceipt = (db: Queryable, id: string, forUpdate = false) =>
  one<ReceiptRow>(
    db,
    forUpdate
      ? sql`SELECT ${COLS} FROM procurement.goods_receipt WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${COLS} FROM procurement.goods_receipt WHERE id = ${id}`,
  );
export const receiptLines = (db: Queryable, ids: readonly string[]) =>
  ids.length
    ? rows<ReceiptLineRow>(
        db,
        sql`SELECT ${LINE_COLS} FROM procurement.goods_receipt_line WHERE goods_receipt_id = ANY(${uuidArray(ids)})
            ORDER BY goods_receipt_id, line_no`,
      )
    : Promise.resolve([] as ReceiptLineRow[]);

const record = (r: Pick<ReceiptRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('goods_receipt', 'goods_receipt', r, { created });

const receiptData = (
  r: ReceiptRow,
  po: Pick<PoRow, 'po_number' | 'supplier_code'>,
  extra: Record<string, unknown> = {},
) => ({
  goods_receipt_id: r.id,
  receipt_number: r.receipt_number,
  site_id: r.site_id,
  purchase_order_id: r.purchase_order_id,
  po_number: po.po_number,
  supplier_id: r.supplier_id,
  supplier_code: po.supplier_code,
  delivery_id: r.delivery_id,
  status: r.status,
  received_at: iso(r.received_at),
  ...extra,
});

// -- views ---------------------------------------------------------------------------------------
async function views(db: Queryable, list: ReceiptRow[]): Promise<GoodsReceipt[]> {
  if (list.length === 0) return [];
  const pos = await rows<{
    id: string;
    po_number: string;
    supplier_code: string;
    supplier_name: string;
  }>(
    db,
    sql`SELECT id, po_number, supplier_code, supplier_name FROM procurement.purchase_order
        WHERE id = ANY(${uuidArray(list.map((r) => r.purchase_order_id))})`,
  );
  const poMap = new Map(pos.map((p) => [p.id, p]));
  const dels = await rows<{ id: string; delivery_number: string }>(
    db,
    sql`SELECT id, delivery_number FROM procurement.supplier_delivery
        WHERE id = ANY(${uuidArray(list.map((r) => r.delivery_id).filter((x): x is string => Boolean(x)))})`,
  );
  const delMap = new Map(dels.map((d) => [d.id, d.delivery_number]));
  const counts = await rows<{ goods_receipt_id: string; n: string }>(
    db,
    sql`SELECT goods_receipt_id, count(*) AS n FROM procurement.goods_receipt_line
        WHERE goods_receipt_id = ANY(${uuidArray(list.map((r) => r.id))}) GROUP BY goods_receipt_id`,
  );
  const cMap = new Map(counts.map((c) => [c.goods_receipt_id, Number(c.n)]));
  return list.map((r) => {
    const p = poMap.get(r.purchase_order_id);
    return {
      id: r.id,
      site_id: r.site_id,
      receipt_number: r.receipt_number,
      purchase_order_id: r.purchase_order_id,
      po_number: p?.po_number ?? '?',
      supplier: {
        id: r.supplier_id,
        code: p?.supplier_code ?? '?',
        name: p?.supplier_name ?? '(unknown)',
      },
      delivery_id: r.delivery_id,
      delivery_number: r.delivery_id ? (delMap.get(r.delivery_id) ?? null) : null,
      status: r.status,
      received_at: iso(r.received_at),
      delivery_note_number: r.delivery_note_number,
      inventory_movement_number: r.inventory_movement_number,
      posting_error_code: r.posting_error_code,
      line_count: cMap.get(r.id) ?? 0,
      created_at: iso(r.created_at),
      version: r.version,
    };
  });
}

export async function listReceipts(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof GoodsReceiptListQuery>,
) {
  const sites = principal.sitesWith(P.RECEIPT_READ);
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<ReceiptRow>(
    db,
    sql`SELECT ${COLS} FROM procurement.goods_receipt g
        WHERE ${where([
          sites === null ? null : sql`g.site_id = ANY(${uuidArray([...sites])})`,
          q.site_id ? sql`g.site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`g.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.supplier_id ? sql`g.supplier_id = ${q.supplier_id}` : null,
          q.purchase_order_id ? sql`g.purchase_order_id = ${q.purchase_order_id}` : null,
          q.delivery_id ? sql`g.delivery_id = ${q.delivery_id}` : null,
          q.exceptions
            ? sql`(g.status IN ('posting_failed') OR (g.status IN ('posting', 'reversal_pending') AND g.posting_attempts > 1))`
            : null,
          q.q
            ? sql`(g.receipt_number ILIKE ${`%${escapeLike(q.q)}%`} OR g.delivery_note_number ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.cursor ? sql`g.receipt_number < ${q.cursor}` : null,
        ])}
        ORDER BY g.receipt_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await views(db, page),
    next_cursor: more ? (page.at(-1)?.receipt_number ?? null) : null,
  };
}

export async function receiptDetail(db: Queryable, id: string): Promise<GoodsReceiptDetail> {
  const r = await getReceipt(db, id);
  if (!r) throw notFound('RECEIPT_NOT_FOUND', 'Goods receipt not found');
  const [head] = await views(db, [r]);
  const lines = await receiptLines(db, [id]);
  const pls = await poLines(db, [r.purchase_order_id]);
  const plMap = new Map(pls.map((l) => [l.id, l]));
  const items = await findItems(
    db,
    pls.map((l) => l.item_id),
  );
  const names = await codeNames(
    db,
    'item_ref',
    pls.map((l) => l.item_id),
  );
  const prev = await rows<{ po_line_id: string; q: string }>(
    db,
    sql`SELECT gl.po_line_id, sum(gl.received_quantity)::text AS q FROM procurement.goods_receipt_line gl
        JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
        WHERE g.purchase_order_id = ${r.purchase_order_id} AND g.id <> ${id}
          AND g.status IN ('posted', 'reversal_pending') GROUP BY gl.po_line_id`,
  );
  const prevMap = new Map(prev.map((p) => [p.po_line_id, p.q]));
  const emps = await employeeViews(db, [r.received_by_employee_id]);
  const dsc = await rows<DiscrepancyRow>(
    db,
    sql`SELECT ${DSC_COLS} FROM procurement.discrepancy WHERE goods_receipt_id = ${id} ORDER BY created_at`,
  );
  return {
    ...head!,
    received_by: emps(r.received_by_employee_id),
    packing_list_number: r.packing_list_number,
    carrier: r.carrier,
    notes: r.notes,
    over_receipt_reason: r.over_receipt_reason,
    validated_by: r.validated_by,
    validated_at: isoOrNull(r.validated_at),
    posting_attempts: r.posting_attempts,
    posting_requested_at: isoOrNull(r.posting_requested_at),
    posted_at: isoOrNull(r.posted_at),
    inventory_movement_id: r.inventory_movement_id,
    posting_error: r.posting_error,
    reversal_reason: r.reversal_reason,
    reversal_movement_id: r.reversal_movement_id,
    reversal_movement_number: r.reversal_movement_number,
    reversed_at: isoOrNull(r.reversed_at),
    cancel_reason: r.cancel_reason,
    lines: lines.map((l) => {
      const pl = plMap.get(l.po_line_id);
      return {
        id: l.id,
        line_no: l.line_no,
        po_line_id: l.po_line_id,
        po_line_no: pl?.line_no ?? 0,
        item: names(l.item_id),
        description: pl?.description ?? null,
        uom: l.uom,
        ordered_quantity: fmtNum(pl ? D(pl.quantity).minus(D(pl.cancelled_quantity)) : 0),
        previously_received_quantity: fmtNum(prevMap.get(l.po_line_id) ?? '0'),
        outstanding_quantity: fmtNum(pl ? outstanding(pl) : 0),
        delivery_note_quantity: fmtNumOrNull(l.delivery_note_quantity),
        received_quantity: fmtNum(l.received_quantity),
        accepted_quantity: fmtNum(l.accepted_quantity),
        rejected_quantity: fmtNum(l.rejected_quantity),
        damaged_quantity: fmtNum(l.damaged_quantity),
        missing_quantity: fmtNum(l.missing_quantity),
        location_id: l.location_id,
        lot_number: l.lot_number,
        supplier_lot_number: l.supplier_lot_number,
        manufactured_on: l.manufactured_on,
        expires_on: l.expires_on,
        serial_numbers: l.serial_numbers ?? [],
        unit_cost_base: l.unit_cost_base === null ? null : D(l.unit_cost_base).toFixed(),
        rejection_reason: l.rejection_reason,
        notes: l.notes,
        tracking: l.item_id ? (items.get(l.item_id)?.tracking ?? null) : null,
        inventory_lot_id: l.inventory_lot_id,
        inventory_status: l.inventory_status,
        quality_result: l.quality_result,
        quality_reference: l.quality_reference,
      };
    }),
    discrepancies: await discrepancyViews(db, dsc),
    allowed_actions: receiptActions(r.status),
  };
}

/** Open PO lines to receive at a plant (receiving work list). */
export async function receivingLines(
  db: Queryable,
  q: z.output<typeof OpenReceivingLinesQuery>,
  now: Date,
): Promise<ReceivingLine[]> {
  const list = await rows<
    PoLineRow & {
      po_number: string;
      po_status: PoRow['status'];
      supplier_id: string;
      supplier_code: string;
      supplier_name: string;
      expected_delivery_date: string | null;
    }
  >(
    db,
    sql`SELECT l.id, l.site_id, l.purchase_order_id, l.line_no, l.item_id, l.description, l.category_id,
          l.supplier_item_code, l.quantity::text, l.uom, l.unit_price::text, l.discount_percent::text, l.tax_code_id,
          l.tax_rate_percent::text, l.amount::text, l.tax_amount::text, l.requested_date::text,
          l.original_promised_date::text, l.confirmed_date::text, l.confirmed_quantity::text,
          l.received_quantity::text, l.accepted_quantity::text, l.rejected_quantity::text,
          l.cancelled_quantity::text, l.status, l.quotation_line_id, l.notes, l.version,
          p.po_number, p.status AS po_status, p.supplier_id, p.supplier_code, p.supplier_name,
          p.expected_delivery_date::text
        FROM procurement.purchase_order_line l JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
        WHERE ${where([
          sql`p.site_id = ${q.site_id}`,
          sql`p.status IN (${sql.join(
            RECEIVABLE_PO.map((s) => sql`${s}`),
            sql`, `,
          )})`,
          sql`l.status IN ('open', 'partially_received')`,
          q.supplier_id ? sql`p.supplier_id = ${q.supplier_id}` : null,
          q.q
            ? sql`(p.po_number ILIKE ${`%${escapeLike(q.q)}%`} OR p.supplier_name ILIKE ${`%${escapeLike(q.q)}%`}
                OR EXISTS (SELECT 1 FROM procurement.item_ref i WHERE i.id = l.item_id AND (i.code ILIKE ${`%${escapeLike(q.q)}%`} OR i.name ILIKE ${`%${escapeLike(q.q)}%`})))`
            : null,
        ])}
        ORDER BY COALESCE(l.confirmed_date, l.original_promised_date, l.requested_date, p.expected_delivery_date) NULLS LAST,
          p.po_number, l.line_no
        LIMIT 500`,
  );
  const items = await findItems(
    db,
    list.map((l) => l.item_id),
  );
  const pending = await pendingReceiptQuantities(
    db,
    list.map((l) => l.id),
  );
  const today = await siteDay(db, q.site_id, now);
  return list.map((l) => {
    const due = lineBaseline(l, l);
    const item = l.item_id ? items.get(l.item_id) : undefined;
    const out = outstanding(l);
    return {
      purchase_order_id: l.purchase_order_id,
      po_number: l.po_number,
      po_status: l.po_status,
      supplier: { id: l.supplier_id, code: l.supplier_code, name: l.supplier_name },
      po_line_id: l.id,
      line_no: l.line_no,
      item: item ? { id: item.id, code: item.code, name: item.name } : null,
      description: l.description,
      uom: l.uom,
      tracking: item?.tracking ?? null,
      quantity: fmtNum(D(l.quantity).minus(D(l.cancelled_quantity))),
      accepted_quantity: fmtNum(l.accepted_quantity),
      outstanding_quantity: fmtNum(out),
      pending_receipt_quantity: fmtNum(pending.get(l.id) ?? '0'),
      due_date: due,
      is_overdue: due !== null && due < today && out.greaterThan(0),
    };
  });
}

// -- line preparation ----------------------------------------------------------------------------
interface PreparedReceiptLine {
  po_line: PoLineRow;
  delivery_note_quantity: string | null;
  received: string;
  accepted: string;
  rejected: string;
  damaged: string;
  missing: string;
  location_id: string | null;
  lot_number: string | null;
  supplier_lot_number: string | null;
  manufactured_on: string | null;
  expires_on: string | null;
  serial_numbers: string[];
  unit_cost_base: string | null;
  rejection_reason: string | null;
  notes: string | null;
}

async function prepareLines(
  db: Queryable,
  po: PoRow,
  input: readonly z.output<typeof GoodsReceiptLineInput>[],
): Promise<PreparedReceiptLine[]> {
  const pls = await poLines(db, [po.id]);
  const byId = new Map(pls.map((l) => [l.id, l]));
  const items = await findItems(
    db,
    pls.map((l) => l.item_id),
  );
  const seen = new Set<string>();
  return input.map((l, i) => {
    const f = `lines[${i}]`;
    const pl = byId.get(l.po_line_id);
    if (!pl)
      throw invalid('PO_LINE_NOT_FOUND', 'The line is not part of the order', `${f}.po_line_id`);
    if (seen.has(pl.id))
      throw invalid(
        'LINE_DUPLICATE',
        'A PO line is received twice in one receipt',
        `${f}.po_line_id`,
      );
    seen.add(pl.id);
    if (['cancelled', 'closed'].includes(pl.status))
      throw conflict('LINE_CLOSED', `Line ${pl.line_no} is ${pl.status}`);
    const received = D(l.received_quantity);
    const rejected = D(l.rejected_quantity);
    const accepted =
      l.accepted_quantity !== undefined ? D(l.accepted_quantity) : received.minus(rejected);
    if (accepted.isNegative() || !accepted.plus(rejected).equals(received)) {
      throw invalid(
        'QUANTITIES_INVALID',
        'Received must equal accepted plus rejected',
        `${f}.accepted_quantity`,
      );
    }
    if (D(l.damaged_quantity).greaterThan(rejected)) {
      throw invalid(
        'QUANTITIES_INVALID',
        'Damaged units are part of the rejected quantity',
        `${f}.damaged_quantity`,
      );
    }
    if (rejected.greaterThan(0) && !l.rejection_reason) {
      throw invalid(
        'REJECTION_REASON_REQUIRED',
        'Give the reason for the rejected quantity',
        `${f}.rejection_reason`,
      );
    }
    const item = pl.item_id ? items.get(pl.item_id) : undefined;
    if (item?.tracking === 'lot') {
      if (!l.lot_number && !l.supplier_lot_number)
        throw invalid(
          'LOT_REQUIRED',
          `Item ${item.code} is lot-tracked: give the lot`,
          `${f}.lot_number`,
        );
    } else if (l.lot_number) {
      throw invalid(
        'LOT_NOT_ALLOWED',
        `Item ${item?.code ?? ''} is not lot-tracked`.trim(),
        `${f}.lot_number`,
      );
    }
    if (item?.tracking === 'serial') {
      if (!accepted.isInteger() || l.serial_numbers.length !== accepted.toNumber()) {
        throw invalid(
          'SERIALS_MISMATCH',
          `Give one serial number per accepted unit of ${item.code}`,
          `${f}.serial_numbers`,
        );
      }
      if (new Set(l.serial_numbers).size !== l.serial_numbers.length) {
        throw invalid(
          'SERIALS_DUPLICATE',
          'A serial number is listed twice',
          `${f}.serial_numbers`,
        );
      }
    } else if (l.serial_numbers.length) {
      throw invalid('SERIALS_NOT_ALLOWED', 'The item is not serial-tracked', `${f}.serial_numbers`);
    }
    if (l.manufactured_on && l.expires_on && l.expires_on < l.manufactured_on) {
      throw invalid(
        'DATES_INVALID',
        'The lot must expire after it was manufactured',
        `${f}.expires_on`,
      );
    }
    const note = l.delivery_note_quantity ?? null;
    const missing = note !== null && D(note).greaterThan(received) ? D(note).minus(received) : ZERO;
    const unitCost = priceToBase(
      netUnitPrice(pl.unit_price, pl.discount_percent),
      po.exchange_rate,
    );
    return {
      po_line: pl,
      delivery_note_quantity: note,
      received: received.toFixed(),
      accepted: accepted.toFixed(),
      rejected: rejected.toFixed(),
      damaged: D(l.damaged_quantity).toFixed(),
      missing: missing.toFixed(),
      location_id: l.location_id ?? null,
      lot_number:
        l.lot_number ?? (item?.tracking === 'lot' ? (l.supplier_lot_number ?? null) : null),
      supplier_lot_number: l.supplier_lot_number ?? null,
      manufactured_on: l.manufactured_on ?? null,
      expires_on: l.expires_on ?? null,
      serial_numbers: l.serial_numbers,
      unit_cost_base: unitCost.toFixed(),
      rejection_reason: l.rejection_reason ?? null,
      notes: l.notes ?? null,
    };
  });
}

async function writeLines(env: Env, r: ReceiptRow, lines: PreparedReceiptLine[]) {
  await env.tx.execute(
    sql`DELETE FROM procurement.goods_receipt_line WHERE goods_receipt_id = ${r.id}`,
  );
  for (const [i, l] of lines.entries()) {
    await env.tx.execute(sql`
      INSERT INTO procurement.goods_receipt_line (id, tenant_id, site_id, goods_receipt_id, po_line_id, line_no, item_id,
        uom, delivery_note_quantity, received_quantity, accepted_quantity, rejected_quantity, damaged_quantity,
        missing_quantity, location_id, lot_number, supplier_lot_number, manufactured_on, expires_on, serial_numbers,
        unit_cost_base, rejection_reason, notes)
      VALUES (${uuid7()}, ${env.tenantId}, ${r.site_id}, ${r.id}, ${l.po_line.id}, ${i + 1}, ${l.po_line.item_id},
        ${l.po_line.uom}, ${l.delivery_note_quantity}, ${l.received}, ${l.accepted}, ${l.rejected}, ${l.damaged},
        ${l.missing}, ${l.location_id}, ${l.lot_number}, ${l.supplier_lot_number}, ${l.manufactured_on}, ${l.expires_on},
        ${`{${l.serial_numbers.map((s) => `"${s.replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[], ${l.unit_cost_base},
        ${l.rejection_reason}, ${l.notes})`);
  }
}

// -- commands ------------------------------------------------------------------------------------
export const CreateGoodsReceipt = defineCommand({
  type: 'procurement.CreateGoodsReceipt.v1',
  permission: null,
  schema: CreateGoodsReceiptBody,
  successStatus: 201,
  async handle(b, ctx) {
    const p = await getPo(ctx.tx, b.purchase_order_id);
    if (!p) throw invalid('PO_NOT_FOUND', 'Purchase order not found', 'purchase_order_id');
    authorize(ctx.principal, P.RECEIPT_CREATE, p.site_id);
    guard('purchase_order', 'receive', p.status, PO_FROM.receive);
    if (b.delivery_id) {
      const d = await getDelivery(ctx.tx, b.delivery_id);
      if (!d || d.purchase_order_id !== p.id)
        throw invalid('DELIVERY_NOT_FOUND', 'The delivery is not for this order', 'delivery_id');
      if (d.status === 'cancelled' || d.status === 'received')
        throw conflict('DELIVERY_CLOSED', `Delivery ${d.delivery_number} is ${d.status}`);
    }
    if (b.received_by_employee_id)
      await requireEmployee(
        ctx.tx,
        b.received_by_employee_id,
        p.site_id,
        'received_by_employee_id',
      );
    const lines = await prepareLines(ctx.tx, p, b.lines);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'goods_receipt', 'GR-');
    await ctx.tx.execute(sql`
      INSERT INTO procurement.goods_receipt (id, tenant_id, site_id, receipt_number, purchase_order_id, supplier_id,
        delivery_id, status, received_at, received_by_employee_id, delivery_note_number, packing_list_number, carrier,
        notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${p.site_id}, ${number}, ${p.id}, ${p.supplier_id}, ${b.delivery_id ?? null}, 'draft',
        ${b.received_at ?? ctx.now}, ${b.received_by_employee_id ?? null}, ${b.delivery_note_number ?? null},
        ${b.packing_list_number ?? null}, ${b.carrier ?? null}, ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    const r = (await getReceipt(ctx.tx, id))!;
    await writeLines(commandEnv(ctx), r, lines);
    ctx.track(
      record(r, true)
        .event('created', ctx.now, receiptData(r, p, { line_count: lines.length }), r.site_id)
        .transition('create', null, 'draft', ctx.now),
    );
    ctx.audit({
      resourceType: 'goods_receipt',
      resourceId: id,
      changes: changed({ purchase_order_id: p.id, lines: lines.length }),
    });
    return receiptDetail(ctx.tx, id);
  },
});

async function receiptFor(
  ctx: CommandContext,
  id: string,
  action: ReceiptAction,
  permission: string,
) {
  const r = await getReceipt(ctx.tx, id, true);
  if (!r) throw notFound('RECEIPT_NOT_FOUND', 'Goods receipt not found');
  authorize(ctx.principal, permission, r.site_id);
  checkVersion(ctx, r.version, `Goods receipt ${r.receipt_number}`);
  guard('goods_receipt', action, r.status, RECEIPT_FROM[action]);
  return r;
}

export const ReplaceGoodsReceiptLines = defineCommand({
  type: 'procurement.ReplaceGoodsReceiptLines.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplaceGoodsReceiptLinesBody.shape),
  async handle({ id, lines, ...head }, ctx) {
    const r = await receiptFor(ctx, id, 'edit', P.RECEIPT_CREATE);
    const p = (await getPo(ctx.tx, r.purchase_order_id))!;
    if (head.received_by_employee_id)
      await requireEmployee(
        ctx.tx,
        head.received_by_employee_id,
        r.site_id,
        'received_by_employee_id',
      );
    await writeLines(commandEnv(ctx), r, await prepareLines(ctx.tx, p, lines));
    const set: SQL[] = [];
    for (const k of [
      'received_at',
      'received_by_employee_id',
      'delivery_note_number',
      'packing_list_number',
      'carrier',
      'notes',
    ] as const) {
      if (head[k] !== undefined) set.push(sql`${sql.raw(k)} = ${head[k] ?? null}`);
    }
    await guardedUpdate(
      ctx.tx,
      'goods_receipt',
      id,
      r.version,
      sql.join([...set, touch(ctx)], sql`, `),
    );
    ctx.audit({
      resourceType: 'goods_receipt',
      resourceId: id,
      changes: changed({ lines: lines.length }),
    });
    return receiptDetail(ctx.tx, id);
  },
});

async function setStatus(
  env: Env,
  r: ReceiptRow,
  to: GoodsReceiptStatus,
  action: string,
  set: SQL | null,
  event: string | null,
  reason: string | null = null,
  extra: Record<string, unknown> = {},
) {
  await guardedUpdate(
    env.tx,
    'goods_receipt',
    r.id,
    r.version,
    sql.join(
      [sql`status = ${to}`, ...(set ? [set] : []), touch({ now: env.now, userId: env.userId })],
      sql`, `,
    ),
  );
  const after = (await getReceipt(env.tx, r.id))!;
  const po = (await getPo(env.tx, r.purchase_order_id))!;
  const rec = record(r);
  if (to !== r.status) rec.transition(action, r.status, to, env.now, reason);
  if (event)
    rec.event(
      event,
      env.now,
      receiptData(after, po, { from_status: r.status, reason, ...extra }),
      r.site_id,
    );
  env.sink(rec);
  return after;
}

export const ValidateGoodsReceipt = defineCommand({
  type: 'procurement.ValidateGoodsReceipt.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ValidateGoodsReceiptBody.shape),
  async handle({ id, over_receipt_reason }, ctx) {
    const r = await receiptFor(ctx, id, 'validate', P.RECEIPT_VALIDATE);
    const p = (await getPo(ctx.tx, r.purchase_order_id, true))!;
    guard('purchase_order', 'receive', p.status, PO_FROM.receive);
    const policy = await loadPolicy(ctx.tx);
    const lines = await receiptLines(ctx.tx, [id]);
    if (lines.length === 0) throw conflict('LINES_REQUIRED', 'The receipt has no lines');
    const pls = await poLines(ctx.tx, [p.id]);
    const plMap = new Map(pls.map((l) => [l.id, l]));
    const pending = await pendingReceiptQuantities(
      ctx.tx,
      pls.map((l) => l.id),
    );
    const over: { line_no: number; excess: string }[] = [];
    for (const l of lines) {
      const pl = plMap.get(l.po_line_id)!;
      if (['cancelled', 'closed'].includes(pl.status))
        throw conflict('LINE_CLOSED', `PO line ${pl.line_no} is ${pl.status}`);
      const needsLocation =
        pl.item_id !== null &&
        (D(l.accepted_quantity).greaterThan(0) ||
          (policy.rejected_receipt_handling === 'post_as_rejected' &&
            D(l.rejected_quantity).greaterThan(0)));
      if (needsLocation && !l.location_id) {
        throw invalid(
          'LOCATION_REQUIRED',
          `Line ${l.line_no} needs a put-away location`,
          `lines[${l.line_no - 1}].location_id`,
        );
      }
      const limit = receivableLimit(
        pl,
        policy.over_delivery_tolerance_percent,
        pending.get(pl.id) ?? 0,
      );
      if (D(l.accepted_quantity).greaterThan(limit)) {
        over.push({ line_no: l.line_no, excess: D(l.accepted_quantity).minus(limit).toFixed() });
      }
    }
    const reason = over_receipt_reason?.trim() || null;
    if (over.length) {
      if (!ctx.principal.can(P.RECEIPT_OVER_RECEIVE, r.site_id)) {
        throw conflict(
          'OVER_RECEIPT',
          'The accepted quantity exceeds the order and its tolerance',
          { lines: over },
        );
      }
      if (!reason)
        throw invalid(
          'OVER_RECEIPT_REASON_REQUIRED',
          'Over-receipt needs a reason',
          'over_receipt_reason',
          { lines: over },
        );
    }
    const env = commandEnv(ctx);
    // Discrepancies from the receipt quantities.
    const found: {
      type: 'missing' | 'damaged' | 'quality_rejection' | 'over_shipment';
      line: ReceiptLineRow;
      q: string;
      text: string;
    }[] = [];
    for (const l of lines) {
      if (D(l.missing_quantity).greaterThan(0))
        found.push({
          type: 'missing',
          line: l,
          q: l.missing_quantity,
          text: `Delivery note lists ${fmtNum(l.delivery_note_quantity)}, received ${fmtNum(l.received_quantity)}`,
        });
      if (D(l.damaged_quantity).greaterThan(0))
        found.push({
          type: 'damaged',
          line: l,
          q: l.damaged_quantity,
          text: l.rejection_reason ?? 'Damaged on arrival',
        });
      const notDamaged = D(l.rejected_quantity).minus(D(l.damaged_quantity));
      if (notDamaged.greaterThan(0))
        found.push({
          type: 'quality_rejection',
          line: l,
          q: notDamaged.toFixed(),
          text: l.rejection_reason ?? 'Rejected at receiving',
        });
      const o = over.find((x) => x.line_no === l.line_no);
      if (o)
        found.push({
          type: 'over_shipment',
          line: l,
          q: o.excess,
          text: reason ?? 'Over-delivery',
        });
    }
    // Re-validation after reopen: replace this receipt's open automatic discrepancies.
    await ctx.tx
      .execute(sql`UPDATE procurement.discrepancy SET status = 'cancelled', resolution_notes = 'Receipt re-validated',
      version = version + 1 WHERE goods_receipt_id = ${id} AND status = 'open'`);
    const recorded: { discrepancy_number: string; discrepancy_type: string; quantity: string }[] =
      [];
    for (const f of found) {
      const d = await insertDiscrepancy(env, {
        source: 'goods_receipt',
        po: p,
        po_line_id: f.line.po_line_id,
        delivery_id: r.delivery_id,
        goods_receipt_id: r.id,
        goods_receipt_line_id: f.line.id,
        discrepancy_type: f.type,
        quantity: f.q,
        description: f.text,
      });
      recorded.push({
        discrepancy_number: d.number,
        discrepancy_type: f.type,
        quantity: fmtNum(f.q),
      });
    }
    const after = await setStatus(
      env,
      r,
      'validated',
      'validate',
      sql`validated_by = ${ctx.principal.id}, validated_at = ${ctx.now}, over_receipt_reason = ${reason}`,
      'validated',
    );
    if (recorded.length) {
      env.sink(
        record(after).event(
          'discrepancy_recorded',
          ctx.now,
          receiptData(after, p, { discrepancies: recorded }),
          r.site_id,
        ),
      );
    }
    ctx.audit({
      resourceType: 'goods_receipt',
      resourceId: id,
      changes: changed({ status: 'validated', discrepancies: recorded.length }),
    });
    return receiptDetail(ctx.tx, id);
  },
});

// -- posting -------------------------------------------------------------------------------------
async function postingLines(db: Queryable, r: ReceiptRow): Promise<ReceiptPostingLine[]> {
  const policy = await loadPolicy(db);
  const lines = await receiptLines(db, [r.id]);
  const items = await findItems(
    db,
    lines.map((l) => l.item_id),
  );
  const out: ReceiptPostingLine[] = [];
  for (const l of lines) {
    if (!l.item_id) continue; // services and free-text lines do not move stock
    const lot =
      l.supplier_lot_number || l.manufactured_on || l.expires_on
        ? {
            supplier_lot_number: l.supplier_lot_number,
            manufactured_on: l.manufactured_on,
            expires_on: l.expires_on,
          }
        : null;
    if (D(l.accepted_quantity).greaterThan(0)) {
      out.push({
        reference: l.id,
        item_id: l.item_id,
        quantity: D(l.accepted_quantity).toFixed(),
        uom: l.uom,
        to_location_id: l.location_id!,
        to_status: null,
        lot_number: l.lot_number,
        lot,
        serial_numbers: l.serial_numbers ?? [],
        unit_cost: l.unit_cost_base === null ? null : D(l.unit_cost_base).toFixed(),
      });
    }
    const serial = items.get(l.item_id)?.tracking === 'serial';
    if (
      policy.rejected_receipt_handling === 'post_as_rejected' &&
      D(l.rejected_quantity).greaterThan(0) &&
      !serial
    ) {
      out.push({
        reference: l.id,
        item_id: l.item_id,
        quantity: D(l.rejected_quantity).toFixed(),
        uom: l.uom,
        to_location_id: l.location_id!,
        to_status: 'rejected',
        lot_number: l.lot_number,
        lot,
        serial_numbers: [],
        unit_cost: l.unit_cost_base === null ? null : D(l.unit_cost_base).toFixed(),
      });
    }
  }
  return out;
}

async function requestPosting(env: Env, r: ReceiptRow, action: string) {
  const po = (await getPo(env.tx, r.purchase_order_id))!;
  const lines = await postingLines(env.tx, r);
  if (lines.length === 0) {
    // Nothing goes to stock (service lines, everything rejected): the receipt completes here.
    const after = await setStatus(
      env,
      r,
      'posted',
      action,
      sql`posted_at = ${env.now}, posting_attempts = posting_attempts + 1,
      posting_requested_at = ${env.now}, posting_error_code = NULL, posting_error = NULL`,
      'posted',
      null,
      { movement_number: null },
    );
    await rollUpPo(env, after.purchase_order_id);
    await rollUpDelivery(env, after.delivery_id);
    return after;
  }
  const data: GoodsReceiptPostingData = {
    goods_receipt_id: r.id,
    receipt_number: r.receipt_number,
    site_id: r.site_id,
    purchase_order_id: po.id,
    po_number: po.po_number,
    supplier_code: po.supplier_code,
    supplier_name: po.supplier_name,
    occurred_at: iso(r.received_at),
    currency_code: (await loadPolicy(env.tx)).base_currency,
    attempt: r.posting_attempts + 1,
    notes: r.notes,
    lines,
  };
  const after = await setStatus(
    env,
    r,
    'posting',
    action,
    sql`posting_attempts = posting_attempts + 1,
    posting_requested_at = ${env.now}, posting_error_code = NULL, posting_error = NULL`,
    null,
  );
  env.sink(record(after).event('posting_requested', env.now, data, r.site_id));
  return after;
}

async function requestReversal(env: Env, r: ReceiptRow, reason: string, action: string) {
  if (!r.inventory_movement_id) {
    const after = await setStatus(
      env,
      r,
      'reversed',
      action,
      sql`reversal_reason = ${reason}, reversed_at = ${env.now}`,
      'reversed',
      reason,
    );
    await rollUpPo(env, after.purchase_order_id);
    await rollUpDelivery(env, after.delivery_id);
    return after;
  }
  const after = await setStatus(
    env,
    r,
    'reversal_pending',
    action,
    sql`reversal_reason = ${reason},
    reversal_requested_at = ${env.now}, posting_requested_at = ${env.now}, posting_attempts = posting_attempts + 1,
    posting_error_code = NULL, posting_error = NULL`,
    null,
    reason,
  );
  env.sink(
    record(after).event(
      'reversal_requested',
      env.now,
      {
        goods_receipt_id: r.id,
        receipt_number: r.receipt_number,
        site_id: r.site_id,
        movement_id: r.inventory_movement_id,
        reason,
        attempt: r.posting_attempts + 1,
      },
      r.site_id,
    ),
  );
  return after;
}

export const GoodsReceiptAction = defineCommand({
  type: 'procurement.GoodsReceiptAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['reopen', 'post', 'resend', 'cancel']),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const perm =
      action === 'reopen'
        ? P.RECEIPT_VALIDATE
        : action === 'cancel'
          ? P.RECEIPT_CREATE
          : P.RECEIPT_POST;
    const r = await receiptFor(ctx, id, action, perm);
    const env = commandEnv(ctx);
    if (action === 'reopen') {
      await setStatus(
        env,
        r,
        'draft',
        'reopen',
        sql`validated_by = NULL, validated_at = NULL`,
        null,
        reason ?? null,
      );
    } else if (action === 'post') {
      const p = (await getPo(ctx.tx, r.purchase_order_id))!;
      if (!RECEIVABLE_PO.includes(p.status))
        throw conflict(
          'PO_NOT_RECEIVABLE',
          `Purchase order ${p.po_number} is ${p.status.replace('_', ' ')}`,
        );
      await requestPosting(env, r, 'post');
    } else if (action === 'resend') {
      if (r.status === 'reversal_pending')
        await requestReversal(env, r, r.reversal_reason ?? 'Reversal', 'resend');
      else await requestPosting(env, r, 'resend');
    } else {
      const why = reasonRequired(reason);
      if (r.status === 'posting_failed' && r.inventory_movement_id)
        throw conflict('RECEIPT_POSTED', 'The receipt is in stock; reverse it instead');
      await ctx.tx
        .execute(sql`UPDATE procurement.discrepancy SET status = 'cancelled', resolution_notes = 'Receipt cancelled',
        version = version + 1 WHERE goods_receipt_id = ${id} AND status = 'open'`);
      await setStatus(env, r, 'cancelled', 'cancel', sql`cancel_reason = ${why}`, null, why);
    }
    ctx.audit({
      resourceType: 'goods_receipt',
      resourceId: id,
      changes: { status: { from: r.status, to: action } },
    });
    return receiptDetail(ctx.tx, id);
  },
});

export const ReverseGoodsReceipt = defineCommand({
  type: 'procurement.ReverseGoodsReceipt.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReverseGoodsReceiptBody.shape),
  async handle({ id, reason }, ctx) {
    const r = await receiptFor(ctx, id, 'reverse', P.RECEIPT_REVERSE);
    await requestReversal(commandEnv(ctx), r, reasonRequired(reason), 'reverse');
    ctx.audit({
      resourceType: 'goods_receipt',
      resourceId: id,
      changes: { status: { from: r.status, to: 'reversal_pending' } },
    });
    return receiptDetail(ctx.tx, id);
  },
});

// -- inventory's answer (consumer) ---------------------------------------------------------------
export async function onReceiptProcessed(env: Env, d: ProcurementReceiptProcessedData) {
  const r = await getReceipt(env.tx, d.goods_receipt_id, true);
  if (!r) return;
  if (d.kind === 'receipt') {
    if (d.outcome === 'posted' || d.outcome === 'already_posted') {
      if (r.status !== 'posting' && r.status !== 'posting_failed') return;
      for (const l of d.lines) {
        if (!l.reference) continue;
        await env.tx.execute(sql`UPDATE procurement.goods_receipt_line SET
            inventory_lot_id = COALESCE(${l.lot_id ?? null}, inventory_lot_id),
            inventory_status = CASE WHEN ${l.to_status ?? null}::text = 'rejected' THEN inventory_status
              ELSE COALESCE(${l.to_status ?? null}, inventory_status) END,
            lot_number = COALESCE(lot_number, ${l.lot_number ?? null})
          WHERE id = ${l.reference} AND goods_receipt_id = ${r.id}`);
      }
      const after = await setStatus(
        env,
        r,
        'posted',
        'posted',
        sql`posted_at = ${env.now},
        inventory_movement_id = ${d.movement_id ?? null}, inventory_movement_number = ${d.movement_number ?? null},
        posting_error_code = NULL, posting_error = NULL`,
        'posted',
        null,
        {
          movement_id: d.movement_id ?? null,
          movement_number: d.movement_number ?? null,
        },
      );
      await rollUpPo(env, after.purchase_order_id);
      await rollUpDelivery(env, after.delivery_id);
    } else if (d.outcome === 'rejected') {
      if (r.status !== 'posting') return;
      await setStatus(
        env,
        r,
        'posting_failed',
        'posting_failed',
        sql`posting_error_code = ${d.error_code ?? 'REJECTED'},
        posting_error = ${d.error_message ?? null}`,
        'posting_failed',
        d.error_message ?? null,
        {
          error_code: d.error_code ?? 'REJECTED',
          error_message: d.error_message ?? null,
        },
      );
    }
    return;
  }
  // reversal
  if (r.status !== 'reversal_pending') return;
  if (d.outcome === 'reversed' || d.outcome === 'already_reversed') {
    const after = await setStatus(
      env,
      r,
      'reversed',
      'reversed',
      sql`reversed_at = ${env.now},
      reversal_movement_id = ${d.movement_id ?? null}, reversal_movement_number = ${d.movement_number ?? null},
      posting_error_code = NULL, posting_error = NULL`,
      'reversed',
      r.reversal_reason,
      {
        reversal_movement_id: d.movement_id ?? null,
        reversal_movement_number: d.movement_number ?? null,
      },
    );
    await rollUpPo(env, after.purchase_order_id);
    await rollUpDelivery(env, after.delivery_id);
  } else if (d.outcome === 'rejected') {
    await setStatus(
      env,
      r,
      'posted',
      'reversal_failed',
      sql`posting_error_code = ${d.error_code ?? 'REJECTED'},
      posting_error = ${d.error_message ?? null}`,
      'posting_failed',
      d.error_message ?? null,
      {
        kind: 'reversal',
        error_code: d.error_code ?? 'REJECTED',
        error_message: d.error_message ?? null,
      },
    );
  }
}

/** Re-sends unanswered instructions; gives up after the attempt limit (job). */
export async function retryPostings(env: Env) {
  const policy = await loadPolicy(env.tx);
  const cutoff = new Date(env.now.getTime() - policy.posting_retry_minutes * 60_000);
  const due = await rows<ReceiptRow>(
    env.tx,
    sql`SELECT ${COLS} FROM procurement.goods_receipt
        WHERE status IN ('posting', 'reversal_pending') AND posting_requested_at < ${cutoff}
        ORDER BY posting_requested_at LIMIT 100 FOR UPDATE SKIP LOCKED`,
  );
  let resent = 0;
  for (const r of due) {
    if (r.posting_attempts >= policy.posting_max_attempts) {
      if (r.status === 'posting') {
        await setStatus(
          env,
          r,
          'posting_failed',
          'posting_timeout',
          sql`posting_error_code = 'NO_RESPONSE',
          posting_error = 'Inventory did not confirm the posting'`,
          'posting_failed',
          null,
          { error_code: 'NO_RESPONSE' },
        );
      } else {
        await setStatus(
          env,
          r,
          'posted',
          'reversal_timeout',
          sql`posting_error_code = 'NO_RESPONSE',
          posting_error = 'Inventory did not confirm the reversal'`,
          'posting_failed',
          null,
          { kind: 'reversal', error_code: 'NO_RESPONSE' },
        );
      }
      continue;
    }
    if (r.status === 'posting') await requestPosting(env, r, 'retry');
    else await requestReversal(env, r, r.reversal_reason ?? 'Reversal', 'retry');
    resent += 1;
  }
  return resent;
}

// -- quality outcomes (consumer) -----------------------------------------------------------------
export async function onQualityOutcome(
  env: Env,
  source: 'inspection' | 'ncr',
  d: Record<string, unknown>,
  siteId: string | null,
  occurredAt: Date = env.now,
) {
  const supplierCode = (d.supplier_code as string) ?? null;
  const lotId = (d.lot_id as string) ?? null;
  const sourceId = (source === 'inspection' ? d.inspection_id : d.ncr_id) as string | undefined;
  if (!sourceId) return;
  const line = lotId
    ? await one<{ id: string; goods_receipt_id: string; supplier_id: string; code: string }>(
        env.tx,
        sql`SELECT gl.id, gl.goods_receipt_id, g.supplier_id, s.code FROM procurement.goods_receipt_line gl
            JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
            JOIN procurement.supplier s ON s.id = g.supplier_id
            WHERE gl.inventory_lot_id = ${lotId} ORDER BY g.posted_at DESC NULLS LAST LIMIT 1`,
      )
    : null;
  const code = supplierCode ?? line?.code ?? null;
  if (!code) return; // not a supplier matter
  const supplier = await one<{ id: string }>(
    env.tx,
    sql`SELECT id FROM procurement.supplier WHERE upper(code) = upper(${code})`,
  );
  const raw = String(d.result ?? (source === 'ncr' ? 'ncr' : ''));
  const result =
    source === 'ncr'
      ? 'ncr'
      : raw === 'passed' || raw === 'accepted'
        ? 'passed'
        : raw === 'conditional' || raw === 'accepted_with_deviation'
          ? 'conditional'
          : 'failed';
  if (source === 'inspection' && !raw) return;
  await env.tx.execute(sql`
    INSERT INTO procurement.supplier_quality_record (id, tenant_id, supplier_id, supplier_code, site_id, source, source_id,
      source_number, result, severity, item_id, lot_id, occurred_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${supplier?.id ?? line?.supplier_id ?? null}, ${code}, ${siteId ?? (d.site_id as string) ?? null},
      ${source}, ${sourceId}, ${((source === 'inspection' ? d.inspection_number : d.ncr_number) as string) ?? null}, ${result},
      ${(d.severity as string) ?? null}, ${(d.item_id as string) ?? null}, ${lotId}, ${occurredAt})
    ON CONFLICT (tenant_id, source, source_id) DO UPDATE SET result = EXCLUDED.result, severity = EXCLUDED.severity`);
  if (line && source === 'inspection') {
    await env.tx.execute(sql`UPDATE procurement.goods_receipt_line SET quality_result = ${result},
      quality_reference = ${(d.inspection_number as string) ?? null} WHERE id = ${line.id}`);
  }
}

export { dayOrNull };
