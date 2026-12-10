/**
 * Rates and standard costs (plan §2.3 rule 10, workflow E): effective-dated, approved by someone
 * other than the submitter, never edited once active (a newer approved version ends the old one
 * the day before), never overlapping among active rows of one scope (database exclusion).
 * Exchange rates are append-only. The `RateBook` resolves rates in memory for the calculators.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateCpExchangeRateBody,
  CreateLaborCostRateBody,
  CreateMachineRateBody,
  CreateStandardCostBody,
  RATE_ACTIONS,
  RATE_KINDS,
  RateActionBody,
  type CpExchangeRate,
  type LaborCostRate,
  type MachineRate,
  type RateKind,
  type RateStatus,
  type RecordSource,
  type StandardCost,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { D, Decimal, type FxRate } from '../domain/money';
import { CostRecord, guard, RATE_FROM, RATE_TARGET, rateActions } from '../domain/rules';
import { addDays } from '../domain/time';
import { day, dayOrNull, iso, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkSod,
  checkVersion,
  conflict,
  csv,
  enqueue,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  refs,
  refuseAgent,
  requireSite,
  textList,
  touch,
  withConflicts,
} from './common';
import { commandEnv, type Env } from './events';

const TABLE: Record<RateKind, string> = {
  'labor-rates': 'labor_cost_rate',
  'machine-rates': 'machine_cost_rate',
  'standard-costs': 'standard_cost',
};
const LABEL: Record<RateKind, string> = {
  'labor-rates': 'labor rate',
  'machine-rates': 'machine rate',
  'standard-costs': 'standard cost',
};

const APPROVAL_COLUMNS = `effective_from, effective_to, status, notes, submitted_by, decided_by, decided_at,
  version, created_by`;

// -- views ---------------------------------------------------------------------------------------------
interface Base {
  id: string;
  site_id: string;
  currency: string;
  effective_from: unknown;
  effective_to: unknown;
  status: RateStatus;
  notes: string | null;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at: unknown;
  version: number;
  created_by: string | null;
}
interface LaborRow extends Base {
  scope: LaborCostRate['scope'];
  scope_id: string | null;
  regular_hourly: string;
  overtime_multiplier: string;
  shift_allowance_hourly: string;
  employer_burden_pct: string;
}
interface MachineRow extends Base {
  scope: MachineRate['scope'];
  scope_id: string | null;
  method: MachineRate['method'];
  operating_hourly: string;
  consumables_hourly: string;
  energy_rate_per_kwh: string | null;
  energy_included: boolean;
  tooling_per_unit: string;
  downtime_hourly: string;
}
interface StandardRow extends Base {
  item_id: string;
  source: RecordSource;
  material_per_unit: string;
  labor_per_unit: string;
  machine_per_unit: string;
  overhead_per_unit: string;
}

const SELECT: Record<RateKind, string> = {
  'labor-rates': `id, site_id, scope, scope_id, currency, regular_hourly::text, overtime_multiplier::text,
    shift_allowance_hourly::text, employer_burden_pct::text, ${APPROVAL_COLUMNS}`,
  'machine-rates': `id, site_id, scope, scope_id, currency, method, operating_hourly::text,
    consumables_hourly::text, energy_rate_per_kwh::text, energy_included, tooling_per_unit::text,
    downtime_hourly::text, ${APPROVAL_COLUMNS}`,
  'standard-costs': `id, site_id, item_id, currency, material_per_unit::text, labor_per_unit::text,
    machine_per_unit::text, overhead_per_unit::text, source, ${APPROVAL_COLUMNS}`,
};

const n = (v: string | null) => (v === null ? null : new Decimal(v).toFixed());
const approval = (r: Base) => ({
  effective_from: day(r.effective_from),
  effective_to: dayOrNull(r.effective_to),
  status: r.status,
  notes: r.notes,
  submitted_by: r.submitted_by,
  decided_by: r.decided_by,
  decided_at: r.decided_at ? iso(r.decided_at) : null,
  allowed_actions: rateActions(r.status),
  version: r.version,
});

async function scopeLabels(
  db: Queryable,
  list: { scope: string; scope_id: string | null }[],
): Promise<(scope: string, id: string | null) => string> {
  const machine = await refs(
    db,
    'machine_ref',
    list.filter((r) => r.scope === 'machine').map((r) => r.scope_id),
  );
  const wc = await refs(
    db,
    'work_center_ref',
    list.filter((r) => r.scope === 'work_center').map((r) => r.scope_id),
  );
  const emp = await refs(
    db,
    'employee_ref',
    list.filter((r) => r.scope === 'employee').map((r) => r.scope_id),
  );
  return (scope, id) => {
    if (!id) return 'Plant default';
    const r =
      scope === 'machine'
        ? machine(id)
        : scope === 'work_center'
          ? wc(id)
          : scope === 'employee'
            ? emp(id)
            : null;
    return r ? `${r.code} ${r.name}` : `${scope.replace('_', ' ')} ${id.slice(0, 8)}`;
  };
}

async function laborViews(db: Queryable, list: LaborRow[], principal: Principal | null) {
  const label = await scopeLabels(db, list);
  return list.map((r): LaborCostRate => {
    const visible = !principal || principal.can(P.COMPENSATION_VIEW, r.site_id);
    return {
      id: r.id,
      site_id: r.site_id,
      scope: r.scope,
      scope_id: r.scope_id,
      scope_label: label(r.scope, r.scope_id),
      currency: r.currency,
      regular_hourly: visible ? n(r.regular_hourly) : null,
      overtime_multiplier: visible ? n(r.overtime_multiplier) : null,
      shift_allowance_hourly: visible ? n(r.shift_allowance_hourly) : null,
      employer_burden_pct: visible ? n(r.employer_burden_pct) : null,
      ...approval(r),
    };
  });
}

async function machineViews(db: Queryable, list: MachineRow[]) {
  const label = await scopeLabels(db, list);
  return list.map((r): MachineRate => ({
    id: r.id,
    site_id: r.site_id,
    scope: r.scope,
    scope_id: r.scope_id,
    scope_label: label(r.scope, r.scope_id),
    currency: r.currency,
    method: r.method,
    operating_hourly: n(r.operating_hourly)!,
    consumables_hourly: n(r.consumables_hourly)!,
    energy_rate_per_kwh: n(r.energy_rate_per_kwh),
    energy_included: r.energy_included,
    tooling_per_unit: n(r.tooling_per_unit)!,
    downtime_hourly: n(r.downtime_hourly)!,
    ...approval(r),
  }));
}

async function standardViews(db: Queryable, list: StandardRow[]) {
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  return list.map((r): StandardCost => ({
    id: r.id,
    site_id: r.site_id,
    item: item(r.item_id)!,
    currency: r.currency,
    material_per_unit: n(r.material_per_unit)!,
    labor_per_unit: n(r.labor_per_unit)!,
    machine_per_unit: n(r.machine_per_unit)!,
    overhead_per_unit: n(r.overhead_per_unit)!,
    total_per_unit: D(r.material_per_unit)
      .plus(r.labor_per_unit)
      .plus(r.machine_per_unit)
      .plus(r.overhead_per_unit)
      .toFixed(),
    ...approval(r),
    source: r.source,
    // finance owns what it posts: changed by a new posting, not here
    ...(r.source === 'finance' ? { allowed_actions: [] } : {}),
  }));
}

type AnyView = LaborCostRate | MachineRate | StandardCost;

async function views(
  db: Queryable,
  kind: RateKind,
  list: Base[],
  principal: Principal | null,
): Promise<AnyView[]> {
  if (kind === 'labor-rates') return laborViews(db, list as LaborRow[], principal);
  if (kind === 'machine-rates') return machineViews(db, list as MachineRow[]);
  return standardViews(db, list as StandardRow[]);
}

export async function listRates(
  db: Queryable,
  kind: RateKind,
  q: { site_id?: string; status?: string; scope?: string; item_id?: string },
  principal: Principal | null,
): Promise<AnyView[]> {
  const statuses = csv(q.status);
  const list = await rows<Base>(
    db,
    sql`SELECT ${sql.raw(SELECT[kind])} FROM ${sql.raw(`cost_performance.${TABLE[kind]}`)}
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          statuses.length ? sql`status = ANY(${textList(statuses)})` : null,
          q.scope && kind !== 'standard-costs' ? sql`scope = ${q.scope}` : null,
          q.item_id && kind === 'standard-costs' ? sql`item_id = ${q.item_id}` : null,
        ])}
        ORDER BY effective_from DESC, id LIMIT 500`,
  );
  return views(db, kind, list, principal);
}

async function loadRow(db: Queryable, kind: RateKind, id: string): Promise<Base> {
  const r = await one<Base>(
    db,
    sql`SELECT ${sql.raw(SELECT[kind])} FROM ${sql.raw(`cost_performance.${TABLE[kind]}`)} WHERE id = ${id}`,
  );
  if (!r) throw notFound('RATE_NOT_FOUND', `The ${LABEL[kind]} was not found`);
  return r;
}

export async function rateView(
  db: Queryable,
  kind: RateKind,
  id: string,
  principal: Principal | null,
) {
  return (await views(db, kind, [await loadRow(db, kind, id)], principal))[0]!;
}

// -- create --------------------------------------------------------------------------------------------
/** Rates effective inside (or before the end of) a closed period would change closed results. */
async function checkClosedPeriod(db: Queryable, siteId: string, from: string) {
  const closed = await one<{ period: string }>(
    db,
    sql`SELECT period FROM cost_performance.cost_period
         WHERE site_id = ${siteId} AND status = 'closed' AND end_date >= ${from}
         ORDER BY end_date DESC LIMIT 1`,
  );
  if (closed) {
    throw conflict(
      'PERIOD_CLOSED',
      `The cost period ${closed.period} is closed: a rate cannot take effect on ${from}`,
      { period: closed.period },
    );
  }
}

