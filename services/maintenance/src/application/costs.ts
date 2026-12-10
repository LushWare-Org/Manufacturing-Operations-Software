/**
 * Maintenance costs (plan §4.7). Actuals come from their authoritative records:
 * labour = labour entries (minutes × the rate valid on the work date, snapshotted), spare parts
 * and consumables = −Σ ledger value of the work order's material transactions (inventory's
 * valuation), external costs = cost entries. Estimates are kept per category beside the actuals.
 * Adjustments of recorded entries need approval by someone else.
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CostCategory,
  CostDecisionBody,
  RecordCostBody,
  SetCostEstimatesBody,
  type CostEntry,
  type WorkOrderCosts,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { fmt } from '../domain/reliability';
import { MaintenanceRecord } from '../domain/rules';
import { day, iso, isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  conflict,
  differentPerson,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  siteDay,
} from './common';
import { commandEnv } from './events';
import { submitCostAdjustment } from './workflow-approvals';
import { getWorkOrderRow, workOrderData } from './work-order-core';

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const CATEGORIES = CostCategory.options;
/** Entries that count as actual cost. */
const COUNTED = ['recorded', 'approved'];

interface EntryRow {
  id: string;
  site_id: string;
  work_order_id: string;
  category: CostEntry['category'];
  description: string;
  supplier: string | null;
  external_reference: string | null;
  incurred_on: unknown;
  amount: string;
  currency_code: string;
  adjusts_entry_id: string | null;
  status: CostEntry['status'];
  decided_by: string | null;
  decided_at: unknown;
  decision_note: string | null;
  recorded_by: string | null;
  recorded_at: unknown;
  approval_engine: 'module' | 'workflow' | null;
  version: number;
}

const entryView = (e: EntryRow): CostEntry => ({
  id: e.id,
  work_order_id: e.work_order_id,
  category: e.category,
  description: e.description,
  supplier: e.supplier,
  external_reference: e.external_reference,
  incurred_on: day(e.incurred_on),
  amount: fmt(e.amount),
  currency_code: e.currency_code,
  adjusts_entry_id: e.adjusts_entry_id,
  status: e.status,
  decided_by: e.decided_by,
  decided_at: isoOrNull(e.decided_at),
  decision_note: e.decision_note,
  recorded_by: e.recorded_by,
  recorded_at: iso(e.recorded_at),
  approval_engine: e.approval_engine,
  version: e.version,
});

export interface ActualCosts {
  labor: Decimal;
  spare_parts: Decimal;
  consumables: Decimal;
  contractor: Decimal;
  service: Decimal;
  rental: Decimal;
  other: Decimal;
  labor_minutes_without_rate: number;
}

/** Actual cost per category for the given work orders (one query per source). */
export async function actualCosts(
  db: Queryable,
  workOrderIds: readonly string[],
): Promise<Map<string, ActualCosts>> {
  const out = new Map<string, ActualCosts>();
  const ids = [...new Set(workOrderIds)];
  for (const id of ids) {
    out.set(id, {
      labor: new Decimal(0),
      spare_parts: new Decimal(0),
      consumables: new Decimal(0),
      contractor: new Decimal(0),
      service: new Decimal(0),
      rental: new Decimal(0),
      other: new Decimal(0),
      labor_minutes_without_rate: 0,
    });
  }
  if (ids.length === 0) return out;
  const labor = await rows<{ work_order_id: string; cost: string | null; unpriced: number }>(
    db,
    sql`SELECT work_order_id, sum(cost)::text AS cost,
               COALESCE(sum(minutes) FILTER (WHERE cost IS NULL), 0)::int AS unpriced
        FROM maintenance.labor_entry WHERE status = 'active' AND work_order_id = ANY(${uuidArray(ids)})
        GROUP BY work_order_id`,
  );
  for (const l of labor) {
    const a = out.get(l.work_order_id)!;
    a.labor = D(l.cost);
    a.labor_minutes_without_rate = l.unpriced;
  }
  const parts = await rows<{ work_order_id: string; consumable: boolean; value: string | null }>(
    db,
    sql`SELECT work_order_id, (item_type = 'consumable') AS consumable, (-sum(value))::text AS value
        FROM maintenance.material_transaction WHERE work_order_id = ANY(${uuidArray(ids)})
        GROUP BY work_order_id, (item_type = 'consumable')`,
  );
  for (const p of parts) {
    const a = out.get(p.work_order_id)!;
    if (p.consumable) a.consumables = a.consumables.plus(D(p.value));
    else a.spare_parts = a.spare_parts.plus(D(p.value));
  }
  const entries = await rows<{
    work_order_id: string;
    category: keyof ActualCosts;
    amount: string;
  }>(
    db,
    sql`SELECT work_order_id, category, sum(amount)::text AS amount FROM maintenance.cost_entry
        WHERE status = ANY(${`{${COUNTED.join(',')}}`}::text[]) AND work_order_id = ANY(${uuidArray(ids)})
        GROUP BY work_order_id, category`,
  );
  for (const e of entries) {
    const a = out.get(e.work_order_id)!;
    (a[e.category] as Decimal) = (a[e.category] as Decimal).plus(D(e.amount));
  }
  return out;
}

