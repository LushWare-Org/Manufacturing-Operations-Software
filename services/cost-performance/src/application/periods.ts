/**
 * Cost periods (plan §2.3 rule 13): plant + month. Closing freezes automatic recalculation of the
 * orders finished in it and refuses rates effective inside it; reopening needs a reason.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { CreateCostPeriodBody, type CostPeriod, type CostPeriodStatus } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { CostRecord } from '../domain/rules';
import { addDays } from '../domain/time';
import { day, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  invalid,
  notFound,
  PERMISSIONS as P,
  requireSite,
  touch,
  withConflicts,
} from './common';
import { commandEnv } from './events';

interface PeriodRow {
  id: string;
  site_id: string;
  period: string;
  start_date: unknown;
  end_date: unknown;
  status: CostPeriodStatus;
  closed_by: string | null;
  closed_at: unknown;
  version: number;
  open_issues: number;
}

const SELECT = sql`SELECT p.id, p.site_id, p.period, p.start_date, p.end_date, p.status, p.closed_by, p.closed_at,
  p.version, (SELECT count(*)::int FROM cost_performance.data_quality_issue i
               WHERE i.site_id = p.site_id AND i.status = 'open' AND i.severity = 'error') AS open_issues
  FROM cost_performance.cost_period p`;

const view = (r: PeriodRow): CostPeriod => ({
  id: r.id,
  site_id: r.site_id,
  period: r.period,
  start_date: day(r.start_date),
  end_date: day(r.end_date),
  status: r.status,
  closed_by: r.closed_by,
  closed_at: isoOrNull(r.closed_at),
  open_issues: Number(r.open_issues),
  allowed_actions: r.status === 'open' ? ['close'] : ['reopen'],
  version: r.version,
});

export async function listPeriods(db: Queryable, q: { site_id?: string }): Promise<CostPeriod[]> {
  const list = await rows<PeriodRow>(
    db,
    sql`${SELECT} WHERE ${where([q.site_id ? sql`p.site_id = ${q.site_id}` : null])}
        ORDER BY p.period DESC LIMIT 240`,
  );
  return list.map(view);
}

async function periodView(db: Queryable, id: string): Promise<CostPeriod> {
  const r = await one<PeriodRow>(db, sql`${SELECT} WHERE p.id = ${id}`);
  if (!r) throw notFound('PERIOD_NOT_FOUND', 'Cost period not found');
  return view(r);
}

/** The closed period of a plant containing `onDay`, if any. */
export async function closedPeriodOn(
  db: Queryable,
  siteId: string,
  onDay: string | null,
): Promise<string | null> {
  if (!onDay) return null;
  const r = await one<{ period: string }>(
    db,
    sql`SELECT period FROM cost_performance.cost_period
         WHERE site_id = ${siteId} AND status = 'closed' AND start_date <= ${onDay} AND end_date >= ${onDay}`,
  );
  return r?.period ?? null;
}

export const CreatePeriod = defineCommand({
  type: 'cost_performance.CreatePeriod.v1',
  permission: null,
  schema: CreateCostPeriodBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.PERIOD_MANAGE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    const start = `${b.period}-01`;
    const [y, m] = b.period.split('-').map(Number) as [number, number];
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.cost_period (id, tenant_id, site_id, period, start_date, end_date, status,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.period}, ${start}, ${addDays(next, -1)}, 'open', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'cost_period',
      resourceId: id,
      changes: { period: { from: null, to: b.period } },
    });
    return periodView(ctx.tx, id);
  },
});

export const PeriodActionCommand = defineCommand({
  type: 'cost_performance.PeriodAction.v1',
  permission: null,
  schema: z.object({
    id: z.string().uuid(),
    action: z.enum(['close', 'reopen']),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle(b, ctx) {
    const p = await periodView(ctx.tx, b.id);
    authorize(ctx.principal, P.PERIOD_MANAGE, p.site_id);
    checkVersion(ctx, p.version, 'The cost period');
    const to: CostPeriodStatus = b.action === 'close' ? 'closed' : 'open';
    if (p.status === to) {
      throw conflict('INVALID_STATE_TRANSITION', `The period is already ${p.status}`);
    }
    const reason = b.reason?.trim() || null;
    if (b.action === 'reopen' && !reason) {
      throw invalid('REASON_REQUIRED', 'Reopening a period needs a reason', 'reason');
    }
    await ctx.tx.execute(sql`
      UPDATE cost_performance.cost_period SET status = ${to},
        closed_by = ${to === 'closed' ? ctx.principal.id : null},
        closed_at = ${to === 'closed' ? ctx.now : null}, ${touch(commandEnv(ctx))}
      WHERE id = ${p.id}`);
    ctx.track(
      CostRecord.of('CostPeriod', 'cost_period', {
        id: p.id,
        tenant_id: ctx.tenantId,
        version: p.version,
      })
        .transition(b.action, p.status, to, ctx.now, reason)
        .event(
          b.action === 'close' ? 'closed' : 'reopened',
          ctx.now,
          { period_id: p.id, site_id: p.site_id, period: p.period, reason },
          p.site_id,
        ),
    );
    ctx.audit({
      resourceType: 'cost_period',
      resourceId: p.id,
      changes: { status: { from: p.status, to } },
    });
    return periodView(ctx.tx, p.id);
  },
});