async function checkScope(
  ctx: CommandContext,
  siteId: string,
  scope: string,
  scopeId: string | null | undefined,
) {
  if (scope === 'site') {
    if (scopeId)
      throw invalid('SCOPE_ID_NOT_ALLOWED', 'A plant default has no scope id', 'scope_id');
    return;
  }
  if (!scopeId)
    throw invalid(
      'SCOPE_ID_REQUIRED',
      `A ${scope.replace('_', ' ')} rate needs its id`,
      'scope_id',
    );
  const table =
    scope === 'machine'
      ? 'machine_ref'
      : scope === 'work_center'
        ? 'work_center_ref'
        : scope === 'employee'
          ? 'employee_ref'
          : null;
  if (!table) return; // job titles and departments are not projected here (organization ids)
  const r = await one(
    ctx.tx,
    sql`SELECT id FROM ${sql.raw(`cost_performance.${table}`)} WHERE id = ${scopeId}`,
  );
  if (!r)
    throw invalid('SCOPE_NOT_FOUND', `The ${scope.replace('_', ' ')} was not found`, 'scope_id');
}

async function insertRate(
  ctx: CommandContext,
  kind: RateKind,
  siteId: string,
  from: string,
  columns: Record<string, unknown>,
): Promise<string> {
  authorize(ctx.principal, P.RATE_MANAGE, siteId);
  await requireSite(ctx.tx, siteId);
  await checkClosedPeriod(ctx.tx, siteId, from);
  const policy = await loadPolicy(ctx.tx);
  const id = uuid7();
  const all: Record<string, unknown> = {
    id,
    tenant_id: ctx.tenantId,
    site_id: siteId,
    ...Object.fromEntries(Object.entries(columns).filter(([, v]) => v !== undefined)),
    currency: (columns.currency as string | undefined) ?? policy.base_currency,
    status: 'draft',
    version: 1,
    created_at: ctx.now,
    updated_at: ctx.now,
    created_by: ctx.principal.id,
    updated_by: ctx.principal.id,
  };
  const keys = Object.keys(all);
  await withConflicts(() =>
    ctx.tx.execute(
      sql`INSERT INTO ${sql.raw(`cost_performance.${TABLE[kind]}`)} (${sql.raw(keys.join(', '))})
          VALUES (${sql.join(
            keys.map((k) => sql`${all[k] as never}`),
            sql`, `,
          )})`,
    ),
  );
  ctx.audit({ resourceType: TABLE[kind], resourceId: id, changes: changed(columns) });
  return id;
}

