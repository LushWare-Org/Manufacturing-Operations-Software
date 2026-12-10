/**
 * Planning exceptions (plan §4.7, §8): events from other domains (breakdowns, downtime,
 * maintenance, shortages, order changes) checked against published schedules. An exception is
 * raised only when published operations are affected; it lists them, and a planner turns it into
 * a revision, resolves or dismisses it. Exceptions are deduplicated by a source key.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  EXCEPTION_ACTIONS,
  ExceptionActionBody,
  type ExceptionType,
  type PlanningException,
  type PlanningSeverity,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { EXCEPTION_FROM, exceptionActions, guard, PlanningRecord } from '../domain/rules';
import { csv, iso, isoOrNull, one, rows, toDate, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  cursorWhere,
  inList,
  notFound,
  page,
  PERMISSIONS as P,
  reasonRequired,
  refs,
  resourceRefs,
} from './common';
import type { Env } from './events';

interface ExceptionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  exception_type: ExceptionType;
  severity: PlanningSeverity;
  status: PlanningException['status'];
  dedupe_key: string;
  source_type: string;
  source_reference: string | null;
  resource_type: string | null;
  resource_id: string | null;
  item_id: string | null;
  schedule_id: string | null;
  affected_operation_ids: string[];
  affected_order_ids: string[];
  window_start: unknown;
  window_end: unknown;
  message: string;
  details: Record<string, unknown>;
  revision_id: string | null;
  resolved_by: string | null;
  resolved_at: unknown;
  resolution: string | null;
  version: number;
  created_at: unknown;
}

async function views(db: Queryable, list: ExceptionRow[]): Promise<PlanningException[]> {
  const res = await resourceRefs(
    db,
    list.map((e) => e.resource_id),
  );
  const item = await refs(
    db,
    'item_ref',
    list.map((e) => e.item_id),
  );
  const orderIds = [...new Set(list.flatMap((e) => e.affected_order_ids ?? []))];
  const orders = orderIds.length
    ? await rows<{ id: string; order_number: string }>(
        db,
        sql`SELECT id, order_number FROM planning.production_order_ref WHERE id = ANY(${uuidArray(orderIds)})`,
      )
    : [];
  const on = new Map(orders.map((o) => [o.id, o.order_number]));
  return list.map((e) => ({
    id: e.id,
    site_id: e.site_id,
    exception_type: e.exception_type,
    severity: e.severity,
    status: e.status,
    source_type: e.source_type,
    source_reference: e.source_reference,
    resource_type: e.resource_type,
    resource: res(e.resource_id),
    item: item(e.item_id),
    schedule_id: e.schedule_id,
    affected_operation_ids: e.affected_operation_ids ?? [],
    affected_orders: (e.affected_order_ids ?? []).map((id) => ({
      id,
      order_number: on.get(id) ?? '?',
    })),
    window_start: isoOrNull(e.window_start),
    window_end: isoOrNull(e.window_end),
    message: e.message,
    details: e.details,
    revision_id: e.revision_id,
    resolved_by: e.resolved_by,
    resolved_at: isoOrNull(e.resolved_at),
    resolution: e.resolution,
    allowed_actions: exceptionActions(e.status),
    version: e.version,
    created_at: iso(e.created_at),
  }));
}

export async function listExceptions(
  db: Queryable,
  q: {
    site_id?: string;
    status?: string;
    type?: string;
    schedule_id?: string;
    cursor?: string;
    limit: number;
  },
) {
  const statuses = csv(q.status);
  const types = csv(q.type);
  const list = await rows<ExceptionRow>(
    db,
    sql`SELECT * FROM planning.planning_exception
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          statuses.length ? inList(sql`status`, statuses) : null,
          types.length ? inList(sql`exception_type`, types) : null,
          q.schedule_id ? sql`schedule_id = ${q.schedule_id}` : null,
          cursorWhere(q.cursor),
        ])}
        ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(await views(db, list), q.limit, (e) => e.created_at);
}

export async function exceptionView(db: Queryable, id: string) {
  const e = await one<ExceptionRow>(
    db,
    sql`SELECT * FROM planning.planning_exception WHERE id = ${id}`,
  );
  if (!e) throw notFound('EXCEPTION_NOT_FOUND', 'Planning exception not found');
  return (await views(db, [e]))[0]!;
}

export interface RaiseInput {
  site_id: string;
  exception_type: ExceptionType;
  severity: PlanningSeverity;
  dedupe_key: string;
  source_type: string;
  source_event_id?: string | null;
  source_reference?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
  item_id?: string | null;
  order_ids?: string[];
  window_start?: Date | null;
  window_end?: Date | null;
  message: string;
  details?: Record<string, unknown>;
}

/** Published operations hit by a resource window, an order or an item shortage. */
async function affected(db: Queryable, x: RaiseInput, now: Date) {
  const conds = [];
  if (x.resource_type === 'employee' && x.resource_id) {
    // An employee is not the operation's resource: the crew assignments say where they work.
    const from = x.window_start ?? now;
    conds.push(
      sql`o.id IN (SELECT la.scheduled_operation_id FROM planning.scheduled_labor_assignment la
                   WHERE la.employee_id = ${x.resource_id} AND la.end_at > ${from}
                   ${x.window_end ? sql`AND la.start_at < ${x.window_end}` : sql``})`,
    );
  } else if (x.resource_id) {
    const from = x.window_start ?? now;
    conds.push(
      sql`(o.resource_id = ${x.resource_id} AND o.end_at > ${from} ${x.window_end ? sql`AND o.start_at < ${x.window_end}` : sql``})`,
    );
  }
  if (x.order_ids?.length) conds.push(sql`o.production_order_id = ANY(${uuidArray(x.order_ids)})`);
  if (conds.length === 0) return [];
  return rows<{ id: string; schedule_id: string; production_order_id: string; start_at: unknown }>(
    db,
    sql`SELECT o.id, o.schedule_id, o.production_order_id, o.start_at FROM planning.scheduled_operation o
        JOIN planning.schedule_version v ON v.id = o.version_id AND v.status = 'published'
        WHERE o.site_id = ${x.site_id} AND o.start_at IS NOT NULL AND o.status IN ('scheduled', 'in_progress')
          AND (${sql.join(conds, sql` OR `)})
        ORDER BY o.start_at`,
  );
}

