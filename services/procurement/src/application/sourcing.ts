/**
 * Sourcing (plan §4.3, §4.4): requests for quotation with lines (optionally from approved
 * requisition lines) and invited suppliers; supplier quotations entered by buyers with revisions
 * that keep the originals; evaluations; the comparison matrix in the base currency (landed cost,
 * lead time, delivery and quality performance, terms, warranty, compliance) and the supplier
 * selection (sourcing decision with awarded lines), which goes through approval. The lowest price
 * is never selected automatically; choosing another offer needs a justification.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateQuotationBody,
  CreateRfqBody,
  DeclineRfqBody,
  EvaluateQuotationBody,
  InviteSuppliersBody,
  ReplaceRfqLinesBody,
  ReviseQuotationBody,
  type RfqLineInput,
  type RfqListQuery,
  SelectSupplierBody,
  UpdateRfqBody,
  WithdrawQuotationBody,
  type ComparisonColumn,
  type Quotation,
  type QuotationComparison,
  type QuotationDetail,
  type QuotationStatus,
  type Rfq,
  type RfqDetail,
  type RfqLine,
  type RfqStatus,
  type SourcingDecision,
  type SourcingDecisionDetail,
  type SourcingDecisionStatus,
  type SupplierRisk,
  type SupplierStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { compareQuotations, weightedScore } from '../domain/comparison';
import {
  D,
  documentTotals,
  fmtMoney,
  fmtNum,
  fmtNumOrNull,
  fmtPrice,
  lineAmounts,
  netUnitPrice,
  priceToBase,
  toBase,
  ZERO,
} from '../domain/money';
import {
  guard,
  ProcurementRecord,
  RFQ_BLOCKED_SUPPLIER,
  RFQ_FROM,
  rfqActions,
  type RfqAction,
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
} from './approvals';
import {
  authorize,
  changed,
  checkVersion,
  codeNames,
  conflict,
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
  requireOrderable,
  requireTerm,
  siteDay,
  touch,
  withConflicts,
} from './common';
import { commandEnv, type Env } from './events';
import { defaultWindow, performanceOf } from './performance';
import {
  assertOrderable,
  getRequisition,
  requisitionLineOutstanding,
  requisitionLinesById,
} from './requisitions';

// -- rows ----------------------------------------------------------------------------------------
export interface RfqRow {
  id: string;
  tenant_id: string;
  site_id: string;
  rfq_number: string;
  title: string;
  status: RfqStatus;
  requisition_id: string | null;
  currency_code: string;
  response_due_at: unknown;
  terms: string | null;
  notes: string | null;
  sent_at: unknown;
  closed_at: unknown;
  awarded_at: unknown;
  cancel_reason: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}
export interface RfqLineRow {
  id: string;
  rfq_id: string;
  site_id: string;
  line_no: number;
  requisition_line_id: string | null;
  item_id: string | null;
  description: string | null;
  quantity: string;
  uom: string;
  needed_by: unknown;
  specification: string | null;
}
export interface QuotationRow {
  id: string;
  tenant_id: string;
  site_id: string;
  quotation_number: string;
  rfq_id: string;
  supplier_id: string;
  revision_no: number;
  revision_of_id: string | null;
  status: QuotationStatus;
  supplier_reference: string | null;
  source: string;
  received_at: unknown;
  valid_until: unknown;
  currency_code: string;
  exchange_rate: string;
  payment_term_id: string | null;
  delivery_term_id: string | null;
  incoterm_place: string | null;
  lead_time_days: number | null;
  warranty_months: number | null;
  comments: string | null;
  revision_reason: string | null;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charges_total: string;
  total: string;
  total_base: string;
  is_late: boolean;
  version: number;
}
export interface QuotationLineRow {
  id: string;
  quotation_id: string;
  rfq_line_id: string;
  line_no: number;
  quantity: string;
  uom: string;
  unit_price: string;
  discount_percent: string;
  tax_rate_percent: string;
  amount: string;
  tax_amount: string;
  lead_time_days: number | null;
  min_order_quantity: string | null;
  is_alternative: boolean;
  alternative_description: string | null;
  compliance: 'compliant' | 'partial' | 'non_compliant';
  comments: string | null;
}
export interface DecisionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  decision_number: string;
  rfq_id: string;
  quotation_id: string;
  supplier_id: string;
  status: SourcingDecisionStatus;
  selection_basis: SourcingDecision['selection_basis'];
  justification: string | null;
  is_lowest_cost: boolean;
  quotation_count: number;
  comparison: QuotationComparison | null;
  total_amount: string;
  currency_code: string;
  total_base: string;
  approval_request_id: string | null;
  decided_by: string;
  decided_at: unknown;
  approved_at: unknown;
  cancel_reason: string | null;
  version: number;
}
export interface AwardRow {
  id: string;
  decision_id: string;
  rfq_line_id: string;
  quotation_line_id: string;
  quantity: string;
  unit_price: string;
  amount: string;
}

const RFQ_COLS =
  sql.raw(`id, tenant_id, site_id, rfq_number, title, status, requisition_id, currency_code,
  response_due_at, terms, notes, sent_at, closed_at, awarded_at, cancel_reason, version, created_at, updated_at`);
const RFQ_LINE_COLS =
  sql.raw(`id, rfq_id, site_id, line_no, requisition_line_id, item_id, description,
  quantity::text, uom, needed_by::text, specification`);
const Q_COLS =
  sql.raw(`id, tenant_id, site_id, quotation_number, rfq_id, supplier_id, revision_no, revision_of_id,
  status, supplier_reference, source, received_at, valid_until::text, currency_code, exchange_rate::text,
  payment_term_id, delivery_term_id, incoterm_place, lead_time_days, warranty_months, comments, revision_reason,
  subtotal::text, discount_total::text, tax_total::text, charges_total::text, total::text, total_base::text,
  is_late, version`);
const QL_COLS =
  sql.raw(`id, quotation_id, rfq_line_id, line_no, quantity::text, uom, unit_price::text,
  discount_percent::text, tax_rate_percent::text, amount::text, tax_amount::text, lead_time_days,
  min_order_quantity::text, is_alternative, alternative_description, compliance, comments`);
const D_COLS =
  sql.raw(`id, tenant_id, site_id, decision_number, rfq_id, quotation_id, supplier_id, status,
  selection_basis, justification, is_lowest_cost, quotation_count, comparison, total_amount::text, currency_code,
  total_base::text, approval_request_id, decided_by, decided_at, approved_at, cancel_reason, version`);
const AW_COLS = sql.raw(
  `id, decision_id, rfq_line_id, quotation_line_id, quantity::text, unit_price::text, amount::text`,
);

export const getRfq = (db: Queryable, id: string, forUpdate = false) =>
  one<RfqRow>(
    db,
    forUpdate
      ? sql`SELECT ${RFQ_COLS} FROM procurement.rfq WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${RFQ_COLS} FROM procurement.rfq WHERE id = ${id}`,
  );
export const rfqLines = (db: Queryable, rfqId: string) =>
  rows<RfqLineRow>(
    db,
    sql`SELECT ${RFQ_LINE_COLS} FROM procurement.rfq_line WHERE rfq_id = ${rfqId} ORDER BY line_no`,
  );
export const getQuotation = (db: Queryable, id: string, forUpdate = false) =>
  one<QuotationRow>(
    db,
    forUpdate
      ? sql`SELECT ${Q_COLS} FROM procurement.quotation WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${Q_COLS} FROM procurement.quotation WHERE id = ${id}`,
  );
export const quotationLines = (db: Queryable, ids: readonly string[]) =>
  ids.length
    ? rows<QuotationLineRow>(
        db,
        sql`SELECT ${QL_COLS} FROM procurement.quotation_line WHERE quotation_id = ANY(${uuidArray(ids)}) ORDER BY line_no`,
      )
    : Promise.resolve([] as QuotationLineRow[]);
export const getDecision = (db: Queryable, id: string, forUpdate = false) =>
  one<DecisionRow>(
    db,
    forUpdate
      ? sql`SELECT ${D_COLS} FROM procurement.sourcing_decision WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${D_COLS} FROM procurement.sourcing_decision WHERE id = ${id}`,
  );
export const decisionAwards = (db: Queryable, decisionIds: readonly string[]) =>
  decisionIds.length
    ? rows<AwardRow>(
        db,
        sql`SELECT ${AW_COLS} FROM procurement.sourcing_award WHERE decision_id = ANY(${uuidArray(decisionIds)})`,
      )
    : Promise.resolve([] as AwardRow[]);

const rfqRecord = (r: Pick<RfqRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('rfq', 'rfq', r, { created });
const quotationRecord = (q: Pick<QuotationRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('quotation', 'quotation', q, { created });

const rfqData = (r: RfqRow, extra: Record<string, unknown> = {}) => ({
  rfq_id: r.id,
  rfq_number: r.rfq_number,
  site_id: r.site_id,
  title: r.title,
  status: r.status,
  requisition_id: r.requisition_id,
  currency_code: r.currency_code,
  response_due_at: isoOrNull(r.response_due_at),
  ...extra,
});
const quotationData = (
  q: QuotationRow,
  supplierCode: string,
  extra: Record<string, unknown> = {},
) => ({
  quotation_id: q.id,
  quotation_number: q.quotation_number,
  site_id: q.site_id,
  rfq_id: q.rfq_id,
  supplier_id: q.supplier_id,
  supplier_code: supplierCode,
  revision_no: q.revision_no,
  status: q.status,
  currency_code: q.currency_code,
  total: fmtMoney(q.total),
  total_base: fmtMoney(q.total_base),
  valid_until: dayOrNull(q.valid_until),
  ...extra,
});

// -- RFQ views -----------------------------------------------------------------------------------
async function awardedQuantities(db: Queryable, rfqId: string) {
  const r = await rows<{ rfq_line_id: string; q: string }>(
    db,
    sql`SELECT a.rfq_line_id, sum(a.quantity)::text AS q FROM procurement.sourcing_award a
        JOIN procurement.sourcing_decision d ON d.id = a.decision_id
        WHERE d.rfq_id = ${rfqId} AND d.status IN ('pending_approval', 'approved') GROUP BY a.rfq_line_id`,
  );
  return new Map(r.map((x) => [x.rfq_line_id, x.q]));
}

async function rfqLineViews(db: Queryable, rfqId: string, lines: RfqLineRow[]): Promise<RfqLine[]> {
  const items = await codeNames(
    db,
    'item_ref',
    lines.map((l) => l.item_id),
  );
  const awarded = await awardedQuantities(db, rfqId);
  return lines.map((l) => ({
    id: l.id,
    line_no: l.line_no,
    requisition_line_id: l.requisition_line_id,
    item: items(l.item_id),
    description: l.description,
    quantity: fmtNum(l.quantity),
    uom: l.uom,
    needed_by: dayOrNull(l.needed_by),
    specification: l.specification,
    awarded_quantity: fmtNum(awarded.get(l.id) ?? '0'),
  }));
}

async function rfqViews(db: Queryable, list: RfqRow[]): Promise<Rfq[]> {
  const ids = list.map((r) => r.id);
  const counts = ids.length
    ? await rows<{ id: string; lines: string; suppliers: string; quotes: string }>(
        db,
        sql`SELECT q.id,
              (SELECT count(*) FROM procurement.rfq_line l WHERE l.rfq_id = q.id) AS lines,
              (SELECT count(*) FROM procurement.rfq_supplier s WHERE s.rfq_id = q.id) AS suppliers,
              (SELECT count(*) FROM procurement.quotation x WHERE x.rfq_id = q.id
                 AND x.status NOT IN ('superseded', 'withdrawn')) AS quotes
            FROM procurement.rfq q WHERE q.id = ANY(${uuidArray(ids)})`,
      )
    : [];
  const c = new Map(counts.map((x) => [x.id, x]));
  const reqIds = list.map((r) => r.requisition_id).filter((x): x is string => Boolean(x));
  const reqs = reqIds.length
    ? await rows<{ id: string; requisition_number: string }>(
        db,
        sql`SELECT id, requisition_number FROM procurement.requisition WHERE id = ANY(${uuidArray(reqIds)})`,
      )
    : [];
  const reqMap = new Map(reqs.map((r) => [r.id, r.requisition_number]));
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    rfq_number: r.rfq_number,
    title: r.title,
    status: r.status,
    requisition_id: r.requisition_id,
    requisition_number: r.requisition_id ? (reqMap.get(r.requisition_id) ?? null) : null,
    currency_code: r.currency_code,
    response_due_at: isoOrNull(r.response_due_at),
    line_count: Number(c.get(r.id)?.lines ?? 0),
    supplier_count: Number(c.get(r.id)?.suppliers ?? 0),
    quotation_count: Number(c.get(r.id)?.quotes ?? 0),
    sent_at: isoOrNull(r.sent_at),
    created_at: iso(r.created_at),
    version: r.version,
  }));
}

const siteScope = (principal: Principal, permission: string) => {
  const sites = principal.sitesWith(permission);
  return sites === null ? null : sql`site_id = ANY(${uuidArray([...sites])})`;
};

export async function listRfqs(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof RfqListQuery>,
) {
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<RfqRow>(
    db,
    sql`SELECT ${RFQ_COLS} FROM procurement.rfq
        WHERE ${where([
          siteScope(principal, P.RFQ_READ),
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.requisition_id ? sql`requisition_id = ${q.requisition_id}` : null,
          q.supplier_id
            ? sql`EXISTS (SELECT 1 FROM procurement.rfq_supplier s WHERE s.rfq_id = rfq.id AND s.supplier_id = ${q.supplier_id})`
            : null,
          q.q
            ? sql`(rfq_number ILIKE ${`%${escapeLike(q.q)}%`} OR title ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.cursor ? sql`rfq_number < ${q.cursor}` : null,
        ])}
        ORDER BY rfq_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await rfqViews(db, page),
    next_cursor: more ? (page.at(-1)?.rfq_number ?? null) : null,
  };
}

export async function rfqDetail(
  db: Queryable,
  principal: Principal,
  id: string,
  now: Date,
): Promise<RfqDetail> {
  const r = await getRfq(db, id);
  if (!r) throw notFound('RFQ_NOT_FOUND', 'RFQ not found');
  const [head] = await rfqViews(db, [r]);
  const lines = await rfqLineViews(db, id, await rfqLines(db, id));
  const sups = await rows<{
    id: string;
    supplier_id: string;
    code: string;
    legal_name: string;
    supplier_status: SupplierStatus;
    status: RfqDetail['suppliers'][number]['status'];
    invited_at: unknown;
    sent_at: unknown;
    responded_at: unknown;
    decline_reason: string | null;
    current_quotation_id: string | null;
  }>(
    db,
    sql`SELECT rs.id, rs.supplier_id, s.code, s.legal_name, s.status AS supplier_status, rs.status, rs.invited_at,
          rs.sent_at, rs.responded_at, rs.decline_reason,
          (SELECT q.id FROM procurement.quotation q WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id
             AND q.status NOT IN ('superseded', 'withdrawn') LIMIT 1) AS current_quotation_id
        FROM procurement.rfq_supplier rs JOIN procurement.supplier s ON s.id = rs.supplier_id
        WHERE rs.rfq_id = ${id} ORDER BY s.code`,
  );
  const quotes = await rows<QuotationRow>(
    db,
    sql`SELECT ${Q_COLS} FROM procurement.quotation WHERE rfq_id = ${id} ORDER BY quotation_number`,
  );
  const decisions = await rows<DecisionRow>(
    db,
    sql`SELECT ${D_COLS} FROM procurement.sourcing_decision WHERE rfq_id = ${id} ORDER BY decided_at DESC`,
  );
  return {
    ...head!,
    terms: r.terms,
    notes: r.notes,
    closed_at: isoOrNull(r.closed_at),
    awarded_at: isoOrNull(r.awarded_at),
    cancel_reason: r.cancel_reason,
    lines,
    suppliers: sups.map((s) => ({
      id: s.id,
      supplier: { id: s.supplier_id, code: s.code, name: s.legal_name, status: s.supplier_status },
      status: s.status,
      invited_at: iso(s.invited_at),
      sent_at: isoOrNull(s.sent_at),
      responded_at: isoOrNull(s.responded_at),
      decline_reason: s.decline_reason,
      current_quotation_id: s.current_quotation_id,
    })),
    quotations: await quotationViews(db, quotes, now),
    decisions: await decisionViews(db, principal, decisions, now),
    allowed_actions: rfqActions(r.status),
  };
}

// -- RFQ commands --------------------------------------------------------------------------------
interface PreparedRfqLine {
  requisition_line_id: string | null;
  item_id: string | null;
  description: string | null;
  quantity: string;
  uom: string;
  needed_by: string | null;
  specification: string | null;
}

async function prepareRfqLines(
  db: Queryable,
  siteId: string,
  input: readonly z.output<typeof RfqLineInput>[],
): Promise<PreparedRfqLine[]> {
  const reqLines = await requisitionLinesById(
    db,
    input.map((l) => l.requisition_line_id).filter((x): x is string => Boolean(x)),
  );
  const byId = new Map(reqLines.map((l) => [l.id, l]));
  const items = await findItems(db, [
    ...input.map((l) => l.item_id),
    ...reqLines.map((l) => l.item_id),
  ]);
  const out: PreparedRfqLine[] = [];
  for (const [i, l] of input.entries()) {
    const f = `lines[${i}]`;
    if (l.requisition_line_id) {
      const rl = byId.get(l.requisition_line_id);
      if (!rl || rl.site_id !== siteId)
        throw invalid(
          'REQUISITION_LINE_NOT_FOUND',
          'Requisition line not found at this plant',
          `${f}.requisition_line_id`,
        );
      const req = (await getRequisition(db, rl.requisition_id))!;
      assertOrderable(req);
      const open = requisitionLineOutstanding(rl);
      if (!open.greaterThan(0))
        throw conflict(
          'REQUISITION_LINE_ORDERED',
          `Line ${rl.line_no} of ${req.requisition_number} is fully ordered`,
        );
      out.push({
        requisition_line_id: rl.id,
        item_id: rl.item_id,
        description: l.description ?? rl.description,
        quantity: l.quantity ?? open.toFixed(),
        uom: rl.uom,
        needed_by: l.needed_by ?? dayOrNull(rl.needed_by),
        specification: l.specification ?? rl.specification,
      });
      continue;
    }
    if (!l.quantity) throw invalid('QUANTITY_REQUIRED', 'A quantity is required', `${f}.quantity`);
    let uom = l.uom ?? null;
    if (l.item_id) {
      const item = items.get(l.item_id);
      if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', `${f}.item_id`);
      uom = uom ?? item.base_uom;
    } else if (!l.description) {
      throw invalid('SUBJECT_REQUIRED', 'An item or a description is required', `${f}.description`);
    }
    if (!uom) throw invalid('UOM_REQUIRED', 'A unit of measure is required', `${f}.uom`);
    out.push({
      requisition_line_id: null,
      item_id: l.item_id ?? null,
      description: l.description ?? null,
      quantity: l.quantity,
      uom,
      needed_by: l.needed_by ?? null,
      specification: l.specification ?? null,
    });
  }
  return out;
}

async function writeRfqLines(ctx: CommandContext, rfq: RfqRow, lines: PreparedRfqLine[]) {
  await ctx.tx.execute(sql`DELETE FROM procurement.rfq_line WHERE rfq_id = ${rfq.id}`);
  for (const [i, l] of lines.entries()) {
    await ctx.tx.execute(sql`
      INSERT INTO procurement.rfq_line (id, tenant_id, site_id, rfq_id, line_no, requisition_line_id, item_id,
        description, quantity, uom, needed_by, specification)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${rfq.site_id}, ${rfq.id}, ${i + 1}, ${l.requisition_line_id}, ${l.item_id},
        ${l.description}, ${l.quantity}, ${l.uom}, ${l.needed_by}, ${l.specification})`);
  }
}

async function inviteSuppliers(ctx: CommandContext, rfq: RfqRow, supplierIds: readonly string[]) {
  const policy = await loadPolicy(ctx.tx);
  for (const sid of new Set(supplierIds)) {
    const s = await getSupplier(ctx.tx, sid);
    if (!s) throw invalid('SUPPLIER_NOT_FOUND', 'Supplier not found', 'supplier_ids');
    if (RFQ_BLOCKED_SUPPLIER.includes(s.status) || s.status === 'on_hold') {
      throw conflict('SUPPLIER_BLOCKED', `Supplier ${s.code} is ${s.status.replace('_', ' ')}`);
    }
    if (!policy.allow_prospect_in_rfq && !['approved', 'active'].includes(s.status)) {
      throw conflict('SUPPLIER_NOT_QUALIFIED', `Supplier ${s.code} is not approved`);
    }
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.rfq_supplier (id, tenant_id, site_id, rfq_id, supplier_id, status, invited_at, sent_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${rfq.site_id}, ${rfq.id}, ${sid},
          ${rfq.status === 'sent' ? 'sent' : 'invited'}, ${ctx.now}, ${rfq.status === 'sent' ? ctx.now : null})`),
    );
  }
}

export const CreateRfq = defineCommand({
  type: 'procurement.CreateRfq.v1',
  permission: null,
  schema: CreateRfqBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.RFQ_MANAGE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    const policy = await loadPolicy(ctx.tx);
    let input = b.lines;
    if (b.requisition_id) {
      const req = await getRequisition(ctx.tx, b.requisition_id);
      if (!req || req.site_id !== b.site_id)
        throw invalid(
          'REQUISITION_NOT_FOUND',
          'Requisition not found at this plant',
          'requisition_id',
        );
      assertOrderable(req);
      if (input.length === 0) {
        const open = await rows<{ id: string }>(
          ctx.tx,
          sql`SELECT id FROM procurement.requisition_line WHERE requisition_id = ${req.id}
              AND status IN ('open', 'partially_ordered') ORDER BY line_no`,
        );
        input = open.map((o) => ({ requisition_line_id: o.id }));
      }
    }
    const lines = await prepareRfqLines(ctx.tx, b.site_id, input);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'rfq', 'RFQ-');
    await ctx.tx.execute(sql`
      INSERT INTO procurement.rfq (id, tenant_id, site_id, rfq_number, title, status, requisition_id, currency_code,
        response_due_at, terms, notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.title}, 'draft', ${b.requisition_id ?? null},
        ${b.currency_code ?? policy.base_currency}, ${b.response_due_at ?? null}, ${b.terms ?? null}, ${b.notes ?? null},
        1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    const rfq = (await getRfq(ctx.tx, id))!;
    await writeRfqLines(ctx, rfq, lines);
    await inviteSuppliers(ctx, rfq, b.supplier_ids);
    ctx.track(
      rfqRecord(rfq, true)
        .event('created', ctx.now, rfqData(rfq), rfq.site_id)
        .transition('create', null, 'draft', ctx.now),
    );
    ctx.audit({
      resourceType: 'rfq',
      resourceId: id,
      changes: changed({ title: b.title, site_id: b.site_id }),
    });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

async function rfqFor(
  ctx: CommandContext,
  id: string,
  action: RfqAction,
  permission: string = P.RFQ_MANAGE,
  /** False when the If-Match of the request names another document (a quotation). */
  versioned = true,
) {
  const r = await getRfq(ctx.tx, id, true);
  if (!r) throw notFound('RFQ_NOT_FOUND', 'RFQ not found');
  authorize(ctx.principal, permission, r.site_id);
  if (versioned) checkVersion(ctx, r.version, `RFQ ${r.rfq_number}`);
  guard('rfq', action, r.status, RFQ_FROM[action]);
  return r;
}