export const CreateLaborRate = defineCommand({
  type: 'cost_performance.CreateLaborRate.v1',
  permission: null,
  schema: CreateLaborCostRateBody,
  successStatus: 201,
  async handle(b, ctx) {
    await checkScope(ctx, b.site_id, b.scope, b.scope_id);
    if (b.scope === 'employee') authorize(ctx.principal, P.COMPENSATION_VIEW, b.site_id);
    const id = await insertRate(ctx, 'labor-rates', b.site_id, b.effective_from, {
      scope: b.scope,
      scope_id: b.scope_id ?? null,
      scope_key: `${b.scope}:${b.scope_id ?? b.site_id}`,
      currency: b.currency,
      regular_hourly: b.regular_hourly,
      overtime_multiplier: b.overtime_multiplier,
      shift_allowance_hourly: b.shift_allowance_hourly,
      employer_burden_pct: b.employer_burden_pct,
      effective_from: b.effective_from,
      effective_to: b.effective_to ?? null,
      notes: b.notes ?? null,
    });
    return rateView(ctx.tx, 'labor-rates', id, ctx.principal);
  },
});

export const CreateMachineRate = defineCommand({
  type: 'cost_performance.CreateMachineRate.v1',
  permission: null,
  schema: CreateMachineRateBody,
  successStatus: 201,
  async handle(b, ctx) {
    await checkScope(ctx, b.site_id, b.scope, b.scope_id);
    const id = await insertRate(ctx, 'machine-rates', b.site_id, b.effective_from, {
      scope: b.scope,
      scope_id: b.scope_id ?? null,
      scope_key: `${b.scope}:${b.scope_id ?? b.site_id}`,
      currency: b.currency,
      method: b.method,
      operating_hourly: b.operating_hourly,
      consumables_hourly: b.consumables_hourly,
      energy_rate_per_kwh: b.energy_rate_per_kwh ?? null,
      energy_included: b.energy_included,
      tooling_per_unit: b.tooling_per_unit,
      downtime_hourly: b.downtime_hourly,
      effective_from: b.effective_from,
      effective_to: b.effective_to ?? null,
      notes: b.notes ?? null,
    });
    return rateView(ctx.tx, 'machine-rates', id, ctx.principal);
  },
});

