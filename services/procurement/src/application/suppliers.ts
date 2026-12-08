/**
 * Supplier master (plan §4.1): registration, lifecycle with approval, contacts, addresses, category
 * assignments, the commercial catalog (supplier items with price, MOQ and lead time),
 * certifications, qualification records and the communication log. procurement-service is the
 * supplier master of the platform: every change publishes the supplier snapshot on
 * mom.procurement.supplier.state.v1 (key = supplier id, `code` is the cross-module key).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  type CommunicationQuery,
  CreateSupplierBody,
  SupplierActionBody,
  SupplierAddressBody,
  SupplierCategoryBody,
  SupplierCertificationBody,
  SupplierCommunicationBody,
  SupplierContactBody,
  SupplierItemBody,
  type SupplierItemQuery,
  type SupplierListQuery,
  SupplierQualificationBody,
  UpdateSupplierAddressBody,
  UpdateSupplierBody,
  UpdateSupplierCertificationBody,
  UpdateSupplierContactBody,
  UpdateSupplierItemBody,
  type Supplier,
  type SupplierAction,
  type SupplierAddress,
  type SupplierCertification,
  type SupplierCommunication,
  type SupplierContact,
  type SupplierDetail,
  type SupplierItem,
  type SupplierQualification,
  type SupplierStatus,
} from '@mom/contracts';
import { uuid7, type JsonObject } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { D } from '../domain/money';
import {
  guard,
  ProcurementRecord,
  SUPPLIER_FROM,
  SUPPLIER_REASON,
  SUPPLIER_TARGET,
  supplierActions,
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
import { textArr } from './catalog';
import {
  authorizeAny,
  changed,
  checkVersion,
  codeNames,
  conflict,
  getSupplier,
  guardedUpdate,
  invalid,
  localDay,
  notFound,
  patchSet,
  PERMISSIONS as P,
  reasonRequired,
  requireCategory,
  requireTerm,
  touch,
  withConflicts,
  type SupplierRow,
} from './common';
import { commandEnv, type Env } from './events';
import { defaultWindow, performanceOf } from './performance';

// -- events --------------------------------------------------------------------------------------
export const supplierState = (s: SupplierRow): JsonObject => ({
  supplier_id: s.id,
  code: s.code,
  legal_name: s.legal_name,
  trading_name: s.trading_name,
  status: s.status,
  risk_level: s.risk_level,
  currency_code: s.currency_code,
  country_code: s.country_code,
});

/** Record of a supplier change; publishes the state snapshot of `after`. */
const record = (before: SupplierRow, after: SupplierRow, created = false) =>
  ProcurementRecord.of('supplier', 'supplier', before, { created, state: supplierState(after) });

async function reload(db: Queryable, id: string) {
  return (await getSupplier(db, id))!;
}

/** Status change of a supplier with its transition, status_changed event and snapshot. */
export async function setSupplierStatus(
  env: Env,
  s: SupplierRow,
  to: SupplierStatus,
  action: string,
  reason: string | null,
  extra: SQL | null = null,
) {
  await guardedUpdate(
    env.tx,
    'supplier',
    s.id,
    s.version,
    sql.join(
      [
        sql`status = ${to}, status_reason = ${reason}`,
        ...(extra ? [extra] : []),
        touch({ now: env.now, userId: env.userId }),
      ],
      sql`, `,
    ),
  );
  const after = await reload(env.tx, s.id);
  env.sink(
    record(s, after)
      .event('status_changed', env.now, {
        ...supplierState(after),
        from_status: s.status,
        to_status: to,
        action,
        reason,
      })
      .transition(action, s.status, to, env.now, reason),
  );
  return after;
}

// -- views ---------------------------------------------------------------------------------------
async function categoriesOf(db: Queryable, supplierIds: readonly string[]) {
  if (supplierIds.length === 0)
    return new Map<
      string,
      { id: string; category_id: string; code: string; name: string; is_preferred: boolean }[]
    >();
  const r = await rows<{
    id: string;
    supplier_id: string;
    category_id: string;
    code: string;
    name: string;
    is_preferred: boolean;
  }>(
    db,
    sql`SELECT sc.id, sc.supplier_id, sc.category_id, c.code, c.name, sc.is_preferred
        FROM procurement.supplier_category sc JOIN procurement.purchase_category c ON c.id = sc.category_id
        WHERE sc.supplier_id = ANY(${uuidArray(supplierIds)}) ORDER BY c.code`,
  );
  const map = new Map<string, typeof r>();
  for (const x of r) map.set(x.supplier_id, [...(map.get(x.supplier_id) ?? []), x]);
  return map;
}

async function expiringCerts(db: Queryable, supplierIds: readonly string[], today: string) {
  if (supplierIds.length === 0) return new Map<string, number>();
  const r = await rows<{ supplier_id: string; n: string }>(
    db,
    sql`SELECT supplier_id, count(*) AS n FROM procurement.supplier_certification
        WHERE supplier_id = ANY(${uuidArray(supplierIds)}) AND status = 'valid' AND expires_on IS NOT NULL
          AND expires_on <= (${today}::date + 30)
        GROUP BY supplier_id`,
  );
  return new Map(r.map((x) => [x.supplier_id, Number(x.n)]));
}