/**
 * Raises (or refreshes) an exception when published operations are affected. Returns the id, or
 * null when nothing published is affected.
 */
export async function raiseException(env: Env, x: RaiseInput): Promise<string | null> {
  const ops = await affected(env.tx, x, env.now);
  if (ops.length === 0) return null;
  const scheduleId = ops[0]!.schedule_id;
  const orderIds = [...new Set(ops.map((o) => o.production_order_id))];
  const existing = await one<{ id: string; status: string; version: number }>(
    env.tx,
    sql`SELECT id, status, version FROM planning.planning_exception WHERE dedupe_key = ${x.dedupe_key}`,
  );
  if (existing) {
    if (!['open', 'acknowledged'].includes(existing.status)) return existing.id;
    await env.tx.execute(sql`
      UPDATE planning.planning_exception SET affected_operation_ids = ${`{${ops.map((o) => o.id).join(',')}}`}::uuid[],
        affected_order_ids = ${`{${orderIds.join(',')}}`}::uuid[], message = ${x.message},
        window_start = ${x.window_start ?? null}, window_end = ${x.window_end ?? null},
        details = ${JSON.stringify(x.details ?? {})}::jsonb, version = version + 1, updated_at = ${env.now}
      WHERE id = ${existing.id}`);
    return existing.id;
  }
  const id = uuid7();
  await env.tx.execute(sql`
    INSERT INTO planning.planning_exception (id, tenant_id, site_id, exception_type, severity, status, dedupe_key, source_type,
      source_event_id, source_reference, resource_type, resource_id, item_id, schedule_id, affected_operation_ids,
      affected_order_ids, window_start, window_end, message, details, version, created_at, updated_at)
    VALUES (${id}, ${env.tenantId}, ${x.site_id}, ${x.exception_type}, ${x.severity}, 'open', ${x.dedupe_key.slice(0, 300)},
      ${x.source_type}, ${x.source_event_id ?? null}, ${x.source_reference ?? null}, ${x.resource_type ?? null},
      ${x.resource_id ?? null}, ${x.item_id ?? null}, ${scheduleId}, ${`{${ops.map((o) => o.id).join(',')}}`}::uuid[],
      ${`{${orderIds.join(',')}}`}::uuid[], ${x.window_start ?? null}, ${x.window_end ?? null}, ${x.message},
      ${JSON.stringify(x.details ?? {})}::jsonb, 1, ${env.now}, ${env.now})
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`);
  const rec = PlanningRecord.of(
    'PlanningException',
    'exception',
    { id, tenant_id: env.tenantId },
    { created: true },
  )
    .transition('raise', null, 'open', env.now, x.message.slice(0, 200))
    .event(
      'raised',
      env.now,
      {
        exception_id: id,
        exception_type: x.exception_type,
        severity: x.severity,
        site_id: x.site_id,
        schedule_id: scheduleId,
        resource_id: x.resource_id ?? null,
        item_id: x.item_id ?? null,
        affected_operations: ops.length,
        affected_order_ids: orderIds,
        message: x.message,
      },
      x.site_id,
    );
  env.sink(rec);
  env.sink(
    PlanningRecord.of('ProductionSchedule', 'schedule', {
      id: scheduleId,
      tenant_id: env.tenantId,
    }).event(
      'at_risk',
      env.now,
      {
        schedule_id: scheduleId,
        site_id: x.site_id,
        exception_id: id,
        exception_type: x.exception_type,
        first_affected_start_at: toDate(ops[0]!.start_at).toISOString(),
        affected_order_ids: orderIds,
        message: x.message,
      },
      x.site_id,
    ),
  );
  if (
    x.exception_type === 'machine_breakdown' ||
    x.exception_type === 'machine_downtime' ||
    x.exception_type === 'maintenance_conflict'
  ) {
    env.sink(
      PlanningRecord.of('PlanningException', 'resource', { id, tenant_id: env.tenantId }).event(
        'conflict_detected',
        env.now,
        {
          exception_id: id,
          site_id: x.site_id,
          resource_id: x.resource_id ?? null,
          schedule_id: scheduleId,
          affected_operations: ops.length,
          message: x.message,
        },
        x.site_id,
      ),
    );
  }
  return id;
}