export const CreateStandardCost = defineCommand({
  type: 'cost_performance.CreateStandardCost.v1',
  permission: null,
  schema: CreateStandardCostBody,
  successStatus: 201,
  async handle(b, ctx) {
    const item = await one(
      ctx.tx,
      sql`SELECT id FROM cost_performance.item_ref WHERE id = ${b.item_id}`,
    );
    if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', 'item_id');
    const id = await insertRate(ctx, 'standard-costs', b.site_id, b.effective_from, {
      item_id: b.item_id,
      scope_key: `item:${b.site_id}:${b.item_id}`,
      currency: b.currency,
      material_per_unit: b.material_per_unit,
      labor_per_unit: b.labor_per_unit,
      machine_per_unit: b.machine_per_unit,
      overhead_per_unit: b.overhead_per_unit,
      effective_from: b.effective_from,
      effective_to: b.effective_to ?? null,
      notes: b.notes ?? null,
    });
    return rateView(ctx.tx, 'standard-costs', id, ctx.principal);
  },
});

// -- lifecycle -----------------------------------------------------------------------------------------
export const RateActionCommand = defineCommand({
  type: 'cost_performance.RateAction.v1',
  permission: null,
  schema: RateActionBody.extend({
    kind: z.enum(RATE_KINDS),
    id: z.string().uuid(),
    action: z.enum(RATE_ACTIONS),
  }),
  async handle(b, ctx) {
    const kind = b.kind;
    const r = await loadRow(ctx.tx, kind, b.id);
    if ((r as Partial<StandardRow>).source === 'finance') {
      throw conflict(
        'FINANCE_OWNED',
        'The standard cost was posted by finance; finance changes it',
      );
    }
    const isDecision = b.action === 'approve' || b.action === 'reject';
    authorize(ctx.principal, isDecision ? P.RATE_APPROVE : P.RATE_MANAGE, r.site_id);
    if (kind === 'labor-rates') authorize(ctx.principal, P.COMPENSATION_VIEW, r.site_id);
    checkVersion(ctx, r.version, `The ${LABEL[kind]}`);
    guard(RATE_FROM, b.action, r.status, LABEL[kind]);
    const reason = b.reason?.trim() || null;
    if (b.action === 'reject' && !reason)
      throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
    const env = commandEnv(ctx);
    const to = RATE_TARGET[b.action];
    const from = day(r.effective_from);
    let set: SQL = sql`status = ${to}, ${touch(env)}`;
    if (b.action === 'submit') {
      set = sql`status = ${to}, submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now},
        decided_by = NULL, decided_at = NULL, decision_reason = NULL, ${touch(env)}`;
    } else if (isDecision) {
      refuseAgent(ctx.principal);
      checkSod(await loadPolicy(ctx.tx), r.submitted_by, ctx.principal.id, 'submitted the rate');
      set = sql`status = ${to}, decided_by = ${ctx.principal.id}, decided_at = ${ctx.now},
        decision_reason = ${reason}, ${touch(env)}`;
    } else if (b.action === 'retire') {
      // an active rate retired today stops yesterday; a draft simply disappears from use
      const end =
        r.status === 'active' ? addDays(day(ctx.now.toISOString()), -1) : dayOrNull(r.effective_to);
      set = sql`status = ${to}, effective_to = ${end && end >= from ? end : from}, ${touch(env)}`;
    }
    if (b.action === 'approve') {
      await checkClosedPeriod(ctx.tx, r.site_id, from);
      // the previous active version of the scope ends the day before the new one starts
      await ctx.tx.execute(sql`
        UPDATE ${sql.raw(`cost_performance.${TABLE[kind]}`)} SET effective_to = ${addDays(from, -1)},
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
         WHERE scope_key = (SELECT scope_key FROM ${sql.raw(`cost_performance.${TABLE[kind]}`)} WHERE id = ${r.id})
           AND id <> ${r.id} AND status = 'active' AND effective_from < ${from}
           AND (effective_to IS NULL OR effective_to >= ${from})`);
    }
    await withConflicts(() =>
      ctx.tx.execute(
        sql`UPDATE ${sql.raw(`cost_performance.${TABLE[kind]}`)} SET ${set} WHERE id = ${r.id}`,
      ),
    );
    const record = CostRecord.of(TABLE[kind], 'cost_rate', {
      id: r.id,
      tenant_id: ctx.tenantId,
      version: r.version,
    }).transition(b.action, r.status, to, ctx.now, reason);
    if (b.action === 'approve') {
      record.event(
        'activated',
        ctx.now,
        {
          kind,
          rate_id: r.id,
          site_id: r.site_id,
          effective_from: from,
          effective_to: dayOrNull(r.effective_to),
        },
        r.site_id,
      );
      await queueAffected(env, kind, r, from);
    }
    ctx.track(record);
    ctx.audit({
      resourceType: TABLE[kind],
      resourceId: r.id,
      changes: { status: { from: r.status, to } },
    });
    return rateView(ctx.tx, kind, r.id, ctx.principal);
  },
});