async function supplierViews(db: Queryable, list: SupplierRow[], now: Date): Promise<Supplier[]> {
  const ids = list.map((s) => s.id);
  const cats = await categoriesOf(db, ids);
  const certs = await expiringCerts(db, ids, localDay(now, 'UTC'));
  return list.map((s) => ({
    id: s.id,
    code: s.code,
    legal_name: s.legal_name,
    trading_name: s.trading_name,
    status: s.status,
    risk_level: s.risk_level,
    country_code: s.country_code,
    email: s.email,
    phone: s.phone,
    currency_code: s.currency_code,
    categories: (cats.get(s.id) ?? []).map((c) => ({
      id: c.category_id,
      code: c.code,
      name: c.name,
    })),
    certifications_expiring: certs.get(s.id) ?? 0,
    last_order_at: isoOrNull(s.last_order_at),
    version: s.version,
  }));
}

export async function listSuppliers(
  db: Queryable,
  q: z.output<typeof SupplierListQuery>,
  now: Date,
) {
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<SupplierRow>(
    db,
    sql`SELECT * FROM procurement.supplier s
        WHERE ${where([
          statuses.length
            ? sql`s.status IN (${sql.join(
                statuses.map((x) => sql`${x}`),
                sql`, `,
              )})`
            : null,
          q.risk_level ? sql`s.risk_level = ${q.risk_level}` : null,
          q.orderable ? sql`s.status IN ('approved', 'active')` : null,
          q.category_id
            ? sql`EXISTS (SELECT 1 FROM procurement.supplier_category sc WHERE sc.supplier_id = s.id AND sc.category_id = ${q.category_id})`
            : null,
          q.q
            ? sql`(s.code ILIKE ${`%${escapeLike(q.q)}%`} OR s.legal_name ILIKE ${`%${escapeLike(q.q)}%`}
                  OR s.trading_name ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.cursor ? sql`s.code > ${q.cursor}` : null,
        ])}
        ORDER BY s.code LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await supplierViews(db, page, now),
    next_cursor: more ? (page.at(-1)?.code ?? null) : null,
  };
}

const contactView = (c: Record<string, unknown>): SupplierContact => ({
  id: c.id as string,
  supplier_id: c.supplier_id as string,
  name: c.name as string,
  job_title: (c.job_title as string) ?? null,
  email: (c.email as string) ?? null,
  phone: (c.phone as string) ?? null,
  mobile: (c.mobile as string) ?? null,
  is_primary: Boolean(c.is_primary),
  roles: (c.roles as string[]) ?? [],
  status: c.status as 'active' | 'inactive',
  version: c.version as number,
});
const addressView = (a: Record<string, unknown>): SupplierAddress => ({
  id: a.id as string,
  supplier_id: a.supplier_id as string,
  address_type: a.address_type as SupplierAddress['address_type'],
  line1: a.line1 as string,
  line2: (a.line2 as string) ?? null,
  city: a.city as string,
  region: (a.region as string) ?? null,
  postal_code: (a.postal_code as string) ?? null,
  country_code: a.country_code as string,
  is_primary: Boolean(a.is_primary),
  status: a.status as 'active' | 'inactive',
  version: a.version as number,
});
const certView = (c: Record<string, unknown>, today: string): SupplierCertification => {
  const expires = dayOrNull(c.expires_on);
  return {
    id: c.id as string,
    supplier_id: c.supplier_id as string,
    cert_type: c.cert_type as string,
    name: c.name as string,
    certificate_number: (c.certificate_number as string) ?? null,
    issuer: (c.issuer as string) ?? null,
    issued_on: dayOrNull(c.issued_on),
    expires_on: expires,
    document_id: (c.document_id as string) ?? null,
    status: c.status as SupplierCertification['status'],
    is_expired: c.status === 'expired' || (expires !== null && expires < today),
    version: c.version as number,
  };
};
const qualificationView = (q: Record<string, unknown>): SupplierQualification => ({
  id: q.id as string,
  supplier_id: q.supplier_id as string,
  qualification_type: q.qualification_type as string,
  score: (q.score as number) ?? null,
  result: q.result as SupplierQualification['result'],
  criteria: (q.criteria as Record<string, unknown>) ?? {},
  valid_until: dayOrNull(q.valid_until),
  notes: (q.notes as string) ?? null,
  evaluated_by: q.evaluated_by as string,
  evaluated_at: iso(q.evaluated_at),
});

