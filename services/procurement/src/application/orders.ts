/**
 * Purchase orders (plan §4.6): created manually, from approved requisition lines (optionally
 * consolidated) or from an approved supplier selection; priced in the order currency with the
 * exchange rate frozen at the order date; approved through the approval engine; issued (and
 * re-issued after amendments) with a revision record; acknowledged and confirmed by the supplier
 * per line (the first promised date is kept as the on-time baseline); amended through versioned
 * revisions (material changes need approval); partially cancelled through a cancellation request;
 * held, released and closed. Receipts update the line quantities (receipts.ts).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AmendPurchaseOrderBody,
  ConfirmPurchaseOrderBody,
  CreatePurchaseOrderBody,
  type PoChargeInput,
  PoFromAwardBody,
  PoFromRequisitionsBody,
  type PoLineInput,
  type PurchaseOrderListQuery,
  ReplacePoChargesBody,
  ReplacePoLinesBody,
  RequestCancellationBody,
  UpdatePurchaseOrderBody,
  type AddressSnapshot,
  type PurchaseOrder,
  type PurchaseOrderDetail,
  type PurchaseOrderLine,
  type PurchaseOrderStatus,
  type PurchaseType,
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
  Decimal,
  documentTotals,
  fmtMoney,
  fmtNum,
  fmtNumOrNull,
  fmtPrice,
  lineAmounts,
  lineStatus,
  netUnitPrice,
  outstanding,
  percentChange,
  priceToBase,
  toBase,
  ZERO,
} from '../domain/money';
import {
  guard,
  PO_FROM,
  poActions,
  ProcurementRecord,
  RECEIVABLE_PO,
  type PoAction,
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
  approvalsOfSubject,
  cancelPendingApproval,
  registerApprovalSubject,
  requestApproval,
  type ApprovalRow,
} from './approvals';
import {
  authorize,
  changed,
  checkVersion,
  codeNames,
  conflict,
  defaultCategory,
  findItems,
  getSupplier,
  guardedUpdate,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  patchSet,
  PERMISSIONS as P,
  rateFor,
  reasonRequired,
  requireActiveSite,
  requireCategory,
  requireDepartment,
  requireOrderable,
  requireTaxCode,
  requireTerm,
  siteDay,
  touch,
  withConflicts,
  type SupplierRow,
  baseQuantityOf,
  lineUnit,
  OWN_UNIT,
  type LineUnit,
} from './common';
import { commandEnv, type Env } from './events';
import {
  assertOrderable,
  getRequisition,
  refreshOrdered,
  requisitionLineOutstanding,
  requisitionLinesById,
  type RequisitionLineRow,
} from './requisitions';
import { catalogEntry } from './suppliers';
import { decisionAwards, getDecision, getQuotation, quotationLines, rfqLines } from './sourcing';

// -- rows ----------------------------------------------------------------------------------------
export interface PoRow {
  id: string;
  tenant_id: string;
  site_id: string;
  po_number: string;
  revision_no: number;
  status: PurchaseOrderStatus;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  procurement_type: PurchaseType;
  is_emergency: boolean;
  buyer_user_id: string;
  department_id: string | null;
  order_date: string;
  expected_delivery_date: string | null;
  currency_code: string;
  exchange_rate: string;
  payment_term_id: string | null;
  payment_terms_text: string | null;
  delivery_term_id: string | null;
  delivery_terms_text: string | null;
  incoterm_place: string | null;
  delivery_address: AddressSnapshot | null;
  billing_address: AddressSnapshot | null;
  terms_text: string | null;
  notes: string | null;
  source_type: 'requisition' | 'sourcing_decision' | 'manual';
  sourcing_decision_id: string | null;
  sourcing_exception: PurchaseOrderDetail['sourcing_exception'];
  sourcing_justification: string | null;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charges_total: string;
  total: string;
  total_base: string;
  approval_request_id: string | null;
  approved_at: unknown;
  approved_by: string | null;
  issued_at: unknown;
  issued_by: string | null;
  acknowledged_at: unknown;
  confirmed_at: unknown;
  closed_at: unknown;
  closed_by: string | null;
  close_reason: string | null;
  cancel_reason: string | null;
  hold_reason: string | null;
  status_before_hold: PurchaseOrderStatus | null;
  reissue_required: boolean;
  amendment_pending: boolean;
  attributes: Record<string, unknown>;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}
export interface PoLineRow {
  id: string;
  site_id: string;
  purchase_order_id: string;
  line_no: number;
  item_id: string | null;
  description: string | null;
  category_id: string | null;
  supplier_item_code: string | null;
  quantity: string;
  uom: string;
  base_uom: string | null;
  conversion_factor: string;
  unit_price: string;
  discount_percent: string;
  tax_code_id: string | null;
  tax_rate_percent: string;
  amount: string;
  tax_amount: string;
  requested_date: string | null;
  original_promised_date: string | null;
  confirmed_date: string | null;
  confirmed_quantity: string | null;
  received_quantity: string;
  accepted_quantity: string;
  rejected_quantity: string;
  cancelled_quantity: string;
  status: PurchaseOrderLine['status'];
  quotation_line_id: string | null;
  notes: string | null;
  version: number;
}

const PO_COLS =
  sql.raw(`id, tenant_id, site_id, po_number, revision_no, status, supplier_id, supplier_code,
  supplier_name, procurement_type, is_emergency, buyer_user_id, department_id, order_date::text,
  expected_delivery_date::text, currency_code, exchange_rate::text, payment_term_id, payment_terms_text,
  delivery_term_id, delivery_terms_text, incoterm_place, delivery_address, billing_address, terms_text, notes,
  source_type, sourcing_decision_id, sourcing_exception, sourcing_justification, subtotal::text,
  discount_total::text, tax_total::text, charges_total::text, total::text, total_base::text, approval_request_id,
  approved_at, approved_by, issued_at, issued_by, acknowledged_at, confirmed_at, closed_at, closed_by, close_reason,
  cancel_reason, hold_reason, status_before_hold, reissue_required, amendment_pending, attributes, version,
  created_at, updated_at`);
const LINE_COLS =
  sql.raw(`id, site_id, purchase_order_id, line_no, item_id, description, category_id,
  supplier_item_code, quantity::text, uom, base_uom, conversion_factor::text, unit_price::text, discount_percent::text, tax_code_id,
  tax_rate_percent::text, amount::text, tax_amount::text, requested_date::text, original_promised_date::text,
  confirmed_date::text, confirmed_quantity::text, received_quantity::text, accepted_quantity::text,
  rejected_quantity::text, cancelled_quantity::text, status, quotation_line_id, notes, version`);

export const getPo = (db: Queryable, id: string, forUpdate = false) =>
  one<PoRow>(
    db,
    forUpdate
      ? sql`SELECT ${PO_COLS} FROM procurement.purchase_order WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${PO_COLS} FROM procurement.purchase_order WHERE id = ${id}`,
  );
export const poLines = (db: Queryable, poIds: readonly string[]) =>
  poIds.length
    ? rows<PoLineRow>(
        db,
        sql`SELECT ${LINE_COLS} FROM procurement.purchase_order_line
            WHERE purchase_order_id = ANY(${uuidArray(poIds)}) ORDER BY purchase_order_id, line_no`,
      )
    : Promise.resolve([] as PoLineRow[]);
export const poLinesById = (db: Queryable, ids: readonly string[]) =>
  ids.length
    ? rows<PoLineRow>(
        db,
        sql`SELECT ${LINE_COLS} FROM procurement.purchase_order_line WHERE id = ANY(${uuidArray(ids)})`,
      )
    : Promise.resolve([] as PoLineRow[]);

const record = (p: Pick<PoRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('purchase_order', 'purchase_order', p, { created });

export const poData = (p: PoRow, extra: Record<string, unknown> = {}) => ({
  purchase_order_id: p.id,
  po_number: p.po_number,
  revision_no: p.revision_no,
  site_id: p.site_id,
  status: p.status,
  supplier_id: p.supplier_id,
  supplier_code: p.supplier_code,
  supplier_name: p.supplier_name,
  procurement_type: p.procurement_type,
  is_emergency: p.is_emergency,
  order_date: p.order_date,
  expected_delivery_date: p.expected_delivery_date,
  currency_code: p.currency_code,
  total: fmtMoney(p.total),
  total_base: fmtMoney(p.total_base),
  buyer_user_id: p.buyer_user_id,
  ...extra,
});

/** Accepted quantity reserved by receipts that are validated but not posted yet, per PO line. */
export async function pendingReceiptQuantities(db: Queryable, poLineIds: readonly string[]) {
  if (poLineIds.length === 0) return new Map<string, string>();
  const r = await rows<{ po_line_id: string; q: string }>(
    db,
    sql`SELECT gl.po_line_id, sum(gl.accepted_quantity)::text AS q FROM procurement.goods_receipt_line gl
        JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
        WHERE gl.po_line_id = ANY(${uuidArray(poLineIds)}) AND g.status IN ('validated', 'posting', 'posting_failed')
        GROUP BY gl.po_line_id`,
  );
  return new Map(r.map((x) => [x.po_line_id, x.q]));
}

export const lineBaseline = (l: PoLineRow, p: Pick<PoRow, 'expected_delivery_date'>) =>
  l.confirmed_date ?? l.original_promised_date ?? l.requested_date ?? p.expected_delivery_date;

// -- views ---------------------------------------------------------------------------------------
async function poViews(db: Queryable, list: PoRow[]): Promise<PurchaseOrder[]> {
  const depts = await codeNames(
    db,
    'department_ref',
    list.map((p) => p.department_id),
  );
  const stats = list.length
    ? await rows<{ purchase_order_id: string; n: string; open: string }>(
        db,
        sql`SELECT purchase_order_id, count(*) AS n,
              count(*) FILTER (WHERE quantity - cancelled_quantity - accepted_quantity > 0
                AND status NOT IN ('cancelled', 'closed')) AS open
            FROM procurement.purchase_order_line WHERE purchase_order_id = ANY(${uuidArray(list.map((p) => p.id))})
            GROUP BY purchase_order_id`,
      )
    : [];
  const s = new Map(stats.map((x) => [x.purchase_order_id, x]));
  return list.map((p) => ({
    id: p.id,
    site_id: p.site_id,
    po_number: p.po_number,
    revision_no: p.revision_no,
    status: p.status,
    supplier: { id: p.supplier_id, code: p.supplier_code, name: p.supplier_name },
    procurement_type: p.procurement_type,
    is_emergency: p.is_emergency,
    buyer_user_id: p.buyer_user_id,
    department: depts(p.department_id),
    order_date: p.order_date,
    expected_delivery_date: p.expected_delivery_date,
    currency_code: p.currency_code,
    exchange_rate: D(p.exchange_rate).toFixed(),
    total: fmtMoney(p.total),
    total_base: fmtMoney(p.total_base),
    source_type: p.source_type,
    reissue_required: p.reissue_required,
    amendment_pending: p.amendment_pending,
    line_count: Number(s.get(p.id)?.n ?? 0),
    outstanding_lines: Number(s.get(p.id)?.open ?? 0),
    issued_at: isoOrNull(p.issued_at),
    created_at: iso(p.created_at),
    version: p.version,
  }));
}