/** Orders of the plant with activity since the rate starts, and recent machine-days, are recalculated. */
export async function queueAffected(
  env: Env,
  kind: RateKind,
  r: { site_id: string; item_id?: string; scope?: string; scope_id?: string | null },
  from: string,
) {
  const orders = await rows<{ order_id: string }>(
    env.tx,
    sql`SELECT order_id FROM cost_performance.production_cost_result
         WHERE site_id = ${r.site_id} AND is_current AND (activity_to IS NULL OR activity_to >= ${from}::date)
           ${kind === 'standard-costs' ? sql`AND item_id = ${r.item_id ?? null}` : sql``}
         LIMIT 2000`,
  );
  for (const o of orders) {
    await enqueue(env, 'production_order', o.order_id, `${LABEL[kind]} activated`, {
      siteId: r.site_id,
    });
  }
  if (kind !== 'machine-rates') return;
  const m = r;
  const machines = await rows<{ machine_id: string; day: unknown }>(
    env.tx,
    sql`SELECT DISTINCT machine_id, (bucket_start AT TIME ZONE 'UTC')::date AS day
          FROM cost_performance.machine_period_result
         WHERE site_id = ${r.site_id} AND is_current AND bucket = 'day' AND bucket_start >= ${from}::date
           ${m.scope === 'machine' ? sql`AND machine_id = ${m.scope_id}` : sql``}
         LIMIT 2000`,
  );
  for (const x of machines) {
    await enqueue(env, 'machine_day', x.machine_id, 'machine rate activated', {
      siteId: r.site_id,
      day: day(x.day),
    });
  }
}