export async function supplierDetail(
  db: Queryable,
  principal: Principal,
  id: string,
  now: Date,
): Promise<SupplierDetail> {
  const s = await getSupplier(db, id);
  if (!s) throw notFound('SUPPLIER_NOT_FOUND', 'Supplier not found');
  const [base] = await supplierViews(db, [s], now);
  const today = localDay(now, 'UTC');
  const terms = await codeNames(db, 'commercial_term', [s.payment_term_id, s.delivery_term_id]);
  const [contacts, addresses, certs, quals, cats] = await Promise.all([
    rows(
      db,
      sql`SELECT * FROM procurement.supplier_contact WHERE supplier_id = ${id} ORDER BY is_primary DESC, name`,
    ),
    rows(
      db,
      sql`SELECT * FROM procurement.supplier_address WHERE supplier_id = ${id} ORDER BY address_type, is_primary DESC`,
    ),
    rows(
      db,
      sql`SELECT * FROM procurement.supplier_certification WHERE supplier_id = ${id} ORDER BY expires_on NULLS LAST`,
    ),
    rows(
      db,
      sql`SELECT * FROM procurement.supplier_qualification WHERE supplier_id = ${id} ORDER BY evaluated_at DESC`,
    ),
    categoriesOf(db, [id]),
  ]);
  const approval = await latestApproval(db, principal, id, now);
  return {
    ...base!,
    registration_number: s.registration_number,
    tax_id: s.tax_id,
    website: s.website,
    currencies: s.currencies ?? [],
    payment_term: terms(s.payment_term_id),
    delivery_term: terms(s.delivery_term_id),
    standard_lead_time_days: s.standard_lead_time_days,
    min_order_value: s.min_order_value === null ? null : D(s.min_order_value).toFixed(2),
    delivery_regions: s.delivery_regions,
    notes: s.notes,
    status_reason: s.status_reason,
    approved_at: isoOrNull(s.approved_at),
    attributes: s.attributes ?? {},
    contacts: contacts.map(contactView),
    addresses: addresses.map(addressView),
    category_assignments: (cats.get(id) ?? []).map((c) => ({
      id: c.id,
      category: { id: c.category_id, code: c.code, name: c.name },
      is_preferred: c.is_preferred,
    })),
    certifications: certs.map((c) => certView(c, today)),
    qualifications: quals.map(qualificationView),
    pending_approval: approval && approval.status === 'pending' ? approval : null,
    allowed_actions: supplierActions(s.status),
    created_at: iso(s.created_at),
    updated_at: iso(s.updated_at),
  };
}

export async function supplierPerformance(
  db: Queryable,
  id: string,
  now: Date,
  from?: string,
  to?: string,
) {
  const s = await getSupplier(db, id);
  if (!s) throw notFound('SUPPLIER_NOT_FOUND', 'Supplier not found');
  const w = defaultWindow(localDay(now, 'UTC'), from, to);
  return (await performanceOf(db, [id], w)).get(id)!;
}

// -- commands: master data -----------------------------------------------------------------------
async function checkSupplierRefs(
  db: Queryable,
  b: { payment_term_id?: string | null; delivery_term_id?: string | null },
) {
  await requireTerm(db, b.payment_term_id, 'payment', 'payment_term_id');
  await requireTerm(db, b.delivery_term_id, 'delivery', 'delivery_term_id');
}

async function supplierOr404(db: Queryable, id: string, forUpdate = true) {
  const s = await getSupplier(db, id, forUpdate);
  if (!s) throw notFound('SUPPLIER_NOT_FOUND', 'Supplier not found');
  return s;
}

export const CreateSupplier = defineCommand({
  type: 'procurement.CreateSupplier.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: CreateSupplierBody,
  successStatus: 201,
  async handle(b, ctx) {
    await checkSupplierRefs(ctx.tx, b);
    for (const c of b.category_ids) await requireCategory(ctx.tx, c, 'category_ids');
    const id = uuid7();
    const u = ctx.principal.id;
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier (id, tenant_id, code, legal_name, trading_name, registration_number, tax_id,
          website, email, phone, country_code, status, risk_level, currency_code, currencies, payment_term_id,
          delivery_term_id, standard_lead_time_days, min_order_value, delivery_regions, notes, attributes, version,
          created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code.toUpperCase()}, ${b.legal_name}, ${b.trading_name ?? null},
          ${b.registration_number ?? null}, ${b.tax_id ?? null}, ${b.website ?? null}, ${b.email ?? null},
          ${b.phone ?? null}, ${b.country_code ?? null}, 'prospect', ${b.risk_level}, ${b.currency_code ?? null},
          ${textArr(b.currencies)}::text[], ${b.payment_term_id ?? null}, ${b.delivery_term_id ?? null},
          ${b.standard_lead_time_days ?? null}, ${b.min_order_value ?? null}, ${b.delivery_regions ?? null},
          ${b.notes ?? null}, ${JSON.stringify(b.attributes)}::jsonb, 1, ${ctx.now}, ${ctx.now}, ${u}, ${u})`),
    );
    for (const c of new Set(b.category_ids)) {
      await ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_category (id, tenant_id, supplier_id, category_id, is_preferred, created_at, created_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${id}, ${c}, false, ${ctx.now}, ${u})`);
    }
    const s = await reload(ctx.tx, id);
    ctx.track(
      record(s, s, true)
        .event('created', ctx.now, supplierState(s))
        .transition('create', null, 'prospect', ctx.now),
    );
    ctx.audit({ resourceType: 'supplier', resourceId: id, changes: changed(b) });
    return supplierDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

export const UpdateSupplier = defineCommand({
  type: 'procurement.UpdateSupplier.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateSupplierBody }),
  async handle({ id, changes }, ctx) {
    const s = await supplierOr404(ctx.tx, id);
    checkVersion(ctx, s.version, `Supplier ${s.code}`);
    if (s.status === 'inactive') {
      throw conflict('SUPPLIER_INACTIVE', `Supplier ${s.code} is inactive; reactivate it first`);
    }
    await checkSupplierRefs(ctx.tx, changes);
    const set = patchSet(
      changes,
      [
        'legal_name',
        'trading_name',
        'registration_number',
        'tax_id',
        'website',
        'email',
        'phone',
        'country_code',
        'risk_level',
        'currency_code',
        'currencies',
        'payment_term_id',
        'delivery_term_id',
        'standard_lead_time_days',
        'min_order_value',
        'delivery_regions',
        'notes',
        'attributes',
      ],
      ['attributes'],
    );
    if (set.length > 0) {
      await withConflicts(() =>
        guardedUpdate(ctx.tx, 'supplier', id, s.version, sql.join([...set, touch(ctx)], sql`, `)),
      );
      const after = await reload(ctx.tx, id);
      ctx.track(
        record(s, after).event('updated', ctx.now, {
          ...supplierState(after),
          changed: Object.keys(changes),
        }),
      );
    }
    ctx.audit({ resourceType: 'supplier', resourceId: id, changes: changed(changes) });
    return supplierDetail(ctx.tx, ctx.principal, id, ctx.now);
  },
});

