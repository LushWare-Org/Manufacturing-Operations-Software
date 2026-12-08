/**
 * Configuration (plan §5.3): the procurement policy, purchase categories, payment / delivery terms,
 * tax codes, exchange rates (append-only, effective-dated), approval rules, approval authorities
 * and approval delegations. A seed command creates a sensible starter set.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  ApprovalAuthorityBody,
  ApprovalRuleBody,
  type ApprovalRuleResolveQuery,
  CreateCategoryBody,
  CreateExchangeRateBody,
  CreateProcurementDelegationBody,
  CreateTaxCodeBody,
  CreateTermBody,
  ProcurementPolicyBody,
  UpdateApprovalAuthorityBody,
  UpdateApprovalRuleBody,
  UpdateCategoryBody,
  UpdateTaxCodeBody,
  UpdateTermBody,
  type ApprovalAuthority,
  type ApprovalRule,
  type ApprovalRuleResolution,
  type CommercialTerm,
  type ExchangeRate,
  type ProcurementApprovalSubject,
  type ProcurementDelegation,
  type PurchaseCategory,
  type TaxCode,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { resolveRule, type RuleRow } from '../domain/approval-rules';
import { D } from '../domain/money';
import { iso, one, rows, where } from '../infrastructure/sql';
import {
  authorizeAny,
  changed,
  checkVersion,
  conflict,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  patchSet,
  PERMISSIONS as P,
  policyView,
  requireCategory,
  requireDepartment,
  touch,
  withConflicts,
  type PolicyRow,
} from './common';

const update = async (
  db: Queryable,
  table: string,
  id: string,
  version: number,
  parts: SQL[],
  who: { now: Date; userId: string },
) => {
  if (parts.length === 0) return;
  await withConflicts(() =>
    guardedUpdate(db, table, id, version, sql.join([...parts, touch(who)], sql`, `)),
  );
};

// -- policy --------------------------------------------------------------------------------------
export async function getPolicy(db: Queryable) {
  return policyView(await loadPolicy(db));
}

const settingsOf = (p: PolicyRow) => {
  const { version: _v, updated_at: _u, ...settings } = p;
  return settings;
};

export const PutPolicy = defineCommand({
  type: 'procurement.PutPolicy.v1',
  permission: P.CONFIG_MANAGE,
  schema: ProcurementPolicyBody.partial(),
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The procurement policy');
    const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
    const next = { ...settingsOf(current), ...given };
    const weights = Object.values(next.comparison_weights ?? {}).reduce((s, w) => s + (w ?? 0), 0);
    if (weights <= 0) {
      throw invalid(
        'WEIGHTS_REQUIRED',
        'At least one comparison criterion needs a weight',
        'comparison_weights',
      );
    }
    const version = current.version + 1;
    await ctx.tx.execute(sql`
      INSERT INTO procurement.procurement_policy (tenant_id, settings, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${JSON.stringify(next)}::jsonb, ${version}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings, version = EXCLUDED.version,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({
      resourceType: 'procurement_policy',
      resourceId: ctx.tenantId,
      changes: changed(b),
    });
    return getPolicy(ctx.tx);
  },
});

// -- categories ----------------------------------------------------------------------------------
interface CategoryRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  item_types: string[];
  status: 'active' | 'inactive';
  version: number;
}
const categoryView = (c: CategoryRow): PurchaseCategory => ({
  id: c.id,
  code: c.code,
  name: c.name,
  description: c.description,
  parent_id: c.parent_id,
  item_types: c.item_types ?? [],
  status: c.status,
  version: c.version,
});
const categoryRow = (db: Queryable, id: string) =>
  one<CategoryRow>(db, sql`SELECT * FROM procurement.purchase_category WHERE id = ${id}`);

export async function listCategories(db: Queryable, status?: string) {
  const r = await rows<CategoryRow>(
    db,
    sql`SELECT * FROM procurement.purchase_category
        WHERE ${where([status ? sql`status = ${status}` : null])} ORDER BY code`,
  );
  return r.map(categoryView);
}

/** A parent must exist and must not be the category itself or one of its descendants. */
async function checkParent(db: Queryable, id: string | null, parentId: string | null | undefined) {
  if (!parentId) return;
  if (parentId === id)
    throw invalid('PARENT_CYCLE', 'A category cannot be its own parent', 'parent_id');
  const seen = new Set<string>();
  let cursor: string | null = parentId;
  while (cursor) {
    if (seen.has(cursor) || cursor === id) {
      throw invalid('PARENT_CYCLE', 'The parent would create a cycle', 'parent_id');
    }
    seen.add(cursor);
    const p: { parent_id: string | null } | null = await one(
      db,
      sql`SELECT parent_id FROM procurement.purchase_category WHERE id = ${cursor}`,
    );
    if (!p) throw invalid('CATEGORY_NOT_FOUND', 'Parent category not found', 'parent_id');
    cursor = p.parent_id;
  }
}

