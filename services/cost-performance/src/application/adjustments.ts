/**
 * Cost adjustments (rule 11, workflow E): drafted, submitted, approved by someone other than the
 * requester; approved adjustments are immutable and corrected only by a negating reversal.
 * Approval / reversal queues the order for recalculation.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdjustmentActionBody,
  COST_ADJUSTMENT_ACTIONS,
  type CostAdjustmentListQuery,
  CreateCostAdjustmentBody,
  type CostAdjustment,
  type CostAdjustmentStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { D } from '../domain/money';
import { adjustmentActions, ADJUSTMENT_FROM, CostRecord, guard } from '../domain/rules';
import { iso, isoOrNull, one, rows, toDate, where } from '../infrastructure/sql';
import {
  authorize,
  checkSod,
  checkVersion,
  conflict,
  csv,
  cursorWhere,
  enqueue,
  invalid,
  localDay,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  refuseAgent,
  siteZone,
  textList,
  touch,
  withConflicts,
} from './common';
import { commandEnv } from './events';
import { closedPeriodOn } from './periods';

interface Row {
  id: string;
  tenant_id: string;
  number: string;
  site_id: string;
  order_id: string;
  order_number: string | null;
  component: string;
  classification: string;
  amount: string;
  currency: string;
  reason: string;
  status: CostAdjustmentStatus;
  source: CostAdjustment['source'];
  source_reference: string | null;
  reverses_id: string | null;
  reversed_by_id: string | null;
  created_by: string;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at: unknown;
  decision_reason: string | null;
  version: number;
  created_at: unknown;
  order_end: unknown;
}

const SELECT = sql`SELECT a.id, a.tenant_id, a.number, a.site_id, a.order_id, o.order_number, a.component,
  a.classification, a.amount::text, a.currency, a.reason, a.status, a.source, a.source_reference, a.reverses_id,
  (SELECT r.id FROM cost_performance.cost_adjustment r WHERE r.reverses_id = a.id
     AND r.status NOT IN ('cancelled', 'rejected') LIMIT 1) AS reversed_by_id,
  a.created_by, a.submitted_by, a.decided_by, a.decided_at, a.decision_reason, a.version, a.created_at,
  o.actual_end_at AS order_end
  FROM cost_performance.cost_adjustment a
  LEFT JOIN cost_performance.production_order_ref o ON o.id = a.order_id`;

const view = (r: Row): CostAdjustment => ({
  id: r.id,
  number: r.number,
  site_id: r.site_id,
  order_id: r.order_id,
  order_number: r.order_number,
  component: r.component,
  classification: r.classification,
  amount: D(r.amount).toFixed(),
  currency: r.currency,
  reason: r.reason,
  status: r.status,
  source: r.source,
  source_reference: r.source_reference,
  reverses_id: r.reverses_id,
  reversed_by_id: r.reversed_by_id,
  requested_by: r.created_by,
  decided_by: r.decided_by,
  decided_at: isoOrNull(r.decided_at),
  decision_reason: r.decision_reason,
  // finance owns what it posts: it reverses by posting again
  allowed_actions:
    r.source === 'finance'
      ? []
      : adjustmentActions(r.status, Boolean(r.reversed_by_id) || Boolean(r.reverses_id)),
  version: r.version,
  created_at: iso(r.created_at),
});

async function load(db: Queryable, id: string): Promise<Row> {
  const r = await one<Row>(db, sql`${SELECT} WHERE a.id = ${id}`);
  if (!r) throw notFound('ADJUSTMENT_NOT_FOUND', 'Cost adjustment not found');
  return r;
}

export async function listAdjustments(db: Queryable, q: z.output<typeof CostAdjustmentListQuery>) {
  const statuses = csv(q.status);
  const list = await rows<Row>(
    db,
    sql`${SELECT} WHERE ${where([
      q.site_id ? sql`a.site_id = ${q.site_id}` : null,
      q.order_id ? sql`a.order_id = ${q.order_id}` : null,
      statuses.length ? sql`a.status = ANY(${textList(statuses)})` : null,
      cursorWhere(q.cursor, 'a.created_at'),
    ])} ORDER BY a.created_at DESC, a.id DESC LIMIT ${q.limit + 1}`,
  );
  return page(list.map(view), q.limit, (v) => v.created_at);
}

export const adjustmentsOf = async (db: Queryable, orderId: string) =>
  (
    await rows<Row>(db, sql`${SELECT} WHERE a.order_id = ${orderId} ORDER BY a.created_at DESC`)
  ).map(view);

async function checkOpenPeriod(ctx: CommandContext, r: { site_id: string; order_end: unknown }) {
  if (!r.order_end) return;
  const tz = await siteZone(ctx.tx, r.site_id);
  const closed = await closedPeriodOn(ctx.tx, r.site_id, localDay(toDate(r.order_end), tz));
  if (closed && !ctx.principal.can(P.PERIOD_RECALCULATE_CLOSED, r.site_id)) {
    throw conflict('PERIOD_CLOSED', `The order is in the closed period ${closed}`, {
      period: closed,
    });
  }
}

export const CreateCostAdjustment = defineCommand({
  type: 'cost_performance.CreateCostAdjustment.v1',
  permission: null,
  schema: CreateCostAdjustmentBody,
  successStatus: 201,
  async handle(b, ctx) {
    const o = await one<{ site_id: string; actual_end_at: unknown }>(
      ctx.tx,
      sql`SELECT site_id, actual_end_at FROM cost_performance.production_order_ref WHERE id = ${b.order_id}`,
    );
    if (!o) throw invalid('ORDER_NOT_FOUND', 'Production order not synchronized', 'order_id');
    authorize(ctx.principal, P.ADJUSTMENT_CREATE, o.site_id);
    await checkOpenPeriod(ctx, { site_id: o.site_id, order_end: o.actual_end_at });
    const policy = await loadPolicy(ctx.tx);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'adjustment', 'CA-');
    await ctx.tx.execute(sql`
      INSERT INTO cost_performance.cost_adjustment (id, tenant_id, site_id, number, order_id, component, classification,
        amount, currency, reason, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${o.site_id}, ${number}, ${b.order_id}, ${b.component}, ${b.classification},
        ${b.amount}, ${b.currency ?? policy.base_currency}, ${b.reason}, 'draft', 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({
      resourceType: 'cost_adjustment',
      resourceId: id,
      changes: { amount: { from: null, to: b.amount } },
    });
    return view(await load(ctx.tx, id));
  },
});

export const AdjustmentActionCommand = defineCommand({
  type: 'cost_performance.AdjustmentAction.v1',
  permission: null,
  schema: AdjustmentActionBody.extend({
    id: z.string().uuid(),
    action: z.enum(COST_ADJUSTMENT_ACTIONS),
  }),
  async handle(b, ctx) {
    const r = await load(ctx.tx, b.id);
    if (r.source === 'finance') {
      throw conflict('FINANCE_OWNED', 'The adjustment was posted by finance; finance changes it');
    }
    const decision = b.action === 'approve' || b.action === 'reject' || b.action === 'reverse';
    authorize(ctx.principal, decision ? P.ADJUSTMENT_APPROVE : P.ADJUSTMENT_CREATE, r.site_id);
    checkVersion(ctx, r.version, 'The cost adjustment');
    guard(ADJUSTMENT_FROM, b.action, r.status, 'cost adjustment');
    const reason = b.reason?.trim() || null;
    const env = commandEnv(ctx);
    const record = CostRecord.of('CostAdjustment', 'cost_adjustment', {
      id: r.id,
      tenant_id: ctx.tenantId,
      version: r.version,
    });

    if (b.action === 'reverse') {
      refuseAgent(ctx.principal);
      if (r.reversed_by_id || r.reverses_id)
        throw conflict('ALREADY_REVERSED', 'The adjustment is already reversed or is a reversal');
      if (!reason) throw invalid('REASON_REQUIRED', 'A reversal needs a reason', 'reason');
      await checkOpenPeriod(ctx, r);
      const id = uuid7();
      const number = await nextNumber(ctx.tx, ctx.tenantId, 'adjustment', 'CA-');
      // the reversal is approved by the same decision: it only negates an approved adjustment
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO cost_performance.cost_adjustment (id, tenant_id, site_id, number, order_id, component, classification,
            amount, currency, reason, status, reverses_id, submitted_by, submitted_at, decided_by, decided_at,
            decision_reason, version, created_at, updated_at, created_by, updated_by)
          VALUES (${id}, ${ctx.tenantId}, ${r.site_id}, ${number}, ${r.order_id}, ${r.component}, ${r.classification},
            ${D(r.amount).negated().toFixed()}, ${r.currency}, ${`Reversal of ${r.number}: ${reason}`}, 'approved', ${r.id},
            ${ctx.principal.id}, ${ctx.now}, ${ctx.principal.id}, ${ctx.now}, ${reason}, 1, ${ctx.now}, ${ctx.now},
            ${ctx.principal.id}, ${ctx.principal.id})`),
      );
      record.event(
        'approved',
        ctx.now,
        {
          adjustment_id: id,
          reverses_id: r.id,
          order_id: r.order_id,
          amount: D(r.amount).negated().toFixed(),
          currency: r.currency,
        },
        r.site_id,
      );
      ctx.track(record);
      await enqueue(env, 'production_order', r.order_id, 'cost adjustment reversed', {
        siteId: r.site_id,
      });
      ctx.audit({
        resourceType: 'cost_adjustment',
        resourceId: r.id,
        changes: { reversed_by: { from: null, to: id } },
      });
      return view(await load(ctx.tx, id));
    }

    const to: CostAdjustmentStatus =
      b.action === 'submit'
        ? 'pending_approval'
        : b.action === 'approve'
          ? 'approved'
          : b.action === 'reject'
            ? 'rejected'
            : 'cancelled';
    if (b.action === 'submit') {
      await ctx.tx.execute(sql`
        UPDATE cost_performance.cost_adjustment SET status = ${to}, submitted_by = ${ctx.principal.id},
          submitted_at = ${ctx.now}, ${touch(env)} WHERE id = ${r.id}`);
    } else if (b.action === 'approve' || b.action === 'reject') {
      refuseAgent(ctx.principal);
      checkSod(
        await loadPolicy(ctx.tx),
        r.submitted_by ?? r.created_by,
        ctx.principal.id,
        'requested the adjustment',
      );
      if (b.action === 'reject' && !reason)
        throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
      if (b.action === 'approve') await checkOpenPeriod(ctx, r);
      await ctx.tx.execute(sql`
        UPDATE cost_performance.cost_adjustment SET status = ${to}, decided_by = ${ctx.principal.id},
          decided_at = ${ctx.now}, decision_reason = ${reason}, ${touch(env)} WHERE id = ${r.id}`);
    } else {
      await ctx.tx.execute(sql`
        UPDATE cost_performance.cost_adjustment SET status = ${to}, decision_reason = ${reason}, ${touch(env)}
        WHERE id = ${r.id}`);
    }
    record.transition(b.action, r.status, to, ctx.now, reason);
    if (to === 'approved') {
      record.event(
        'approved',
        ctx.now,
        {
          adjustment_id: r.id,
          order_id: r.order_id,
          amount: D(r.amount).toFixed(),
          currency: r.currency,
        },
        r.site_id,
      );
      await enqueue(env, 'production_order', r.order_id, 'cost adjustment approved', {
        siteId: r.site_id,
      });
    }
    ctx.track(record);
    ctx.audit({
      resourceType: 'cost_adjustment',
      resourceId: r.id,
      changes: { status: { from: r.status, to } },
    });
    return view(await load(ctx.tx, r.id));
  },
});