// -- commands: lifecycle -------------------------------------------------------------------------
async function supplierAction(
  ctx: CommandContext,
  id: string,
  action: SupplierAction,
  reasonIn: string | null | undefined,
) {
  const s = await supplierOr404(ctx.tx, id);
  checkVersion(ctx, s.version, `Supplier ${s.code}`);
  guard('supplier', action, s.status, SUPPLIER_FROM[action]);
  const reason = SUPPLIER_REASON.includes(action)
    ? reasonRequired(reasonIn)
    : reasonIn?.trim() || null;
  const env = commandEnv(ctx);
  if (action === 'submit') {
    const q = await one<{ result: string }>(
      ctx.tx,
      sql`SELECT result FROM procurement.supplier_qualification WHERE supplier_id = ${id}
          ORDER BY evaluated_at DESC LIMIT 1`,
    );
    if (!q) {
      throw conflict(
        'QUALIFICATION_REQUIRED',
        'Record a qualification evaluation before submitting the supplier for approval',
      );
    }
    if (q.result === 'not_qualified') {
      throw conflict('SUPPLIER_NOT_QUALIFIED', 'The latest qualification result is not qualified');
    }
    const approval = await requestApproval(env, {
      subject_type: 'supplier',
      subject_id: s.id,
      subject_number: s.code,
      site_id: null,
      summary: `Supplier ${s.code} — ${s.legal_name}`,
      amount: '0',
      currency_code: s.currency_code ?? 'USD',
      amount_base: '0',
      owner_user_id: null,
      supplier_risk: s.risk_level,
    });
    if (!approval) {
      await setSupplierStatus(
        env,
        s,
        'approved',
        'approve',
        reason,
        sql`approved_at = ${ctx.now}, approved_by = ${ctx.principal.id}`,
      );
    } else {
      await setSupplierStatus(env, s, 'pending_approval', 'submit', reason);
    }
  } else if (action === 'release-hold') {
    await setSupplierStatus(env, s, s.approved_at ? 'active' : 'approved', action, reason);
  } else if (action === 'deactivate') {
    await cancelPendingApproval(env, s.id, reason ?? 'Supplier deactivated');
    await setSupplierStatus(env, s, 'inactive', action, reason);
  } else {
    await setSupplierStatus(env, s, SUPPLIER_TARGET[action], action, reason);
  }
  ctx.audit({
    resourceType: 'supplier',
    resourceId: id,
    changes: { status: { from: s.status, to: action } },
  });
  return supplierDetail(ctx.tx, ctx.principal, id, ctx.now);
}

export const SupplierActionCommand = defineCommand({
  type: 'procurement.SupplierAction.v1',
  permission: null,
  schema: z
    .object({
      id: z.uuid(),
      action: z.enum([
        'start-evaluation',
        'submit',
        'activate',
        'hold',
        'release-hold',
        'suspend',
        'requalify',
        'deactivate',
        'reactivate',
      ]),
    })
    .extend(SupplierActionBody.shape),
  async handle(b, ctx) {
    const approveLike = ['activate', 'release-hold', 'reactivate'].includes(b.action);
    authorizeAny(ctx.principal, approveLike ? P.SUPPLIER_APPROVE : P.SUPPLIER_MANAGE);
    return supplierAction(ctx, b.id, b.action, b.reason);
  },
});

registerApprovalSubject('supplier', {
  permission: P.SUPPLIER_APPROVE,
  async approved(env, req) {
    const s = await getSupplier(env.tx, req.subject_id, true);
    if (!s || s.status !== 'pending_approval') return;
    await setSupplierStatus(
      env,
      s,
      'approved',
      'approve',
      null,
      sql`approved_at = ${env.now}, approved_by = ${env.userId}`,
    );
  },
  async rejected(env, req, comments) {
    const s = await getSupplier(env.tx, req.subject_id, true);
    if (!s || s.status !== 'pending_approval') return;
    await setSupplierStatus(env, s, 'under_evaluation', 'reject', comments);
  },
});

// -- contacts, addresses, categories -------------------------------------------------------------
async function editable(ctx: CommandContext, supplierId: string) {
  const s = await supplierOr404(ctx.tx, supplierId, false);
  if (s.status === 'inactive')
    throw conflict('SUPPLIER_INACTIVE', `Supplier ${s.code} is inactive`);
  return s;
}

async function touchSupplier(ctx: CommandContext, s: SupplierRow, what: string) {
  // Child changes bump the supplier version so concurrent edits of the page are detected.
  await ctx.tx
    .execute(sql`UPDATE procurement.supplier SET version = version + 1, updated_at = ${ctx.now},
    updated_by = ${ctx.principal.id} WHERE id = ${s.id}`);
  const after = await reload(ctx.tx, s.id);
  ctx.track(
    record(s, after).event('updated', ctx.now, { ...supplierState(after), changed: [what] }),
  );
}