// -- exchange rates ------------------------------------------------------------------------------------
interface FxRow {
  id: string;
  from_currency: string;
  to_currency: string;
  rate: string;
  effective_date: unknown;
  source: string;
  created_at: unknown;
}

export async function listExchangeRates(db: Queryable): Promise<CpExchangeRate[]> {
  const list = await rows<FxRow>(
    db,
    sql`SELECT id, from_currency, to_currency, rate::text, effective_date, source, created_at
          FROM cost_performance.exchange_rate ORDER BY effective_date DESC, from_currency LIMIT 1000`,
  );
  return list.map((r) => ({
    id: r.id,
    from_currency: r.from_currency,
    to_currency: r.to_currency,
    rate: new Decimal(r.rate).toFixed(),
    effective_date: day(r.effective_date),
    source: r.source,
    created_at: iso(r.created_at),
  }));
}

export async function loadFx(db: Queryable): Promise<FxRate[]> {
  return (await listExchangeRates(db)).map((r) => ({
    from: r.from_currency,
    to: r.to_currency,
    rate: new Decimal(r.rate),
    effectiveDate: r.effective_date,
  }));
}

export const CreateExchangeRate = defineCommand({
  type: 'cost_performance.CreateExchangeRate.v1',
  permission: P.RATE_MANAGE,
  schema: CreateCpExchangeRateBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.exchange_rate (id, tenant_id, from_currency, to_currency, rate,
          effective_date, source, created_at, created_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.from_currency}, ${b.to_currency}, ${b.rate}, ${b.effective_date},
          ${b.source}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'exchange_rate', resourceId: id, changes: changed(b) });
    return (await listExchangeRates(ctx.tx)).find((r) => r.id === id)!;
  },
});

// -- rate book (calculators) ---------------------------------------------------------------------------
interface Effective {
  id: string;
  effective_from: string;
  effective_to: string | null;
}
const covers = (r: Effective, onDay: string) =>
  r.effective_from <= onDay && (r.effective_to === null || r.effective_to >= onDay);

