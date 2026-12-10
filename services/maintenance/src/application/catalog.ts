/**
 * Configuration (plan §5.4): the maintenance policy, work order types (category, approval and
 * inspection flags — the configurable part of the lifecycle), the failure code hierarchy
 * (category / problem / cause / remedy), labour rates and maintenance teams.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateFailureCodeBody,
  CreateLaborRateBody,
  CreateTeamBody,
  CreateWorkOrderTypeBody,
  type FailureCodeQuery,
  TeamMemberBody,
  UpdateFailureCodeBody,
  UpdateLaborRateBody,
  UpdateMaintenancePolicyBody,
  UpdateTeamBody,
  UpdateWorkOrderTypeBody,
  type FailureCode,
  type LaborRate,
  type MaintenanceTeam,
  type WorkOrderType,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { fmt } from '../domain/reliability';
import { day, dayOrNull, one, rows, where } from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  employeeRefs,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  policyView,
  requireActiveSite,
  requireEmployee,
  withConflicts,
} from './common';

const STATUS = z.enum(['activate', 'deactivate']);
const statusOf = (a: z.infer<typeof STATUS>) => (a === 'activate' ? 'active' : 'inactive');

/** SET clause for the given changed fields (undefined = unchanged). */
function setFields(changes: Record<string, unknown>, fields: readonly string[]): SQL[] {
  return fields
    .filter((f) => changes[f] !== undefined)
    .map((f) => sql`${sql.raw(f)} = ${(changes[f] as never) ?? null}`);
}

// -- policy --------------------------------------------------------------------------------------
export async function getPolicy(db: Queryable) {
  return policyView(await loadPolicy(db));
}

export const PutPolicy = defineCommand({
  type: 'maintenance.PutPolicy.v1',
  permission: P.CONFIG_MANAGE,
  schema: UpdateMaintenancePolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The maintenance policy');
    if (b.default_breakdown_type_id) {
      const t = await typeRow(ctx.tx, b.default_breakdown_type_id);
      if (!t || t.status !== 'active') {
        throw invalid('TYPE_NOT_FOUND', 'Work order type not found', 'default_breakdown_type_id');
      }
    }
    const next = {
      ...current,
      ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)),
    };
    const version = current.version + 1;
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.maintenance_policy (tenant_id, currency_code, auto_downtime_on_breakdown,
        auto_work_order_on_breakdown, auto_await_parts, repeat_failure_window_days, response_target_minutes,
        pm_horizon_days, default_breakdown_type_id, approval_engine, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${next.currency_code}, ${next.auto_downtime_on_breakdown},
        ${next.auto_work_order_on_breakdown}, ${next.auto_await_parts}, ${next.repeat_failure_window_days},
        ${JSON.stringify(next.response_target_minutes)}::jsonb, ${next.pm_horizon_days},
        ${next.default_breakdown_type_id ?? null}, ${next.approval_engine}, ${version}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET currency_code = EXCLUDED.currency_code,
        auto_downtime_on_breakdown = EXCLUDED.auto_downtime_on_breakdown,
        auto_work_order_on_breakdown = EXCLUDED.auto_work_order_on_breakdown,
        auto_await_parts = EXCLUDED.auto_await_parts,
        repeat_failure_window_days = EXCLUDED.repeat_failure_window_days,
        response_target_minutes = EXCLUDED.response_target_minutes,
        pm_horizon_days = EXCLUDED.pm_horizon_days,
        default_breakdown_type_id = EXCLUDED.default_breakdown_type_id,
        approval_engine = EXCLUDED.approval_engine,
        version = EXCLUDED.version, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({
      resourceType: 'maintenance_policy',
      resourceId: ctx.tenantId,
      changes: changed(b),
    });
    return getPolicy(ctx.tx);
  },
});

// -- work order types ----------------------------------------------------------------------------
interface TypeRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  category: WorkOrderType['category'];
  requires_approval: boolean;
  requires_inspection: boolean;
  default_priority: number;
  status: 'active' | 'inactive';
  version: number;
}

export const typeRow = (db: Queryable, id: string) =>
  one<TypeRow>(db, sql`SELECT * FROM maintenance.work_order_type WHERE id = ${id}`);