export const totalOf = (a: ActualCosts) =>
  a.labor
    .plus(a.spare_parts)
    .plus(a.consumables)
    .plus(a.contractor)
    .plus(a.service)
    .plus(a.rental)
    .plus(a.other);

export async function workOrderCosts(db: Queryable, workOrderId: string): Promise<WorkOrderCosts> {
  await getWorkOrderRow(db, workOrderId);
  const policy = await loadPolicy(db);
  const actual = (await actualCosts(db, [workOrderId])).get(workOrderId)!;
  const estimates = await rows<{
    category: CostEntry['category'] | 'labor' | 'spare_parts';
    amount: string;
    notes: string | null;
  }>(
    db,
    sql`SELECT category, amount::text AS amount, notes FROM maintenance.cost_estimate WHERE work_order_id = ${workOrderId}`,
  );
  const entries = await rows<EntryRow>(
    db,
    sql`SELECT * FROM maintenance.cost_entry WHERE work_order_id = ${workOrderId} ORDER BY recorded_at, id`,
  );
  const lines = CATEGORIES.map((category) => {
    const est = D(estimates.find((e) => e.category === category)?.amount);
    const act = actual[category] as Decimal;
    return { category, estimated: fmt(est), actual: fmt(act), variance: fmt(act.minus(est)) };
  });
  const estTotal = estimates.reduce((s, e) => s.plus(e.amount), new Decimal(0));
  const actTotal = totalOf(actual);
  return {
    work_order_id: workOrderId,
    currency_code: policy.currency_code,
    lines,
    estimated_total: fmt(estTotal),
    actual_total: fmt(actTotal),
    variance: fmt(actTotal.minus(estTotal)),
    pending_adjustments: fmt(
      entries
        .filter((e) => e.status === 'pending_approval')
        .reduce((s, e) => s.plus(e.amount), new Decimal(0)),
    ),
    labor_minutes_without_rate: actual.labor_minutes_without_rate,
    entries: entries.map(entryView),
    estimates: estimates.map((e) => ({
      category: e.category,
      amount: fmt(e.amount),
      notes: e.notes,
    })),
  };
}

export const SetCostEstimates = defineCommand({
  type: 'maintenance.SetCostEstimates.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: SetCostEstimatesBody }),
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.COST_RECORD, wo.site_id);
    if (wo.status === 'closed' || wo.status === 'cancelled') {
      throw conflict('WORK_ORDER_CLOSED', `Work order ${wo.wo_number} is ${wo.status}`);
    }
    const seen = new Set<string>();
    for (const [i, e] of body.estimates.entries()) {
      if (seen.has(e.category))
        throw invalid(
          'DUPLICATE_CATEGORY',
          'A category is listed twice',
          `estimates.${i}.category`,
        );
      seen.add(e.category);
    }
    await ctx.tx.execute(sql`DELETE FROM maintenance.cost_estimate WHERE work_order_id = ${id}`);
    for (const e of body.estimates) {
      await ctx.tx.execute(sql`
        INSERT INTO maintenance.cost_estimate (id, tenant_id, site_id, work_order_id, category, amount, notes, updated_by, updated_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${wo.site_id}, ${id}, ${e.category}, ${e.amount}, ${e.notes ?? null},
          ${ctx.principal.id}, ${ctx.now})`);
    }
    ctx.audit({
      resourceType: 'work_order',
      resourceId: id,
      changes: changed({ estimates: body.estimates }),
    });
    return workOrderCosts(ctx.tx, id);
  },
});