export const AddSupplierContact = defineCommand({
  type: 'procurement.AddSupplierContact.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierContactBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    const s = await editable(ctx, supplier_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_contact (id, tenant_id, supplier_id, name, job_title, email, phone, mobile,
          is_primary, roles, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${b.name}, ${b.job_title ?? null}, ${b.email ?? null},
          ${b.phone ?? null}, ${b.mobile ?? null}, ${b.is_primary}, ${textArr(b.roles)}::text[], 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await touchSupplier(ctx, s, 'contacts');
    ctx.audit({ resourceType: 'supplier_contact', resourceId: id, changes: changed(b) });
    return contactView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_contact WHERE id = ${id}`))!,
    );
  },
});

export const UpdateSupplierContact = defineCommand({
  type: 'procurement.UpdateSupplierContact.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateSupplierContactBody }),
  async handle({ id, changes }, ctx) {
    const c = await one<{ supplier_id: string; version: number }>(
      ctx.tx,
      sql`SELECT supplier_id, version FROM procurement.supplier_contact WHERE id = ${id}`,
    );
    if (!c) throw notFound('CONTACT_NOT_FOUND', 'Contact not found');
    checkVersion(ctx, c.version, 'The contact');
    const s = await editable(ctx, c.supplier_id);
    const set = patchSet(changes, [
      'name',
      'job_title',
      'email',
      'phone',
      'mobile',
      'is_primary',
      'roles',
      'status',
    ]);
    if (set.length) {
      await withConflicts(() =>
        guardedUpdate(
          ctx.tx,
          'supplier_contact',
          id,
          c.version,
          sql.join([...set, touch(ctx)], sql`, `),
        ),
      );
      await touchSupplier(ctx, s, 'contacts');
    }
    ctx.audit({ resourceType: 'supplier_contact', resourceId: id, changes: changed(changes) });
    return contactView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_contact WHERE id = ${id}`))!,
    );
  },
});

export const AddSupplierAddress = defineCommand({
  type: 'procurement.AddSupplierAddress.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierAddressBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    const s = await editable(ctx, supplier_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_address (id, tenant_id, supplier_id, address_type, line1, line2, city, region,
          postal_code, country_code, is_primary, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${b.address_type}, ${b.line1}, ${b.line2 ?? null}, ${b.city},
          ${b.region ?? null}, ${b.postal_code ?? null}, ${b.country_code}, ${b.is_primary}, 'active', 1, ${ctx.now},
          ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await touchSupplier(ctx, s, 'addresses');
    ctx.audit({ resourceType: 'supplier_address', resourceId: id, changes: changed(b) });
    return addressView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_address WHERE id = ${id}`))!,
    );
  },
});

export const UpdateSupplierAddress = defineCommand({
  type: 'procurement.UpdateSupplierAddress.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateSupplierAddressBody }),
  async handle({ id, changes }, ctx) {
    const a = await one<{ supplier_id: string; version: number }>(
      ctx.tx,
      sql`SELECT supplier_id, version FROM procurement.supplier_address WHERE id = ${id}`,
    );
    if (!a) throw notFound('ADDRESS_NOT_FOUND', 'Address not found');
    checkVersion(ctx, a.version, 'The address');
    const s = await editable(ctx, a.supplier_id);
    const set = patchSet(changes, [
      'line1',
      'line2',
      'city',
      'region',
      'postal_code',
      'country_code',
      'is_primary',
      'status',
    ]);
    if (set.length) {
      await withConflicts(() =>
        guardedUpdate(
          ctx.tx,
          'supplier_address',
          id,
          a.version,
          sql.join([...set, touch(ctx)], sql`, `),
        ),
      );
      await touchSupplier(ctx, s, 'addresses');
    }
    ctx.audit({ resourceType: 'supplier_address', resourceId: id, changes: changed(changes) });
    return addressView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_address WHERE id = ${id}`))!,
    );
  },
});

