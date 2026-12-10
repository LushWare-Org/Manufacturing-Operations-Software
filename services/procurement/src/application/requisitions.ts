/**
 * Purchase requisitions (plan §4.2): internal requests for materials or services with lines,
 * estimated value in the document and base currency, approval routing, and order tracking: the
 * ordered quantity of a line is the sum of its PO line links of purchase orders that are not
 * cancelled, which drives the line and header status (partially / fully ordered).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateRequisitionBody,
  type OpenRequisitionLinesQuery,
  ReplaceRequisitionLinesBody,
  type RequisitionLineInput,
  type RequisitionListQuery,
  UpdateRequisitionBody,
  type OpenRequisitionLine,
  type Requisition,
  type RequisitionDetail,
  type RequisitionLine,
  type RequisitionLineStatus,
  type RequisitionStatus,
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
  fmtMoney,
  fmtMoneyOrNull,
  fmtNum,
  fmtPriceOrNull,
  money,
  toBase,
  ZERO,
} from '../domain/money';
import {
  guard,
  ORDERABLE_REQUISITION,
  ProcurementRecord,
  REQUISITION_FROM,
  requisitionActions,
  type RequisitionAction,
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
  cancelPendingApproval,
  latestApproval,
  registerApprovalSubject,
  requestApproval,
} from './approvals';
import {
  authorize,
  changed,
  checkVersion,
  codeNames,
  conflict,
  defaultCategory,
  employeeViews,
  findItems,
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
  requireEmployee,
  siteDay,
  supplierNames,
  touch,
  employeeOfUser,
  lineUnit,
  OWN_UNIT,
  baseQuantityOf,
} from './common';
import { commandEnv, type Env } from './events';

export interface RequisitionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  requisition_number: string;
  title: string;
  requisition_type: Requisition['requisition_type'];
  priority: Requisition['priority'];
  status: RequisitionStatus;
  source_type: Requisition['source_type'];
  source_reference: string | null;
  department_id: string | null;
  requester_employee_id: string | null;
  requested_by: string;
  needed_by: unknown;
  justification: string | null;
  emergency_justification: string | null;
  currency_code: string;
  estimated_total: string;
  estimated_total_base: string;
  approval_request_id: string | null;
  submitted_at: unknown;
  approved_at: unknown;
  approved_by: string | null;
  rejection_reason: string | null;
  return_reason: string | null;
  cancel_reason: string | null;
  closed_at: unknown;
  close_reason: string | null;
  attributes: Record<string, unknown>;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export interface RequisitionLineRow {
  id: string;
  tenant_id: string;
  site_id: string;
  requisition_id: string;
  line_no: number;
  item_id: string | null;
  description: string | null;
  category_id: string | null;
  quantity: string;
  uom: string;
  base_uom: string | null;
  conversion_factor: string;
  needed_by: unknown;
  preferred_supplier_id: string | null;
  specification: string | null;
  estimated_unit_price: string | null;
  currency_code: string;
  estimated_amount: string | null;
  ordered_quantity: string;
  status: RequisitionLineStatus;
  source_type: string | null;
  source_reference_id: string | null;
  source_reference_number: string | null;
  demand_signal_id: string | null;
  notes: string | null;
  version: number;
}

const LINE_COLUMN_LIST = `id, tenant_id, site_id, requisition_id, line_no, item_id, description, category_id,
  quantity::text, uom, base_uom, conversion_factor::text, needed_by::text, preferred_supplier_id, specification, estimated_unit_price::text,
  currency_code, estimated_amount::text, ordered_quantity::text, status, source_type, source_reference_id,
  source_reference_number, demand_signal_id, notes, version`;
const LINE_COLUMNS = sql.raw(LINE_COLUMN_LIST);
const LINE_COLUMNS_L = sql.raw(
  LINE_COLUMN_LIST.split(',')
    .map((c) => `l.${c.trim()}`)
    .join(', '),
);
const HEAD_COLUMNS =
  sql.raw(`r.id, r.tenant_id, r.site_id, r.requisition_number, r.title, r.requisition_type,
  r.priority, r.status, r.source_type, r.source_reference, r.department_id, r.requester_employee_id, r.requested_by,
  r.needed_by::text, r.justification, r.emergency_justification, r.currency_code, r.estimated_total::text,
  r.estimated_total_base::text, r.approval_request_id, r.submitted_at, r.approved_at, r.approved_by,
  r.rejection_reason, r.return_reason, r.cancel_reason, r.closed_at, r.close_reason, r.attributes, r.version,
  r.created_at, r.updated_at`);

export const getRequisition = (db: Queryable, id: string, forUpdate = false) =>
  one<RequisitionRow>(
    db,
    forUpdate
      ? sql`SELECT ${HEAD_COLUMNS} FROM procurement.requisition r WHERE r.id = ${id} FOR UPDATE`
      : sql`SELECT ${HEAD_COLUMNS} FROM procurement.requisition r WHERE r.id = ${id}`,
  );

export const requisitionLines = (db: Queryable, requisitionIds: readonly string[]) =>
  requisitionIds.length
    ? rows<RequisitionLineRow>(
        db,
        sql`SELECT ${LINE_COLUMNS} FROM procurement.requisition_line
            WHERE requisition_id = ANY(${uuidArray(requisitionIds)}) ORDER BY requisition_id, line_no`,
      )
    : Promise.resolve([] as RequisitionLineRow[]);

export const requisitionLinesById = (db: Queryable, ids: readonly string[]) =>
  ids.length
    ? rows<RequisitionLineRow>(
        db,
        sql`SELECT ${LINE_COLUMNS} FROM procurement.requisition_line WHERE id = ANY(${uuidArray(ids)})`,
      )
    : Promise.resolve([] as RequisitionLineRow[]);

const record = (r: Pick<RequisitionRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('requisition', 'requisition', r, { created });

export const requisitionData = (r: RequisitionRow, extra: Record<string, unknown> = {}) => ({
  requisition_id: r.id,
  requisition_number: r.requisition_number,
  site_id: r.site_id,
  title: r.title,
  requisition_type: r.requisition_type,
  priority: r.priority,
  status: r.status,
  source_type: r.source_type,
  department_id: r.department_id,
  requested_by: r.requested_by,
  needed_by: dayOrNull(r.needed_by),
  currency_code: r.currency_code,
  estimated_total: fmtMoney(r.estimated_total),
  estimated_total_base: fmtMoney(r.estimated_total_base),
  ...extra,
});

// -- views ---------------------------------------------------------------------------------------
const outstandingOf = (l: RequisitionLineRow) => {
  if (l.status === 'cancelled' || l.status === 'closed') return ZERO;
  const o = D(l.quantity).minus(D(l.ordered_quantity));
  return o.isNegative() ? ZERO : o;
};

async function lineViews(db: Queryable, lines: RequisitionLineRow[]): Promise<RequisitionLine[]> {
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
  const sups = await supplierNames(
    db,
    lines.map((l) => l.preferred_supplier_id),
  );
  const ids = lines.map((l) => l.id);
  const orders = ids.length
    ? await rows<{
        requisition_line_id: string;
        purchase_order_id: string;
        po_number: string;
        quantity: string;
        status: string;
      }>(
        db,
        sql`SELECT k.requisition_line_id, p.id AS purchase_order_id, p.po_number, k.quantity::text, p.status
            FROM procurement.po_line_requisition k
            JOIN procurement.purchase_order_line l ON l.id = k.po_line_id
            JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
            WHERE k.requisition_line_id = ANY(${uuidArray(ids)}) ORDER BY p.po_number`,
      )
    : [];
  const rfqs = ids.length
    ? await rows<{
        requisition_line_id: string;
        rfq_id: string;
        rfq_number: string;
        status: string;
      }>(
        db,
        sql`SELECT DISTINCT rl.requisition_line_id, q.id AS rfq_id, q.rfq_number, q.status
            FROM procurement.rfq_line rl JOIN procurement.rfq q ON q.id = rl.rfq_id
            WHERE rl.requisition_line_id = ANY(${uuidArray(ids)})`,
      )
    : [];
  return lines.map((l) => ({
    id: l.id,
    requisition_id: l.requisition_id,
    line_no: l.line_no,
    item: items(l.item_id),
    description: l.description,
    category: cats(l.category_id),
    quantity: fmtNum(l.quantity),
    uom: l.uom,
    ...baseQuantityOf(l),
    needed_by: dayOrNull(l.needed_by),
    preferred_supplier: sups(l.preferred_supplier_id),
    specification: l.specification,
    estimated_unit_price: fmtPriceOrNull(l.estimated_unit_price),
    currency_code: l.currency_code,
    estimated_amount: fmtMoneyOrNull(l.estimated_amount),
    ordered_quantity: fmtNum(l.ordered_quantity),
    outstanding_quantity: fmtNum(outstandingOf(l)),
    status: l.status,
    source_type: l.source_type,
    source_reference_number: l.source_reference_number,
    demand_signal_id: l.demand_signal_id,
    notes: l.notes,
    orders: orders
      .filter((o) => o.requisition_line_id === l.id)
      .map((o) => ({
        purchase_order_id: o.purchase_order_id,
        po_number: o.po_number,
        quantity: fmtNum(o.quantity),
        status: o.status,
      })),
    rfqs: rfqs
      .filter((o) => o.requisition_line_id === l.id)
      .map((o) => ({ rfq_id: o.rfq_id, rfq_number: o.rfq_number, status: o.status })),
  }));
}

async function headerViews(db: Queryable, list: RequisitionRow[]): Promise<Requisition[]> {
  const depts = await codeNames(
    db,
    'department_ref',
    list.map((r) => r.department_id),
  );
  const emps = await employeeViews(
    db,
    list.map((r) => r.requester_employee_id),
  );
  const counts = list.length
    ? await rows<{ requisition_id: string; n: string }>(
        db,
        sql`SELECT requisition_id, count(*) AS n FROM procurement.requisition_line
            WHERE requisition_id = ANY(${uuidArray(list.map((r) => r.id))}) GROUP BY requisition_id`,
      )
    : [];
  const countMap = new Map(counts.map((c) => [c.requisition_id, Number(c.n)]));
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    requisition_number: r.requisition_number,
    title: r.title,
    requisition_type: r.requisition_type,
    priority: r.priority,
    status: r.status,
    source_type: r.source_type,
    department: depts(r.department_id),
    requester: emps(r.requester_employee_id),
    requested_by: r.requested_by,
    needed_by: dayOrNull(r.needed_by),
    currency_code: r.currency_code,
    estimated_total: fmtMoney(r.estimated_total),
    estimated_total_base: fmtMoney(r.estimated_total_base),
    line_count: countMap.get(r.id) ?? 0,
    submitted_at: isoOrNull(r.submitted_at),
    approved_at: isoOrNull(r.approved_at),
    created_at: iso(r.created_at),
    version: r.version,
  }));
}

function readScope(principal: Principal, alias = 'r'): SQL {
  const sites = principal.sitesWith(P.REQUISITION_READ);
  const own = sql`${sql.raw(alias)}.requested_by = ${principal.id}`;
  if (sites === null) return sql`TRUE`;
  if (sites.size === 0) return own;
  return sql`(${sql.raw(alias)}.site_id = ANY(${uuidArray([...sites])}) OR ${own})`;
}

export async function listRequisitions(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof RequisitionListQuery>,
) {
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<RequisitionRow>(
    db,
    sql`SELECT ${HEAD_COLUMNS} FROM procurement.requisition r
        WHERE ${where([
          readScope(principal),
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`r.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.requisition_type ? sql`r.requisition_type = ${q.requisition_type}` : null,
          q.source_type ? sql`r.source_type = ${q.source_type}` : null,
          q.department_id ? sql`r.department_id = ${q.department_id}` : null,
          q.mine ? sql`r.requested_by = ${principal.id}` : null,
          q.open
            ? sql`r.status IN ('draft', 'pending_approval', 'approved', 'returned', 'partially_ordered')`
            : null,
          q.item_id
            ? sql`EXISTS (SELECT 1 FROM procurement.requisition_line l WHERE l.requisition_id = r.id AND l.item_id = ${q.item_id})`
            : null,
          q.q
            ? sql`(r.requisition_number ILIKE ${`%${escapeLike(q.q)}%`} OR r.title ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.cursor ? sql`r.requisition_number < ${q.cursor}` : null,
        ])}
        ORDER BY r.requisition_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await headerViews(db, page),
    next_cursor: more ? (page.at(-1)?.requisition_number ?? null) : null,
  };
}

export async function requisitionDetail(
  db: Queryable,
  principal: Principal,
  id: string,
  now: Date,
): Promise<RequisitionDetail> {
  const r = await getRequisition(db, id);
  if (!r) throw notFound('REQUISITION_NOT_FOUND', 'Requisition not found');
  if (!principal.can(P.REQUISITION_READ, r.site_id) && r.requested_by !== principal.id) {
    throw notFound('REQUISITION_NOT_FOUND', 'Requisition not found');
  }
  const [head] = await headerViews(db, [r]);
  const lines = await lineViews(db, await requisitionLines(db, [id]));
  return {
    ...head!,
    justification: r.justification,
    emergency_justification: r.emergency_justification,
    source_reference: r.source_reference,
    rejection_reason: r.rejection_reason,
    return_reason: r.return_reason,
    cancel_reason: r.cancel_reason,
    close_reason: r.close_reason,
    closed_at: isoOrNull(r.closed_at),
    attributes: r.attributes ?? {},
    lines,
    approval: await latestApproval(db, principal, id, now),
    allowed_actions: requisitionActions(r.status),
    updated_at: iso(r.updated_at),
  };
}

export async function openRequisitionLines(
  db: Queryable,
  q: z.output<typeof OpenRequisitionLinesQuery>,
): Promise<OpenRequisitionLine[]> {
  const list = await rows<
    RequisitionLineRow & {
      requisition_number: string;
      title: string;
      requisition_type: string;
      priority: string;
    }
  >(
    db,
    sql`SELECT ${LINE_COLUMNS_L}, r.requisition_number, r.title, r.requisition_type, r.priority
        FROM procurement.requisition_line l JOIN procurement.requisition r ON r.id = l.requisition_id
        WHERE ${where([
          sql`r.site_id = ${q.site_id}`,
          sql`r.status IN ('approved', 'partially_ordered')`,
          sql`l.status IN ('open', 'partially_ordered')`,
          q.item_id ? sql`l.item_id = ${q.item_id}` : null,
          q.supplier_id
            ? sql`(l.preferred_supplier_id IS NULL OR l.preferred_supplier_id = ${q.supplier_id})`
            : null,
        ])}
        ORDER BY l.needed_by NULLS LAST, r.requisition_number, l.line_no LIMIT 500`,
  );
  const views = await lineViews(db, list);
  return views.map((v, i) => ({
    ...v,
    requisition_number: list[i]!.requisition_number,
    requisition_title: list[i]!.title,
    requisition_type: list[i]!.requisition_type as OpenRequisitionLine['requisition_type'],
    priority: list[i]!.priority as OpenRequisitionLine['priority'],
    site_id: list[i]!.site_id,
  }));
}

// -- line preparation ----------------------------------------------------------------------------
export interface PreparedLine {
  item_id: string | null;
  description: string | null;
  category_id: string | null;
  quantity: string;
  uom: string;
  base_uom: string | null;
  conversion_factor: string;
  needed_by: string | null;
  preferred_supplier_id: string | null;
  specification: string | null;
  estimated_unit_price: string | null;
  currency_code: string;
  estimated_amount: string | null;
  notes: string | null;
  source_type: string | null;
  source_reference_id: string | null;
  source_reference_number: string | null;
  demand_signal_id: string | null;
}

export async function prepareRequisitionLines(
  db: Queryable,
  input: readonly z.output<typeof RequisitionLineInput>[],
  currency: string,
  extra: Partial<PreparedLine>[] = [],
): Promise<PreparedLine[]> {
  const policy = await loadPolicy(db);
  const items = await findItems(
    db,
    input.map((l) => l.item_id),
  );
  const out: PreparedLine[] = [];
  for (const [i, l] of input.entries()) {
    const field = `lines[${i}]`;
    let category = l.category_id ?? null;
    let uom = l.uom ?? null;
    let unit = OWN_UNIT;
    if (l.item_id) {
      const item = items.get(l.item_id);
      if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', `${field}.item_id`);
      if (item.status !== 'active')
        throw invalid('ITEM_NOT_ACTIVE', `Item ${item.code} is ${item.status}`, `${field}.item_id`);
      uom = uom ?? item.base_uom;
      unit = await lineUnit(db, item, uom, l.quantity, field);
      category = category ?? (await defaultCategory(db, item.item_type));
    } else {
      if (!policy.allow_non_catalog_items) {
        throw invalid(
          'ITEM_REQUIRED',
          'Free-text lines are not allowed: choose an item',
          `${field}.item_id`,
        );
      }
      if (!l.description)
        throw invalid(
          'SUBJECT_REQUIRED',
          'An item or a description is required',
          `${field}.description`,
        );
      if (!uom) throw invalid('UOM_REQUIRED', 'A unit of measure is required', `${field}.uom`);
    }
    await requireCategory(db, category, `${field}.category_id`);
    if (l.preferred_supplier_id) {
      const s = await one<{ status: string; code: string }>(
        db,
        sql`SELECT status, code FROM procurement.supplier WHERE id = ${l.preferred_supplier_id}`,
      );
      if (!s)
        throw invalid('SUPPLIER_NOT_FOUND', 'Supplier not found', `${field}.preferred_supplier_id`);
      if (['suspended', 'inactive'].includes(s.status)) {
        throw invalid(
          'SUPPLIER_BLOCKED',
          `Supplier ${s.code} is ${s.status}`,
          `${field}.preferred_supplier_id`,
        );
      }
    }
    const lineCurrency = l.currency_code ?? currency;
    if (lineCurrency !== currency) {
      throw invalid(
        'CURRENCY_MISMATCH',
        'Lines use the requisition currency',
        `${field}.currency_code`,
      );
    }
    const price = l.estimated_unit_price ?? null;
    out.push({
      item_id: l.item_id ?? null,
      description: l.description ?? null,
      category_id: category,
      quantity: l.quantity,
      uom: uom!,
      ...unit,
      needed_by: l.needed_by ?? null,
      preferred_supplier_id: l.preferred_supplier_id ?? null,
      specification: l.specification ?? null,
      estimated_unit_price: price,
      currency_code: lineCurrency,
      estimated_amount: price === null ? null : money(D(l.quantity).times(D(price))).toFixed(2),
      notes: l.notes ?? null,
      source_type: null,
      source_reference_id: null,
      source_reference_number: l.source_reference_number ?? null,
      demand_signal_id: null,
      ...extra[i],
    });
  }
  return out;
}

export async function insertRequisitionLines(env: Env, req: RequisitionRow, lines: PreparedLine[]) {
  await env.tx.execute(
    sql`DELETE FROM procurement.requisition_line WHERE requisition_id = ${req.id}`,
  );
  for (const [i, l] of lines.entries()) {
    await env.tx.execute(sql`
      INSERT INTO procurement.requisition_line (id, tenant_id, site_id, requisition_id, line_no, item_id, description,
        category_id, quantity, uom, base_uom, conversion_factor, needed_by, preferred_supplier_id, specification,
        estimated_unit_price, currency_code, estimated_amount, ordered_quantity, status, source_type,
        source_reference_id, source_reference_number, demand_signal_id, notes, version)
      VALUES (${uuid7()}, ${env.tenantId}, ${req.site_id}, ${req.id}, ${i + 1}, ${l.item_id}, ${l.description},
        ${l.category_id}, ${l.quantity}, ${l.uom}, ${l.base_uom}, ${l.conversion_factor}, ${l.needed_by}, ${l.preferred_supplier_id}, ${l.specification},
        ${l.estimated_unit_price}, ${l.currency_code}, ${l.estimated_amount}, 0, 'open', ${l.source_type},
        ${l.source_reference_id}, ${l.source_reference_number}, ${l.demand_signal_id}, ${l.notes}, 1)`);
  }
  await recomputeTotals(env, req.id);
}

/** Estimated total = Σ line amounts; base total with today's rate. */
async function recomputeTotals(env: Env, id: string) {
  const r = (await getRequisition(env.tx, id))!;
  const lines = await requisitionLines(env.tx, [id]);
  const total = lines.reduce((s, l) => s.plus(D(l.estimated_amount)), ZERO);
  const policy = await loadPolicy(env.tx);
  const today = await siteDay(env.tx, r.site_id, env.now);
  const rate = await rateFor(env.tx, r.currency_code, policy.base_currency, today);
  await env.tx.execute(sql`
    UPDATE procurement.requisition SET estimated_total = ${total.toFixed(2)},
      estimated_total_base = ${toBase(total, rate).toFixed(2)} WHERE id = ${id}`);
}