export const CreateCategory = defineCommand({
  type: 'procurement.CreateCategory.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateCategoryBody,
  successStatus: 201,
  async handle(b, ctx) {
    await checkParent(ctx.tx, null, b.parent_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.purchase_category (id, tenant_id, code, name, description, parent_id, item_types,
          status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null},
          ${b.parent_id ?? null}, ${textArr(b.item_types)}::text[], 'active', 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'purchase_category', resourceId: id });
    return categoryView((await categoryRow(ctx.tx, id))!);
  },
});

export const UpdateCategory = defineCommand({
  type: 'procurement.UpdateCategory.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateCategoryBody }),
  async handle({ id, changes }, ctx) {
    const c = await categoryRow(ctx.tx, id);
    if (!c) throw notFound('CATEGORY_NOT_FOUND', 'Category not found');
    checkVersion(ctx, c.version, `Category ${c.code}`);
    await checkParent(ctx.tx, id, changes.parent_id);
    await update(
      ctx.tx,
      'purchase_category',
      id,
      c.version,
      patchSet(changes, ['name', 'description', 'parent_id', 'item_types', 'status']),
      { now: ctx.now, userId: ctx.principal.id },
    );
    ctx.audit({ resourceType: 'purchase_category', resourceId: id, changes: changed(changes) });
    return categoryView((await categoryRow(ctx.tx, id))!);
  },
});

// -- terms ---------------------------------------------------------------------------------------
interface TermRow {
  id: string;
  term_type: 'payment' | 'delivery';
  code: string;
  name: string;
  description: string | null;
  net_days: number | null;
  incoterm: string | null;
  status: 'active' | 'inactive';
  version: number;
}
const termView = (t: TermRow): CommercialTerm => ({
  id: t.id,
  term_type: t.term_type,
  code: t.code,
  name: t.name,
  description: t.description,
  net_days: t.net_days,
  incoterm: t.incoterm,
  status: t.status,
  version: t.version,
});
const termRow = (db: Queryable, id: string) =>
  one<TermRow>(db, sql`SELECT * FROM procurement.commercial_term WHERE id = ${id}`);

export async function listTerms(db: Queryable, type?: string, status?: string) {
  const r = await rows<TermRow>(
    db,
    sql`SELECT * FROM procurement.commercial_term
        WHERE ${where([type ? sql`term_type = ${type}` : null, status ? sql`status = ${status}` : null])}
        ORDER BY term_type, code`,
  );
  return r.map(termView);
}

async function insertTerm(
  db: Queryable,
  tenantId: string,
  userId: string,
  now: Date,
  b: z.output<typeof CreateTermBody>,
) {
  if (b.term_type === 'payment' && b.incoterm) {
    throw invalid('INCOTERM_DELIVERY_ONLY', 'Only delivery terms carry an Incoterm', 'incoterm');
  }
  const id = uuid7();
  await withConflicts(() =>
    db.execute(sql`
      INSERT INTO procurement.commercial_term (id, tenant_id, term_type, code, name, description, net_days, incoterm,
        status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${tenantId}, ${b.term_type}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null},
        ${b.net_days ?? null}, ${b.incoterm?.toUpperCase() ?? null}, 'active', 1, ${now}, ${now}, ${userId}, ${userId})`),
  );
  return id;
}