export async function requireType(db: Queryable, id: string, field = 'work_order_type_id') {
  const t = await typeRow(db, id);
  if (!t) throw invalid('TYPE_NOT_FOUND', 'Work order type not found', field);
  if (t.status !== 'active')
    throw invalid('TYPE_INACTIVE', `Work order type ${t.code} is inactive`, field);
  return t;
}

/** The active type to use for generated work orders of a category. */
export async function typeForCategory(db: Queryable, category: string, preferred?: string | null) {
  if (preferred) {
    const t = await typeRow(db, preferred);
    if (t && t.status === 'active') return t;
  }
  return one<TypeRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_type WHERE category = ${category} AND status = 'active'
        ORDER BY code LIMIT 1`,
  );
}

const typeView = (t: TypeRow): WorkOrderType => ({
  id: t.id,
  code: t.code,
  name: t.name,
  category: t.category,
  requires_approval: t.requires_approval,
  requires_inspection: t.requires_inspection,
  default_priority: t.default_priority,
  status: t.status,
  version: t.version,
});

export async function listWorkOrderTypes(db: Queryable, status?: string) {
  const r = await rows<TypeRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_type WHERE ${where([status ? sql`status = ${status}` : null])}
        ORDER BY code`,
  );
  return r.map(typeView);
}

async function insertType(
  db: Queryable,
  tenantId: string,
  userId: string,
  now: Date,
  b: z.output<typeof CreateWorkOrderTypeBody>,
) {
  const id = uuid7();
  await withConflicts(() =>
    db.execute(sql`
      INSERT INTO maintenance.work_order_type (id, tenant_id, code, name, category, requires_approval,
        requires_inspection, default_priority, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.category}, ${b.requires_approval},
        ${b.requires_inspection}, ${b.default_priority}, 'active', 1, ${now}, ${now}, ${userId}, ${userId})`),
  );
  return id;
}