export async function listPurchaseOrders(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof PurchaseOrderListQuery>,
) {
  const sites = principal.sitesWith(P.PO_READ);
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<PoRow>(
    db,
    sql`SELECT ${PO_COLS} FROM procurement.purchase_order p
        WHERE ${where([
          sites === null ? null : sql`p.site_id = ANY(${uuidArray([...sites])})`,
          q.site_id ? sql`p.site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`p.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.supplier_id ? sql`p.supplier_id = ${q.supplier_id}` : null,
          q.is_emergency !== undefined ? sql`p.is_emergency = ${q.is_emergency}` : null,
          q.open
            ? sql`p.status IN ('draft', 'pending_approval', 'approved', 'issued', 'acknowledged', 'partially_confirmed',
                'confirmed', 'partially_received', 'on_hold')`
            : null,
          q.awaiting_confirmation
            ? sql`p.status IN ('issued', 'acknowledged', 'partially_confirmed')`
            : null,
          q.receivable
            ? sql`p.status IN (${sql.join(
                RECEIVABLE_PO.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.item_id
            ? sql`EXISTS (SELECT 1 FROM procurement.purchase_order_line l WHERE l.purchase_order_id = p.id AND l.item_id = ${q.item_id})`
            : null,
          q.requisition_id
            ? sql`EXISTS (SELECT 1 FROM procurement.po_line_requisition k
                JOIN procurement.purchase_order_line l ON l.id = k.po_line_id
                JOIN procurement.requisition_line rl ON rl.id = k.requisition_line_id
                WHERE l.purchase_order_id = p.id AND rl.requisition_id = ${q.requisition_id})`
            : null,
          q.q
            ? sql`(p.po_number ILIKE ${`%${escapeLike(q.q)}%`} OR p.supplier_name ILIKE ${`%${escapeLike(q.q)}%`}
                OR p.supplier_code ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.cursor ? sql`p.po_number < ${q.cursor}` : null,
        ])}
        ORDER BY p.po_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await poViews(db, page),
    next_cursor: more ? (page.at(-1)?.po_number ?? null) : null,
  };
}

export async function poLineViews(
  db: Queryable,
  p: PoRow,
  lines: PoLineRow[],
  today: string,
): Promise<PurchaseOrderLine[]> {
  const items = await codeNames(
    db,
    'item_ref',
    lines.map((l) => l.item_id),
  );
  const cats = await codeNames(
    db,
    'purchase_category',
    lines.map((l) => l.category_id),
  );
  const taxes = await codeNames(
    db,
    'tax_code',
    lines.map((l) => l.tax_code_id),
  );
  const pending = await pendingReceiptQuantities(
    db,
    lines.map((l) => l.id),
  );
  const links = lines.length
    ? await rows<{
        po_line_id: string;
        requisition_line_id: string;
        requisition_id: string;
        requisition_number: string;
        line_no: number;
        quantity: string;
      }>(
        db,
        sql`SELECT k.po_line_id, k.requisition_line_id, rl.requisition_id, r.requisition_number, rl.line_no, k.quantity::text
            FROM procurement.po_line_requisition k
            JOIN procurement.requisition_line rl ON rl.id = k.requisition_line_id
            JOIN procurement.requisition r ON r.id = rl.requisition_id
            WHERE k.po_line_id = ANY(${uuidArray(lines.map((l) => l.id))}) ORDER BY r.requisition_number, rl.line_no`,
      )
    : [];
  return lines.map((l) => {
    const out = outstanding(l);
    const base = lineBaseline(l, p);
    return {
      id: l.id,
      line_no: l.line_no,
      item: items(l.item_id),
      description: l.description,
      category: cats(l.category_id),
      supplier_item_code: l.supplier_item_code,
      quantity: fmtNum(l.quantity),
      uom: l.uom,
      ...baseQuantityOf(l),
      unit_price: fmtPrice(l.unit_price),
      discount_percent: D(l.discount_percent).toFixed(),
      tax_code: taxes(l.tax_code_id),
      tax_rate_percent: D(l.tax_rate_percent).toFixed(),
      amount: fmtMoney(l.amount),
      tax_amount: fmtMoney(l.tax_amount),
      requested_date: l.requested_date,
      original_promised_date: l.original_promised_date,
      confirmed_date: l.confirmed_date,
      confirmed_quantity: fmtNumOrNull(l.confirmed_quantity),
      received_quantity: fmtNum(l.received_quantity),
      accepted_quantity: fmtNum(l.accepted_quantity),
      rejected_quantity: fmtNum(l.rejected_quantity),
      cancelled_quantity: fmtNum(l.cancelled_quantity),
      outstanding_quantity: fmtNum(l.status === 'closed' ? ZERO : out),
      pending_receipt_quantity: fmtNum(pending.get(l.id) ?? '0'),
      status: l.status,
      is_overdue:
        RECEIVABLE_PO.includes(p.status) &&
        out.greaterThan(0) &&
        l.status !== 'closed' &&
        base !== null &&
        base < today,
      quotation_line_id: l.quotation_line_id,
      notes: l.notes,
      requisitions: links
        .filter((k) => k.po_line_id === l.id)
        .map((k) => ({
          requisition_line_id: k.requisition_line_id,
          requisition_id: k.requisition_id,
          requisition_number: k.requisition_number,
          line_no: k.line_no,
          quantity: fmtNum(k.quantity),
        })),
      version: l.version,
    };
  });
}

export async function poDetail(
  db: Queryable,
  principal: Principal,
  id: string,
  now: Date,
): Promise<PurchaseOrderDetail> {
  const p = await getPo(db, id);
  if (!p) throw notFound('PO_NOT_FOUND', 'Purchase order not found');
  const [head] = await poViews(db, [p]);
  const today = await siteDay(db, p.site_id, now);
  const supplier = await getSupplier(db, p.supplier_id);
  const terms = await codeNames(db, 'commercial_term', [p.payment_term_id, p.delivery_term_id]);
  const charges = await rows<{
    id: string;
    charge_type: PurchaseOrderDetail['charges'][number]['charge_type'];
    description: string | null;
    amount: string;
  }>(
    db,
    sql`SELECT id, charge_type, description, amount::text FROM procurement.purchase_order_charge WHERE purchase_order_id = ${id}`,
  );
  const revisions = await rows<{
    id: string;
    revision_no: number;
    kind: 'issue' | 'amendment';
    status: PurchaseOrderDetail['revisions'][number]['status'];
    reason: string | null;
    changes: Record<string, unknown>;
    is_material: boolean;
    total_before: string | null;
    total_after: string | null;
    approval_request_id: string | null;
    created_by: string;
    created_at: unknown;
    applied_at: unknown;
  }>(
    db,
    sql`SELECT id, revision_no, kind, status, reason, changes, is_material, total_before::text, total_after::text,
          approval_request_id, created_by, created_at, applied_at
        FROM procurement.purchase_order_revision WHERE purchase_order_id = ${id} ORDER BY created_at DESC`,
  );
  const confirmations = await rows<{
    id: string;
    confirmation_no: number;
    kind: PurchaseOrderDetail['confirmations'][number]['kind'];
    supplier_reference: string | null;
    lines: PurchaseOrderDetail['confirmations'][number]['lines'];
    notes: string | null;
    confirmed_at: unknown;
    recorded_by: string;
  }>(
    db,
    sql`SELECT id, confirmation_no, kind, supplier_reference, lines, notes, confirmed_at, recorded_by
        FROM procurement.purchase_order_confirmation WHERE purchase_order_id = ${id} ORDER BY confirmation_no DESC`,
  );
  const decision = p.sourcing_decision_id
    ? await one<{ id: string; decision_number: string; rfq_id: string }>(
        db,
        sql`SELECT id, decision_number, rfq_id FROM procurement.sourcing_decision WHERE id = ${p.sourcing_decision_id}`,
      )
    : null;
  return {
    ...head!,
    supplier_status: supplier?.status ?? 'inactive',
    payment_term: terms(p.payment_term_id),
    payment_terms_text: p.payment_terms_text,
    delivery_term: terms(p.delivery_term_id),
    delivery_terms_text: p.delivery_terms_text,
    incoterm_place: p.incoterm_place,
    delivery_address: p.delivery_address,
    billing_address: p.billing_address,
    terms_text: p.terms_text,
    notes: p.notes,
    sourcing_decision: decision,
    sourcing_exception: p.sourcing_exception,
    sourcing_justification: p.sourcing_justification,
    subtotal: fmtMoney(p.subtotal),
    discount_total: fmtMoney(p.discount_total),
    tax_total: fmtMoney(p.tax_total),
    charges_total: fmtMoney(p.charges_total),
    approved_at: isoOrNull(p.approved_at),
    approved_by: p.approved_by,
    issued_by: p.issued_by,
    acknowledged_at: isoOrNull(p.acknowledged_at),
    confirmed_at: isoOrNull(p.confirmed_at),
    closed_at: isoOrNull(p.closed_at),
    close_reason: p.close_reason,
    cancel_reason: p.cancel_reason,
    hold_reason: p.hold_reason,
    attributes: p.attributes ?? {},
    lines: await poLineViews(db, p, await poLines(db, [id]), today),
    charges: charges.map((c) => ({ ...c, amount: fmtMoney(c.amount) })),
    revisions: revisions.map((r) => ({
      id: r.id,
      revision_no: r.revision_no,
      kind: r.kind,
      status: r.status,
      reason: r.reason,
      changes: r.changes ?? {},
      is_material: r.is_material,
      total_before: r.total_before === null ? null : fmtMoney(r.total_before),
      total_after: r.total_after === null ? null : fmtMoney(r.total_after),
      approval_request_id: r.approval_request_id,
      created_by: r.created_by,
      created_at: iso(r.created_at),
      applied_at: isoOrNull(r.applied_at),
    })),
    confirmations: confirmations.map((c) => ({
      id: c.id,
      confirmation_no: c.confirmation_no,
      kind: c.kind,
      supplier_reference: c.supplier_reference,
      lines: c.lines ?? [],
      notes: c.notes,
      confirmed_at: iso(c.confirmed_at),
      recorded_by: c.recorded_by,
    })),
    approvals: await approvalsOfSubject(
      db,
      principal,
      [id, ...revisions.map((r) => r.id), ...(await cancellationApprovalIds(db, id))],
      now,
    ),
    allowed_actions: poActions(p.status, p.reissue_required),
    updated_at: iso(p.updated_at),
  };
}

// -- line preparation ----------------------------------------------------------------------------
export interface PreparedPoLine {
  item_id: string | null;
  description: string | null;
  category_id: string | null;
  supplier_item_code: string | null;
  quantity: string;
  uom: string;
  base_uom: string | null;
  conversion_factor: string;
  unit_price: string;
  discount_percent: string;
  tax_code_id: string | null;
  tax_rate_percent: string;
  requested_date: string | null;
  notes: string | null;
  quotation_line_id: string | null;
  links: { requisition_line_id: string; quantity: string }[];
}

/** Allocates `quantity` across the given requisition lines, in order, up to their outstanding. */
async function allocate(
  db: Queryable,
  siteId: string,
  reqLineIds: readonly string[],
  quantity: Decimal,
  uom: string,
  field: string,
  taken: Map<string, Decimal>,
) {
  if (reqLineIds.length === 0) return [];
  const lines = await requisitionLinesById(db, reqLineIds);
  const byId = new Map(lines.map((l) => [l.id, l]));
  const out: { requisition_line_id: string; quantity: string }[] = [];
  let left = quantity;
  for (const id of reqLineIds) {
    const rl = byId.get(id);
    if (!rl || rl.site_id !== siteId)
      throw invalid(
        'REQUISITION_LINE_NOT_FOUND',
        'Requisition line not found at this plant',
        field,
      );
    const req = (await getRequisition(db, rl.requisition_id))!;
    assertOrderable(req);
    if (rl.uom !== uom) {
      throw invalid(
        'UOM_MISMATCH',
        `Line ${rl.line_no} of ${req.requisition_number} is requested in ${rl.uom}: order it in that unit`,
        field,
      );
    }
    const open = requisitionLineOutstanding(rl).minus(taken.get(id) ?? ZERO);
    if (!open.greaterThan(0)) {
      throw conflict(
        'REQUISITION_LINE_ORDERED',
        `Line ${rl.line_no} of ${req.requisition_number} is fully ordered`,
      );
    }
    const q = Decimal.min(open, left);
    if (q.greaterThan(0)) {
      out.push({ requisition_line_id: id, quantity: q.toFixed() });
      taken.set(id, (taken.get(id) ?? ZERO).plus(q));
      left = left.minus(q);
    }
  }
  // Over-ordering a requisition is allowed; the excess is simply not linked.
  return out;
}

async function preparePoLines(
  db: Queryable,
  siteId: string,
  supplierId: string,
  currency: string,
  orderDay: string,
  input: readonly z.output<typeof PoLineInput>[],
  extra: { quotation_line_id?: string | null }[] = [],
  /** Field name of the lines in the request, for violations. */
  field = 'lines',
): Promise<PreparedPoLine[]> {
  const policy = await loadPolicy(db);
  const items = await findItems(
    db,
    input.map((l) => l.item_id),
  );
  const taken = new Map<string, Decimal>();
  const out: PreparedPoLine[] = [];
  for (const [i, l] of input.entries()) {
    const f = `${field}[${i}]`;
    let uom = l.uom ?? null;
    let category = l.category_id ?? null;
    let code = l.supplier_item_code ?? null;
    let unit: LineUnit = OWN_UNIT;
    // Ordering requisition lines: their unit, unless another is given.
    if (!uom && l.requisition_line_ids.length > 0) {
      uom = (await requisitionLinesById(db, [l.requisition_line_ids[0]!]))[0]?.uom ?? null;
    }
    if (l.item_id) {
      const item = items.get(l.item_id);
      if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', `${f}.item_id`);
      if (item.status !== 'active')
        throw invalid('ITEM_NOT_ACTIVE', `Item ${item.code} is ${item.status}`, `${f}.item_id`);
      uom = uom ?? item.base_uom;
      unit = await lineUnit(db, item, uom, l.quantity, f);
      category = category ?? (await defaultCategory(db, item.item_type));
      if (!code)
        code = (await catalogEntry(db, supplierId, item.id, orderDay))?.supplier_item_code ?? null;
    } else {
      if (!policy.allow_non_catalog_items)
        throw invalid('ITEM_REQUIRED', 'Free-text lines are not allowed', `${f}.item_id`);
      if (!l.description)
        throw invalid(
          'SUBJECT_REQUIRED',
          'An item or a description is required',
          `${f}.description`,
        );
      if (!uom) throw invalid('UOM_REQUIRED', 'A unit of measure is required', `${f}.uom`);
    }
    await requireCategory(db, category, `${f}.category_id`);
    const tax = await requireTaxCode(db, l.tax_code_id, `${f}.tax_code_id`);
    const rate = l.tax_rate_percent ?? tax?.rate_percent ?? '0';
    out.push({
      item_id: l.item_id ?? null,
      description: l.description ?? null,
      category_id: category,
      supplier_item_code: code,
      quantity: l.quantity,
      uom: uom!,
      ...unit,
      unit_price: l.unit_price,
      discount_percent: l.discount_percent,
      tax_code_id: l.tax_code_id ?? null,
      tax_rate_percent: D(rate).toFixed(),
      requested_date: l.requested_date ?? null,
      notes: l.notes ?? null,
      quotation_line_id: extra[i]?.quotation_line_id ?? null,
      links: await allocate(
        db,
        siteId,
        l.requisition_line_ids,
        D(l.quantity),
        uom!,
        `${f}.requisition_line_ids`,
        taken,
      ),
    });
  }
  void currency;
  return out;
}

async function writeLines(
  env: Env,
  p: PoRow,
  lines: PreparedPoLine[],
  startNo = 1,
  replace = true,
) {
  if (replace) {
    const old = await rows<{ requisition_line_id: string }>(
      env.tx,
      sql`SELECT k.requisition_line_id FROM procurement.po_line_requisition k
          JOIN procurement.purchase_order_line l ON l.id = k.po_line_id WHERE l.purchase_order_id = ${p.id}`,
    );
    await env.tx
      .execute(sql`DELETE FROM procurement.po_line_requisition k USING procurement.purchase_order_line l
      WHERE l.id = k.po_line_id AND l.purchase_order_id = ${p.id}`);
    await env.tx.execute(
      sql`DELETE FROM procurement.purchase_order_line WHERE purchase_order_id = ${p.id}`,
    );
    await refreshOrdered(
      env,
      old.map((o) => o.requisition_line_id),
    );
  }
  const touched: string[] = [];
  for (const [i, l] of lines.entries()) {
    const id = uuid7();
    const a = lineAmounts(l);
    await env.tx.execute(sql`
      INSERT INTO procurement.purchase_order_line (id, tenant_id, site_id, purchase_order_id, line_no, item_id,
        description, category_id, supplier_item_code, quantity, uom, base_uom, conversion_factor, unit_price,
        discount_percent, tax_code_id, tax_rate_percent, amount, tax_amount, requested_date, status,
        quotation_line_id, notes, version)
      VALUES (${id}, ${env.tenantId}, ${p.site_id}, ${p.id}, ${startNo + i}, ${l.item_id}, ${l.description},
        ${l.category_id}, ${l.supplier_item_code}, ${l.quantity}, ${l.uom}, ${l.base_uom},
        ${l.conversion_factor}, ${l.unit_price}, ${l.discount_percent},
        ${l.tax_code_id}, ${l.tax_rate_percent}, ${a.net.toFixed(2)}, ${a.tax.toFixed(2)},
        ${l.requested_date ?? p.expected_delivery_date}, 'open', ${l.quotation_line_id}, ${l.notes}, 1)`);
    for (const k of l.links) {
      await withConflicts(() =>
        env.tx.execute(sql`
          INSERT INTO procurement.po_line_requisition (id, tenant_id, site_id, po_line_id, requisition_line_id, quantity, created_at)
          VALUES (${uuid7()}, ${env.tenantId}, ${p.site_id}, ${id}, ${k.requisition_line_id}, ${k.quantity}, ${env.now})`),
      );
      touched.push(k.requisition_line_id);
    }
  }
  await refreshOrdered(env, touched);
}

async function writeCharges(
  env: Env,
  p: PoRow,
  charges: readonly z.output<typeof PoChargeInput>[],
) {
  await env.tx.execute(
    sql`DELETE FROM procurement.purchase_order_charge WHERE purchase_order_id = ${p.id}`,
  );
  for (const c of charges) {
    await env.tx.execute(sql`
      INSERT INTO procurement.purchase_order_charge (id, tenant_id, site_id, purchase_order_id, charge_type, description, amount)
      VALUES (${uuid7()}, ${env.tenantId}, ${p.site_id}, ${p.id}, ${c.charge_type}, ${c.description ?? null}, ${c.amount})`);
  }
}

/** Recomputes amounts and header totals (lines are re-priced from their stored inputs). */
export async function recomputePo(env: Env, poId: string) {
  const p = (await getPo(env.tx, poId))!;
  const lines = await poLines(env.tx, [poId]);
  const charges = await rows<{ amount: string }>(
    env.tx,
    sql`SELECT amount::text FROM procurement.purchase_order_charge WHERE purchase_order_id = ${poId}`,
  );
  const live = lines.map((l) => ({
    quantity: D(l.quantity).minus(D(l.cancelled_quantity)),
    unit_price: l.unit_price,
    discount_percent: l.discount_percent,
    tax_rate_percent: l.tax_rate_percent,
  }));
  for (const [i, l] of lines.entries()) {
    const a = lineAmounts(live[i]!);
    await env.tx
      .execute(sql`UPDATE procurement.purchase_order_line SET amount = ${a.net.toFixed(2)},
      tax_amount = ${a.tax.toFixed(2)} WHERE id = ${l.id}`);
  }
  const t = documentTotals(live, charges);
  await env.tx.execute(sql`
    UPDATE procurement.purchase_order SET subtotal = ${t.subtotal.toFixed(2)}, discount_total = ${t.discount_total.toFixed(2)},
      tax_total = ${t.tax_total.toFixed(2)}, charges_total = ${t.charges_total.toFixed(2)}, total = ${t.total.toFixed(2)},
      total_base = ${toBase(t.total, p.exchange_rate).toFixed(2)}
    WHERE id = ${poId}`);
  return t;
}

// -- creation ------------------------------------------------------------------------------------
type Header = z.output<typeof CreatePurchaseOrderBody>;
type HeaderFields = Omit<Header, 'site_id' | 'supplier_id' | 'lines' | 'charges'>;

interface NewPo {
  site_id: string;
  supplier: SupplierRow;
  header: HeaderFields;
  source_type: PoRow['source_type'];
  sourcing_decision_id: string | null;
  currency: string;
  orderDay: string;
  payment_term_id: string | null;
  delivery_term_id: string | null;
}

async function insertPo(
  ctx: CommandContext,
  n: NewPo,
  lines: PreparedPoLine[],
  charges: readonly z.output<typeof PoChargeInput>[],
) {
  const policy = await loadPolicy(ctx.tx);
  const rate = await rateFor(ctx.tx, n.currency, policy.base_currency, n.orderDay);
  const pay = await requireTerm(ctx.tx, n.payment_term_id, 'payment', 'payment_term_id');
  const del = await requireTerm(ctx.tx, n.delivery_term_id, 'delivery', 'delivery_term_id');
  await requireDepartment(ctx.tx, n.header.department_id, 'department_id');
  const h = n.header;
  if (h.sourcing_exception && !h.sourcing_justification?.trim()) {
    throw invalid(
      'JUSTIFICATION_REQUIRED',
      'A sourcing exception needs a justification',
      'sourcing_justification',
    );
  }
  const id = uuid7();
  const number = await nextNumber(ctx.tx, ctx.tenantId, 'purchase_order', 'PO-');
  const deliveryAddress = h.delivery_address ?? (await plantAddress(ctx.tx, n.site_id));
  await ctx.tx.execute(sql`
    INSERT INTO procurement.purchase_order (id, tenant_id, site_id, po_number, revision_no, status, supplier_id,
      supplier_code, supplier_name, procurement_type, is_emergency, buyer_user_id, department_id, order_date,
      expected_delivery_date, currency_code, exchange_rate, payment_term_id, payment_terms_text, delivery_term_id,
      delivery_terms_text, incoterm_place, delivery_address, billing_address, terms_text, notes, source_type,
      sourcing_decision_id, sourcing_exception, sourcing_justification, subtotal, discount_total, tax_total,
      charges_total, total, total_base, attributes, version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${ctx.tenantId}, ${n.site_id}, ${number}, 0, 'draft', ${n.supplier.id}, ${n.supplier.code},
      ${n.supplier.legal_name}, ${h.procurement_type}, ${h.is_emergency || h.procurement_type === 'emergency'},
      ${ctx.principal.id}, ${h.department_id ?? null}, ${n.orderDay}, ${h.expected_delivery_date ?? null}, ${n.currency},
      ${rate}, ${pay?.id ?? null}, ${pay?.name ?? null}, ${del?.id ?? null},
      ${del ? `${del.incoterm ?? del.code}${h.incoterm_place ? ` ${h.incoterm_place}` : ''}` : null},
      ${h.incoterm_place ?? null}, ${deliveryAddress ? JSON.stringify(deliveryAddress) : null}::jsonb,
      ${h.billing_address ? JSON.stringify(h.billing_address) : null}::jsonb, ${h.terms_text ?? null}, ${h.notes ?? null},
      ${n.source_type}, ${n.sourcing_decision_id}, ${h.sourcing_exception ?? null}, ${h.sourcing_justification ?? null},
      0, 0, 0, 0, 0, 0, ${JSON.stringify(h.attributes ?? {})}::jsonb, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
      ${ctx.principal.id})`);
  const env = commandEnv(ctx);
  const p = (await getPo(ctx.tx, id))!;
  await writeLines(env, p, lines);
  await writeCharges(env, p, charges);
  await recomputePo(env, id);
  const after = (await getPo(ctx.tx, id))!;
  ctx.track(
    record(after, true)
      .event(
        'created',
        ctx.now,
        poData(after, { source_type: n.source_type, line_count: lines.length }),
        after.site_id,
      )
      .transition('create', null, 'draft', ctx.now),
  );
  ctx.audit({
    resourceType: 'purchase_order',
    resourceId: id,
    changes: changed({ po_number: number, supplier: n.supplier.code }),
  });
  return after;
}

async function plantAddress(db: Queryable, siteId: string): Promise<AddressSnapshot | null> {
  const s = await one<{ name: string }>(
    db,
    sql`SELECT name FROM procurement.site_ref WHERE id = ${siteId}`,
  );
  return s ? { name: s.name } : null;
}

async function supplierForOrder(db: Queryable, supplierId: string) {
  const s = await getSupplier(db, supplierId);
  if (!s) throw invalid('SUPPLIER_NOT_FOUND', 'Supplier not found', 'supplier_id');
  const policy = await loadPolicy(db);
  requireOrderable(s, policy.require_qualified_supplier);
  return s;
}

export const CreatePurchaseOrder = defineCommand({
  type: 'procurement.CreatePurchaseOrder.v1',
  permission: null,
  schema: CreatePurchaseOrderBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.PO_CREATE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    const supplier = await supplierForOrder(ctx.tx, b.supplier_id);
    const policy = await loadPolicy(ctx.tx);
    const orderDay = b.order_date ?? (await siteDay(ctx.tx, b.site_id, ctx.now));
    const currency = b.currency_code ?? supplier.currency_code ?? policy.base_currency;
    const lines = await preparePoLines(ctx.tx, b.site_id, supplier.id, currency, orderDay, b.lines);
    const { site_id: _s, supplier_id: _x, lines: _l, charges, ...header } = b;
    const p = await insertPo(
      ctx,
      {
        site_id: b.site_id,
        supplier,
        header,
        source_type: lines.some((l) => l.links.length) ? 'requisition' : 'manual',
        sourcing_decision_id: null,
        currency,
        orderDay,
        payment_term_id: b.payment_term_id ?? supplier.payment_term_id,
        delivery_term_id: b.delivery_term_id ?? supplier.delivery_term_id,
      },
      lines,
      charges,
    );
    return poDetail(ctx.tx, ctx.principal, p.id, ctx.now);
  },
});

export const CreatePoFromRequisitions = defineCommand({
  type: 'procurement.CreatePoFromRequisitions.v1',
  permission: null,
  schema: PoFromRequisitionsBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.PO_CREATE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    const supplier = await supplierForOrder(ctx.tx, b.supplier_id);
    const policy = await loadPolicy(ctx.tx);
    const orderDay = b.order_date ?? (await siteDay(ctx.tx, b.site_id, ctx.now));
    const currency = b.currency_code ?? supplier.currency_code ?? policy.base_currency;
    const reqLines = await requisitionLinesById(
      ctx.tx,
      b.lines.map((l) => l.requisition_line_id),
    );
    const byId = new Map(reqLines.map((l) => [l.id, l]));
    type Draft = { input: z.output<typeof PoLineInput>; rl: RequisitionLineRow };
    const drafts: Draft[] = [];
    for (const [i, l] of b.lines.entries()) {
      const rl = byId.get(l.requisition_line_id);
      if (!rl || rl.site_id !== b.site_id) {
        throw invalid(
          'REQUISITION_LINE_NOT_FOUND',
          'Requisition line not found at this plant',
          `lines[${i}].requisition_line_id`,
        );
      }
      const qty = l.quantity ?? requisitionLineOutstanding(rl).toFixed();
      let price = l.unit_price ?? null;
      if (price === null && rl.item_id) {
        const cat = await catalogEntry(ctx.tx, supplier.id, rl.item_id, orderDay);
        if (cat?.unit_price && (cat.currency_code ?? currency) === currency)
          price = D(cat.unit_price).toFixed();
      }
      if (price === null && rl.estimated_unit_price && rl.currency_code === currency)
        price = D(rl.estimated_unit_price).toFixed();
      if (price === null) {
        throw invalid(
          'PRICE_REQUIRED',
          'No catalog or estimated price in the order currency: give a unit price',
          `lines[${i}].unit_price`,
        );
      }
      drafts.push({
        rl,
        input: {
          item_id: rl.item_id,
          description: rl.description,
          category_id: rl.category_id,
          quantity: qty,
          uom: rl.uom,
          unit_price: price,
          discount_percent: '0',
          tax_code_id: l.tax_code_id ?? null,
          requested_date: dayOrNull(rl.needed_by),
          notes: rl.specification,
          requisition_line_ids: [rl.id],
        },
      });
    }
    // Consolidation: one PO line per item / price / tax with several requisition links.
    const merged: z.output<typeof PoLineInput>[] = [];
    if (b.consolidate) {
      const groups = new Map<string, z.output<typeof PoLineInput>>();
      for (const d of drafts) {
        const key = d.input.item_id
          ? `${d.input.item_id}|${D(d.input.unit_price).toFixed()}|${d.input.tax_code_id ?? ''}|${d.input.uom}`
          : `free|${d.rl.id}`;
        const g = groups.get(key);
        if (!g)
          groups.set(key, { ...d.input, requisition_line_ids: [...d.input.requisition_line_ids] });
        else {
          g.quantity = D(g.quantity).plus(D(d.input.quantity)).toFixed();
          g.requisition_line_ids.push(d.rl.id);
          if (
            d.input.requested_date &&
            (!g.requested_date || d.input.requested_date < g.requested_date)
          ) {
            g.requested_date = d.input.requested_date;
          }
        }
      }
      merged.push(...groups.values());
    } else merged.push(...drafts.map((d) => d.input));
    const lines = await preparePoLines(ctx.tx, b.site_id, supplier.id, currency, orderDay, merged);
    const { site_id: _s, supplier_id: _x, lines: _l, consolidate: _c, ...header } = b;
    const p = await insertPo(
      ctx,
      {
        site_id: b.site_id,
        supplier,
        header,
        source_type: 'requisition',
        sourcing_decision_id: null,
        currency,
        orderDay,
        payment_term_id: b.payment_term_id ?? supplier.payment_term_id,
        delivery_term_id: b.delivery_term_id ?? supplier.delivery_term_id,
      },
      lines,
      [],
    );
    return poDetail(ctx.tx, ctx.principal, p.id, ctx.now);
  },
});

export const CreatePoFromAward = defineCommand({
  type: 'procurement.CreatePoFromAward.v1',
  permission: null,
  schema: PoFromAwardBody,
  successStatus: 201,
  async handle(b, ctx) {
    const d = await getDecision(ctx.tx, b.sourcing_decision_id);
    if (!d)
      throw invalid('DECISION_NOT_FOUND', 'Sourcing decision not found', 'sourcing_decision_id');
    authorize(ctx.principal, P.PO_CREATE, d.site_id);
    if (d.status !== 'approved')
      throw conflict(
        'DECISION_NOT_APPROVED',
        `Sourcing decision ${d.decision_number} is ${d.status.replace('_', ' ')}`,
      );
    const supplier = await supplierForOrder(ctx.tx, d.supplier_id);
    const q = (await getQuotation(ctx.tx, d.quotation_id))!;
    const qls = await quotationLines(ctx.tx, [q.id]);
    const rls = await rfqLines(ctx.tx, d.rfq_id);
    const awards = await decisionAwards(ctx.tx, [d.id]);
    const ordered = await rows<{ quotation_line_id: string; q: string }>(
      ctx.tx,
      sql`SELECT l.quotation_line_id, sum(l.quantity - l.cancelled_quantity)::text AS q
          FROM procurement.purchase_order_line l JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
          WHERE p.sourcing_decision_id = ${d.id} AND p.status <> 'cancelled' GROUP BY l.quotation_line_id`,
    );
    const orderedMap = new Map(ordered.map((o) => [o.quotation_line_id, D(o.q)]));
    const input: z.output<typeof PoLineInput>[] = [];
    const extra: { quotation_line_id: string }[] = [];
    for (const a of awards) {
      const ql = qls.find((l) => l.id === a.quotation_line_id)!;
      const rl = rls.find((l) => l.id === a.rfq_line_id)!;
      const left = D(a.quantity).minus(orderedMap.get(ql.id) ?? ZERO);
      if (!left.greaterThan(0)) continue;
      input.push({
        item_id: rl.item_id,
        description: ql.is_alternative ? ql.alternative_description : rl.description,
        category_id: null,
        quantity: left.toFixed(),
        uom: rl.uom,
        unit_price: D(ql.unit_price).toFixed(),
        discount_percent: D(ql.discount_percent).toFixed(),
        tax_code_id: null,
        tax_rate_percent: D(ql.tax_rate_percent).toFixed(),
        requested_date: dayOrNull(rl.needed_by),
        notes: rl.specification,
        requisition_line_ids: rl.requisition_line_id ? [rl.requisition_line_id] : [],
      });
      extra.push({ quotation_line_id: ql.id });
    }
    if (input.length === 0)
      throw conflict('AWARD_ORDERED', 'Every awarded line is already on a purchase order');
    const orderDay = b.order_date ?? (await siteDay(ctx.tx, d.site_id, ctx.now));
    const lines = await preparePoLines(
      ctx.tx,
      d.site_id,
      supplier.id,
      q.currency_code,
      orderDay,
      input,
      extra,
    );
    const charges = await rows<{
      charge_type: z.output<typeof PoChargeInput>['charge_type'];
      description: string | null;
      amount: string;
    }>(
      ctx.tx,
      sql`SELECT charge_type, description, amount::text FROM procurement.quotation_charge WHERE quotation_id = ${q.id}`,
    );
    const { sourcing_decision_id: _d, ...header } = b;
    const anyPo = await one(
      ctx.tx,
      sql`SELECT 1 FROM procurement.purchase_order WHERE sourcing_decision_id = ${d.id} AND status <> 'cancelled'`,
    );
    const p = await insertPo(
      ctx,
      {
        site_id: d.site_id,
        supplier,
        header,
        source_type: 'sourcing_decision',
        sourcing_decision_id: d.id,
        currency: q.currency_code,
        orderDay,
        payment_term_id: b.payment_term_id ?? q.payment_term_id ?? supplier.payment_term_id,
        delivery_term_id: b.delivery_term_id ?? q.delivery_term_id ?? supplier.delivery_term_id,
      },
      lines,
      anyPo ? [] : charges.map((c) => ({ ...c, description: c.description ?? undefined })),
    );
    return poDetail(ctx.tx, ctx.principal, p.id, ctx.now);
  },
});

// -- editing drafts ------------------------------------------------------------------------------
async function poFor(ctx: CommandContext, id: string, action: PoAction, permission: string) {
  const p = await getPo(ctx.tx, id, true);
  if (!p) throw notFound('PO_NOT_FOUND', 'Purchase order not found');
  authorize(ctx.principal, permission, p.site_id);
  checkVersion(ctx, p.version, `Purchase order ${p.po_number}`);
  guard('purchase_order', action, p.status, PO_FROM[action]);
  return p;
}

export const UpdatePurchaseOrder = defineCommand({
  type: 'procurement.UpdatePurchaseOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdatePurchaseOrderBody }),
  async handle({ id, changes }, ctx) {
    const p = await poFor(ctx, id, 'edit', P.PO_CREATE);
    await requireDepartment(ctx.tx, changes.department_id, 'department_id');
    const set: SQL[] = patchSet(
      changes,
      [
        'procurement_type',
        'is_emergency',
        'department_id',
        'order_date',
        'expected_delivery_date',
        'currency_code',
        'incoterm_place',
        'delivery_address',
        'billing_address',
        'terms_text',
        'notes',
        'sourcing_exception',
        'sourcing_justification',
        'attributes',
      ],
      ['delivery_address', 'billing_address', 'attributes'],
    );
    if (changes.payment_term_id !== undefined) {
      const t = await requireTerm(ctx.tx, changes.payment_term_id, 'payment', 'payment_term_id');
      set.push(sql`payment_term_id = ${t?.id ?? null}, payment_terms_text = ${t?.name ?? null}`);
    }
    if (changes.delivery_term_id !== undefined) {
      const t = await requireTerm(ctx.tx, changes.delivery_term_id, 'delivery', 'delivery_term_id');
      set.push(
        sql`delivery_term_id = ${t?.id ?? null}, delivery_terms_text = ${t ? (t.incoterm ?? t.code) : null}`,
      );
    }
    if (changes.currency_code || changes.order_date) {
      const policy = await loadPolicy(ctx.tx);
      const rate = await rateFor(
        ctx.tx,
        changes.currency_code ?? p.currency_code,
        policy.base_currency,
        changes.order_date ?? p.order_date,
      );
      set.push(sql`exchange_rate = ${rate}`);
    }
    if (set.length) {
      await guardedUpdate(
        ctx.tx,
        'purchase_order',
        id,
        p.version,
        sql.join([...set, touch(ctx)], sql`, `),
      );
      await recomputePo(commandEnv(ctx), id);
    }
    ctx.audit({ resourceType: 'purchase_order', resourceId: id, changes: changed(changes) });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const ReplacePoLines = defineCommand({
  type: 'procurement.ReplacePoLines.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplacePoLinesBody.shape),
  async handle({ id, lines }, ctx) {
    const p = await poFor(ctx, id, 'edit', P.PO_CREATE);
    const env = commandEnv(ctx);
    // Release this PO's requisition links first so their quantity is available again.
    await writeLines(env, p, []);
    const prepared = await preparePoLines(
      ctx.tx,
      p.site_id,
      p.supplier_id,
      p.currency_code,
      p.order_date,
      lines,
    );
    await writeLines(env, p, prepared, 1, false);
    await recomputePo(env, id);
    await guardedUpdate(ctx.tx, 'purchase_order', id, p.version, touch(ctx));
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: changed({ lines: lines.length }),
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const ReplacePoCharges = defineCommand({
  type: 'procurement.ReplacePoCharges.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplacePoChargesBody.shape),
  async handle({ id, charges }, ctx) {
    const p = await poFor(ctx, id, 'edit', P.PO_CREATE);
    const env = commandEnv(ctx);
    await writeCharges(env, p, charges);
    await recomputePo(env, id);
    await guardedUpdate(ctx.tx, 'purchase_order', id, p.version, touch(ctx));
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: changed({ charges: charges.length }),
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- status helpers ------------------------------------------------------------------------------
export async function setPoStatus(
  env: Env,
  p: PoRow,
  to: PurchaseOrderStatus,
  action: string,
  set: SQL | null,
  event: string | null,
  reason: string | null = null,
  extra: Record<string, unknown> = {},
) {
  await guardedUpdate(
    env.tx,
    'purchase_order',
    p.id,
    p.version,
    sql.join(
      [sql`status = ${to}`, ...(set ? [set] : []), touch({ now: env.now, userId: env.userId })],
      sql`, `,
    ),
  );
  const after = (await getPo(env.tx, p.id))!;
  const rec = record(p);
  if (to !== p.status) rec.transition(action, p.status, to, env.now, reason);
  if (event)
    rec.event(
      event,
      env.now,
      poData(after, { from_status: p.status, reason, ...extra }),
      p.site_id,
    );
  env.sink(rec);
  return after;
}

// -- submit and approval -------------------------------------------------------------------------
async function submitPo(ctx: CommandContext, p: PoRow) {
  const lines = await poLines(ctx.tx, [p.id]);
  if (lines.length === 0)
    throw conflict('LINES_REQUIRED', 'Add at least one line before submitting');
  const supplier = await supplierForOrder(ctx.tx, p.supplier_id);
  const policy = await loadPolicy(ctx.tx);
  if (
    policy.rfq_required_above !== null &&
    p.source_type !== 'sourcing_decision' &&
    D(p.total_base).greaterThan(D(policy.rfq_required_above)) &&
    !p.sourcing_exception
  ) {
    throw conflict(
      'SOURCING_REQUIRED',
      `Orders above ${D(policy.rfq_required_above).toFixed(2)} ${policy.base_currency} need an RFQ award or a documented sourcing exception`,
      { threshold: D(policy.rfq_required_above).toFixed(2), total_base: fmtMoney(p.total_base) },
    );
  }
  if (p.is_emergency && !p.sourcing_justification?.trim() && !p.notes?.trim()) {
    throw invalid(
      'EMERGENCY_JUSTIFICATION_REQUIRED',
      'Emergency orders need a justification',
      'sourcing_justification',
    );
  }
  const env = commandEnv(ctx);
  const approval = await requestApproval(env, {
    subject_type: 'purchase_order',
    subject_id: p.id,
    subject_number: p.po_number,
    site_id: p.site_id,
    summary: `${p.po_number} — ${p.supplier_code} ${p.supplier_name}`,
    amount: fmtMoney(p.total),
    currency_code: p.currency_code,
    amount_base: fmtMoney(p.total_base),
    owner_user_id: p.buyer_user_id,
    department_id: p.department_id,
    category_ids: lines.map((l) => l.category_id).filter((x): x is string => Boolean(x)),
    procurement_type: p.procurement_type,
    is_emergency: p.is_emergency,
    supplier_risk: supplier.risk_level,
  });
  const after = await setPoStatus(
    env,
    p,
    'pending_approval',
    'submit',
    sql`approval_request_id = ${approval?.id ?? null}`,
    null,
  );
  if (!approval) await approvePo(env, after);
}

async function approvePo(env: Env, p: PoRow) {
  await setPoStatus(
    env,
    p,
    'approved',
    'approve',
    sql`approved_at = ${env.now}, approved_by = ${env.userId}`,
    'approved',
  );
}

registerApprovalSubject('purchase_order', {
  permission: P.PO_APPROVE,
  async approved(env, req) {
    const p = await getPo(env.tx, req.subject_id, true);
    if (p?.status === 'pending_approval') await approvePo(env, p);
  },
  async rejected(env, req, comments) {
    const p = await getPo(env.tx, req.subject_id, true);
    if (p?.status !== 'pending_approval') return;
    await setPoStatus(env, p, 'draft', 'reject', sql`approval_request_id = NULL`, null, comments);
  },
});

// -- issue, acknowledge, confirm -----------------------------------------------------------------
async function snapshotOf(db: Queryable, p: PoRow) {
  const lines = await poLines(db, [p.id]);
  const charges = await rows(
    db,
    sql`SELECT charge_type, description, amount::text FROM procurement.purchase_order_charge WHERE purchase_order_id = ${p.id}`,
  );
  const { version: _v, created_at: _c, updated_at: _u, ...head } = p;
  return { header: head, lines, charges };
}

async function issuePo(ctx: CommandContext, p: PoRow) {
  const supplier = await supplierForOrder(ctx.tx, p.supplier_id);
  const env = commandEnv(ctx);
  const reissue = p.status !== 'approved';
  const revisionNo = reissue ? p.revision_no : Math.max(p.revision_no, 0);
  await ctx.tx.execute(sql`
    INSERT INTO procurement.purchase_order_revision (id, tenant_id, site_id, purchase_order_id, revision_no, kind,
      status, reason, changes, snapshot, is_material, total_before, total_after, created_by, created_at, applied_at)
    VALUES (${uuid7()}, ${ctx.tenantId}, ${p.site_id}, ${p.id}, ${revisionNo}, 'issue', 'applied',
      ${reissue ? 'Re-issued after amendment' : null}, '{}'::jsonb, ${JSON.stringify(await snapshotOf(ctx.tx, p))}::jsonb,
      false, ${p.total}, ${p.total}, ${ctx.principal.id}, ${ctx.now}, ${ctx.now})
    ON CONFLICT (purchase_order_id, revision_no, kind) DO UPDATE SET snapshot = EXCLUDED.snapshot,
      applied_at = EXCLUDED.applied_at, created_by = EXCLUDED.created_by`);
  const to: PurchaseOrderStatus = reissue ? p.status : 'issued';
  const after = await setPoStatus(
    env,
    p,
    to,
    reissue ? 'reissue' : 'issue',
    sql`issued_at = ${ctx.now}, issued_by = ${ctx.principal.id}, reissue_required = false`,
    'issued',
    null,
    { reissue },
  );
  await ctx.tx.execute(
    sql`UPDATE procurement.supplier SET last_order_at = ${ctx.now} WHERE id = ${supplier.id}`,
  );
  if (!reissue) {
    const lines = await poLines(ctx.tx, [p.id]);
    for (const l of lines) {
      if (!l.item_id) continue;
      const unit = netUnitPrice(l.unit_price, l.discount_percent);
      await ctx.tx.execute(sql`
        INSERT INTO procurement.price_history (id, tenant_id, site_id, item_id, supplier_id, purchase_order_id, po_line_id,
          source, document_number, unit_price, currency_code, unit_price_base, quantity, uom, price_date, created_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${p.site_id}, ${l.item_id}, ${p.supplier_id}, ${p.id}, ${l.id},
          'purchase_order', ${p.po_number}, ${unit.toFixed()}, ${p.currency_code},
          ${priceToBase(unit, p.exchange_rate).toFixed()}, ${l.quantity}, ${l.uom}, ${p.order_date}, ${ctx.now})`);
    }
  }
  return after;
}

async function recordConfirmation(
  ctx: CommandContext,
  p: PoRow,
  kind: 'acknowledgement' | 'confirmation' | 'rejection',
  b: {
    supplier_reference?: string | null;
    confirmed_at?: string | null;
    notes?: string | null;
    lines: { po_line_id: string; confirmed_quantity: string; confirmed_date: string }[];
  },
) {
  const n = await one<{ n: number }>(
    ctx.tx,
    sql`SELECT COALESCE(max(confirmation_no), 0) + 1 AS n FROM procurement.purchase_order_confirmation WHERE purchase_order_id = ${p.id}`,
  );
  await ctx.tx.execute(sql`
    INSERT INTO procurement.purchase_order_confirmation (id, tenant_id, site_id, purchase_order_id, confirmation_no, kind,
      supplier_reference, lines, notes, confirmed_at, recorded_by, recorded_at)
    VALUES (${uuid7()}, ${ctx.tenantId}, ${p.site_id}, ${p.id}, ${Number(n!.n)}, ${kind}, ${b.supplier_reference ?? null},
      ${JSON.stringify(b.lines)}::jsonb, ${b.notes ?? null}, ${b.confirmed_at ?? ctx.now}, ${ctx.principal.id}, ${ctx.now})`);
}

export const ConfirmPurchaseOrder = defineCommand({
  type: 'procurement.ConfirmPurchaseOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ConfirmPurchaseOrderBody.shape),
  async handle({ id, ...b }, ctx) {
    const p = await poFor(
      ctx,
      id,
      b.kind === 'acknowledgement' ? 'acknowledge' : 'confirm',
      P.PO_CREATE,
    );
    const env = commandEnv(ctx);
    if (b.kind === 'acknowledgement') {
      await recordConfirmation(ctx, p, 'acknowledgement', b);
      await setPoStatus(
        env,
        p,
        'acknowledged',
        'acknowledge',
        sql`acknowledged_at = ${b.confirmed_at ?? ctx.now}`,
        'acknowledged',
      );
    } else if (b.kind === 'rejection') {
      if (!b.notes?.trim())
        throw invalid('REASON_REQUIRED', 'Record why the supplier rejected the order', 'notes');
      await recordConfirmation(ctx, p, 'rejection', b);
      await setPoStatus(env, p, p.status, 'supplier_rejection', null, 'confirmed', b.notes, {
        kind: 'rejection',
      });
    } else {
      if (b.lines.length === 0)
        throw invalid('LINES_REQUIRED', 'Confirm at least one line', 'lines');
      const lines = await poLines(ctx.tx, [id]);
      const byId = new Map(lines.map((l) => [l.id, l]));
      for (const [i, c] of b.lines.entries()) {
        const l = byId.get(c.po_line_id);
        if (!l)
          throw invalid(
            'PO_LINE_NOT_FOUND',
            'The line is not part of the order',
            `lines[${i}].po_line_id`,
          );
        await ctx.tx.execute(sql`
          UPDATE procurement.purchase_order_line SET confirmed_quantity = ${c.confirmed_quantity},
            confirmed_date = ${c.confirmed_date}, original_promised_date = COALESCE(original_promised_date, ${c.confirmed_date}),
            version = version + 1
          WHERE id = ${l.id}`);
      }
      await recordConfirmation(ctx, p, 'confirmation', b);
      const after = await poLines(ctx.tx, [id]);
      const open = after.filter((l) => !['cancelled', 'closed'].includes(l.status));
      const full = open.every(
        (l) =>
          l.confirmed_quantity !== null &&
          D(l.confirmed_quantity).greaterThanOrEqualTo(
            D(l.quantity).minus(D(l.cancelled_quantity)),
          ),
      );
      const to: PurchaseOrderStatus =
        p.status === 'partially_received' ? p.status : full ? 'confirmed' : 'partially_confirmed';
      await setPoStatus(
        env,
        p,
        to,
        'confirm',
        sql`confirmed_at = ${b.confirmed_at ?? ctx.now}`,
        'confirmed',
        null,
        {
          kind: 'confirmation',
          lines: b.lines,
          fully_confirmed: full,
        },
      );
    }
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: changed({ confirmation: b.kind }),
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- amendments ----------------------------------------------------------------------------------
type Amendment = z.output<typeof AmendPurchaseOrderBody>;

async function applyAmendment(env: Env, p: PoRow, a: Amendment, revisionId: string) {
  const header = a.header;
  const set: SQL[] = patchSet(
    header,
    ['expected_delivery_date', 'incoterm_place', 'delivery_address', 'terms_text', 'notes'],
    ['delivery_address'],
  );
  if (header.payment_term_id !== undefined) {
    const t = await requireTerm(
      env.tx,
      header.payment_term_id,
      'payment',
      'header.payment_term_id',
    );
    set.push(sql`payment_term_id = ${t?.id ?? null}, payment_terms_text = ${t?.name ?? null}`);
  }
  if (header.delivery_term_id !== undefined) {
    const t = await requireTerm(
      env.tx,
      header.delivery_term_id,
      'delivery',
      'header.delivery_term_id',
    );
    set.push(
      sql`delivery_term_id = ${t?.id ?? null}, delivery_terms_text = ${t ? (t.incoterm ?? t.code) : null}`,
    );
  }
  for (const l of a.lines) {
    const parts = patchSet(l, [
      'quantity',
      'unit_price',
      'discount_percent',
      'tax_rate_percent',
      'requested_date',
    ]);
    if (parts.length) {
      await env.tx
        .execute(sql`UPDATE procurement.purchase_order_line SET ${sql.join(parts, sql`, `)}, version = version + 1
        WHERE id = ${l.po_line_id}`);
    }
  }
  if (a.add_lines.length) {
    const max = await one<{ n: number }>(
      env.tx,
      sql`SELECT COALESCE(max(line_no), 0) AS n FROM procurement.purchase_order_line WHERE purchase_order_id = ${p.id}`,
    );
    const prepared = await preparePoLines(
      env.tx,
      p.site_id,
      p.supplier_id,
      p.currency_code,
      p.order_date,
      a.add_lines,
    );
    await writeLines(env, p, prepared, Number(max!.n) + 1, false);
  }
  if (a.charges) await writeCharges(env, p, a.charges);
  const linesAfter = await poLines(env.tx, [p.id]);
  for (const l of linesAfter) {
    const st = lineStatus(l, l.status === 'closed');
    if (st !== l.status)
      await env.tx.execute(
        sql`UPDATE procurement.purchase_order_line SET status = ${st} WHERE id = ${l.id}`,
      );
  }
  await refreshOrderedOf(env, p.id);
  await recomputePo(env, p.id);
  await env.tx
    .execute(sql`UPDATE procurement.purchase_order_revision SET status = 'applied', applied_at = ${env.now},
    total_after = (SELECT total FROM procurement.purchase_order WHERE id = ${p.id}) WHERE id = ${revisionId}`);
  const fresh = (await getPo(env.tx, p.id, true))!;
  await setPoStatus(
    env,
    fresh,
    fresh.status,
    'amend',
    sql.join(
      [
        ...set,
        sql`revision_no = revision_no + 1, reissue_required = true, amendment_pending = false`,
      ],
      sql`, `,
    ),
    'amended',
    a.reason,
    { revision_id: revisionId, changes: a },
  );
  await rollUpPo(env, p.id);
}

async function refreshOrderedOf(env: Env, poId: string) {
  const r = await rows<{ requisition_line_id: string }>(
    env.tx,
    sql`SELECT k.requisition_line_id FROM procurement.po_line_requisition k
        JOIN procurement.purchase_order_line l ON l.id = k.po_line_id WHERE l.purchase_order_id = ${poId}`,
  );
  await refreshOrdered(
    env,
    r.map((x) => x.requisition_line_id),
  );
}

export const AmendPurchaseOrder = defineCommand({
  type: 'procurement.AmendPurchaseOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(AmendPurchaseOrderBody.shape),
  async handle({ id, ...a }, ctx) {
    const p = await poFor(ctx, id, 'amend', P.PO_AMEND);
    if (p.amendment_pending)
      throw conflict('AMENDMENT_PENDING', 'An amendment is already pending approval');
    const reason = reasonRequired(a.reason);
    const policy = await loadPolicy(ctx.tx);
    const lines = await poLines(ctx.tx, [id]);
    const byId = new Map(lines.map((l) => [l.id, l]));
    const pending = await pendingReceiptQuantities(
      ctx.tx,
      lines.map((l) => l.id),
    );
    let material = a.add_lines.length > 0;
    // Check added lines now, so the requester (not the approver) hears about a bad line.
    if (a.add_lines.length)
      await preparePoLines(
        ctx.tx,
        p.site_id,
        p.supplier_id,
        p.currency_code,
        p.order_date,
        a.add_lines,
        [],
        'add_lines',
      );
    for (const [i, c] of a.lines.entries()) {
      const l = byId.get(c.po_line_id);
      if (!l)
        throw invalid(
          'PO_LINE_NOT_FOUND',
          'The line is not part of the order',
          `lines[${i}].po_line_id`,
        );
      if (['cancelled', 'closed'].includes(l.status))
        throw conflict('LINE_CLOSED', `Line ${l.line_no} is ${l.status}`);
      if (c.quantity !== undefined) {
        const floor = D(l.accepted_quantity)
          .plus(D(l.cancelled_quantity))
          .plus(D(pending.get(l.id) ?? 0));
        if (D(c.quantity).lessThan(floor)) {
          throw invalid(
            'QUANTITY_BELOW_RECEIVED',
            `Line ${l.line_no} cannot go below ${fmtNum(floor)} (received, cancelled or pending receipt)`,
            `lines[${i}].quantity`,
          );
        }
        if (!D(c.quantity).equals(D(l.quantity))) material = true;
      }
      if (c.unit_price !== undefined && !D(c.unit_price).equals(D(l.unit_price))) material = true;
      if (c.discount_percent !== undefined && !D(c.discount_percent).equals(D(l.discount_percent)))
        material = true;
      if (c.tax_rate_percent !== undefined && !D(c.tax_rate_percent).equals(D(l.tax_rate_percent)))
        material = true;
    }
    // Estimated new total for the materiality check.
    const projected = lines.map((l) => {
      const c = a.lines.find((x) => x.po_line_id === l.id);
      return {
        quantity: D(c?.quantity ?? l.quantity).minus(D(l.cancelled_quantity)),
        unit_price: c?.unit_price ?? l.unit_price,
        discount_percent: c?.discount_percent ?? l.discount_percent,
        tax_rate_percent: c?.tax_rate_percent ?? l.tax_rate_percent,
      };
    });
    for (const l of a.add_lines)
      projected.push({
        quantity: D(l.quantity),
        unit_price: l.unit_price,
        discount_percent: l.discount_percent,
        tax_rate_percent: l.tax_rate_percent ?? '0',
      });
    const charges =
      a.charges ??
      (await rows<{ amount: string }>(
        ctx.tx,
        sql`SELECT amount::text FROM procurement.purchase_order_charge WHERE purchase_order_id = ${id}`,
      ));
    const newTotal = documentTotals(projected, charges).total;
    if (a.charges) material = true;
    const change = percentChange(p.total, newTotal);
    const threshold = D(policy.amendment_reapproval_threshold_percent);
    const needsApproval =
      material &&
      (change === null
        ? !newTotal.isZero()
        : change.abs().greaterThan(threshold) || threshold.isZero());
    const revisionId = uuid7();
    const snapshot = JSON.stringify(await snapshotOf(ctx.tx, p));
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.purchase_order_revision (id, tenant_id, site_id, purchase_order_id, revision_no, kind, status,
          reason, changes, snapshot, is_material, total_before, total_after, created_by, created_at)
        VALUES (${revisionId}, ${ctx.tenantId}, ${p.site_id}, ${id}, ${p.revision_no + 1}, 'amendment',
          'pending_approval', ${reason}, ${JSON.stringify(a)}::jsonb, ${snapshot}::jsonb,
          ${material}, ${p.total}, ${newTotal.toFixed(2)}, ${ctx.principal.id}, ${ctx.now})`),
    );
    const env = commandEnv(ctx);
    const approval = needsApproval
      ? await requestApproval(env, {
          subject_type: 'po_amendment',
          subject_id: revisionId,
          subject_number: `${p.po_number}/R${p.revision_no + 1}`,
          site_id: p.site_id,
          summary: `Amendment of ${p.po_number}: ${reason}`,
          amount: newTotal.toFixed(2),
          currency_code: p.currency_code,
          amount_base: toBase(newTotal, p.exchange_rate).toFixed(2),
          owner_user_id: p.buyer_user_id,
          procurement_type: p.procurement_type,
          is_emergency: p.is_emergency,
          payload: { purchase_order_id: p.id, total_before: fmtMoney(p.total) },
        })
      : null;
    if (approval) {
      await ctx.tx.execute(
        sql`UPDATE procurement.purchase_order_revision SET approval_request_id = ${approval.id} WHERE id = ${revisionId}`,
      );
      await guardedUpdate(
        ctx.tx,
        'purchase_order',
        id,
        p.version,
        sql`amendment_pending = true, ${touch(ctx)}`,
      );
    } else {
      await applyAmendment(env, p, a, revisionId);
    }
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: changed({ amendment: reason, material, approval: Boolean(approval) }),
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

async function revisionOf(env: Env, req: ApprovalRow) {
  return one<{ id: string; purchase_order_id: string; status: string; changes: Amendment }>(
    env.tx,
    sql`SELECT id, purchase_order_id, status, changes FROM procurement.purchase_order_revision WHERE id = ${req.subject_id} FOR UPDATE`,
  );
}

registerApprovalSubject('po_amendment', {
  permission: P.PO_APPROVE,
  async approved(env, req) {
    const r = await revisionOf(env, req);
    if (r?.status !== 'pending_approval') return;
    const p = (await getPo(env.tx, r.purchase_order_id, true))!;
    const parsed = AmendPurchaseOrderBody.parse(r.changes);
    await applyAmendment(env, p, parsed, r.id);
  },
  async rejected(env, req, comments) {
    const r = await revisionOf(env, req);
    if (r?.status !== 'pending_approval') return;
    await env.tx.execute(
      sql`UPDATE procurement.purchase_order_revision SET status = 'rejected' WHERE id = ${r.id}`,
    );
    const p = (await getPo(env.tx, r.purchase_order_id, true))!;
    await setPoStatus(
      env,
      p,
      p.status,
      'amendment_rejected',
      sql`amendment_pending = false`,
      null,
      comments,
    );
  },
});

// -- cancellation --------------------------------------------------------------------------------
interface CancelPayload {
  purchase_order_id: string;
  reason: string;
  lines: { po_line_id: string; quantity: string }[];
}

async function cancellationLines(
  db: Queryable,
  p: PoRow,
  input: { po_line_id: string; quantity: string }[] | undefined,
) {
  const lines = await poLines(db, [p.id]);
  const pending = await pendingReceiptQuantities(
    db,
    lines.map((l) => l.id),
  );
  const max = (l: PoLineRow) => {
    const m = outstanding(l).minus(D(pending.get(l.id) ?? 0));
    return m.isNegative() ? ZERO : m;
  };
  if (!input) {
    return lines
      .filter((l) => !['cancelled', 'closed'].includes(l.status) && max(l).greaterThan(0))
      .map((l) => ({ po_line_id: l.id, quantity: max(l).toFixed() }));
  }
  const byId = new Map(lines.map((l) => [l.id, l]));
  return input.map((c, i) => {
    const l = byId.get(c.po_line_id);
    if (!l)
      throw invalid(
        'PO_LINE_NOT_FOUND',
        'The line is not part of the order',
        `lines[${i}].po_line_id`,
      );
    if (D(c.quantity).greaterThan(max(l))) {
      throw invalid(
        'QUANTITY_EXCEEDS_OUTSTANDING',
        `Line ${l.line_no} has ${fmtNum(max(l))} left to cancel`,
        `lines[${i}].quantity`,
      );
    }
    return { po_line_id: l.id, quantity: D(c.quantity).toFixed() };
  });
}

async function applyCancellation(env: Env, p0: PoRow, payload: CancelPayload) {
  for (const c of payload.lines) {
    await env.tx
      .execute(sql`UPDATE procurement.purchase_order_line SET cancelled_quantity = cancelled_quantity + ${c.quantity},
      version = version + 1 WHERE id = ${c.po_line_id}`);
  }
  const lines = await poLines(env.tx, [p0.id]);
  for (const l of lines) {
    const st = lineStatus(l, l.status === 'closed');
    if (st !== l.status)
      await env.tx.execute(
        sql`UPDATE procurement.purchase_order_line SET status = ${st} WHERE id = ${l.id}`,
      );
  }
  await refreshOrderedOf(env, p0.id);
  await recomputePo(env, p0.id);
  const p = (await getPo(env.tx, p0.id, true))!;
  const after = await poLines(env.tx, [p.id]);
  const nothingReceived = after.every((l) => D(l.received_quantity).isZero());
  const allCancelled = after.every((l) => l.status === 'cancelled');
  if (allCancelled && nothingReceived) {
    await setPoStatus(
      env,
      p,
      'cancelled',
      'cancel',
      sql`cancel_reason = ${payload.reason}, reissue_required = false`,
      'cancelled',
      payload.reason,
      { lines: payload.lines },
    );
  } else {
    await setPoStatus(
      env,
      p,
      p.status,
      'partial_cancel',
      sql`reissue_required = true`,
      'amended',
      payload.reason,
      { cancelled_lines: payload.lines },
    );
    await rollUpPo(env, p.id);
  }
}

export const RequestPoCancellation = defineCommand({
  type: 'procurement.RequestPoCancellation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(RequestCancellationBody.shape),
  async handle({ id, reason, lines }, ctx) {
    const p = await poFor(ctx, id, 'request-cancellation', P.PO_CANCEL);
    const why = reasonRequired(reason);
    const cancel = await cancellationLines(ctx.tx, p, lines);
    if (cancel.length === 0)
      throw conflict('NOTHING_TO_CANCEL', 'Nothing is left to cancel on this order');
    const payload: CancelPayload = { purchase_order_id: p.id, reason: why, lines: cancel };
    const amount = (await poLines(ctx.tx, [id])).reduce((s, l) => {
      const c = cancel.find((x) => x.po_line_id === l.id);
      return c
        ? s.plus(
            lineAmounts({
              quantity: c.quantity,
              unit_price: l.unit_price,
              discount_percent: l.discount_percent,
            }).net,
          )
        : s;
    }, ZERO);
    const env = commandEnv(ctx);
    const approval = await requestApproval(env, {
      subject_type: 'po_cancellation',
      subject_id: uuid7(),
      subject_number: `${p.po_number}/C`,
      site_id: p.site_id,
      summary: `Cancellation on ${p.po_number}: ${why}`,
      amount: amount.toFixed(2),
      currency_code: p.currency_code,
      amount_base: toBase(amount, p.exchange_rate).toFixed(2),
      owner_user_id: p.buyer_user_id,
      payload: payload as unknown as Record<string, unknown>,
    });
    if (!approval) await applyCancellation(env, p, payload);
    else ctx.track(record(p).transition('request_cancellation', p.status, p.status, ctx.now, why));
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: changed({ cancellation: why, lines: cancel }),
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

registerApprovalSubject('po_cancellation', {
  permission: P.PO_APPROVE,
  async approved(env, req) {
    const payload = req.payload as unknown as CancelPayload;
    const p = await getPo(env.tx, payload.purchase_order_id, true);
    if (!p || !RECEIVABLE_PO.includes(p.status)) return;
    // Receipts may have arrived meanwhile: cancel at most what is still open.
    const open = new Map(
      (await cancellationLines(env.tx, p, undefined)).map((l) => [l.po_line_id, D(l.quantity)]),
    );
    const lines = payload.lines
      .map((l) => ({
        po_line_id: l.po_line_id,
        quantity: Decimal.min(D(l.quantity), open.get(l.po_line_id) ?? ZERO),
      }))
      .filter((l) => l.quantity.greaterThan(0))
      .map((l) => ({ po_line_id: l.po_line_id, quantity: l.quantity.toFixed() }));
    if (lines.length) await applyCancellation(env, p, { ...payload, lines });
  },
  async rejected() {
    // Nothing changed on the order while the request was pending.
  },
});

/** Approvals of PO cancellations are keyed by a request id: list them through the payload. */
export async function cancellationApprovalIds(db: Queryable, poId: string) {
  const r = await rows<{ subject_id: string }>(
    db,
    sql`SELECT subject_id FROM procurement.approval_request
        WHERE subject_type = 'po_cancellation' AND payload->>'purchase_order_id' = ${poId}`,
  );
  return r.map((x) => x.subject_id);
}

// -- other actions -------------------------------------------------------------------------------
export const PurchaseOrderAction = defineCommand({
  type: 'procurement.PurchaseOrderAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['submit', 'issue', 'cancel', 'hold', 'release-hold', 'close']),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const perm: Record<typeof action, string> = {
      submit: P.PO_CREATE,
      issue: P.PO_ISSUE,
      cancel: P.PO_CANCEL,
      hold: P.PO_AMEND,
      'release-hold': P.PO_AMEND,
      close: P.PO_AMEND,
    };
    const p = await poFor(ctx, id, action, perm[action]);
    const env = commandEnv(ctx);
    if (action === 'submit') await submitPo(ctx, p);
    else if (action === 'issue') {
      if (p.status !== 'approved' && !p.reissue_required) {
        throw conflict('NOTHING_TO_REISSUE', 'The order has no changes to re-issue');
      }
      if (p.amendment_pending)
        throw conflict('AMENDMENT_PENDING', 'An amendment is pending approval');
      await issuePo(ctx, p);
    } else if (action === 'cancel') {
      const why = reasonRequired(reason);
      await cancelPendingApproval(env, p.id, why);
      await ctx.tx.execute(sql`UPDATE procurement.purchase_order_line SET status = 'cancelled',
        cancelled_quantity = quantity WHERE purchase_order_id = ${id}`);
      await setPoStatus(
        env,
        p,
        'cancelled',
        'cancel',
        sql`cancel_reason = ${why}`,
        'cancelled',
        why,
      );
      await refreshOrderedOf(env, id);
    } else if (action === 'hold') {
      const why = reasonRequired(reason);
      await setPoStatus(
        env,
        p,
        'on_hold',
        'hold',
        sql`hold_reason = ${why}, status_before_hold = ${p.status}`,
        'on_hold',
        why,
      );
    } else if (action === 'release-hold') {
      await setPoStatus(
        env,
        p,
        p.status_before_hold ?? 'approved',
        'release_hold',
        sql`hold_reason = NULL, status_before_hold = NULL`,
        null,
        reason ?? null,
      );
    } else {
      const pendingR = await one(
        ctx.tx,
        sql`SELECT 1 FROM procurement.goods_receipt WHERE purchase_order_id = ${id}
            AND status IN ('draft', 'validated', 'posting', 'posting_failed', 'reversal_pending')`,
      );
      if (pendingR)
        throw conflict('RECEIPTS_PENDING', 'Finish or cancel the open goods receipts first');
      if (p.status === 'partially_received' && !reason?.trim()) {
        throw invalid(
          'REASON_REQUIRED',
          'Closing a partially received order needs a reason',
          'reason',
        );
      }
      await ctx.tx.execute(sql`UPDATE procurement.purchase_order_line SET status = 'closed'
        WHERE purchase_order_id = ${id} AND status IN ('open', 'partially_received')`);
      await setPoStatus(
        env,
        p,
        'closed',
        'close',
        sql`closed_at = ${ctx.now}, closed_by = ${ctx.principal.id}, close_reason = ${reason ?? null}`,
        'closed',
        reason ?? null,
      );
    }
    ctx.audit({
      resourceType: 'purchase_order',
      resourceId: id,
      changes: { status: { from: p.status, to: action } },
    });
    return poDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- receipts roll-up ----------------------------------------------------------------------------
/**
 * Recomputes received / accepted / rejected quantities of the PO lines from posted goods receipt
 * lines, the line statuses and the PO status (partially received → received and back on reversal).
 */
export async function rollUpPo(env: Env, poId: string) {
  await env.tx.execute(sql`
    UPDATE procurement.purchase_order_line l SET
      accepted_quantity = COALESCE(x.accepted, 0),
      rejected_quantity = COALESCE(x.rejected, 0),
      received_quantity = COALESCE(x.accepted, 0) + COALESCE(x.rejected, 0),
      version = l.version + 1
    FROM (SELECT pl.id, sum(gl.accepted_quantity) AS accepted,
            sum(gl.rejected_quantity) AS rejected
          FROM procurement.purchase_order_line pl
          LEFT JOIN procurement.goods_receipt_line gl ON gl.po_line_id = pl.id
            AND EXISTS (SELECT 1 FROM procurement.goods_receipt g WHERE g.id = gl.goods_receipt_id
              AND g.status IN ('posted', 'reversal_pending'))
          WHERE pl.purchase_order_id = ${poId} GROUP BY pl.id) x
    WHERE l.id = x.id`);
  const lines = await poLines(env.tx, [poId]);
  for (const l of lines) {
    const st = lineStatus(l, l.status === 'closed');
    if (st !== l.status)
      await env.tx.execute(
        sql`UPDATE procurement.purchase_order_line SET status = ${st} WHERE id = ${l.id}`,
      );
  }
  const p = (await getPo(env.tx, poId, true))!;
  if (!RECEIVABLE_PO.includes(p.status) && p.status !== 'received') return p;
  const after = await poLines(env.tx, [poId]);
  const live = after.filter((l) => l.status !== 'cancelled');
  const all = live.length > 0 && live.every((l) => ['received', 'closed'].includes(l.status));
  const any = after.some((l) => D(l.received_quantity).greaterThan(0));
  let to: PurchaseOrderStatus = p.status;
  if (all) to = 'received';
  else if (any) to = 'partially_received';
  else if (p.status === 'partially_received' || p.status === 'received') {
    to = p.confirmed_at ? 'confirmed' : p.acknowledged_at ? 'acknowledged' : 'issued';
  }
  if (to !== p.status) {
    return setPoStatus(
      env,
      p,
      to,
      to === 'received' ? 'receive_complete' : 'receive',
      null,
      to === 'received' ? 'received' : null,
    );
  }
  return p;
}