/** Resolves open exceptions matching a dedupe key prefix (the cause went away). */
export async function resolveByKey(env: Env, prefix: string, resolution: string): Promise<number> {
  const r = await env.tx.execute(sql`
    UPDATE planning.planning_exception SET status = 'resolved', resolved_at = ${env.now}, resolution = ${resolution},
      version = version + 1, updated_at = ${env.now}
    WHERE dedupe_key LIKE ${`${prefix}%`} AND status IN ('open', 'acknowledged')`);
  return r.rowCount ?? 0;
}

export const ExceptionActionCommand = defineCommand({
  type: 'planning.ExceptionAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(EXCEPTION_ACTIONS) })
    .extend(ExceptionActionBody.shape),
  async handle({ id, action, reason }, ctx) {
    const e = await one<ExceptionRow>(
      ctx.tx,
      sql`SELECT * FROM planning.planning_exception WHERE id = ${id} FOR UPDATE`,
    );
    if (!e) throw notFound('EXCEPTION_NOT_FOUND', 'Planning exception not found');
    authorize(ctx.principal, P.EXCEPTION_MANAGE, e.site_id);
    checkVersion(ctx, e.version, 'The exception');
    guard('planning_exception', action, e.status, EXCEPTION_FROM[action]);
    const why = action === 'acknowledge' ? reason?.trim() || null : reasonRequired(reason);
    const to =
      action === 'acknowledge' ? 'acknowledged' : action === 'resolve' ? 'resolved' : 'dismissed';
    await ctx.tx.execute(sql`
      UPDATE planning.planning_exception SET status = ${to},
        ${action === 'acknowledge' ? sql`` : sql`resolved_by = ${ctx.principal.id}, resolved_at = ${ctx.now}, resolution = ${why},`}
        version = version + 1, updated_at = ${ctx.now}
      WHERE id = ${id}`);
    ctx.track(
      PlanningRecord.of('PlanningException', 'exception', e).transition(
        action,
        e.status,
        to,
        ctx.now,
        why,
      ),
    );
    ctx.audit({
      resourceType: 'planning_exception',
      resourceId: id,
      changes: { status: { from: e.status, to } },
    });
    return exceptionView(ctx.tx, id);
  },
});