// -- creating ------------------------------------------------------------------------------------
export interface NewRequisition {
  site_id: string;
  title: string;
  requisition_type: RequisitionRow['requisition_type'];
  priority: RequisitionRow['priority'];
  source_type: RequisitionRow['source_type'];
  source_reference: string | null;
  department_id: string | null;
  requester_employee_id: string | null;
  needed_by: string | null;
  justification: string | null;
  emergency_justification: string | null;
  currency_code: string;
  attributes: Record<string, unknown>;
}

export async function insertRequisition(env: Env, n: NewRequisition, lines: PreparedLine[]) {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'requisition', 'PR-');
  await env.tx.execute(sql`
    INSERT INTO procurement.requisition (id, tenant_id, site_id, requisition_number, title, requisition_type, priority,
      status, source_type, source_reference, department_id, requester_employee_id, requested_by, needed_by,
      justification, emergency_justification, currency_code, estimated_total, estimated_total_base, attributes,
      version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${n.site_id}, ${number}, ${n.title}, ${n.requisition_type}, ${n.priority}, 'draft',
      ${n.source_type}, ${n.source_reference}, ${n.department_id}, ${n.requester_employee_id}, ${env.userId},
      ${n.needed_by}, ${n.justification}, ${n.emergency_justification}, ${n.currency_code}, 0, 0,
      ${JSON.stringify(n.attributes)}::jsonb, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`);
  const r = (await getRequisition(env.tx, id))!;
  await insertRequisitionLines(env, r, lines);
  const after = (await getRequisition(env.tx, id))!;
  env.sink(
    record(after, true)
      .event(
        'created',
        env.now,
        requisitionData(after, { line_count: lines.length }),
        after.site_id,
      )
      .transition('create', null, 'draft', env.now),
  );
  return after;
}