export const CreateTerm = defineCommand({
  type: 'procurement.CreateTerm.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateTermBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = await insertTerm(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, b);
    ctx.audit({ resourceType: 'commercial_term', resourceId: id });
    return termView((await termRow(ctx.tx, id))!);
  },
});

export const UpdateTerm = defineCommand({
  type: 'procurement.UpdateTerm.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateTermBody }),
  async handle({ id, changes }, ctx) {
    const t = await termRow(ctx.tx, id);
    if (!t) throw notFound('TERM_NOT_FOUND', 'Term not found');
    checkVersion(ctx, t.version, `Term ${t.code}`);
    if (t.term_type === 'payment' && changes.incoterm) {
      throw invalid('INCOTERM_DELIVERY_ONLY', 'Only delivery terms carry an Incoterm', 'incoterm');
    }
    await update(
      ctx.tx,
      'commercial_term',
      id,
      t.version,
      patchSet(changes, ['name', 'description', 'net_days', 'incoterm', 'status']),
      { now: ctx.now, userId: ctx.principal.id },
    );
    ctx.audit({ resourceType: 'commercial_term', resourceId: id, changes: changed(changes) });
    return termView((await termRow(ctx.tx, id))!);
  },
});

// -- tax codes -----------------------------------------------------------------------------------
interface TaxRow {
  id: string;
  code: string;
  name: string;
  rate_percent: string;
  status: 'active' | 'inactive';
  version: number;
}
const taxView = (t: TaxRow): TaxCode => ({
  id: t.id,
  code: t.code,
  name: t.name,
  rate_percent: D(t.rate_percent).toFixed(),
  status: t.status,
  version: t.version,
});
const taxRow = (db: Queryable, id: string) =>
  one<TaxRow>(
    db,
    sql`SELECT id, code, name, rate_percent::text, status, version FROM procurement.tax_code WHERE id = ${id}`,
  );

export async function listTaxCodes(db: Queryable, status?: string) {
  const r = await rows<TaxRow>(
    db,
    sql`SELECT id, code, name, rate_percent::text, status, version FROM procurement.tax_code
        WHERE ${where([status ? sql`status = ${status}` : null])} ORDER BY code`,
  );
  return r.map(taxView);
}

export const CreateTaxCode = defineCommand({
  type: 'procurement.CreateTaxCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateTaxCodeBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.tax_code (id, tenant_id, code, name, rate_percent, status, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.rate_percent}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'tax_code', resourceId: id });
    return taxView((await taxRow(ctx.tx, id))!);
  },
});

export const UpdateTaxCode = defineCommand({
  type: 'procurement.UpdateTaxCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateTaxCodeBody }),
  async handle({ id, changes }, ctx) {
    const t = await taxRow(ctx.tx, id);
    if (!t) throw notFound('TAX_CODE_NOT_FOUND', 'Tax code not found');
    checkVersion(ctx, t.version, `Tax code ${t.code}`);
    await update(
      ctx.tx,
      'tax_code',
      id,
      t.version,
      patchSet(changes, ['name', 'rate_percent', 'status']),
      { now: ctx.now, userId: ctx.principal.id },
    );
    ctx.audit({ resourceType: 'tax_code', resourceId: id, changes: changed(changes) });
    return taxView((await taxRow(ctx.tx, id))!);
  },
});

// -- exchange rates ------------------------------------------------------------------------------
interface RateRow {
  id: string;
  currency_code: string;
  rate_to_base: string;
  valid_from: string;
  source: string | null;
  created_at: unknown;
}
const rateView = (r: RateRow): ExchangeRate => ({
  id: r.id,
  currency_code: r.currency_code,
  rate_to_base: D(r.rate_to_base).toFixed(),
  valid_from: r.valid_from,
  source: r.source,
  created_at: iso(r.created_at),
});