export interface LaborRateRow extends Effective {
  scope: string;
  scope_id: string | null;
  currency: string;
  regular_hourly: string;
  overtime_multiplier: string;
  shift_allowance_hourly: string;
  employer_burden_pct: string;
}
export interface MachineRateRow extends Effective {
  scope: string;
  scope_id: string | null;
  currency: string;
  method: 'hourly' | 'metered' | 'hybrid';
  operating_hourly: string;
  consumables_hourly: string;
  energy_rate_per_kwh: string | null;
  energy_included: boolean;
  tooling_per_unit: string;
  downtime_hourly: string;
}
export interface StandardCostRow extends Effective {
  item_id: string;
  currency: string;
  material_per_unit: string;
  labor_per_unit: string;
  machine_per_unit: string;
  overhead_per_unit: string;
}

/** Active rates of one plant, resolved by precedence and effective date in memory. */
export class RateBook {
  constructor(
    readonly labor: LaborRateRow[],
    readonly machine: MachineRateRow[],
    readonly standard: StandardCostRow[],
  ) {}

  static async load(db: Queryable, siteId: string): Promise<RateBook> {
    const fix = <T extends { effective_from: unknown; effective_to: unknown }>(list: T[]) =>
      list.map((r) => ({
        ...r,
        effective_from: day(r.effective_from),
        effective_to: dayOrNull(r.effective_to),
      }));
    const labor = await rows<LaborRateRow>(
      db,
      sql`SELECT id, scope, scope_id, currency, regular_hourly::text, overtime_multiplier::text,
            shift_allowance_hourly::text, employer_burden_pct::text, effective_from, effective_to
          FROM cost_performance.labor_cost_rate WHERE site_id = ${siteId} AND status = 'active'`,
    );
    const machine = await rows<MachineRateRow>(
      db,
      sql`SELECT id, scope, scope_id, currency, method, operating_hourly::text, consumables_hourly::text,
            energy_rate_per_kwh::text, energy_included, tooling_per_unit::text, downtime_hourly::text,
            effective_from, effective_to
          FROM cost_performance.machine_cost_rate WHERE site_id = ${siteId} AND status = 'active'`,
    );
    const standard = await rows<StandardCostRow>(
      db,
      sql`SELECT id, item_id, currency, material_per_unit::text, labor_per_unit::text, machine_per_unit::text,
            overhead_per_unit::text, effective_from, effective_to
          FROM cost_performance.standard_cost WHERE site_id = ${siteId} AND status = 'active'`,
    );
    return new RateBook(
      fix(labor) as LaborRateRow[],
      fix(machine) as MachineRateRow[],
      fix(standard) as StandardCostRow[],
    );
  }

  /** employee → job title → department → plant default. */
  laborFor(
    e: { id: string; job_title_id: string | null; department_id: string | null } | null,
    onDay: string,
  ): LaborRateRow | null {
    const live = this.labor.filter((r) => covers(r, onDay));
    const find = (scope: string, id: string | null) =>
      live.find((r) => r.scope === scope && r.scope_id === id) ?? null;
    return (
      (e ? find('employee', e.id) : null) ??
      (e?.job_title_id ? find('job_title', e.job_title_id) : null) ??
      (e?.department_id ? find('department', e.department_id) : null) ??
      find('site', null)
    );
  }

  /** machine → work center → plant default. */
  machineFor(
    m: { id: string; work_center_id: string | null } | null,
    onDay: string,
  ): MachineRateRow | null {
    const live = this.machine.filter((r) => covers(r, onDay));
    const find = (scope: string, id: string | null) =>
      live.find((r) => r.scope === scope && r.scope_id === id) ?? null;
    return (
      (m ? find('machine', m.id) : null) ??
      (m?.work_center_id ? find('work_center', m.work_center_id) : null) ??
      find('site', null)
    );
  }

  standardFor(itemId: string, onDay: string): StandardCostRow | null {
    return this.standard.find((r) => r.item_id === itemId && covers(r, onDay)) ?? null;
  }
}