export const CreateRequisition = defineCommand({
  type: 'procurement.CreateRequisition.v1',
  permission: null,
  schema: CreateRequisitionBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.REQUISITION_CREATE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    await requireDepartment(ctx.tx, b.department_id, 'department_id');
    let requester = b.requester_employee_id ?? null;
    if (requester) await requireEmployee(ctx.tx, requester, b.site_id, 'requester_employee_id');
    else requester = (await employeeOfUser(ctx.tx, ctx.principal.id))?.id ?? null;
    const policy = await loadPolicy(ctx.tx);
    const currency = b.currency_code ?? policy.base_currency;
    const lines = await prepareRequisitionLines(ctx.tx, b.lines, currency);
    const env = commandEnv(ctx);
    const r = await insertRequisition(
      env,
      {
        site_id: b.site_id,
        title: b.title,
        requisition_type: b.requisition_type,
        priority: b.priority,
        source_type: b.source_type,
        source_reference: b.source_reference ?? null,
        department_id: b.department_id ?? null,
        requester_employee_id: requester,
        needed_by: b.needed_by ?? null,
        justification: b.justification ?? null,
        emergency_justification: b.emergency_justification ?? null,
        currency_code: currency,
        attributes: b.attributes,
      },
      lines,
    );
    ctx.audit({
      resourceType: 'requisition',
      resourceId: r.id,
      changes: changed({ title: b.title, site_id: b.site_id }),
    });
    if (b.submit) await submit(ctx, r);
    return requisitionDetail(ctx.tx, ctx.principal, r.id, ctx.now);
  },
});