export const AssignSupplierCategory = defineCommand({
  type: 'procurement.AssignSupplierCategory.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierCategoryBody.shape),
  successStatus: 201,
  async handle({ supplier_id, category_id, is_preferred }, ctx) {
    const s = await editable(ctx, supplier_id);
    await requireCategory(ctx.tx, category_id, 'category_id');
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_category (id, tenant_id, supplier_id, category_id, is_preferred, created_at, created_by)
        VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${category_id}, ${is_preferred}, ${ctx.now}, ${ctx.principal.id})`),
    );
    await touchSupplier(ctx, s, 'categories');
    ctx.audit({
      resourceType: 'supplier_category',
      resourceId: id,
      changes: changed({ supplier_id, category_id, is_preferred }),
    });
    return supplierDetail(ctx.tx, ctx.principal, supplier_id, ctx.now);
  },
});

export const RemoveSupplierCategory = defineCommand({
  type: 'procurement.RemoveSupplierCategory.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid(), category_id: z.uuid() }),
  async handle({ supplier_id, category_id }, ctx) {
    const s = await editable(ctx, supplier_id);
    const r = await ctx.tx.execute(sql`
      DELETE FROM procurement.supplier_category WHERE supplier_id = ${supplier_id} AND category_id = ${category_id}`);
    if ((r.rowCount ?? 0) === 0)
      throw notFound('NOT_ASSIGNED', 'The category is not assigned to the supplier');
    await touchSupplier(ctx, s, 'categories');
    ctx.audit({
      resourceType: 'supplier_category',
      resourceId: supplier_id,
      changes: { removed: { from: category_id, to: null } },
    });
    return supplierDetail(ctx.tx, ctx.principal, supplier_id, ctx.now);
  },
});

// -- supplier catalog ----------------------------------------------------------------------------
interface SupplierItemRow {
  id: string;
  supplier_id: string;
  item_id: string | null;
  category_id: string | null;
  supplier_item_code: string;
  description: string | null;
  uom: string;
  min_order_quantity: string | null;
  order_multiple: string | null;
  lead_time_days: number | null;
  unit_price: string | null;
  currency_code: string | null;
  price_valid_from: unknown;
  price_valid_to: unknown;
  is_preferred: boolean;
  status: 'active' | 'inactive';
  notes: string | null;
  version: number;
}

export async function supplierItemViews(
  db: Queryable,
  list: SupplierItemRow[],
): Promise<SupplierItem[]> {
  const items = await codeNames(
    db,
    'item_ref',
    list.map((l) => l.item_id),
  );
  const cats = await codeNames(
    db,
    'purchase_category',
    list.map((l) => l.category_id),
  );
  const sups = await rows<{ id: string; code: string; legal_name: string }>(
    db,
    sql`SELECT id, code, legal_name FROM procurement.supplier WHERE id = ANY(${uuidArray([...new Set(list.map((l) => l.supplier_id))])})`,
  );
  const supMap = new Map(sups.map((s) => [s.id, { id: s.id, code: s.code, name: s.legal_name }]));
  const n = (v: string | null) => (v === null ? null : D(v).toFixed());
  return list.map((l) => ({
    id: l.id,
    supplier_id: l.supplier_id,
    supplier: supMap.get(l.supplier_id) ?? null,
    item: items(l.item_id),
    category: cats(l.category_id),
    supplier_item_code: l.supplier_item_code,
    description: l.description,
    uom: l.uom,
    min_order_quantity: n(l.min_order_quantity),
    order_multiple: n(l.order_multiple),
    lead_time_days: l.lead_time_days,
    unit_price: n(l.unit_price),
    currency_code: l.currency_code,
    price_valid_from: dayOrNull(l.price_valid_from),
    price_valid_to: dayOrNull(l.price_valid_to),
    is_preferred: l.is_preferred,
    status: l.status,
    notes: l.notes,
    version: l.version,
  }));
}

const ITEM_COLUMNS =
  sql.raw(`id, supplier_id, item_id, category_id, supplier_item_code, description, uom,
  min_order_quantity::text, order_multiple::text, lead_time_days, unit_price::text, currency_code,
  price_valid_from::text, price_valid_to::text, is_preferred, status, notes, version`);

export async function listSupplierItems(db: Queryable, q: z.output<typeof SupplierItemQuery>) {
  const list = await rows<SupplierItemRow>(
    db,
    sql`SELECT ${ITEM_COLUMNS} FROM procurement.supplier_item
        WHERE ${where([
          q.item_id ? sql`item_id = ${q.item_id}` : null,
          q.supplier_id ? sql`supplier_id = ${q.supplier_id}` : null,
          q.active ? sql`status = 'active'` : null,
        ])}
        ORDER BY is_preferred DESC, supplier_item_code LIMIT 500`,
  );
  return supplierItemViews(db, list);
}

/** Active catalog entry of a supplier for an item whose price is valid on `day`. */
export async function catalogEntry(
  db: Queryable,
  supplierId: string,
  itemId: string,
  onDay: string,
) {
  return one<SupplierItemRow>(
    db,
    sql`SELECT ${ITEM_COLUMNS} FROM procurement.supplier_item
        WHERE supplier_id = ${supplierId} AND item_id = ${itemId} AND status = 'active'
          AND (price_valid_from IS NULL OR price_valid_from <= ${onDay})
          AND (price_valid_to IS NULL OR price_valid_to >= ${onDay})
        ORDER BY is_preferred DESC, updated_at DESC LIMIT 1`,
  );
}

function checkValidity(from: string | null | undefined, to: string | null | undefined) {
  if (from && to && to < from)
    throw invalid(
      'VALIDITY_INVALID',
      'The price must be valid until after it is valid from',
      'price_valid_to',
    );
}

export const AddSupplierItem = defineCommand({
  type: 'procurement.AddSupplierItem.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierItemBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    const s = await editable(ctx, supplier_id);
    if (!b.item_id && !b.description) {
      throw invalid('SUBJECT_REQUIRED', 'An item or a description is required', 'item_id');
    }
    if (b.item_id) {
      const item = await one(
        ctx.tx,
        sql`SELECT id FROM procurement.item_ref WHERE id = ${b.item_id}`,
      );
      if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', 'item_id');
    }
    await requireCategory(ctx.tx, b.category_id, 'category_id');
    checkValidity(b.price_valid_from, b.price_valid_to);
    if (b.unit_price != null && !b.currency_code && !s.currency_code) {
      throw invalid('CURRENCY_REQUIRED', 'A price needs a currency', 'currency_code');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_item (id, tenant_id, supplier_id, item_id, category_id, supplier_item_code,
          description, uom, min_order_quantity, order_multiple, lead_time_days, unit_price, currency_code,
          price_valid_from, price_valid_to, is_preferred, status, notes, version, created_at, updated_at, created_by,
          updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${b.item_id ?? null}, ${b.category_id ?? null},
          ${b.supplier_item_code}, ${b.description ?? null}, ${b.uom}, ${b.min_order_quantity ?? null},
          ${b.order_multiple ?? null}, ${b.lead_time_days ?? null}, ${b.unit_price ?? null},
          ${b.unit_price != null ? (b.currency_code ?? s.currency_code) : (b.currency_code ?? null)},
          ${b.price_valid_from ?? null}, ${b.price_valid_to ?? null}, ${b.is_preferred}, 'active', ${b.notes ?? null},
          1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'supplier_item', resourceId: id, changes: changed(b) });
    const r = await one<SupplierItemRow>(
      ctx.tx,
      sql`SELECT ${ITEM_COLUMNS} FROM procurement.supplier_item WHERE id = ${id}`,
    );
    return (await supplierItemViews(ctx.tx, [r!]))[0]!;
  },
});

export const UpdateSupplierItem = defineCommand({
  type: 'procurement.UpdateSupplierItem.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateSupplierItemBody }),
  async handle({ id, changes }, ctx) {
    const r = await one<SupplierItemRow>(
      ctx.tx,
      sql`SELECT ${ITEM_COLUMNS} FROM procurement.supplier_item WHERE id = ${id}`,
    );
    if (!r) throw notFound('SUPPLIER_ITEM_NOT_FOUND', 'Supplier item not found');
    checkVersion(ctx, r.version, `Supplier item ${r.supplier_item_code}`);
    await editable(ctx, r.supplier_id);
    await requireCategory(ctx.tx, changes.category_id, 'category_id');
    checkValidity(
      changes.price_valid_from === undefined
        ? dayOrNull(r.price_valid_from)
        : changes.price_valid_from,
      changes.price_valid_to === undefined ? dayOrNull(r.price_valid_to) : changes.price_valid_to,
    );
    const set = patchSet(changes, [
      'category_id',
      'description',
      'uom',
      'min_order_quantity',
      'order_multiple',
      'lead_time_days',
      'unit_price',
      'currency_code',
      'price_valid_from',
      'price_valid_to',
      'is_preferred',
      'notes',
      'status',
    ]);
    if (set.length) {
      await withConflicts(() =>
        guardedUpdate(
          ctx.tx,
          'supplier_item',
          id,
          r.version,
          sql.join([...set, touch(ctx)], sql`, `),
        ),
      );
    }
    ctx.audit({ resourceType: 'supplier_item', resourceId: id, changes: changed(changes) });
    const after = await one<SupplierItemRow>(
      ctx.tx,
      sql`SELECT ${ITEM_COLUMNS} FROM procurement.supplier_item WHERE id = ${id}`,
    );
    return (await supplierItemViews(ctx.tx, [after!]))[0]!;
  },
});

// -- certifications, qualifications, communications -----------------------------------------------
export const AddSupplierCertification = defineCommand({
  type: 'procurement.AddSupplierCertification.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierCertificationBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    const s = await editable(ctx, supplier_id);
    if (b.issued_on && b.expires_on && b.expires_on < b.issued_on) {
      throw invalid(
        'DATES_INVALID',
        'The certificate must expire after it was issued',
        'expires_on',
      );
    }
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO procurement.supplier_certification (id, tenant_id, supplier_id, cert_type, name, certificate_number,
        issuer, issued_on, expires_on, document_id, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${b.cert_type}, ${b.name}, ${b.certificate_number ?? null},
        ${b.issuer ?? null}, ${b.issued_on ?? null}, ${b.expires_on ?? null}, ${b.document_id ?? null}, 'valid', 1,
        ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    await touchSupplier(ctx, s, 'certifications');
    ctx.audit({ resourceType: 'supplier_certification', resourceId: id, changes: changed(b) });
    const c = await one(
      ctx.tx,
      sql`SELECT * FROM procurement.supplier_certification WHERE id = ${id}`,
    );
    return certView(c!, localDay(ctx.now, 'UTC'));
  },
});

export const UpdateSupplierCertification = defineCommand({
  type: 'procurement.UpdateSupplierCertification.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateSupplierCertificationBody }),
  async handle({ id, changes }, ctx) {
    const c = await one<{
      supplier_id: string;
      version: number;
      issued_on: unknown;
      expires_on: unknown;
    }>(
      ctx.tx,
      sql`SELECT supplier_id, version, issued_on::text, expires_on::text FROM procurement.supplier_certification WHERE id = ${id}`,
    );
    if (!c) throw notFound('CERTIFICATION_NOT_FOUND', 'Certification not found');
    checkVersion(ctx, c.version, 'The certification');
    const s = await editable(ctx, c.supplier_id);
    const issued = changes.issued_on === undefined ? dayOrNull(c.issued_on) : changes.issued_on;
    const expires = changes.expires_on === undefined ? dayOrNull(c.expires_on) : changes.expires_on;
    if (issued && expires && expires < issued) {
      throw invalid(
        'DATES_INVALID',
        'The certificate must expire after it was issued',
        'expires_on',
      );
    }
    const set = patchSet(changes, [
      'name',
      'certificate_number',
      'issuer',
      'issued_on',
      'expires_on',
      'document_id',
      'status',
    ]);
    if (set.length) {
      await guardedUpdate(
        ctx.tx,
        'supplier_certification',
        id,
        c.version,
        sql.join([...set, touch(ctx)], sql`, `),
      );
      await touchSupplier(ctx, s, 'certifications');
    }
    ctx.audit({
      resourceType: 'supplier_certification',
      resourceId: id,
      changes: changed(changes),
    });
    const after = await one(
      ctx.tx,
      sql`SELECT * FROM procurement.supplier_certification WHERE id = ${id}`,
    );
    return certView(after!, localDay(ctx.now, 'UTC'));
  },
});

export const RecordSupplierQualification = defineCommand({
  type: 'procurement.RecordSupplierQualification.v1',
  permission: P.SUPPLIER_MANAGE,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierQualificationBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    const s = await editable(ctx, supplier_id);
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO procurement.supplier_qualification (id, tenant_id, supplier_id, qualification_type, score, result,
        criteria, valid_until, notes, evaluated_by, evaluated_at)
      VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${b.qualification_type}, ${b.score ?? null}, ${b.result},
        ${JSON.stringify(b.criteria)}::jsonb, ${b.valid_until ?? null}, ${b.notes ?? null}, ${ctx.principal.id}, ${ctx.now})`);
    await touchSupplier(ctx, s, 'qualifications');
    ctx.audit({ resourceType: 'supplier_qualification', resourceId: id, changes: changed(b) });
    return qualificationView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_qualification WHERE id = ${id}`))!,
    );
  },
});

const communicationView = (c: Record<string, unknown>): SupplierCommunication => ({
  id: c.id as string,
  supplier_id: c.supplier_id as string,
  site_id: (c.site_id as string) ?? null,
  channel: c.channel as string,
  direction: c.direction as string,
  subject: c.subject as string,
  body: (c.body as string) ?? null,
  contact_id: (c.contact_id as string) ?? null,
  related_type: (c.related_type as SupplierCommunication['related_type']) ?? null,
  related_id: (c.related_id as string) ?? null,
  occurred_at: iso(c.occurred_at),
  recorded_by: c.recorded_by as string,
});

export async function listCommunications(db: Queryable, q: z.output<typeof CommunicationQuery>) {
  const r = await rows(
    db,
    sql`SELECT * FROM procurement.supplier_communication
        WHERE ${where([
          q.supplier_id ? sql`supplier_id = ${q.supplier_id}` : null,
          q.related_id ? sql`related_id = ${q.related_id}` : null,
        ])}
        ORDER BY occurred_at DESC LIMIT ${q.limit}`,
  );
  return r.map(communicationView);
}

const RELATED_TABLE: Record<string, string> = {
  rfq: 'rfq',
  quotation: 'quotation',
  purchase_order: 'purchase_order',
  delivery: 'supplier_delivery',
  goods_receipt: 'goods_receipt',
  discrepancy: 'discrepancy',
};

export const LogSupplierCommunication = defineCommand({
  type: 'procurement.LogSupplierCommunication.v1',
  permission: null,
  schema: z.object({ supplier_id: z.uuid() }).extend(SupplierCommunicationBody.shape),
  successStatus: 201,
  async handle({ supplier_id, ...b }, ctx) {
    await supplierOr404(ctx.tx, supplier_id, false);
    let siteId: string | null = null;
    if (b.related_type && b.related_id) {
      const rel = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM ${sql.raw(`procurement.${RELATED_TABLE[b.related_type]}`)} WHERE id = ${b.related_id}`,
      );
      if (!rel)
        throw invalid('RELATED_NOT_FOUND', 'The related document was not found', 'related_id');
      siteId = rel.site_id;
    } else if (b.related_type || b.related_id) {
      throw invalid('RELATED_INCOMPLETE', 'Give both the related type and id', 'related_id');
    }
    const allowed =
      ctx.principal.hasAnyPermission(P.SUPPLIER_MANAGE) ||
      (siteId !== null &&
        (ctx.principal.can(P.RFQ_MANAGE, siteId) ||
          ctx.principal.can(P.PO_CREATE, siteId) ||
          ctx.principal.can(P.DELIVERY_RECORD, siteId)));
    if (!allowed) authorizeAny(ctx.principal, P.SUPPLIER_MANAGE);
    if (b.contact_id) {
      const c = await one(
        ctx.tx,
        sql`SELECT 1 FROM procurement.supplier_contact WHERE id = ${b.contact_id} AND supplier_id = ${supplier_id}`,
      );
      if (!c)
        throw invalid(
          'CONTACT_NOT_FOUND',
          'The contact does not belong to the supplier',
          'contact_id',
        );
    }
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO procurement.supplier_communication (id, tenant_id, supplier_id, site_id, channel, direction, subject,
        body, contact_id, related_type, related_id, occurred_at, recorded_by, created_at)
      VALUES (${id}, ${ctx.tenantId}, ${supplier_id}, ${siteId}, ${b.channel}, ${b.direction}, ${b.subject},
        ${b.body ?? null}, ${b.contact_id ?? null}, ${b.related_type ?? null}, ${b.related_id ?? null},
        ${b.occurred_at ?? ctx.now}, ${ctx.principal.id}, ${ctx.now})`);
    ctx.audit({
      resourceType: 'supplier_communication',
      resourceId: id,
      changes: changed({ subject: b.subject }),
    });
    return communicationView(
      (await one(ctx.tx, sql`SELECT * FROM procurement.supplier_communication WHERE id = ${id}`))!,
    );
  },
});

/** Expire certifications past their date (job). */
export async function expireCertifications(env: Env, today: string) {
  const r = await env.tx.execute(sql`
    UPDATE procurement.supplier_certification SET status = 'expired', version = version + 1, updated_at = ${env.now}
    WHERE status = 'valid' AND expires_on IS NOT NULL AND expires_on < ${today}`);
  return r.rowCount ?? 0;
}