export const CreateWorkOrderType = defineCommand({
  type: 'maintenance.CreateWorkOrderType.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateWorkOrderTypeBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = await insertType(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, b);
    ctx.audit({ resourceType: 'work_order_type', resourceId: id });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

export const UpdateWorkOrderType = defineCommand({
  type: 'maintenance.UpdateWorkOrderType.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateWorkOrderTypeBody }),
  async handle({ id, changes }, ctx) {
    const t = await typeRow(ctx.tx, id);
    if (!t) throw notFound('TYPE_NOT_FOUND', 'Work order type not found');
    checkVersion(ctx, t.version, `Work order type ${t.code}`);
    const sets = setFields(changes, [
      'name',
      'requires_approval',
      'requires_inspection',
      'default_priority',
    ]);
    sets.push(
      sql`version = ${t.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'work_order_type', id, t.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'work_order_type', resourceId: id, changes: changed(changes) });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

export const ChangeWorkOrderTypeStatus = defineCommand({
  type: 'maintenance.ChangeWorkOrderTypeStatus.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), action: STATUS }),
  async handle({ id, action }, ctx) {
    const t = await typeRow(ctx.tx, id);
    if (!t) throw notFound('TYPE_NOT_FOUND', 'Work order type not found');
    checkVersion(ctx, t.version, `Work order type ${t.code}`);
    await guardedUpdate(
      ctx.tx,
      'work_order_type',
      id,
      t.version,
      sql`status = ${statusOf(action)}, version = ${t.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'work_order_type',
      resourceId: id,
      changes: changed({ status: statusOf(action) }),
    });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

/** Standard types (one per category); existing codes are kept. */
export const DEFAULT_TYPES: z.input<typeof CreateWorkOrderTypeBody>[] = [
  { code: 'PM', name: 'Preventive maintenance', category: 'preventive', default_priority: 3 },
  {
    code: 'CM',
    name: 'Corrective maintenance',
    category: 'corrective',
    requires_approval: true,
    default_priority: 3,
  },
  {
    code: 'BD',
    name: 'Breakdown repair',
    category: 'breakdown',
    requires_inspection: true,
    default_priority: 1,
  },
  { code: 'INSP', name: 'Inspection', category: 'inspection', default_priority: 3 },
  {
    code: 'CAL',
    name: 'Calibration',
    category: 'calibration',
    requires_inspection: true,
    default_priority: 3,
  },
  {
    code: 'IMP',
    name: 'Improvement',
    category: 'improvement',
    requires_approval: true,
    default_priority: 4,
  },
];

export const SeedWorkOrderTypes = defineCommand({
  type: 'maintenance.SeedWorkOrderTypes.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    const existing = new Set((await listWorkOrderTypes(ctx.tx)).map((t) => t.code));
    let created = 0;
    for (const t of DEFAULT_TYPES) {
      if (existing.has(t.code)) continue;
      await insertType(
        ctx.tx,
        ctx.tenantId,
        ctx.principal.id,
        ctx.now,
        CreateWorkOrderTypeBody.parse(t),
      );
      created += 1;
    }
    ctx.audit({
      resourceType: 'work_order_type',
      resourceId: ctx.tenantId,
      changes: changed({ seeded: created }),
    });
    return { created, items: await listWorkOrderTypes(ctx.tx) };
  },
});

// -- failure codes -------------------------------------------------------------------------------
interface FailureCodeRow {
  id: string;
  code_type: FailureCode['code_type'];
  code: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  parent_code: string | null;
  status: 'active' | 'inactive';
  version: number;
}

const CODE_SELECT = sql`
  SELECT c.id, c.code_type, c.code, c.name, c.description, c.parent_id, p.code AS parent_code, c.status, c.version
  FROM maintenance.failure_code c LEFT JOIN maintenance.failure_code p ON p.id = c.parent_id`;

const codeRow = (db: Queryable, id: string) =>
  one<FailureCodeRow>(db, sql`${CODE_SELECT} WHERE c.id = ${id}`);
const codeView = (c: FailureCodeRow): FailureCode => ({ ...c });

export async function listFailureCodes(db: Queryable, q: z.output<typeof FailureCodeQuery>) {
  const r = await rows<FailureCodeRow>(
    db,
    sql`${CODE_SELECT} WHERE ${where([
      q.code_type ? sql`c.code_type = ${q.code_type}` : null,
      q.status ? sql`c.status = ${q.status}` : null,
    ])} ORDER BY c.code_type, c.code`,
  );
  return r.map(codeView);
}

/** Problems and causes may hang under a category; remedies under a cause or problem. */
const PARENT_TYPES: Record<string, string[]> = {
  category: ['category'],
  problem: ['category'],
  cause: ['category', 'problem'],
  remedy: ['problem', 'cause'],
};

async function checkParent(
  db: Queryable,
  codeType: string,
  parentId: string | null | undefined,
  selfId?: string,
) {
  if (!parentId) return;
  if (parentId === selfId)
    throw invalid('FAILURE_CODE_INVALID', 'A code cannot be its own parent', 'parent_id');
  const p = await codeRow(db, parentId);
  if (!p || !PARENT_TYPES[codeType]!.includes(p.code_type)) {
    throw invalid(
      'FAILURE_CODE_INVALID',
      `The parent of a ${codeType} code must be a ${PARENT_TYPES[codeType]!.join(' or ')} code`,
      'parent_id',
    );
  }
}

async function insertCode(
  db: Queryable,
  tenantId: string,
  userId: string,
  now: Date,
  b: z.output<typeof CreateFailureCodeBody>,
) {
  await checkParent(db, b.code_type, b.parent_id);
  const id = uuid7();
  await withConflicts(() =>
    db.execute(sql`
      INSERT INTO maintenance.failure_code (id, tenant_id, code_type, code, name, description, parent_id, status,
        version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${tenantId}, ${b.code_type}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null},
        ${b.parent_id ?? null}, 'active', 1, ${now}, ${now}, ${userId}, ${userId})`),
  );
  return id;
}

export const CreateFailureCode = defineCommand({
  type: 'maintenance.CreateFailureCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateFailureCodeBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = await insertCode(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, b);
    ctx.audit({ resourceType: 'failure_code', resourceId: id });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

export const UpdateFailureCode = defineCommand({
  type: 'maintenance.UpdateFailureCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateFailureCodeBody }),
  async handle({ id, changes }, ctx) {
    const c = await codeRow(ctx.tx, id);
    if (!c) throw notFound('FAILURE_CODE_NOT_FOUND', 'Failure code not found');
    checkVersion(ctx, c.version, `Failure code ${c.code}`);
    if (changes.parent_id !== undefined)
      await checkParent(ctx.tx, c.code_type, changes.parent_id, id);
    const sets = setFields(changes, ['name', 'description', 'parent_id']);
    sets.push(
      sql`version = ${c.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'failure_code', id, c.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'failure_code', resourceId: id, changes: changed(changes) });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

export const ChangeFailureCodeStatus = defineCommand({
  type: 'maintenance.ChangeFailureCodeStatus.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), action: STATUS }),
  async handle({ id, action }, ctx) {
    const c = await codeRow(ctx.tx, id);
    if (!c) throw notFound('FAILURE_CODE_NOT_FOUND', 'Failure code not found');
    checkVersion(ctx, c.version, `Failure code ${c.code}`);
    await guardedUpdate(
      ctx.tx,
      'failure_code',
      id,
      c.version,
      sql`status = ${statusOf(action)}, version = ${c.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'failure_code',
      resourceId: id,
      changes: changed({ status: statusOf(action) }),
    });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

/** A starter set of failure codes (ISO 14224-style categories); existing codes are kept. */
const DEFAULT_CODES: [
  type: FailureCode['code_type'],
  code: string,
  name: string,
  parent?: string,
][] = [
  ['category', 'MECH', 'Mechanical'],
  ['category', 'ELEC', 'Electrical'],
  ['category', 'HYD', 'Hydraulic / pneumatic'],
  ['category', 'CTRL', 'Control system / software'],
  ['category', 'LUBE', 'Lubrication'],
  ['problem', 'NOSTART', 'Fails to start', 'ELEC'],
  ['problem', 'VIBR', 'Abnormal vibration', 'MECH'],
  ['problem', 'OVERHEAT', 'Overheating', 'MECH'],
  ['problem', 'LEAK', 'Leakage', 'HYD'],
  ['problem', 'NOISE', 'Abnormal noise', 'MECH'],
  ['problem', 'FAULTCODE', 'Controller fault / alarm', 'CTRL'],
  ['cause', 'WEAR', 'Wear'],
  ['cause', 'FATIGUE', 'Fatigue / breakage'],
  ['cause', 'MISALIGN', 'Misalignment'],
  ['cause', 'CONTAM', 'Contamination'],
  ['cause', 'LUBEFAIL', 'Insufficient lubrication'],
  ['cause', 'OPERR', 'Operating error'],
  ['cause', 'ELECFAULT', 'Electrical fault'],
  ['remedy', 'REPLACE', 'Replace part'],
  ['remedy', 'REPAIR', 'Repair'],
  ['remedy', 'ADJUST', 'Adjust / align'],
  ['remedy', 'CLEAN', 'Clean'],
  ['remedy', 'LUBRICATE', 'Lubricate'],
  ['remedy', 'RESET', 'Reset / restart'],
];

export const SeedFailureCodes = defineCommand({
  type: 'maintenance.SeedFailureCodes.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    const existing = await listFailureCodes(ctx.tx, {});
    const key = (type: string, code: string) => `${type}|${code}`;
    const ids = new Map(existing.map((c) => [key(c.code_type, c.code), c.id]));
    let created = 0;
    for (const [type, code, name, parent] of DEFAULT_CODES) {
      if (ids.has(key(type, code))) continue;
      const id = await insertCode(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, {
        code_type: type,
        code,
        name,
        parent_id: parent ? (ids.get(key('category', parent)) ?? null) : null,
      });
      ids.set(key(type, code), id);
      created += 1;
    }
    ctx.audit({
      resourceType: 'failure_code',
      resourceId: ctx.tenantId,
      changes: changed({ seeded: created }),
    });
    return { created, items: await listFailureCodes(ctx.tx, {}) };
  },
});

// -- labour rates --------------------------------------------------------------------------------
interface RateRow {
  id: string;
  site_id: string | null;
  employee_id: string | null;
  name: string;
  hourly_rate: string;
  currency_code: string;
  valid_from: unknown;
  valid_to: unknown;
  status: 'active' | 'inactive';
  version: number;
}

const rateRow = (db: Queryable, id: string) =>
  one<RateRow>(db, sql`SELECT * FROM maintenance.labor_rate WHERE id = ${id}`);

async function rateViews(db: Queryable, list: RateRow[]): Promise<LaborRate[]> {
  const emp = await employeeRefs(
    db,
    list.map((r) => r.employee_id),
  );
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    employee: r.employee_id ? emp(r.employee_id) : null,
    name: r.name,
    hourly_rate: fmt(r.hourly_rate),
    currency_code: r.currency_code,
    valid_from: day(r.valid_from),
    valid_to: dayOrNull(r.valid_to),
    status: r.status,
    version: r.version,
  }));
}

export async function listLaborRates(db: Queryable, q: { site_id?: string; employee_id?: string }) {
  const r = await rows<RateRow>(
    db,
    sql`SELECT * FROM maintenance.labor_rate WHERE ${where([
      q.site_id ? sql`(site_id = ${q.site_id} OR site_id IS NULL)` : null,
      q.employee_id ? sql`(employee_id = ${q.employee_id} OR employee_id IS NULL)` : null,
    ])} ORDER BY employee_id NULLS LAST, site_id NULLS LAST, valid_from DESC`,
  );
  return rateViews(db, r);
}

export const CreateLaborRate = defineCommand({
  type: 'maintenance.CreateLaborRate.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateLaborRateBody,
  successStatus: 201,
  async handle(b, ctx) {
    if (b.site_id) await requireActiveSite(ctx.tx, b.site_id);
    if (b.employee_id) await requireEmployee(ctx.tx, b.employee_id, b.site_id ?? null);
    if (b.valid_to && b.valid_to < b.valid_from) {
      throw invalid('INVALID_DATES', 'The end date is before the start date', 'valid_to');
    }
    const policy = await loadPolicy(ctx.tx);
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.labor_rate (id, tenant_id, site_id, employee_id, name, hourly_rate, currency_code,
        valid_from, valid_to, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id ?? null}, ${b.employee_id ?? null}, ${b.name}, ${b.hourly_rate},
        ${policy.currency_code}, ${b.valid_from}, ${b.valid_to ?? null}, 'active', 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({ resourceType: 'labor_rate', resourceId: id });
    return (await rateViews(ctx.tx, [(await rateRow(ctx.tx, id))!]))[0]!;
  },
});

export const UpdateLaborRate = defineCommand({
  type: 'maintenance.UpdateLaborRate.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateLaborRateBody }),
  async handle({ id, changes }, ctx) {
    const r = await rateRow(ctx.tx, id);
    if (!r) throw notFound('RATE_NOT_FOUND', 'Labour rate not found');
    checkVersion(ctx, r.version, `Labour rate ${r.name}`);
    if (changes.valid_to && changes.valid_to < day(r.valid_from)) {
      throw invalid('INVALID_DATES', 'The end date is before the start date', 'valid_to');
    }
    // Entries already booked keep their rate snapshot; only future bookings use the change.
    const sets = setFields(changes, ['name', 'hourly_rate', 'valid_to', 'status']);
    sets.push(
      sql`version = ${r.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'labor_rate', id, r.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'labor_rate', resourceId: id, changes: changed(changes) });
    return (await rateViews(ctx.tx, [(await rateRow(ctx.tx, id))!]))[0]!;
  },
});

// -- teams ---------------------------------------------------------------------------------------
interface TeamRow {
  id: string;
  tenant_id: string;
  site_id: string;
  code: string;
  name: string;
  supervisor_employee_id: string | null;
  status: 'active' | 'inactive';
  version: number;
}

const teamRow = (db: Queryable, id: string) =>
  one<TeamRow>(db, sql`SELECT * FROM maintenance.maintenance_team WHERE id = ${id}`);

async function teamViews(db: Queryable, list: TeamRow[]): Promise<MaintenanceTeam[]> {
  const members = list.length
    ? await rows<{ team_id: string; employee_id: string }>(
        db,
        sql`SELECT team_id, employee_id FROM maintenance.maintenance_team_member
            WHERE team_id IN (${sql.join(
              list.map((t) => sql`${t.id}`),
              sql`, `,
            )}) ORDER BY created_at`,
      )
    : [];
  const emp = await employeeRefs(db, [
    ...members.map((m) => m.employee_id),
    ...list.map((t) => t.supervisor_employee_id),
  ]);
  return list.map((t) => ({
    id: t.id,
    site_id: t.site_id,
    code: t.code,
    name: t.name,
    supervisor: t.supervisor_employee_id ? emp(t.supervisor_employee_id) : null,
    members: members.filter((m) => m.team_id === t.id).map((m) => emp(m.employee_id)),
    status: t.status,
    version: t.version,
  }));
}

export async function listTeams(db: Queryable, q: { site_id?: string }) {
  const r = await rows<TeamRow>(
    db,
    sql`SELECT * FROM maintenance.maintenance_team WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null])}
        ORDER BY code`,
  );
  return teamViews(db, r);
}

export async function requireTeam(db: Queryable, id: string, siteId: string, field = 'team_id') {
  const t = await teamRow(db, id);
  if (!t) throw invalid('TEAM_NOT_FOUND', 'Team not found', field);
  if (t.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The team belongs to another plant', field);
  if (t.status !== 'active') throw invalid('TEAM_INACTIVE', `Team ${t.code} is inactive`, field);
  return t;
}

export const CreateTeam = defineCommand({
  type: 'maintenance.CreateTeam.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateTeamBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.supervisor_employee_id) {
      await requireEmployee(ctx.tx, b.supervisor_employee_id, b.site_id, 'supervisor_employee_id');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO maintenance.maintenance_team (id, tenant_id, site_id, code, name, supervisor_employee_id, status,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.code.toUpperCase()}, ${b.name},
          ${b.supervisor_employee_id ?? null}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'maintenance_team', resourceId: id });
    return (await teamViews(ctx.tx, [(await teamRow(ctx.tx, id))!]))[0]!;
  },
});

export const UpdateTeam = defineCommand({
  type: 'maintenance.UpdateTeam.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateTeamBody }),
  async handle({ id, changes }, ctx) {
    const t = await teamRow(ctx.tx, id);
    if (!t) throw notFound('TEAM_NOT_FOUND', 'Team not found');
    authorize(ctx.principal, P.CONFIG_MANAGE, t.site_id);
    checkVersion(ctx, t.version, `Team ${t.code}`);
    if (changes.supervisor_employee_id) {
      await requireEmployee(
        ctx.tx,
        changes.supervisor_employee_id,
        t.site_id,
        'supervisor_employee_id',
      );
    }
    const sets = setFields(changes, ['name', 'supervisor_employee_id', 'status']);
    sets.push(
      sql`version = ${t.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'maintenance_team', id, t.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'maintenance_team', resourceId: id, changes: changed(changes) });
    return (await teamViews(ctx.tx, [(await teamRow(ctx.tx, id))!]))[0]!;
  },
});

export const AddTeamMember = defineCommand({
  type: 'maintenance.AddTeamMember.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), member: TeamMemberBody }),
  async handle({ id, member }, ctx) {
    const t = await teamRow(ctx.tx, id);
    if (!t) throw notFound('TEAM_NOT_FOUND', 'Team not found');
    await requireEmployee(ctx.tx, member.employee_id, t.site_id);
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO maintenance.maintenance_team_member (id, tenant_id, site_id, team_id, employee_id, created_at, created_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${t.site_id}, ${id}, ${member.employee_id}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'maintenance_team',
      resourceId: id,
      changes: changed({ added: member.employee_id }),
    });
    return (await teamViews(ctx.tx, [t]))[0]!;
  },
});

export const RemoveTeamMember = defineCommand({
  type: 'maintenance.RemoveTeamMember.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), employee_id: z.uuid() }),
  async handle({ id, employee_id }, ctx) {
    const t = await teamRow(ctx.tx, id);
    if (!t) throw notFound('TEAM_NOT_FOUND', 'Team not found');
    const result = await ctx.tx.execute(
      sql`DELETE FROM maintenance.maintenance_team_member WHERE team_id = ${id} AND employee_id = ${employee_id}`,
    );
    if ((result.rowCount ?? 0) === 0)
      throw notFound('NOT_A_MEMBER', 'The employee is not a member of the team');
    ctx.audit({
      resourceType: 'maintenance_team',
      resourceId: id,
      changes: changed({ removed: employee_id }),
    });
    return (await teamViews(ctx.tx, [t]))[0]!;
  },
});

export const CATALOG_COMMANDS = [
  PutPolicy,
  CreateWorkOrderType,
  UpdateWorkOrderType,
  ChangeWorkOrderTypeStatus,
  SeedWorkOrderTypes,
  CreateFailureCode,
  UpdateFailureCode,
  ChangeFailureCodeStatus,
  SeedFailureCodes,
  CreateLaborRate,
  UpdateLaborRate,
  CreateTeam,
  UpdateTeam,
  AddTeamMember,
  RemoveTeamMember,
];