export const UpdateRfq = defineCommand({
  type: 'procurement.UpdateRfq.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateRfqBody }),
  async handle({ id, changes }, ctx) {
    const r = await rfqFor(ctx, id, 'edit');
    const set = patchSet(changes, ['title', 'currency_code', 'response_due_at', 'terms', 'notes']);
    if (set.length)
      await guardedUpdate(ctx.tx, 'rfq', id, r.version, sql.join([...set, touch(ctx)], sql`, `));
    ctx.audit({ resourceType: 'rfq', resourceId: id, changes: changed(changes) });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const ReplaceRfqLines = defineCommand({
  type: 'procurement.ReplaceRfqLines.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplaceRfqLinesBody.shape),
  async handle({ id, lines }, ctx) {
    const r = await rfqFor(ctx, id, 'edit');
    await writeRfqLines(ctx, r, await prepareRfqLines(ctx.tx, r.site_id, lines));
    await guardedUpdate(ctx.tx, 'rfq', id, r.version, touch(ctx));
    ctx.audit({ resourceType: 'rfq', resourceId: id, changes: changed({ lines: lines.length }) });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const InviteRfqSuppliers = defineCommand({
  type: 'procurement.InviteRfqSuppliers.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(InviteSuppliersBody.shape),
  async handle({ id, supplier_ids }, ctx) {
    const r = await rfqFor(ctx, id, 'invite');
    await inviteSuppliers(ctx, r, supplier_ids);
    await guardedUpdate(ctx.tx, 'rfq', id, r.version, touch(ctx));
    ctx.audit({ resourceType: 'rfq', resourceId: id, changes: changed({ invited: supplier_ids }) });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const RemoveRfqSupplier = defineCommand({
  type: 'procurement.RemoveRfqSupplier.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), supplier_id: z.uuid() }),
  async handle({ id, supplier_id }, ctx) {
    const r = await rfqFor(ctx, id, 'invite');
    const quoted = await one(
      ctx.tx,
      sql`SELECT 1 FROM procurement.quotation WHERE rfq_id = ${id} AND supplier_id = ${supplier_id}`,
    );
    if (quoted) throw conflict('SUPPLIER_QUOTED', 'The supplier has already quoted');
    const d = await ctx.tx.execute(
      sql`DELETE FROM procurement.rfq_supplier WHERE rfq_id = ${id} AND supplier_id = ${supplier_id}`,
    );
    if ((d.rowCount ?? 0) === 0) throw notFound('NOT_INVITED', 'The supplier is not invited');
    await guardedUpdate(ctx.tx, 'rfq', id, r.version, touch(ctx));
    ctx.audit({
      resourceType: 'rfq',
      resourceId: id,
      changes: { removed: { from: supplier_id, to: null } },
    });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const DeclineRfq = defineCommand({
  type: 'procurement.DeclineRfq.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), supplier_id: z.uuid() }).extend(DeclineRfqBody.shape),
  async handle({ id, supplier_id, reason }, ctx) {
    const r = await rfqFor(ctx, id, 'quote');
    const rs = await one<{ status: string }>(
      ctx.tx,
      sql`SELECT status FROM procurement.rfq_supplier WHERE rfq_id = ${id} AND supplier_id = ${supplier_id} FOR UPDATE`,
    );
    if (!rs) throw notFound('NOT_INVITED', 'The supplier is not invited');
    if (rs.status === 'responded')
      throw conflict('SUPPLIER_QUOTED', 'The supplier has already quoted');
    await ctx.tx
      .execute(sql`UPDATE procurement.rfq_supplier SET status = 'declined', responded_at = ${ctx.now},
      decline_reason = ${reason ?? null} WHERE rfq_id = ${id} AND supplier_id = ${supplier_id}`);
    await guardedUpdate(ctx.tx, 'rfq', id, r.version, touch(ctx));
    ctx.audit({
      resourceType: 'rfq',
      resourceId: id,
      changes: { declined: { from: null, to: supplier_id } },
    });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

async function setRfqStatus(
  env: Env,
  r: RfqRow,
  to: RfqStatus,
  action: string,
  set: ReturnType<typeof sql> | null,
  event: string | null,
  reason: string | null = null,
) {
  await guardedUpdate(
    env.tx,
    'rfq',
    r.id,
    r.version,
    sql.join(
      [sql`status = ${to}`, ...(set ? [set] : []), touch({ now: env.now, userId: env.userId })],
      sql`, `,
    ),
  );
  const after = (await getRfq(env.tx, r.id))!;
  const rec = rfqRecord(r).transition(action, r.status, to, env.now, reason);
  if (event)
    rec.event(event, env.now, rfqData(after, { from_status: r.status, reason }), r.site_id);
  env.sink(rec);
  return after;
}

export const RfqActionCommand = defineCommand({
  type: 'procurement.RfqAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['send', 'close', 'cancel']),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const r = await rfqFor(ctx, id, action);
    const env = commandEnv(ctx);
    if (action === 'send') {
      const lines = await rfqLines(ctx.tx, id);
      if (lines.length === 0)
        throw conflict('LINES_REQUIRED', 'Add at least one line before sending');
      const sups = await rows<{ supplier_id: string }>(
        ctx.tx,
        sql`SELECT supplier_id FROM procurement.rfq_supplier WHERE rfq_id = ${id}`,
      );
      if (sups.length === 0)
        throw conflict('SUPPLIERS_REQUIRED', 'Invite at least one supplier before sending');
      if (r.response_due_at && new Date(iso(r.response_due_at)).getTime() <= ctx.now.getTime()) {
        throw invalid('DUE_DATE_PAST', 'The response due date is in the past', 'response_due_at');
      }
      await ctx.tx
        .execute(sql`UPDATE procurement.rfq_supplier SET status = 'sent', sent_at = ${ctx.now}
        WHERE rfq_id = ${id} AND status = 'invited'`);
      await setRfqStatus(env, r, 'sent', 'send', sql`sent_at = ${ctx.now}`, 'sent');
    } else if (action === 'close') {
      await closeRfq(env, r, reason ?? null);
    } else {
      const why = reasonRequired(reason);
      const open = await one(
        ctx.tx,
        sql`SELECT 1 FROM procurement.sourcing_decision WHERE rfq_id = ${id} AND status IN ('pending_approval', 'approved')`,
      );
      if (open) throw conflict('RFQ_HAS_DECISION', 'Cancel the supplier selection first');
      await setRfqStatus(
        env,
        r,
        'cancelled',
        'cancel',
        sql`cancel_reason = ${why}`,
        'cancelled',
        why,
      );
    }
    ctx.audit({
      resourceType: 'rfq',
      resourceId: id,
      changes: { status: { from: r.status, to: action } },
    });
    return rfqDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export async function closeRfq(env: Env, r: RfqRow, reason: string | null) {
  await env.tx.execute(sql`UPDATE procurement.rfq_supplier SET status = 'no_response'
    WHERE rfq_id = ${r.id} AND status IN ('invited', 'sent')`);
  return setRfqStatus(env, r, 'closed', 'close', sql`closed_at = ${env.now}`, 'closed', reason);
}

/** RFQs past their response due time are closed (job). */
export async function closeDueRfqs(env: Env) {
  const due = await rows<RfqRow>(
    env.tx,
    sql`SELECT ${RFQ_COLS} FROM procurement.rfq WHERE status = 'sent' AND response_due_at IS NOT NULL
        AND response_due_at < ${env.now} ORDER BY response_due_at LIMIT 100 FOR UPDATE SKIP LOCKED`,
  );
  for (const r of due) await closeRfq(env, r, 'Response due date passed');
  return due.length;
}

// -- quotations ----------------------------------------------------------------------------------
export async function quotationViews(
  db: Queryable,
  list: QuotationRow[],
  now: Date,
): Promise<Quotation[]> {
  const sups = await rows<{ id: string; code: string; legal_name: string }>(
    db,
    sql`SELECT id, code, legal_name FROM procurement.supplier WHERE id = ANY(${uuidArray([...new Set(list.map((q) => q.supplier_id))])})`,
  );
  const supMap = new Map(sups.map((s) => [s.id, { id: s.id, code: s.code, name: s.legal_name }]));
  const terms = await codeNames(
    db,
    'commercial_term',
    list.flatMap((q) => [q.payment_term_id, q.delivery_term_id]),
  );
  const today = now.toISOString().slice(0, 10);
  return list.map((q) => {
    const valid = dayOrNull(q.valid_until);
    return {
      id: q.id,
      site_id: q.site_id,
      quotation_number: q.quotation_number,
      rfq_id: q.rfq_id,
      supplier: supMap.get(q.supplier_id) ?? { id: q.supplier_id, code: '?', name: '(unknown)' },
      revision_no: q.revision_no,
      revision_of_id: q.revision_of_id,
      status: q.status,
      supplier_reference: q.supplier_reference,
      source: q.source,
      received_at: iso(q.received_at),
      valid_until: valid,
      is_expired: valid !== null && valid < today,
      is_late: q.is_late,
      currency_code: q.currency_code,
      exchange_rate: D(q.exchange_rate).toFixed(),
      payment_term: terms(q.payment_term_id),
      delivery_term: terms(q.delivery_term_id),
      incoterm_place: q.incoterm_place,
      lead_time_days: q.lead_time_days,
      warranty_months: q.warranty_months,
      comments: q.comments,
      subtotal: fmtMoney(q.subtotal),
      discount_total: fmtMoney(q.discount_total),
      tax_total: fmtMoney(q.tax_total),
      charges_total: fmtMoney(q.charges_total),
      total: fmtMoney(q.total),
      total_base: fmtMoney(q.total_base),
      version: q.version,
    };
  });
}

export async function quotationDetail(
  db: Queryable,
  id: string,
  now: Date,
): Promise<QuotationDetail> {
  const q = await getQuotation(db, id);
  if (!q) throw notFound('QUOTATION_NOT_FOUND', 'Quotation not found');
  const [view] = await quotationViews(db, [q], now);
  const lines = await quotationLines(db, [id]);
  const rls = await rfqLines(db, q.rfq_id);
  const rlMap = new Map(rls.map((l) => [l.id, l]));
  const items = await codeNames(
    db,
    'item_ref',
    rls.map((l) => l.item_id),
  );
  const charges = await rows<{
    id: string;
    charge_type: QuotationDetail['charges'][number]['charge_type'];
    description: string | null;
    amount: string;
  }>(
    db,
    sql`SELECT id, charge_type, description, amount::text FROM procurement.quotation_charge WHERE quotation_id = ${id}`,
  );
  const evals = await rows<{
    id: string;
    scores: Record<string, number>;
    technical_compliance: QuotationDetail['evaluations'][number]['technical_compliance'];
    total_score: string | null;
    recommendation: string;
    notes: string | null;
    evaluated_by: string;
    evaluated_at: unknown;
  }>(
    db,
    sql`SELECT id, scores, technical_compliance, total_score::text, recommendation, notes, evaluated_by, evaluated_at
        FROM procurement.quotation_evaluation WHERE quotation_id = ${id} ORDER BY evaluated_at DESC`,
  );
  const revisions = await rows<{
    id: string;
    quotation_number: string;
    revision_no: number;
    status: string;
    total: string;
  }>(
    db,
    sql`SELECT id, quotation_number, revision_no, status, total::text FROM procurement.quotation
        WHERE rfq_id = ${q.rfq_id} AND supplier_id = ${q.supplier_id} ORDER BY revision_no`,
  );
  return {
    ...view!,
    lines: lines.map((l) => {
      const rl = rlMap.get(l.rfq_line_id);
      return {
        id: l.id,
        rfq_line_id: l.rfq_line_id,
        line_no: l.line_no,
        item: items(rl?.item_id),
        description: rl?.description ?? null,
        quantity: fmtNum(l.quantity),
        uom: l.uom,
        unit_price: fmtPrice(l.unit_price),
        discount_percent: D(l.discount_percent).toFixed(),
        tax_rate_percent: D(l.tax_rate_percent).toFixed(),
        amount: fmtMoney(l.amount),
        tax_amount: fmtMoney(l.tax_amount),
        lead_time_days: l.lead_time_days,
        min_order_quantity: fmtNumOrNull(l.min_order_quantity),
        is_alternative: l.is_alternative,
        alternative_description: l.alternative_description,
        compliance: l.compliance,
        comments: l.comments,
      };
    }),
    charges: charges.map((c) => ({ ...c, amount: fmtMoney(c.amount) })),
    evaluations: evals.map((e) => ({
      id: e.id,
      scores: e.scores ?? {},
      technical_compliance: e.technical_compliance,
      total_score: e.total_score === null ? null : D(e.total_score).toFixed(1),
      recommendation: e.recommendation,
      notes: e.notes,
      evaluated_by: e.evaluated_by,
      evaluated_at: iso(e.evaluated_at),
    })),
    revisions: revisions.map((r) => ({ ...r, total: fmtMoney(r.total) })),
  };
}

type QuotationInput = Omit<z.output<typeof CreateQuotationBody>, 'supplier_id'>;

async function writeQuotation(
  ctx: CommandContext,
  rfq: RfqRow,
  supplierId: string,
  b: QuotationInput,
  revisionOf: QuotationRow | null,
  reason: string | null,
) {
  const policy = await loadPolicy(ctx.tx);
  await requireTerm(ctx.tx, b.payment_term_id, 'payment', 'payment_term_id');
  await requireTerm(ctx.tx, b.delivery_term_id, 'delivery', 'delivery_term_id');
  const rls = await rfqLines(ctx.tx, rfq.id);
  const rlMap = new Map(rls.map((l) => [l.id, l]));
  const seen = new Set<string>();
  const lines = b.lines.map((l, i) => {
    const rl = rlMap.get(l.rfq_line_id);
    if (!rl)
      throw invalid(
        'RFQ_LINE_NOT_FOUND',
        'The line is not part of the RFQ',
        `lines[${i}].rfq_line_id`,
      );
    if (seen.has(rl.id))
      throw invalid('LINE_DUPLICATE', 'An RFQ line is quoted twice', `lines[${i}].rfq_line_id`);
    seen.add(rl.id);
    if (l.is_alternative && !l.alternative_description) {
      throw invalid(
        'ALTERNATIVE_DESCRIPTION_REQUIRED',
        'Describe the alternative offered',
        `lines[${i}].alternative_description`,
      );
    }
    const quantity = l.quantity ?? rl.quantity;
    const a = lineAmounts({
      quantity,
      unit_price: l.unit_price,
      discount_percent: l.discount_percent,
      tax_rate_percent: l.tax_rate_percent,
    });
    return { ...l, rl, quantity, a };
  });
  const totals = documentTotals(
    lines.map((l) => ({
      quantity: l.quantity,
      unit_price: l.unit_price,
      discount_percent: l.discount_percent,
      tax_rate_percent: l.tax_rate_percent,
    })),
    b.charges,
  );
  const receivedAt = b.received_at ? new Date(b.received_at) : ctx.now;
  const receivedDay = await siteDay(ctx.tx, rfq.site_id, receivedAt);
  const rate = await rateFor(ctx.tx, b.currency_code, policy.base_currency, receivedDay);
  const isLate =
    rfq.response_due_at !== null &&
    receivedAt.getTime() > new Date(iso(rfq.response_due_at)).getTime();
  const id = uuid7();
  const number = await nextNumber(ctx.tx, ctx.tenantId, 'quotation', 'QT-');
  if (revisionOf) {
    await ctx.tx
      .execute(sql`UPDATE procurement.quotation SET status = 'superseded', version = version + 1,
      updated_at = ${ctx.now}, updated_by = ${ctx.principal.id} WHERE id = ${revisionOf.id}`);
  }
  await withConflicts(() =>
    ctx.tx.execute(sql`
      INSERT INTO procurement.quotation (id, tenant_id, site_id, quotation_number, rfq_id, supplier_id, revision_no,
        revision_of_id, status, supplier_reference, source, received_at, valid_until, currency_code, exchange_rate,
        payment_term_id, delivery_term_id, incoterm_place, lead_time_days, warranty_months, comments, revision_reason,
        subtotal, discount_total, tax_total, charges_total, total, total_base, is_late, version, created_at,
        updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${rfq.site_id}, ${number}, ${rfq.id}, ${supplierId},
        ${revisionOf ? revisionOf.revision_no + 1 : 1}, ${revisionOf?.id ?? null}, 'received',
        ${b.supplier_reference ?? null}, ${b.source}, ${receivedAt}, ${b.valid_until ?? null}, ${b.currency_code},
        ${rate}, ${b.payment_term_id ?? null}, ${b.delivery_term_id ?? null}, ${b.incoterm_place ?? null},
        ${b.lead_time_days ?? null}, ${b.warranty_months ?? null}, ${b.comments ?? null}, ${reason},
        ${totals.subtotal.toFixed(2)}, ${totals.discount_total.toFixed(2)}, ${totals.tax_total.toFixed(2)},
        ${totals.charges_total.toFixed(2)}, ${totals.total.toFixed(2)}, ${toBase(totals.total, rate).toFixed(2)},
        ${isLate}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
  );
  for (const [i, l] of lines.entries()) {
    await ctx.tx.execute(sql`
      INSERT INTO procurement.quotation_line (id, tenant_id, site_id, quotation_id, rfq_line_id, line_no, quantity, uom,
        unit_price, discount_percent, tax_rate_percent, amount, tax_amount, lead_time_days, min_order_quantity,
        is_alternative, alternative_description, compliance, comments)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${rfq.site_id}, ${id}, ${l.rl.id}, ${i + 1}, ${l.quantity}, ${l.rl.uom},
        ${l.unit_price}, ${l.discount_percent}, ${l.tax_rate_percent}, ${l.a.net.toFixed(2)}, ${l.a.tax.toFixed(2)},
        ${l.lead_time_days ?? null}, ${l.min_order_quantity ?? null}, ${l.is_alternative},
        ${l.alternative_description ?? null}, ${l.compliance}, ${l.comments ?? null})`);
    if (l.rl.item_id && !l.is_alternative) {
      const unit = netUnitPrice(l.unit_price, l.discount_percent);
      await ctx.tx.execute(sql`
        INSERT INTO procurement.price_history (id, tenant_id, site_id, item_id, supplier_id, quotation_id, source,
          document_number, unit_price, currency_code, unit_price_base, quantity, uom, price_date, created_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${rfq.site_id}, ${l.rl.item_id}, ${supplierId}, ${id}, 'quotation',
          ${number}, ${unit.toFixed()}, ${b.currency_code}, ${priceToBase(unit, rate).toFixed()}, ${l.quantity},
          ${l.rl.uom}, ${receivedDay}, ${ctx.now})`);
    }
  }
  for (const c of b.charges) {
    await ctx.tx.execute(sql`
      INSERT INTO procurement.quotation_charge (id, tenant_id, site_id, quotation_id, charge_type, description, amount)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${rfq.site_id}, ${id}, ${c.charge_type}, ${c.description ?? null}, ${c.amount})`);
  }
  await ctx.tx
    .execute(sql`UPDATE procurement.rfq_supplier SET status = 'responded', responded_at = ${receivedAt}
    WHERE rfq_id = ${rfq.id} AND supplier_id = ${supplierId}`);
  const q = (await getQuotation(ctx.tx, id))!;
  const s = (await getSupplier(ctx.tx, supplierId))!;
  ctx.track(
    quotationRecord(q, true)
      .event(
        revisionOf ? 'revised' : 'received',
        ctx.now,
        quotationData(q, s.code, { revision_of_id: revisionOf?.id ?? null, reason }),
        rfq.site_id,
      )
      .transition(revisionOf ? 'revise' : 'receive', null, 'received', ctx.now, reason),
  );
  return q;
}

export const CreateQuotation = defineCommand({
  type: 'procurement.CreateQuotation.v1',
  permission: null,
  schema: z.object({ rfq_id: z.uuid() }).extend(CreateQuotationBody.shape),
  successStatus: 201,
  async handle({ rfq_id, supplier_id, ...b }, ctx) {
    const r = await rfqFor(ctx, rfq_id, 'quote');
    const rs = await one<{ status: string }>(
      ctx.tx,
      sql`SELECT status FROM procurement.rfq_supplier WHERE rfq_id = ${rfq_id} AND supplier_id = ${supplier_id}`,
    );
    if (!rs) throw conflict('SUPPLIER_NOT_INVITED', 'The supplier is not invited to this RFQ');
    if (rs.status === 'declined')
      throw conflict('SUPPLIER_DECLINED', 'The supplier declined to quote');
    const q = await writeQuotation(ctx, r, supplier_id, b, null, null);
    ctx.audit({
      resourceType: 'quotation',
      resourceId: q.id,
      changes: changed({ rfq_id, supplier_id, total: q.total }),
    });
    return quotationDetail(ctx.tx, q.id, ctx.now);
  },
});

async function quotationFor(ctx: CommandContext, id: string, permission: string) {
  const q = await getQuotation(ctx.tx, id, true);
  if (!q) throw notFound('QUOTATION_NOT_FOUND', 'Quotation not found');
  authorize(ctx.principal, permission, q.site_id);
  checkVersion(ctx, q.version, `Quotation ${q.quotation_number}`);
  return q;
}

export const ReviseQuotation = defineCommand({
  type: 'procurement.ReviseQuotation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReviseQuotationBody.shape),
  successStatus: 201,
  async handle({ id, reason, ...b }, ctx) {
    const old = await quotationFor(ctx, id, P.RFQ_MANAGE);
    guard('quotation', 'revise', old.status, ['received', 'evaluated'] as QuotationStatus[]);
    // If-Match names the quotation being revised, not its RFQ.
    const r = await rfqFor(ctx, old.rfq_id, 'quote', P.RFQ_MANAGE, false);
    const q = await writeQuotation(ctx, r, old.supplier_id, b, old, reasonRequired(reason));
    ctx.audit({
      resourceType: 'quotation',
      resourceId: q.id,
      changes: changed({ revision_of: id, reason }),
    });
    return quotationDetail(ctx.tx, q.id, ctx.now);
  },
});

export const WithdrawQuotation = defineCommand({
  type: 'procurement.WithdrawQuotation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WithdrawQuotationBody.shape),
  async handle({ id, reason }, ctx) {
    const q = await quotationFor(ctx, id, P.RFQ_MANAGE);
    guard('quotation', 'withdraw', q.status, ['received', 'evaluated'] as QuotationStatus[]);
    const why = reasonRequired(reason);
    await guardedUpdate(
      ctx.tx,
      'quotation',
      id,
      q.version,
      sql`status = 'withdrawn', revision_reason = ${why}, ${touch(ctx)}`,
    );
    ctx.track(quotationRecord(q).transition('withdraw', q.status, 'withdrawn', ctx.now, why));
    ctx.audit({
      resourceType: 'quotation',
      resourceId: id,
      changes: { status: { from: q.status, to: 'withdrawn' } },
    });
    return quotationDetail(ctx.tx, id, ctx.now);
  },
});

export const EvaluateQuotation = defineCommand({
  type: 'procurement.EvaluateQuotation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(EvaluateQuotationBody.shape),
  async handle({ id, ...b }, ctx) {
    const q = await quotationFor(ctx, id, P.RFQ_EVALUATE);
    guard('quotation', 'evaluate', q.status, ['received', 'evaluated'] as QuotationStatus[]);
    const policy = await loadPolicy(ctx.tx);
    const total = Object.keys(b.scores).length
      ? weightedScore(b.scores, policy.comparison_weights)
      : null;
    await ctx.tx.execute(sql`
      INSERT INTO procurement.quotation_evaluation (id, tenant_id, site_id, quotation_id, scores, technical_compliance,
        total_score, recommendation, notes, evaluated_by, evaluated_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${q.site_id}, ${id}, ${JSON.stringify(b.scores)}::jsonb,
        ${b.technical_compliance}, ${total === null ? null : total.toFixed(1)}, ${b.recommendation}, ${b.notes ?? null},
        ${ctx.principal.id}, ${ctx.now})`);
    await guardedUpdate(
      ctx.tx,
      'quotation',
      id,
      q.version,
      sql`status = 'evaluated', ${touch(ctx)}`,
    );
    const s = (await getSupplier(ctx.tx, q.supplier_id))!;
    const rec = quotationRecord(q).event(
      'evaluated',
      ctx.now,
      quotationData({ ...q, status: 'evaluated' }, s.code, {
        total_score: total?.toFixed(1) ?? null,
        recommendation: b.recommendation,
        technical_compliance: b.technical_compliance,
      }),
      q.site_id,
    );
    if (q.status !== 'evaluated') rec.transition('evaluate', q.status, 'evaluated', ctx.now);
    ctx.track(rec);
    ctx.audit({ resourceType: 'quotation', resourceId: id, changes: changed(b) });
    return quotationDetail(ctx.tx, id, ctx.now);
  },
});

// -- comparison ----------------------------------------------------------------------------------
export async function compareRfq(
  db: Queryable,
  rfqId: string,
  now: Date,
): Promise<QuotationComparison> {
  const rfq = await getRfq(db, rfqId);
  if (!rfq) throw notFound('RFQ_NOT_FOUND', 'RFQ not found');
  const policy = await loadPolicy(db);
  const lines = await rfqLines(db, rfqId);
  const quotes = await rows<QuotationRow>(
    db,
    sql`SELECT ${Q_COLS} FROM procurement.quotation WHERE rfq_id = ${rfqId}
        AND status NOT IN ('superseded', 'withdrawn') ORDER BY quotation_number`,
  );
  const qLines = await quotationLines(
    db,
    quotes.map((q) => q.id),
  );
  const charges = quotes.length
    ? await rows<{ quotation_id: string; amount: string }>(
        db,
        sql`SELECT quotation_id, amount::text FROM procurement.quotation_charge WHERE quotation_id = ANY(${uuidArray(quotes.map((q) => q.id))})`,
      )
    : [];
  const evals = quotes.length
    ? await rows<{ quotation_id: string; total_score: string | null }>(
        db,
        sql`SELECT DISTINCT ON (quotation_id) quotation_id, total_score::text FROM procurement.quotation_evaluation
            WHERE quotation_id = ANY(${uuidArray(quotes.map((q) => q.id))}) ORDER BY quotation_id, evaluated_at DESC`,
      )
    : [];
  const evalMap = new Map(evals.map((e) => [e.quotation_id, e.total_score]));
  const sups = quotes.length
    ? await rows<{
        id: string;
        code: string;
        legal_name: string;
        status: SupplierStatus;
        risk_level: SupplierRisk;
      }>(
        db,
        sql`SELECT id, code, legal_name, status, risk_level FROM procurement.supplier WHERE id = ANY(${uuidArray(quotes.map((q) => q.supplier_id))})`,
      )
    : [];
  const supMap = new Map(sups.map((s) => [s.id, s]));
  const terms = await rows<{ id: string; code: string; name: string; net_days: number | null }>(
    db,
    sql`SELECT id, code, name, net_days FROM procurement.commercial_term WHERE term_type = 'payment'`,
  );
  const termMap = new Map(terms.map((t) => [t.id, t]));
  const today = await siteDay(db, rfq.site_id, now);
  const perf = await performanceOf(
    db,
    sups.map((s) => s.id),
    defaultWindow(today),
  );
  const result = compareQuotations(
    lines.map((l) => ({ rfq_line_id: l.id, quantity: l.quantity })),
    quotes.map((q) => ({
      id: q.id,
      exchange_rate: q.exchange_rate,
      valid_until: dayOrNull(q.valid_until),
      lead_time_days: q.lead_time_days,
      payment_days: q.payment_term_id ? (termMap.get(q.payment_term_id)?.net_days ?? null) : null,
      warranty_months: q.warranty_months,
      charges: charges.filter((c) => c.quotation_id === q.id),
      lines: qLines.filter((l) => l.quotation_id === q.id),
      on_time_rate: perf.get(q.supplier_id)?.on_time_rate ?? null,
      quality_rate: perf.get(q.supplier_id)?.quality_acceptance_rate ?? null,
      evaluated_score: evalMap.get(q.id) ?? null,
      orderable: ['approved', 'active'].includes(supMap.get(q.supplier_id)?.status ?? ''),
    })),
    { weights: policy.comparison_weights, includeTax: policy.compare_including_tax, today },
  );
  const byId = new Map(result.quotations.map((c) => [c.id, c]));
  const columns: ComparisonColumn[] = quotes.map((q) => {
    const c = byId.get(q.id)!;
    const s = supMap.get(q.supplier_id);
    const qls = qLines.filter((l) => l.quotation_id === q.id);
    const term = q.payment_term_id ? termMap.get(q.payment_term_id) : undefined;
    return {
      quotation_id: q.id,
      quotation_number: q.quotation_number,
      revision_no: q.revision_no,
      supplier: {
        id: q.supplier_id,
        code: s?.code ?? '?',
        name: s?.legal_name ?? '(unknown)',
        status: s?.status ?? 'inactive',
        risk_level: s?.risk_level ?? 'medium',
      },
      currency_code: q.currency_code,
      exchange_rate: D(q.exchange_rate).toFixed(),
      total: fmtMoney(q.total),
      subtotal_base: c.subtotal_base.toFixed(2),
      tax_base: c.tax_base.toFixed(2),
      charges_base: c.charges_base.toFixed(2),
      landed_cost_base: c.landed_cost_base.toFixed(2),
      lead_time_days: c.lead_time_days,
      payment_term: term ? { id: term.id, code: term.code, name: term.name } : null,
      payment_days: term?.net_days ?? null,
      warranty_months: q.warranty_months,
      valid_until: dayOrNull(q.valid_until),
      is_expired: c.is_expired,
      compliance: c.compliance,
      lines_quoted: c.lines_quoted,
      on_time_rate: perf.get(q.supplier_id)?.on_time_rate ?? null,
      quality_rate: perf.get(q.supplier_id)?.quality_acceptance_rate ?? null,
      scores: c.scores,
      weighted_score: c.weighted_score.toFixed(1),
      evaluated_score: evalMap.get(q.id) ? D(evalMap.get(q.id)!).toFixed(1) : null,
      is_lowest_cost: c.is_lowest_cost,
      is_best_score: c.is_best_score,
      orderable: ['approved', 'active'].includes(s?.status ?? ''),
      cells: c.cells.map((cell) => {
        const ql = qls.find((l) => l.id === cell.quotation_line_id);
        return {
          ...cell,
          quantity: ql ? fmtNum(ql.quantity) : null,
          unit_price: ql ? fmtPrice(ql.unit_price) : null,
        };
      }),
    };
  });
  return {
    rfq_id: rfqId,
    base_currency: policy.base_currency,
    weights: Object.fromEntries(
      Object.entries(policy.comparison_weights).filter(([, v]) => v !== undefined),
    ) as Record<string, number>,
    includes_tax: policy.compare_including_tax,
    lines: await rfqLineViews(db, rfqId, lines),
    columns,
    lowest_cost_quotation_id: result.lowest_cost_id,
    best_score_quotation_id: result.best_score_id,
    computed_at: now.toISOString(),
  };
}

// -- sourcing decisions --------------------------------------------------------------------------
export async function decisionViews(
  db: Queryable,
  principal: Principal,
  list: DecisionRow[],
  now: Date,
): Promise<SourcingDecision[]> {
  if (list.length === 0) return [];
  const ids = list.map((d) => d.id);
  const awards = await decisionAwards(db, ids);
  const rfqs = await rows<{ id: string; rfq_number: string }>(
    db,
    sql`SELECT id, rfq_number FROM procurement.rfq WHERE id = ANY(${uuidArray(list.map((d) => d.rfq_id))})`,
  );
  const rfqMap = new Map(rfqs.map((r) => [r.id, r.rfq_number]));
  const quotes = await rows<{ id: string; quotation_number: string }>(
    db,
    sql`SELECT id, quotation_number FROM procurement.quotation WHERE id = ANY(${uuidArray(list.map((d) => d.quotation_id))})`,
  );
  const qMap = new Map(quotes.map((q) => [q.id, q.quotation_number]));
  const sups = await rows<{ id: string; code: string; legal_name: string }>(
    db,
    sql`SELECT id, code, legal_name FROM procurement.supplier WHERE id = ANY(${uuidArray(list.map((d) => d.supplier_id))})`,
  );
  const supMap = new Map(sups.map((s) => [s.id, { id: s.id, code: s.code, name: s.legal_name }]));
  const rfqLineRows = await rows<RfqLineRow>(
    db,
    sql`SELECT ${RFQ_LINE_COLS} FROM procurement.rfq_line WHERE id = ANY(${uuidArray(awards.map((a) => a.rfq_line_id))})`,
  );
  const rlMap = new Map(rfqLineRows.map((l) => [l.id, l]));
  const items = await codeNames(
    db,
    'item_ref',
    rfqLineRows.map((l) => l.item_id),
  );
  const ordered = awards.length
    ? await rows<{ quotation_line_id: string; q: string }>(
        db,
        sql`SELECT l.quotation_line_id, sum(l.quantity - l.cancelled_quantity)::text AS q
            FROM procurement.purchase_order_line l JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
            WHERE l.quotation_line_id = ANY(${uuidArray(awards.map((a) => a.quotation_line_id))}) AND p.status <> 'cancelled'
            GROUP BY l.quotation_line_id`,
      )
    : [];
  const orderedMap = new Map(ordered.map((o) => [o.quotation_line_id, o.q]));
  const pos = await rows<{
    sourcing_decision_id: string;
    id: string;
    po_number: string;
    status: string;
  }>(
    db,
    sql`SELECT sourcing_decision_id, id, po_number, status FROM procurement.purchase_order
        WHERE sourcing_decision_id = ANY(${uuidArray(ids)}) ORDER BY po_number`,
  );
  const approvals = await approvalsOfSubject(db, principal, ids, now);
  return list.map((d) => ({
    id: d.id,
    site_id: d.site_id,
    decision_number: d.decision_number,
    rfq_id: d.rfq_id,
    rfq_number: rfqMap.get(d.rfq_id) ?? '?',
    quotation_id: d.quotation_id,
    quotation_number: qMap.get(d.quotation_id) ?? '?',
    supplier: supMap.get(d.supplier_id) ?? { id: d.supplier_id, code: '?', name: '(unknown)' },
    status: d.status,
    selection_basis: d.selection_basis,
    justification: d.justification,
    is_lowest_cost: d.is_lowest_cost,
    quotation_count: d.quotation_count,
    total_amount: fmtMoney(d.total_amount),
    currency_code: d.currency_code,
    total_base: fmtMoney(d.total_base),
    decided_by: d.decided_by,
    decided_at: iso(d.decided_at),
    approved_at: isoOrNull(d.approved_at),
    awards: awards
      .filter((a) => a.decision_id === d.id)
      .map((a) => {
        const rl = rlMap.get(a.rfq_line_id);
        return {
          id: a.id,
          rfq_line_id: a.rfq_line_id,
          quotation_line_id: a.quotation_line_id,
          item: items(rl?.item_id),
          description: rl?.description ?? null,
          quantity: fmtNum(a.quantity),
          unit_price: fmtPrice(a.unit_price),
          amount: fmtMoney(a.amount),
          ordered_quantity: fmtNum(orderedMap.get(a.quotation_line_id) ?? '0'),
        };
      }),
    approval: approvals.find((a) => a.subject_id === d.id) ?? null,
    purchase_orders: pos
      .filter((p) => p.sourcing_decision_id === d.id)
      .map(({ id, po_number, status }) => ({ id, po_number, status })),
    version: d.version,
  }));
}

export async function decisionDetail(
  db: Queryable,
  principal: Principal,
  id: string,
  now: Date,
): Promise<SourcingDecisionDetail> {
  const d = await getDecision(db, id);
  if (!d) throw notFound('DECISION_NOT_FOUND', 'Sourcing decision not found');
  const [v] = await decisionViews(db, principal, [d], now);
  return { ...v!, comparison: d.comparison ?? null };
}

export const SelectSupplier = defineCommand({
  type: 'procurement.SelectSupplier.v1',
  permission: null,
  schema: z.object({ rfq_id: z.uuid() }).extend(SelectSupplierBody.shape),
  successStatus: 201,
  async handle({ rfq_id, ...b }, ctx) {
    const r = await rfqFor(ctx, rfq_id, 'award', P.RFQ_AWARD);
    const q = await getQuotation(ctx.tx, b.quotation_id, true);
    if (!q || q.rfq_id !== rfq_id)
      throw invalid('QUOTATION_NOT_FOUND', 'The quotation is not part of this RFQ', 'quotation_id');
    if (!['received', 'evaluated'].includes(q.status)) {
      throw conflict('QUOTATION_NOT_CURRENT', `Quotation ${q.quotation_number} is ${q.status}`);
    }
    const policy = await loadPolicy(ctx.tx);
    const today = await siteDay(ctx.tx, r.site_id, ctx.now);
    const valid = dayOrNull(q.valid_until);
    if (valid !== null && valid < today) {
      throw conflict(
        'QUOTATION_EXPIRED',
        `Quotation ${q.quotation_number} expired on ${valid}; ask for a revision`,
      );
    }
    const supplier = (await getSupplier(ctx.tx, q.supplier_id))!;
    requireOrderable(supplier, policy.require_qualified_supplier);
    const comparison = await compareRfq(ctx.tx, rfq_id, ctx.now);
    const column = comparison.columns.find((c) => c.quotation_id === q.id)!;
    if (column.compliance === 'non_compliant') {
      throw conflict('QUOTATION_NON_COMPLIANT', 'A non-compliant quotation cannot be selected');
    }
    const justification = b.justification?.trim() || null;
    const validCount = comparison.columns.filter(
      (c) => !c.is_expired && c.compliance !== 'non_compliant',
    ).length;
    if (validCount < policy.min_quotations && !justification) {
      throw invalid(
        'QUOTATIONS_INSUFFICIENT',
        `At least ${policy.min_quotations} valid quotations are required; justify the selection`,
        'justification',
        { valid_quotations: validCount, required: policy.min_quotations },
      );
    }
    if (!column.is_lowest_cost && !justification) {
      throw invalid(
        'JUSTIFICATION_REQUIRED',
        'The selected offer is not the lowest landed cost; a justification is required',
        'justification',
      );
    }
    if (['single_source', 'emergency', 'other'].includes(b.selection_basis) && !justification) {
      throw invalid(
        'JUSTIFICATION_REQUIRED',
        'This selection basis needs a justification',
        'justification',
      );
    }
    const qls = await quotationLines(ctx.tx, [q.id]);
    const wanted = b.lines?.length
      ? b.lines
      : qls.map((l) => ({ rfq_line_id: l.rfq_line_id, quantity: undefined as string | undefined }));
    const awarded = await awardedQuantities(ctx.tx, rfq_id);
    const awards = wanted.map((w, i) => {
      const ql = qls.find((l) => l.rfq_line_id === w.rfq_line_id);
      if (!ql)
        throw invalid(
          'LINE_NOT_QUOTED',
          'The supplier did not quote this line',
          `lines[${i}].rfq_line_id`,
        );
      if (awarded.has(w.rfq_line_id)) {
        throw conflict(
          'LINE_ALREADY_AWARDED',
          'An RFQ line is already awarded; cancel that selection first',
        );
      }
      const quantity = w.quantity ?? ql.quantity;
      if (D(quantity).greaterThan(D(ql.quantity))) {
        throw invalid(
          'QUANTITY_EXCEEDS_QUOTE',
          'The award exceeds the quoted quantity',
          `lines[${i}].quantity`,
        );
      }
      const a = lineAmounts({
        quantity,
        unit_price: ql.unit_price,
        discount_percent: ql.discount_percent,
      });
      return { ql, quantity, unit_price: ql.unit_price, amount: a.net };
    });
    if (awards.length === 0) throw invalid('LINES_REQUIRED', 'Award at least one line', 'lines');
    const total = awards.reduce((s, a) => s.plus(a.amount), ZERO);
    const totalBase = toBase(total, q.exchange_rate);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'sourcing_decision', 'SD-');
    await ctx.tx.execute(sql`
      INSERT INTO procurement.sourcing_decision (id, tenant_id, site_id, decision_number, rfq_id, quotation_id,
        supplier_id, status, selection_basis, justification, is_lowest_cost, quotation_count, comparison, total_amount,
        currency_code, total_base, decided_by, decided_at, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${r.site_id}, ${number}, ${rfq_id}, ${q.id}, ${q.supplier_id}, 'pending_approval',
        ${b.selection_basis}, ${justification}, ${column.is_lowest_cost}, ${comparison.columns.length},
        ${JSON.stringify(comparison)}::jsonb, ${total.toFixed(2)}, ${q.currency_code}, ${totalBase.toFixed(2)},
        ${ctx.principal.id}, ${ctx.now}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    for (const a of awards) {
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO procurement.sourcing_award (id, tenant_id, site_id, decision_id, rfq_line_id, quotation_line_id,
            quantity, unit_price, amount)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${r.site_id}, ${id}, ${a.ql.rfq_line_id}, ${a.ql.id}, ${a.quantity},
            ${a.unit_price}, ${a.amount.toFixed(2)})`),
      );
    }
    const env = commandEnv(ctx);
    const approval = await requestApproval(env, {
      subject_type: 'sourcing_decision',
      subject_id: id,
      subject_number: number,
      site_id: r.site_id,
      summary: `${number} — ${supplier.code} for ${r.rfq_number}`,
      amount: total.toFixed(2),
      currency_code: q.currency_code,
      amount_base: totalBase.toFixed(2),
      owner_user_id: ctx.principal.id,
      supplier_risk: supplier.risk_level,
      is_emergency: b.selection_basis === 'emergency',
    });
    await ctx.tx.execute(
      sql`UPDATE procurement.sourcing_decision SET approval_request_id = ${approval?.id ?? null} WHERE id = ${id}`,
    );
    if (!approval) await approveDecision(env, (await getDecision(ctx.tx, id, true))!);
    ctx.audit({
      resourceType: 'sourcing_decision',
      resourceId: id,
      changes: changed({ rfq_id, quotation_id: q.id, selection_basis: b.selection_basis }),
    });
    return decisionDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

async function approveDecision(env: Env, d: DecisionRow) {
  await env.tx
    .execute(sql`UPDATE procurement.sourcing_decision SET status = 'approved', approved_at = ${env.now},
    version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId} WHERE id = ${d.id}`);
  const q = (await getQuotation(env.tx, d.quotation_id))!;
  await env.tx.execute(
    sql`UPDATE procurement.quotation SET status = 'selected', version = version + 1 WHERE id = ${q.id}`,
  );
  env.sink(quotationRecord(q).transition('select', q.status, 'selected', env.now));
  const rfq = (await getRfq(env.tx, d.rfq_id, true))!;
  const lines = await rfqLines(env.tx, rfq.id);
  const awarded = await approvedAwards(env.tx, rfq.id);
  const complete = lines.every((l) => awarded.has(l.id));
  if (complete) {
    await env.tx
      .execute(sql`UPDATE procurement.quotation SET status = 'not_selected', version = version + 1
      WHERE rfq_id = ${rfq.id} AND status IN ('received', 'evaluated')`);
  }
  const s = (await getSupplier(env.tx, d.supplier_id))!;
  if (rfq.status !== 'awarded') {
    await setRfqStatus(env, rfq, 'awarded', 'award', sql`awarded_at = ${env.now}`, null);
  }
  env.sink(
    rfqRecord(rfq).event(
      'awarded',
      env.now,
      rfqData(rfq, {
        status: 'awarded',
        decision_id: d.id,
        decision_number: d.decision_number,
        supplier_id: d.supplier_id,
        supplier_code: s.code,
        quotation_id: d.quotation_id,
        total_amount: fmtMoney(d.total_amount),
        currency_code: d.currency_code,
        total_base: fmtMoney(d.total_base),
        complete,
      }),
      rfq.site_id,
    ),
  );
  env.sink(
    ProcurementRecord.of('supplier', 'supplier', s).event(
      'selected',
      env.now,
      {
        supplier_id: s.id,
        supplier_code: s.code,
        rfq_id: rfq.id,
        rfq_number: rfq.rfq_number,
        decision_id: d.id,
        decision_number: d.decision_number,
        selection_basis: d.selection_basis,
        total_base: fmtMoney(d.total_base),
        site_id: rfq.site_id,
      },
      rfq.site_id,
    ),
  );
}

async function approvedAwards(db: Queryable, rfqId: string) {
  const r = await rows<{ rfq_line_id: string }>(
    db,
    sql`SELECT a.rfq_line_id FROM procurement.sourcing_award a JOIN procurement.sourcing_decision d ON d.id = a.decision_id
        WHERE d.rfq_id = ${rfqId} AND d.status = 'approved'`,
  );
  return new Set(r.map((x) => x.rfq_line_id));
}

registerApprovalSubject('sourcing_decision', {
  permission: P.RFQ_AWARD,
  async approved(env, req) {
    const d = await getDecision(env.tx, req.subject_id, true);
    if (d?.status === 'pending_approval') await approveDecision(env, d);
  },
  async rejected(env, req, comments) {
    const d = await getDecision(env.tx, req.subject_id, true);
    if (d?.status !== 'pending_approval') return;
    await env.tx
      .execute(sql`UPDATE procurement.sourcing_decision SET status = 'rejected', cancel_reason = ${comments},
      version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId} WHERE id = ${d.id}`);
  },
});

export const CancelDecision = defineCommand({
  type: 'procurement.CancelSourcingDecision.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().trim().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const d = await getDecision(ctx.tx, id, true);
    if (!d) throw notFound('DECISION_NOT_FOUND', 'Sourcing decision not found');
    authorize(ctx.principal, P.RFQ_AWARD, d.site_id);
    checkVersion(ctx, d.version, `Sourcing decision ${d.decision_number}`);
    guard('sourcing_decision', 'cancel', d.status, [
      'pending_approval',
      'approved',
    ] as SourcingDecisionStatus[]);
    const why = reasonRequired(reason);
    const po = await one(
      ctx.tx,
      sql`SELECT 1 FROM procurement.purchase_order WHERE sourcing_decision_id = ${id} AND status <> 'cancelled'`,
    );
    if (po)
      throw conflict(
        'DECISION_ORDERED',
        'A purchase order exists for this selection; cancel it first',
      );
    const env = commandEnv(ctx);
    await cancelPendingApproval(env, id, why);
    await ctx.tx
      .execute(sql`UPDATE procurement.sourcing_decision SET status = 'cancelled', cancel_reason = ${why},
      version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id} WHERE id = ${id}`);
    if (d.status === 'approved') {
      await ctx.tx
        .execute(sql`UPDATE procurement.quotation SET status = 'evaluated', version = version + 1
        WHERE id = ${d.quotation_id} AND status = 'selected'`);
      await ctx.tx
        .execute(sql`UPDATE procurement.quotation SET status = 'received', version = version + 1
        WHERE rfq_id = ${d.rfq_id} AND status = 'not_selected'`);
      const rfq = (await getRfq(ctx.tx, d.rfq_id, true))!;
      const still = await approvedAwards(ctx.tx, rfq.id);
      if (rfq.status === 'awarded' && still.size === 0) {
        await setRfqStatus(env, rfq, 'closed', 'reopen_award', null, null, why);
      }
    }
    ctx.audit({
      resourceType: 'sourcing_decision',
      resourceId: id,
      changes: { status: { from: d.status, to: 'cancelled' } },
    });
    return decisionDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});