export async function listExchangeRates(db: Queryable, currency?: string) {
  const r = await rows<RateRow>(
    db,
    sql`SELECT id, currency_code, rate_to_base::text, valid_from::text, source, created_at
        FROM procurement.exchange_rate
        WHERE ${where([currency ? sql`currency_code = ${currency.toUpperCase()}` : null])}
        ORDER BY currency_code, valid_from DESC LIMIT 500`,
  );
  return r.map(rateView);
}

export const CreateExchangeRate = defineCommand({
  type: 'procurement.CreateExchangeRate.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateExchangeRateBody,
  successStatus: 201,
  async handle(b, ctx) {
    const policy = await loadPolicy(ctx.tx);
    if (b.currency_code === policy.base_currency) {
      throw invalid(
        'BASE_CURRENCY_RATE',
        'The base currency always converts at 1',
        'currency_code',
      );
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.exchange_rate (id, tenant_id, currency_code, rate_to_base, valid_from, source,
          created_at, created_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.currency_code}, ${b.rate_to_base}, ${b.valid_from},
          ${b.source ?? null}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'exchange_rate', resourceId: id, changes: changed(b) });
    const r = await one<RateRow>(
      ctx.tx,
      sql`SELECT id, currency_code, rate_to_base::text, valid_from::text, source, created_at
          FROM procurement.exchange_rate WHERE id = ${id}`,
    );
    return rateView(r!);
  },
});

// -- approval rules ------------------------------------------------------------------------------
interface ApprovalRuleRow extends RuleRow {
  name: string;
  version: number;
}
const RULE_COLUMNS = sql.raw(`id, code, name, subject_type, site_id, department_id, category_id,
  procurement_type, is_emergency, supplier_risk, min_amount::text, max_amount::text, required_levels,
  priority, status, version`);
export const ruleView = (r: ApprovalRuleRow): ApprovalRule => ({
  id: r.id,
  code: r.code,
  name: r.name,
  subject_type: r.subject_type,
  site_id: r.site_id,
  department_id: r.department_id,
  category_id: r.category_id,
  procurement_type: r.procurement_type,
  is_emergency: r.is_emergency,
  supplier_risk: r.supplier_risk,
  min_amount: D(r.min_amount).toFixed(2),
  max_amount: r.max_amount === null ? null : D(r.max_amount).toFixed(2),
  required_levels: r.required_levels,
  priority: r.priority,
  status: r.status as 'active' | 'inactive',
  version: r.version,
});
const ruleRow = (db: Queryable, id: string) =>
  one<ApprovalRuleRow>(
    db,
    sql`SELECT ${RULE_COLUMNS} FROM procurement.approval_rule WHERE id = ${id}`,
  );

export async function listApprovalRules(db: Queryable, subject?: string, status?: string) {
  const r = await rows<ApprovalRuleRow>(
    db,
    sql`SELECT ${RULE_COLUMNS} FROM procurement.approval_rule
        WHERE ${where([subject ? sql`subject_type = ${subject}` : null, status ? sql`status = ${status}` : null])}
        ORDER BY subject_type, priority, code`,
  );
  return r.map(ruleView);
}

export async function activeRules(db: Queryable, subject: ProcurementApprovalSubject) {
  return rows<ApprovalRuleRow>(
    db,
    sql`SELECT ${RULE_COLUMNS} FROM procurement.approval_rule
        WHERE subject_type = ${subject} AND status = 'active'`,
  );
}

/** Rule resolution for a request context; falls back to the policy default levels. */
export async function resolveApproval(
  db: Queryable,
  c: Parameters<typeof resolveRule>[1],
): Promise<{ rule: ApprovalRuleRow | null; levels: number }> {
  const rule = resolveRule(await activeRules(db, c.subject_type), c) as ApprovalRuleRow | null;
  if (rule) return { rule, levels: rule.required_levels };
  const policy = await loadPolicy(db);
  return { rule: null, levels: policy.approval_default_levels[c.subject_type] ?? 1 };
}

