/**
 * Finance / ERP integration (plan §8.4): exchange rates, standard costs, period closings, posted
 * cost adjustments and overhead arrive as `mom.finance.*` events and become the same records a
 * person would enter here, marked `source = finance` and keyed by finance's own id, so redelivery
 * or a re-posting with the same key never duplicates. Finance is the approver of what it posts: no
 * local approval step, and the same recalculation follows as after a local approval.
 *
 * A record that refers to something this service does not know yet (an order or item that has not
 * been synchronized) is refused with an error, so the consumer retries it and, failing that,
 * dead-letters it where it can be replayed: it is never dropped or priced as zero.
 */
import { sql } from 'drizzle-orm';
import {
  FinanceCostAdjustmentData,
  FinanceExchangeRateData,
  FinanceOverheadData,
  FinancePeriodClosedData,
  FinanceStandardCostData,
  type CloudEvent,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { CostRecord } from '../domain/rules';
import { addDays } from '../domain/time';
import { day, one } from '../infrastructure/sql';
import { enqueue, nextNumber } from './common';
import type { Env } from './events';
import { queueAffected } from './rates';

const FINANCE = 'finance';

class NotSynchronized extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} is not synchronized yet`);
    this.name = 'NotSynchronized';
  }
}

async function requireRef(env: Env, table: string, id: string, what: string) {
  const r = await one(
    env.tx,
    sql`SELECT 1 FROM ${sql.raw(`cost_performance.${table}`)} WHERE id = ${id}`,
  );
  if (!r) throw new NotSynchronized(what, id);
}

// -- exchange rates ------------------------------------------------------------------------------------
/** One rate per currency pair and date: finance's value replaces a manual one of the same day. */
export async function onFinanceExchangeRate(env: Env, event: CloudEvent): Promise<void> {
  const d = FinanceExchangeRateData.parse(event.data);
  await env.tx.execute(sql`
    INSERT INTO cost_performance.exchange_rate (id, tenant_id, from_currency, to_currency, rate, effective_date,
      source, created_at, created_by)
    VALUES (${uuid7()}, ${env.tenantId}, ${d.from_currency}, ${d.to_currency}, ${d.rate}, ${d.effective_date},
      ${`${FINANCE}:${d.rate_id}`.slice(0, 100)}, ${env.now}, ${env.userId})
    ON CONFLICT (tenant_id, from_currency, to_currency, effective_date)
    DO UPDATE SET rate = excluded.rate, source = excluded.source`);
}

// -- standard costs ------------------------------------------------------------------------------------
interface StdRow {
  id: string;
  site_id: string;
  item_id: string;
  material_per_unit: string;
  labor_per_unit: string;
  machine_per_unit: string;
  overhead_per_unit: string;
  currency: string;
  effective_from: unknown;
  effective_to: unknown;
  version: number;
}

/**
 * Active from `effective_from`: the item's earlier active standard (manual or finance) ends the day
 * before; one starting on or after it is retired. A re-posting of the same id with new values updates
 * the record (finance stays authoritative) and recalculates again.
 */
export async function onFinanceStandardCost(env: Env, event: CloudEvent): Promise<void> {
  const d = FinanceStandardCostData.parse(event.data);
  await requireRef(env, 'site_ref', d.site_id, 'Plant');
  await requireRef(env, 'item_ref', d.item_id, 'Item');
  const scopeKey = `item:${d.site_id}:${d.item_id}`;
  const existing = await one<StdRow>(
    env.tx,
    sql`SELECT id, site_id, item_id, material_per_unit::text, labor_per_unit::text, machine_per_unit::text,
          overhead_per_unit::text, currency, effective_from, effective_to, version
          FROM cost_performance.standard_cost
         WHERE source = ${FINANCE} AND source_reference = ${d.standard_cost_id} FOR UPDATE`,
  );
  const same =
    existing &&
    Number(existing.material_per_unit) === Number(d.material_per_unit) &&
    Number(existing.labor_per_unit) === Number(d.labor_per_unit) &&
    Number(existing.machine_per_unit) === Number(d.machine_per_unit) &&
    Number(existing.overhead_per_unit) === Number(d.overhead_per_unit) &&
    existing.currency === d.currency &&
    day(existing.effective_from) === d.effective_from &&
    (existing.effective_to === null ? null : day(existing.effective_to)) === d.effective_to;
  if (same) return;
  const selfId = existing?.id ?? uuid7();
  // make room among the active versions of the scope
  await env.tx.execute(sql`
    UPDATE cost_performance.standard_cost SET effective_to = ${addDays(d.effective_from, -1)},
      version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
     WHERE scope_key = ${scopeKey} AND id <> ${selfId} AND status = 'active'
       AND effective_from < ${d.effective_from}
       AND (effective_to IS NULL OR effective_to >= ${d.effective_from})`);
  await env.tx.execute(sql`
    UPDATE cost_performance.standard_cost SET status = 'retired',
      version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
     WHERE scope_key = ${scopeKey} AND id <> ${selfId} AND status = 'active'
       AND effective_from >= ${d.effective_from}
       AND (${d.effective_to}::date IS NULL OR effective_from <= ${d.effective_to}::date)`);
  if (existing) {
    await env.tx.execute(sql`
      UPDATE cost_performance.standard_cost SET material_per_unit = ${d.material_per_unit},
        labor_per_unit = ${d.labor_per_unit}, machine_per_unit = ${d.machine_per_unit},
        overhead_per_unit = ${d.overhead_per_unit}, currency = ${d.currency},
        effective_from = ${d.effective_from}, effective_to = ${d.effective_to}, status = 'active',
        version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
       WHERE id = ${selfId}`);
  } else {
    await env.tx.execute(sql`
      INSERT INTO cost_performance.standard_cost (id, tenant_id, site_id, item_id, scope_key, currency,
        material_per_unit, labor_per_unit, machine_per_unit, overhead_per_unit, effective_from, effective_to,
        status, notes, decided_by, decided_at, source, source_reference, version, created_at, updated_at,
        created_by, updated_by)
      VALUES (${selfId}, ${env.tenantId}, ${d.site_id}, ${d.item_id}, ${scopeKey}, ${d.currency},
        ${d.material_per_unit}, ${d.labor_per_unit}, ${d.machine_per_unit}, ${d.overhead_per_unit},
        ${d.effective_from}, ${d.effective_to}, 'active', ${`Posted by finance (${d.standard_cost_id})`},
        ${env.userId}, ${env.now}, ${FINANCE}, ${d.standard_cost_id}, 1, ${env.now}, ${env.now},
        ${env.userId}, ${env.userId})`);
  }
  env.sink(
    CostRecord.of('standard_cost', 'cost_rate', {
      id: selfId,
      tenant_id: env.tenantId,
      version: (existing?.version ?? 0) + 1,
    }).event(
      'activated',
      env.now,
      {
        kind: 'standard-costs',
        rate_id: selfId,
        site_id: d.site_id,
        effective_from: d.effective_from,
        effective_to: d.effective_to,
        source: FINANCE,
      },
      d.site_id,
    ),
  );
  await queueAffected(
    env,
    'standard-costs',
    { site_id: d.site_id, item_id: d.item_id },
    d.effective_from,
  );
}

// -- periods -------------------------------------------------------------------------------------------
/** Finance closed the month: the plant's cost period is created if needed and closed. */
export async function onFinancePeriodClosed(env: Env, event: CloudEvent): Promise<void> {
  const d = FinancePeriodClosedData.parse(event.data);
  await requireRef(env, 'site_ref', d.site_id, 'Plant');
  const [y, m] = d.period.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  await env.tx.execute(sql`
    INSERT INTO cost_performance.cost_period (id, tenant_id, site_id, period, start_date, end_date, status,
      version, created_at, updated_at, created_by, updated_by)
    VALUES (${uuid7()}, ${env.tenantId}, ${d.site_id}, ${d.period}, ${`${d.period}-01`}, ${addDays(next, -1)},
      'open', 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
    ON CONFLICT (tenant_id, site_id, period) DO NOTHING`);
  const p = await one<{ id: string; status: string; version: number }>(
    env.tx,
    sql`SELECT id, status, version FROM cost_performance.cost_period
         WHERE site_id = ${d.site_id} AND period = ${d.period} FOR UPDATE`,
  );
  if (!p || p.status === 'closed') return;
  await env.tx.execute(sql`
    UPDATE cost_performance.cost_period SET status = 'closed', closed_by = ${env.userId}, closed_at = ${env.now},
      version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
     WHERE id = ${p.id}`);
  const reason = d.reason ? `Closed by finance: ${d.reason}` : 'Closed by finance';
  env.sink(
    CostRecord.of('CostPeriod', 'cost_period', {
      id: p.id,
      tenant_id: env.tenantId,
      version: p.version,
    })
      .transition('close', p.status, 'closed', env.now, reason)
      .event(
        'closed',
        env.now,
        { period_id: p.id, site_id: d.site_id, period: d.period, reason, source: FINANCE },
        d.site_id,
      ),
  );
}

// -- adjustments ---------------------------------------------------------------------------------------
/** Posted by finance: approved on arrival, then the order is recalculated. */
export async function onFinanceCostAdjustment(env: Env, event: CloudEvent): Promise<void> {
  const d = FinanceCostAdjustmentData.parse(event.data);
  const o = await one<{ site_id: string }>(
    env.tx,
    sql`SELECT site_id FROM cost_performance.production_order_ref WHERE id = ${d.order_id}`,
  );
  if (!o) throw new NotSynchronized('Production order', d.order_id);
  const known = await one(
    env.tx,
    sql`SELECT 1 FROM cost_performance.cost_adjustment
         WHERE source = ${FINANCE} AND source_reference = ${d.posting_id}`,
  );
  if (known) return;
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'adjustment', 'CA-');
  await env.tx.execute(sql`
    INSERT INTO cost_performance.cost_adjustment (id, tenant_id, site_id, number, order_id, component, classification,
      amount, currency, reason, status, submitted_by, submitted_at, decided_by, decided_at, decision_reason,
      source, source_reference, version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${o.site_id}, ${number}, ${d.order_id}, ${d.component}, ${d.classification},
      ${d.amount}, ${d.currency}, ${d.reason}, 'approved', ${env.userId}, ${env.now}, ${env.userId}, ${env.now},
      ${`Posted by finance (${d.posting_id})`}, ${FINANCE}, ${d.posting_id}, 1, ${env.now}, ${env.now},
      ${env.userId}, ${env.userId})`);
  env.sink(
    CostRecord.of('CostAdjustment', 'cost_adjustment', { id, tenant_id: env.tenantId, version: 1 })
      .transition('post', null, 'approved', env.now, 'Posted by finance')
      .event(
        'approved',
        env.now,
        {
          adjustment_id: id,
          order_id: d.order_id,
          amount: d.amount,
          currency: d.currency,
          source: FINANCE,
        },
        o.site_id,
      ),
  );
  await enqueue(env, 'production_order', d.order_id, 'cost adjustment posted by finance', {
    siteId: o.site_id,
  });
}

// -- overhead ------------------------------------------------------------------------------------------
/** An overhead amount becomes an open cost pool, allocated by the plant's rules like any other. */
export async function onFinanceOverhead(env: Env, event: CloudEvent): Promise<void> {
  const d = FinanceOverheadData.parse(event.data);
  await requireRef(env, 'site_ref', d.site_id, 'Plant');
  const existing = await one<{ id: string; status: string }>(
    env.tx,
    sql`SELECT id, status FROM cost_performance.cost_pool
         WHERE source = ${FINANCE} AND source_reference = ${d.posting_id} FOR UPDATE`,
  );
  if (existing) {
    // a corrected posting replaces the open pool; an allocated one is history (finance reverses it)
    if (existing.status !== 'open') return;
    await env.tx.execute(sql`
      UPDATE cost_performance.cost_pool SET pool_type = ${d.pool_type}, description = ${d.description},
        period_start = ${d.period_start}, period_end = ${d.period_end}, amount = ${d.amount},
        currency = ${d.currency}, version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
       WHERE id = ${existing.id}`);
    return;
  }
  await env.tx.execute(sql`
    INSERT INTO cost_performance.cost_pool (id, tenant_id, site_id, pool_type, description, period_start, period_end,
      amount, currency, status, source, source_reference, version, created_at, updated_at, created_by, updated_by)
    VALUES (${uuid7()}, ${env.tenantId}, ${d.site_id}, ${d.pool_type}, ${d.description}, ${d.period_start},
      ${d.period_end}, ${d.amount}, ${d.currency}, 'open', ${FINANCE}, ${d.posting_id}, 1, ${env.now}, ${env.now},
      ${env.userId}, ${env.userId})`);
}