/** Owner edits drafts with requisition.create; others need requisition.manage. */
function authorizeEdit(ctx: CommandContext, r: RequisitionRow) {
  if (r.requested_by === ctx.principal.id && ctx.principal.can(P.REQUISITION_CREATE, r.site_id))
    return;
  authorize(ctx.principal, P.REQUISITION_MANAGE, r.site_id);
}

async function loadForAction(ctx: CommandContext, id: string, action: RequisitionAction) {
  const r = await getRequisition(ctx.tx, id, true);
  if (!r) throw notFound('REQUISITION_NOT_FOUND', 'Requisition not found');
  checkVersion(ctx, r.version, `Requisition ${r.requisition_number}`);
  guard('requisition', action, r.status, REQUISITION_FROM[action]);
  return r;
}

export const UpdateRequisition = defineCommand({
  type: 'procurement.UpdateRequisition.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateRequisitionBody }),
  async handle({ id, changes }, ctx) {
    const r = await loadForAction(ctx, id, 'edit');
    authorizeEdit(ctx, r);
    await requireDepartment(ctx.tx, changes.department_id, 'department_id');
    if (changes.requester_employee_id) {
      await requireEmployee(
        ctx.tx,
        changes.requester_employee_id,
        r.site_id,
        'requester_employee_id',
      );
    }
    if (changes.currency_code && changes.currency_code !== r.currency_code) {
      await ctx.tx
        .execute(sql`UPDATE procurement.requisition_line SET currency_code = ${changes.currency_code}
        WHERE requisition_id = ${id}`);
    }
    const set = patchSet(
      changes,
      [
        'title',
        'requisition_type',
        'priority',
        'department_id',
        'requester_employee_id',
        'needed_by',
        'justification',
        'emergency_justification',
        'currency_code',
        'source_reference',
        'attributes',
      ],
      ['attributes'],
    );
    if (set.length) {
      await guardedUpdate(
        ctx.tx,
        'requisition',
        id,
        r.version,
        sql.join([...set, touch(ctx)], sql`, `),
      );
      await recomputeTotals(commandEnv(ctx), id);
    }
    ctx.audit({ resourceType: 'requisition', resourceId: id, changes: changed(changes) });
    return requisitionDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const ReplaceRequisitionLines = defineCommand({
  type: 'procurement.ReplaceRequisitionLines.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplaceRequisitionLinesBody.shape),
  async handle({ id, lines }, ctx) {
    const r = await loadForAction(ctx, id, 'edit');
    authorizeEdit(ctx, r);
    const prepared = await prepareRequisitionLines(ctx.tx, lines, r.currency_code);
    await insertRequisitionLines(commandEnv(ctx), r, prepared);
    await guardedUpdate(ctx.tx, 'requisition', id, r.version, touch(ctx));
    ctx.audit({
      resourceType: 'requisition',
      resourceId: id,
      changes: changed({ lines: prepared.length }),
    });
    return requisitionDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- lifecycle -----------------------------------------------------------------------------------
async function setStatus(
  env: Env,
  r: RequisitionRow,
  to: RequisitionStatus,
  action: string,
  set: SQL | null,
  event: string | null,
  reason: string | null = null,
) {
  await guardedUpdate(
    env.tx,
    'requisition',
    r.id,
    r.version,
    sql.join(
      [sql`status = ${to}`, ...(set ? [set] : []), touch({ now: env.now, userId: env.userId })],
      sql`, `,
    ),
  );
  const after = (await getRequisition(env.tx, r.id))!;
  const rec = record(r).transition(action, r.status, to, env.now, reason);
  if (event)
    rec.event(event, env.now, requisitionData(after, { from_status: r.status, reason }), r.site_id);
  env.sink(rec);
  return after;
}

async function submit(ctx: CommandContext, r0: RequisitionRow) {
  const r = (await getRequisition(ctx.tx, r0.id, true))!;
  const lines = await requisitionLines(ctx.tx, [r.id]);
  if (lines.length === 0)
    throw conflict('LINES_REQUIRED', 'Add at least one line before submitting');
  if (r.requisition_type === 'emergency' && !r.emergency_justification?.trim()) {
    throw invalid(
      'EMERGENCY_JUSTIFICATION_REQUIRED',
      'Emergency requisitions need an emergency justification',
      'emergency_justification',
    );
  }
  const env = commandEnv(ctx);
  const approval = await requestApproval(env, {
    subject_type: 'requisition',
    subject_id: r.id,
    subject_number: r.requisition_number,
    site_id: r.site_id,
    summary: `${r.requisition_number} — ${r.title}`,
    amount: fmtMoney(r.estimated_total),
    currency_code: r.currency_code,
    amount_base: fmtMoney(r.estimated_total_base),
    owner_user_id: r.requested_by,
    department_id: r.department_id,
    category_ids: lines.map((l) => l.category_id).filter((x): x is string => Boolean(x)),
    procurement_type: r.requisition_type,
    is_emergency: r.requisition_type === 'emergency',
  });
  const submitted = await setStatus(
    env,
    r,
    'pending_approval',
    'submit',
    sql`submitted_at = ${ctx.now}, approval_request_id = ${approval?.id ?? null}, return_reason = NULL,
        rejection_reason = NULL`,
    'submitted',
  );
  if (!approval) await approve(env, submitted);
}

async function approve(env: Env, r: RequisitionRow) {
  await env.tx.execute(sql`UPDATE procurement.requisition_line SET status = 'open'
    WHERE requisition_id = ${r.id} AND status NOT IN ('cancelled', 'closed')`);
  await setStatus(
    env,
    r,
    'approved',
    'approve',
    sql`approved_at = ${env.now}, approved_by = ${env.userId}`,
    'approved',
  );
}

registerApprovalSubject('requisition', {
  permission: P.REQUISITION_APPROVE,
  async approved(env, req) {
    const r = await getRequisition(env.tx, req.subject_id, true);
    if (r?.status === 'pending_approval') await approve(env, r);
  },
  async rejected(env, req, comments) {
    const r = await getRequisition(env.tx, req.subject_id, true);
    if (r?.status !== 'pending_approval') return;
    await setStatus(
      env,
      r,
      'rejected',
      'reject',
      sql`rejection_reason = ${comments}`,
      'rejected',
      comments,
    );
    await releaseSignals(env, r.id);
  },
  async changesRequested(env, req, comments) {
    const r = await getRequisition(env.tx, req.subject_id, true);
    if (r?.status !== 'pending_approval') return;
    await setStatus(
      env,
      r,
      'returned',
      'return',
      sql`return_reason = ${comments}`,
      'returned',
      comments,
    );
  },
});

/** Demand signals converted into a requisition that ended without ordering go back to open. */
async function releaseSignals(env: Env, requisitionId: string) {
  await env.tx.execute(sql`
    UPDATE procurement.demand_signal s SET status = 'open', requisition_id = NULL, requisition_line_id = NULL,
      resolved_at = NULL, resolved_by = NULL, version = version + 1
    WHERE s.requisition_id = ${requisitionId} AND s.status = 'converted'
      AND NOT (s.source_type = 'inventory_reorder' AND EXISTS (SELECT 1 FROM procurement.demand_signal o
        WHERE o.site_id = s.site_id AND o.item_id = s.item_id AND o.status = 'open'
          AND o.source_type = 'inventory_reorder'))`);
}

export const RequisitionActionCommand = defineCommand({
  type: 'procurement.RequisitionAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['submit', 'withdraw', 'cancel', 'close']),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const r = await loadForAction(ctx, id, action);
    const env = commandEnv(ctx);
    if (action === 'submit' || action === 'withdraw') {
      authorizeEdit(ctx, r);
      if (action === 'submit') await submit(ctx, r);
      else {
        await cancelPendingApproval(env, r.id, 'Withdrawn by the requester');
        await setStatus(
          env,
          r,
          'draft',
          'withdraw',
          sql`approval_request_id = NULL`,
          null,
          reason ?? null,
        );
      }
    } else if (action === 'cancel') {
      if (r.status === 'approved') authorize(ctx.principal, P.REQUISITION_MANAGE, r.site_id);
      else authorizeEdit(ctx, r);
      const why = reasonRequired(reason);
      const lines = await requisitionLines(ctx.tx, [r.id]);
      if (lines.some((l) => D(l.ordered_quantity).greaterThan(0))) {
        throw conflict(
          'REQUISITION_ORDERED',
          'Lines of this requisition are on purchase orders; close it instead',
        );
      }
      await cancelPendingApproval(env, r.id, why);
      await ctx.tx.execute(
        sql`UPDATE procurement.requisition_line SET status = 'cancelled' WHERE requisition_id = ${r.id}`,
      );
      await setStatus(env, r, 'cancelled', 'cancel', sql`cancel_reason = ${why}`, 'cancelled', why);
      await releaseSignals(env, r.id);
    } else {
      authorize(ctx.principal, P.REQUISITION_MANAGE, r.site_id);
      await ctx.tx.execute(sql`UPDATE procurement.requisition_line SET status = 'closed'
        WHERE requisition_id = ${r.id} AND status IN ('open', 'partially_ordered')`);
      await setStatus(
        env,
        r,
        'closed',
        'close',
        sql`closed_at = ${ctx.now}, close_reason = ${reason ?? null}`,
        'closed',
        reason ?? null,
      );
    }
    ctx.audit({
      resourceType: 'requisition',
      resourceId: id,
      changes: { status: { from: r.status, to: action } },
    });
    return requisitionDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- order tracking ------------------------------------------------------------------------------
/**
 * Recomputes ordered quantities of requisition lines from their PO links (purchase orders not
 * cancelled, minus the cancelled share of PO lines) and rolls the status up to the requisition.
 */
export async function refreshOrdered(env: Env, requisitionLineIds: readonly string[]) {
  const ids = [...new Set(requisitionLineIds)];
  if (ids.length === 0) return;
  await env.tx.execute(sql`
    UPDATE procurement.requisition_line rl SET ordered_quantity = COALESCE((
      SELECT sum(GREATEST(k.quantity - CASE WHEN pl.quantity > 0
          THEN k.quantity * pl.cancelled_quantity / pl.quantity ELSE 0 END, 0))
      FROM procurement.po_line_requisition k
      JOIN procurement.purchase_order_line pl ON pl.id = k.po_line_id
      JOIN procurement.purchase_order p ON p.id = pl.purchase_order_id
      WHERE k.requisition_line_id = rl.id AND p.status <> 'cancelled'), 0),
      version = version + 1
    WHERE rl.id = ANY(${uuidArray(ids)})`);
  await env.tx.execute(sql`
    UPDATE procurement.requisition_line SET status = CASE
        WHEN ordered_quantity >= quantity THEN 'ordered'
        WHEN ordered_quantity > 0 THEN 'partially_ordered'
        ELSE 'open' END
    WHERE id = ANY(${uuidArray(ids)}) AND status NOT IN ('cancelled', 'closed')`);
  const reqs = await rows<{ requisition_id: string }>(
    env.tx,
    sql`SELECT DISTINCT requisition_id FROM procurement.requisition_line WHERE id = ANY(${uuidArray(ids)})`,
  );
  for (const { requisition_id } of reqs) {
    const r = await getRequisition(env.tx, requisition_id, true);
    if (!r || !['approved', 'partially_ordered', 'fully_ordered'].includes(r.status)) continue;
    const lines = await requisitionLines(env.tx, [r.id]);
    const live = lines.filter((l) => l.status !== 'cancelled' && l.status !== 'closed');
    const all = live.length > 0 && live.every((l) => l.status === 'ordered');
    const any = lines.some((l) => D(l.ordered_quantity).greaterThan(0));
    const to: RequisitionStatus = all ? 'fully_ordered' : any ? 'partially_ordered' : 'approved';
    if (to !== r.status)
      await setStatus(env, r, to, all ? 'order_complete' : 'order_progress', null, null);
  }
}

export function assertOrderable(r: RequisitionRow) {
  if (!ORDERABLE_REQUISITION.includes(r.status)) {
    throw conflict(
      'REQUISITION_NOT_APPROVED',
      `Requisition ${r.requisition_number} is ${r.status.replace('_', ' ')}; it must be approved`,
    );
  }
}

export { outstandingOf as requisitionLineOutstanding, fmtNum };