export async function previewApprovalRule(
  db: Queryable,
  q: z.output<typeof ApprovalRuleResolveQuery>,
): Promise<ApprovalRuleResolution> {
  const r = await resolveApproval(db, {
    subject_type: q.subject_type,
    amount_base: q.amount,
    site_id: q.site_id ?? null,
    department_id: q.department_id ?? null,
    category_ids: q.category_id ? [q.category_id] : [],
    procurement_type: q.procurement_type ?? null,
    is_emergency: q.is_emergency ?? false,
    supplier_risk: q.supplier_risk ?? null,
  });
  return {
    rule: r.rule ? ruleView(r.rule) : null,
    required_levels: r.levels,
    source: r.rule ? 'rule' : 'policy_default',
  };
}

async function checkRuleRefs(
  db: Queryable,
  b: { category_id?: string | null; department_id?: string | null; site_id?: string | null },
) {
  await requireCategory(db, b.category_id, 'category_id');
  await requireDepartment(db, b.department_id, 'department_id');
  if (b.site_id) {
    const s = await one(db, sql`SELECT id FROM procurement.site_ref WHERE id = ${b.site_id}`);
    if (!s) throw invalid('SITE_NOT_FOUND', 'Plant not found', 'site_id');
  }
}

export const CreateApprovalRule = defineCommand({
  type: 'procurement.CreateApprovalRule.v1',
  permission: P.CONFIG_MANAGE,
  schema: ApprovalRuleBody,
  successStatus: 201,
  async handle(b, ctx) {
    await checkRuleRefs(ctx.tx, b);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.approval_rule (id, tenant_id, code, name, subject_type, site_id, department_id,
          category_id, procurement_type, is_emergency, supplier_risk, min_amount, max_amount, required_levels,
          priority, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.subject_type}, ${b.site_id ?? null},
          ${b.department_id ?? null}, ${b.category_id ?? null}, ${b.procurement_type ?? null},
          ${b.is_emergency ?? null}, ${b.supplier_risk ?? null}, ${b.min_amount}, ${b.max_amount ?? null},
          ${b.required_levels}, ${b.priority}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'approval_rule', resourceId: id, changes: changed(b) });
    return ruleView((await ruleRow(ctx.tx, id))!);
  },
});

export const UpdateApprovalRule = defineCommand({
  type: 'procurement.UpdateApprovalRule.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateApprovalRuleBody }),
  async handle({ id, changes }, ctx) {
    const r = await ruleRow(ctx.tx, id);
    if (!r) throw notFound('RULE_NOT_FOUND', 'Approval rule not found');
    checkVersion(ctx, r.version, `Approval rule ${r.code}`);
    await checkRuleRefs(ctx.tx, changes);
    await update(
      ctx.tx,
      'approval_rule',
      id,
      r.version,
      patchSet(changes, [
        'name',
        'site_id',
        'department_id',
        'category_id',
        'procurement_type',
        'is_emergency',
        'supplier_risk',
        'min_amount',
        'max_amount',
        'required_levels',
        'priority',
        'status',
      ]),
      { now: ctx.now, userId: ctx.principal.id },
    );
    ctx.audit({ resourceType: 'approval_rule', resourceId: id, changes: changed(changes) });
    return ruleView((await ruleRow(ctx.tx, id))!);
  },
});

// -- approval authorities ------------------------------------------------------------------------
interface AuthorityRow {
  id: string;
  user_id: string;
  subject_types: ProcurementApprovalSubject[];
  site_id: string | null;
  max_amount: string;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
}
const AUTH_COLUMNS = sql.raw(
  'id, user_id, subject_types, site_id, max_amount::text, notes, status, version',
);