export const RecordCost = defineCommand({
  type: 'maintenance.RecordCost.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: RecordCostBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.COST_RECORD, wo.site_id);
    const adjustment = Boolean(body.adjusts_entry_id);
    if (
      !adjustment &&
      (wo.status === 'closed' || wo.status === 'cancelled' || wo.status === 'draft')
    ) {
      throw conflict(
        'WORK_ORDER_CLOSED',
        `Costs cannot be recorded on a ${wo.status} work order; record an adjustment`,
      );
    }
    if (adjustment) {
      const target = await one<EntryRow>(
        ctx.tx,
        sql`SELECT * FROM maintenance.cost_entry WHERE id = ${body.adjusts_entry_id!} AND work_order_id = ${id}`,
      );
      if (!target || !COUNTED.includes(target.status)) {
        throw invalid(
          'ENTRY_NOT_FOUND',
          'Only a recorded or approved entry of this work order can be adjusted',
          'adjusts_entry_id',
        );
      }
      if (target.category !== body.category) {
        throw invalid(
          'CATEGORY_MISMATCH',
          'An adjustment keeps the category of the entry it adjusts',
          'category',
        );
      }
    } else if (new Decimal(body.amount).isNegative()) {
      throw invalid(
        'NEGATIVE_AMOUNT',
        'A negative amount is an adjustment of an earlier entry',
        'amount',
      );
    }
    const policy = await loadPolicy(ctx.tx);
    const incurred = body.incurred_on ?? (await siteDay(ctx.tx, wo.site_id, ctx.now));
    const entryId = uuid7();
    const status = adjustment ? 'pending_approval' : 'recorded';
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.cost_entry (id, tenant_id, site_id, work_order_id, category, description, supplier,
        external_reference, incurred_on, amount, currency_code, adjusts_entry_id, status, recorded_by, recorded_at,
        approval_engine, version)
      VALUES (${entryId}, ${ctx.tenantId}, ${wo.site_id}, ${id}, ${body.category}, ${body.description},
        ${body.supplier ?? null}, ${body.external_reference ?? null}, ${incurred}, ${body.amount}, ${policy.currency_code},
        ${body.adjusts_entry_id ?? null}, ${status}, ${ctx.principal.id}, ${ctx.now},
        ${adjustment ? policy.approval_engine : null}, 1)`);
    if (adjustment && policy.approval_engine === 'workflow') {
      submitCostAdjustment(
        commandEnv(ctx),
        {
          id: entryId,
          site_id: wo.site_id,
          description: body.description,
          amount: String(body.amount),
          currency_code: policy.currency_code,
          category: body.category,
        },
        wo,
      );
    }
    if (!adjustment) {
      ctx.track(
        MaintenanceRecord.of(
          'CostEntry',
          'cost',
          { id: entryId, tenant_id: ctx.tenantId },
          { created: true },
        ).event(
          'recorded',
          ctx.now,
          {
            ...workOrderData(wo, `Cost recorded: ${body.description}`),
            cost_entry_id: entryId,
            category: body.category,
            amount: body.amount,
            currency_code: policy.currency_code,
          },
          wo.site_id,
        ),
      );
    }
    ctx.audit({ resourceType: 'cost_entry', resourceId: entryId });
    return workOrderCosts(ctx.tx, id);
  },
});

export const DecideCost = defineCommand({
  type: 'maintenance.DecideCost.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['approve', 'reject', 'void']),
    body: CostDecisionBody,
  }),
  async handle({ id, action, body }, ctx) {
    const e = await one<EntryRow>(
      ctx.tx,
      sql`SELECT * FROM maintenance.cost_entry WHERE id = ${id} FOR UPDATE`,
    );
    if (!e) throw notFound('COST_ENTRY_NOT_FOUND', 'Cost entry not found');
    checkVersion(ctx, e.version, 'The cost entry');
    let to: CostEntry['status'];
    let note: string | null = body.reason?.trim() || null;
    if (action === 'void') {
      authorize(ctx.principal, P.COST_RECORD, e.site_id);
      if (e.status !== 'recorded')
        throw conflict('INVALID_STATE_TRANSITION', `A ${e.status} entry cannot be voided`);
      const wo = await getWorkOrderRow(ctx.tx, e.work_order_id);
      if (wo.status === 'closed')
        throw conflict('WORK_ORDER_CLOSED', 'Record an adjustment on a closed work order');
      note = reasonRequired(note);
      to = 'voided';
    } else {
      authorize(ctx.principal, P.COST_APPROVE, e.site_id);
      if (e.status !== 'pending_approval')
        throw conflict('INVALID_STATE_TRANSITION', `The entry is ${e.status}`);
      if (e.approval_engine === 'workflow') {
        throw conflict('APPROVAL_IN_WORKFLOW', 'This adjustment is decided in Workflow & Approval');
      }
      differentPerson(
        e.recorded_by,
        ctx.principal.id,
        'You cannot decide on an adjustment you recorded',
      );
      if (action === 'reject') note = reasonRequired(note);
      to = action === 'approve' ? 'approved' : 'rejected';
    }
    await guardedUpdate(
      ctx.tx,
      'cost_entry',
      id,
      e.version,
      sql`status = ${to}, decided_by = ${ctx.principal.id}, decided_at = ${ctx.now}, decision_note = ${note},
          version = ${e.version + 1}`,
    );
    if (to === 'approved') {
      const wo = await getWorkOrderRow(ctx.tx, e.work_order_id);
      ctx.track(
        MaintenanceRecord.of('CostEntry', 'cost', {
          id,
          tenant_id: ctx.tenantId,
          version: e.version,
        }).event(
          'recorded',
          ctx.now,
          {
            ...workOrderData(wo, `Cost adjustment approved: ${e.description}`),
            cost_entry_id: id,
            category: e.category,
            amount: e.amount,
            currency_code: e.currency_code,
            adjustment: true,
          },
          e.site_id,
        ),
      );
    }
    ctx.audit({
      resourceType: 'cost_entry',
      resourceId: id,
      changes: changed({ status: to, note }),
    });
    return workOrderCosts(ctx.tx, e.work_order_id);
  },
});

export const COST_COMMANDS = [SetCostEstimates, RecordCost, DecideCost];