async function authorityViews(db: Queryable, list: AuthorityRow[]): Promise<ApprovalAuthority[]> {
  const users = list.map((a) => a.user_id);
  const emps = users.length
    ? await rows<{ user_id: string; id: string; employee_number: string; display_name: string }>(
        db,
        sql`SELECT user_id, id, employee_number, display_name FROM procurement.employee_ref
            WHERE user_id = ANY(${`{${users.join(',')}}`}::uuid[])`,
      )
    : [];
  const byUser = new Map(emps.map((e) => [e.user_id, e]));
  return list.map((a) => {
    const e = byUser.get(a.user_id);
    return {
      id: a.id,
      user_id: a.user_id,
      employee: e
        ? { id: e.id, employee_number: e.employee_number, display_name: e.display_name }
        : null,
      subject_types: a.subject_types ?? [],
      site_id: a.site_id,
      max_amount: D(a.max_amount).toFixed(2),
      notes: a.notes,
      status: a.status,
      version: a.version,
    };
  });
}

export async function listAuthorities(db: Queryable, userId?: string) {
  const r = await rows<AuthorityRow>(
    db,
    sql`SELECT ${AUTH_COLUMNS} FROM procurement.approval_authority
        WHERE ${where([userId ? sql`user_id = ${userId}` : null])} ORDER BY created_at`,
  );
  return authorityViews(db, r);
}

const authorityRow = (db: Queryable, id: string) =>
  one<AuthorityRow>(
    db,
    sql`SELECT ${AUTH_COLUMNS} FROM procurement.approval_authority WHERE id = ${id}`,
  );

/**
 * Highest amount the user may approve for a subject at a plant: the largest active authority that
 * covers the subject and the plant (or all plants). null = no authority configured for the user
 * (then only the permission counts).
 */
export async function authorityLimit(
  db: Queryable,
  userId: string,
  subject: ProcurementApprovalSubject,
  siteId: string | null,
): Promise<{ configured: boolean; max: string | null }> {
  const all = await rows<{ max_amount: string; subject_types: string[]; site_id: string | null }>(
    db,
    sql`SELECT max_amount::text, subject_types, site_id FROM procurement.approval_authority
        WHERE user_id = ${userId} AND status = 'active'`,
  );
  if (all.length === 0) return { configured: false, max: null };
  const covering = all.filter(
    (a) => a.subject_types.includes(subject) && (a.site_id === null || a.site_id === siteId),
  );
  if (covering.length === 0) return { configured: true, max: '0' };
  return {
    configured: true,
    max: covering
      .reduce((m, a) => (D(a.max_amount).greaterThan(m) ? D(a.max_amount) : m), D(0))
      .toFixed(2),
  };
}

export const CreateApprovalAuthority = defineCommand({
  type: 'procurement.CreateApprovalAuthority.v1',
  permission: P.CONFIG_MANAGE,
  schema: ApprovalAuthorityBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO procurement.approval_authority (id, tenant_id, user_id, subject_types, site_id, max_amount, notes,
        status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.user_id}, ${textArr(b.subject_types)}::text[], ${b.site_id ?? null},
        ${b.max_amount}, ${b.notes ?? null}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
        ${ctx.principal.id})`);
    ctx.audit({ resourceType: 'approval_authority', resourceId: id, changes: changed(b) });
    return (await authorityViews(ctx.tx, [(await authorityRow(ctx.tx, id))!]))[0]!;
  },
});

export const UpdateApprovalAuthority = defineCommand({
  type: 'procurement.UpdateApprovalAuthority.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateApprovalAuthorityBody }),
  async handle({ id, changes }, ctx) {
    const a = await authorityRow(ctx.tx, id);
    if (!a) throw notFound('AUTHORITY_NOT_FOUND', 'Approval authority not found');
    checkVersion(ctx, a.version, 'The approval authority');
    await update(
      ctx.tx,
      'approval_authority',
      id,
      a.version,
      patchSet(changes, ['subject_types', 'max_amount', 'notes', 'status']),
      { now: ctx.now, userId: ctx.principal.id },
    );
    ctx.audit({ resourceType: 'approval_authority', resourceId: id, changes: changed(changes) });
    return (await authorityViews(ctx.tx, [(await authorityRow(ctx.tx, id))!]))[0]!;
  },
});

// -- delegations ---------------------------------------------------------------------------------
interface DelegationRow {
  id: string;
  delegator_user_id: string;
  delegate_user_id: string;
  subject_types: ProcurementApprovalSubject[];
  site_id: string | null;
  valid_from: unknown;
  valid_to: unknown;
  reason: string | null;
  status: 'active' | 'revoked';
  created_at: unknown;
  version: number;
}
const delegationView = (d: DelegationRow): ProcurementDelegation => ({
  id: d.id,
  delegator_user_id: d.delegator_user_id,
  delegate_user_id: d.delegate_user_id,
  subject_types: d.subject_types ?? [],
  site_id: d.site_id,
  valid_from: iso(d.valid_from),
  valid_to: iso(d.valid_to),
  reason: d.reason,
  status: d.status,
  created_at: iso(d.created_at),
});

/** Own delegations (as delegator or delegate); all of them with config.manage. */
export async function listDelegations(db: Queryable, principal: Principal) {
  const all = principal.hasAnyPermission(P.CONFIG_MANAGE);
  const r = await rows<DelegationRow>(
    db,
    sql`SELECT * FROM procurement.approval_delegation
        WHERE ${where([
          all
            ? null
            : sql`(delegator_user_id = ${principal.id} OR delegate_user_id = ${principal.id})`,
        ])}
        ORDER BY valid_from DESC LIMIT 200`,
  );
  return r.map(delegationView);
}

/** Users on whose behalf `userId` may decide `subject` at `siteId` at `now`. */
export async function delegatorsOf(
  db: Queryable,
  userId: string,
  subject: ProcurementApprovalSubject,
  siteId: string | null,
  now: Date,
): Promise<string[]> {
  const r = await rows<{
    delegator_user_id: string;
    subject_types: string[];
    site_id: string | null;
  }>(
    db,
    sql`SELECT delegator_user_id, subject_types, site_id FROM procurement.approval_delegation
        WHERE delegate_user_id = ${userId} AND status = 'active'
          AND valid_from <= ${now} AND valid_to > ${now}`,
  );
  return r
    .filter(
      (d) =>
        (d.subject_types.length === 0 || d.subject_types.includes(subject)) &&
        (d.site_id === null || d.site_id === siteId),
    )
    .map((d) => d.delegator_user_id);
}

export const CreateDelegation = defineCommand({
  type: 'procurement.CreateDelegation.v1',
  permission: null,
  schema: CreateProcurementDelegationBody,
  successStatus: 201,
  async handle(b, ctx) {
    const delegator = b.delegator_user_id ?? ctx.principal.id;
    if (delegator !== ctx.principal.id) authorizeAny(ctx.principal, P.CONFIG_MANAGE);
    else authorizeAny(ctx.principal, P.APPROVAL_DECIDE);
    if (Date.parse(b.valid_to) <= Date.parse(b.valid_from)) {
      throw invalid('WINDOW_INVALID', 'The delegation must end after it starts', 'valid_to');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.approval_delegation (id, tenant_id, delegator_user_id, delegate_user_id, subject_types,
          site_id, valid_from, valid_to, reason, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${delegator}, ${b.delegate_user_id}, ${textArr(b.subject_types)}::text[],
          ${b.site_id ?? null}, ${b.valid_from}, ${b.valid_to}, ${b.reason ?? null}, 'active', 1, ${ctx.now},
          ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'approval_delegation', resourceId: id, changes: changed(b) });
    const d = await one<DelegationRow>(
      ctx.tx,
      sql`SELECT * FROM procurement.approval_delegation WHERE id = ${id}`,
    );
    return delegationView(d!);
  },
});

export const RevokeDelegation = defineCommand({
  type: 'procurement.RevokeDelegation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const d = await one<DelegationRow>(
      ctx.tx,
      sql`SELECT * FROM procurement.approval_delegation WHERE id = ${id}`,
    );
    if (!d) throw notFound('DELEGATION_NOT_FOUND', 'Delegation not found');
    if (d.delegator_user_id !== ctx.principal.id) authorizeAny(ctx.principal, P.CONFIG_MANAGE);
    if (d.status === 'revoked')
      throw conflict('ALREADY_REVOKED', 'The delegation is already revoked');
    await guardedUpdate(
      ctx.tx,
      'approval_delegation',
      id,
      d.version,
      sql`status = 'revoked', ${touch({ now: ctx.now, userId: ctx.principal.id })}`,
    );
    ctx.audit({
      resourceType: 'approval_delegation',
      resourceId: id,
      changes: changed({ status: 'revoked' }),
    });
    return delegationView({ ...d, status: 'revoked' });
  },
});

// -- seed ----------------------------------------------------------------------------------------
const SEED_CATEGORIES: [string, string, string[]][] = [
  ['RAW', 'Raw materials', ['raw_material']],
  ['COMP', 'Components', ['component', 'semi_finished']],
  ['PACK', 'Packaging', ['packaging']],
  ['MRO', 'Maintenance, repair and operations', ['consumable', 'tool']],
  ['SPARES', 'Spare parts', ['spare_part']],
  ['SERV', 'Services', []],
  ['CAPEX', 'Capital equipment', []],
];
const SEED_TERMS: ['payment' | 'delivery', string, string, number | null, string | null][] = [
  ['payment', 'NET30', 'Net 30 days', 30, null],
  ['payment', 'NET60', 'Net 60 days', 60, null],
  ['payment', 'PREPAID', 'Payment in advance', 0, null],
  ['delivery', 'EXW', 'Ex works', null, 'EXW'],
  ['delivery', 'FCA', 'Free carrier', null, 'FCA'],
  ['delivery', 'DAP', 'Delivered at place', null, 'DAP'],
  ['delivery', 'DDP', 'Delivered duty paid', null, 'DDP'],
];

/** Creates the starter categories, terms and a zero-rate tax code when none exist. */
export const SeedConfiguration = defineCommand({
  type: 'procurement.SeedConfiguration.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    const created = { categories: 0, terms: 0, tax_codes: 0 };
    const hasCats = await one(ctx.tx, sql`SELECT 1 FROM procurement.purchase_category LIMIT 1`);
    if (!hasCats) {
      for (const [code, name, types] of SEED_CATEGORIES) {
        await ctx.tx.execute(sql`
          INSERT INTO procurement.purchase_category (id, tenant_id, code, name, item_types, status, version,
            created_at, updated_at, created_by, updated_by)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${code}, ${name}, ${textArr(types)}::text[], 'active', 1,
            ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
        created.categories += 1;
      }
    }
    const hasTerms = await one(ctx.tx, sql`SELECT 1 FROM procurement.commercial_term LIMIT 1`);
    if (!hasTerms) {
      for (const [term_type, code, name, net_days, incoterm] of SEED_TERMS) {
        await insertTerm(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, {
          term_type,
          code,
          name,
          net_days,
          incoterm,
        });
        created.terms += 1;
      }
    }
    const hasTax = await one(ctx.tx, sql`SELECT 1 FROM procurement.tax_code LIMIT 1`);
    if (!hasTax) {
      await ctx.tx.execute(sql`
        INSERT INTO procurement.tax_code (id, tenant_id, code, name, rate_percent, status, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, 'EXEMPT', 'Exempt / zero rate', 0, 'active', 1, ${ctx.now},
          ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
      created.tax_codes += 1;
    }
    ctx.audit({
      resourceType: 'procurement_configuration',
      resourceId: ctx.tenantId,
      changes: changed(created),
    });
    return created;
  },
});

/** Postgres text[] literal. */
export function textArr(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;
}
