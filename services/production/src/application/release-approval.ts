/**
 * Release approval (docs/DEV_SECTIONS/J-workflow-approval-management.md §13.1, docs/09 Saga 4).
 *
 * With the production policy's `release_requires_approval`, `release` on a planned order runs
 * every release check and stores a pending release request instead of releasing. The request is
 * decided by a Production approver (`approval_engine = 'module'`: production.order.release, not
 * the requester) or by Workflow & Approval (`'workflow'`: the request is published to the
 * workflow service and its outcome comes back on the request events). Approval re-checks and
 * releases in the approver's name; when the re-check fails the request becomes `failed` with
 * the reason. Leaving `planned` (cancel, …) cancels the pending request.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  PRODUCTION_EVENTS,
  ReleaseDecisionBody,
  UpdateProductionPolicyBody,
  workflowSubmissionEvent,
  WorkflowOutcomeData,
  type CloudEvent,
  type ProductionPolicy,
  type ReleaseRequest,
  type ReleaseRequestStatus,
} from '@mom/contracts';
import {
  AggregateRoot,
  DomainError,
  InvalidStateTransition,
  PermissionDenied,
  uuid7,
  ValidationFailed,
  VersionConflict,
  type AggregateMeta,
} from '@mom/kernel';
import {
  appendAggregates,
  defineCommand,
  type Actor,
  type CommandContext,
  type Database,
  type Principal,
  type Queryable,
  type Tx,
} from '@mom/service-kit';
import { ORDER_LIFECYCLE } from '../domain/order';
import {
  OrderRepository,
  SnapshotRepository,
  WorkOrderRepository,
} from '../infrastructure/repositories';
import { authorize, loadExecution, PERMISSIONS, saveExecution } from './common';
import { nextNumber, releaseOrder } from './orders';

export const CONFIG_MANAGE = 'production.config.manage';
const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';

// -- records (events of the request and messages to the workflow service) -----------------------
const metas = new Map<string, AggregateMeta>();
class Message extends AggregateRoot {
  readonly meta: AggregateMeta;
  constructor(entity: 'production_order' | 'workflow_request', id: string, tenantId: string) {
    super(id, tenantId, 1);
    let m = metas.get(entity);
    if (!m) {
      m = {
        aggregateType: entity === 'production_order' ? 'ProductionOrder' : 'WorkflowRequest',
        eventPrefix: `mom.production.${entity}`,
        publishesState: false,
      };
      metas.set(entity, m);
    }
    this.meta = m;
  }
  event(type: string, at: Date, data: unknown, siteId: string): this {
    const name = type.replace(`${this.meta.eventPrefix}.`, '').replace(/\.v\d+$/, '');
    this.recordEvent(name, at, data, { siteId });
    return this;
  }
}

// -- policy --------------------------------------------------------------------------------------
interface PolicyRow {
  release_requires_approval: boolean;
  approval_engine: 'module' | 'workflow';
  version: number;
  updated_at: unknown;
}

export async function loadPolicy(db: Queryable): Promise<PolicyRow> {
  const r = await first<PolicyRow>(
    db,
    sql`SELECT release_requires_approval, approval_engine, version, updated_at FROM production.production_policy LIMIT 1`,
  );
  return (
    r ?? {
      release_requires_approval: false,
      approval_engine: 'module',
      version: 0,
      updated_at: null,
    }
  );
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export const policyView = (p: PolicyRow): ProductionPolicy => ({
  release_requires_approval: p.release_requires_approval,
  approval_engine: p.approval_engine,
  version: p.version,
  updated_at: iso(p.updated_at),
});

export const PutProductionPolicy = defineCommand({
  type: 'production.PutPolicy.v1',
  permission: CONFIG_MANAGE,
  schema: UpdateProductionPolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    const expected = ctx.meta.expectedVersion;
    if (expected !== null && expected !== undefined && expected !== current.version) {
      throw new VersionConflict('The production policy was modified', {
        details: { expected_version: expected, current_version: current.version },
      });
    }
    const next = {
      release_requires_approval: b.release_requires_approval ?? current.release_requires_approval,
      approval_engine: b.approval_engine ?? current.approval_engine,
    };
    await ctx.tx.execute(sql`
      INSERT INTO production.production_policy (tenant_id, release_requires_approval, approval_engine, version,
        updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${next.release_requires_approval}, ${next.approval_engine}, ${current.version + 1},
        ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET release_requires_approval = EXCLUDED.release_requires_approval,
        approval_engine = EXCLUDED.approval_engine, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by`);
    ctx.audit({
      resourceType: 'production_policy',
      resourceId: ctx.tenantId,
      changes: {
        release_requires_approval: {
          from: current.release_requires_approval,
          to: next.release_requires_approval,
        },
        approval_engine: { from: current.approval_engine, to: next.approval_engine },
      },
    });
    return policyView(await loadPolicy(ctx.tx));
  },
});

// -- release requests ----------------------------------------------------------------------------
interface ReleaseRow {
  id: string;
  tenant_id: string;
  site_id: string;
  order_id: string;
  request_number: string;
  status: ReleaseRequestStatus;
  engine: 'module' | 'workflow';
  reason: string | null;
  requested_by: string;
  requested_at: unknown;
  decided_by: string | null;
  decided_at: unknown;
  outcome_reason: string | null;
  version: number;
}

async function first<T>(db: Queryable, query: ReturnType<typeof sql>): Promise<T | null> {
  const res = (await db.execute(query)) as unknown as { rows?: T[] } | T[];
  const list = Array.isArray(res) ? res : (res.rows ?? []);
  return list[0] ?? null;
}

const awaiting = (db: Queryable, orderId: string, lock = false) =>
  first<ReleaseRow>(
    db,
    sql`SELECT * FROM production.release_request WHERE order_id = ${orderId} AND status = 'awaiting_approval'
        ${lock ? sql`FOR UPDATE` : sql``}`,
  );

function check(r: ReleaseRow, principal: Principal): { ok: boolean; reason: string | null } {
  if (r.status !== 'awaiting_approval') return { ok: false, reason: null };
  if (r.engine === 'workflow') return { ok: false, reason: 'Decided in Workflow & Approval' };
  if (!principal.can(PERMISSIONS.ORDER_RELEASE, r.site_id)) {
    return { ok: false, reason: `Missing permission ${PERMISSIONS.ORDER_RELEASE}` };
  }
  if (r.requested_by === principal.id) {
    return { ok: false, reason: 'The requester cannot approve their own release' };
  }
  return { ok: true, reason: null };
}

async function view(db: Queryable, r: ReleaseRow, principal: Principal): Promise<ReleaseRequest> {
  const o = await first<{ order_number: string }>(
    db,
    sql`SELECT order_number FROM production.production_order WHERE id = ${r.order_id}`,
  );
  const c = check(r, principal);
  return {
    id: r.id,
    site_id: r.site_id,
    order_id: r.order_id,
    order_number: o?.order_number ?? '?',
    request_number: r.request_number,
    status: r.status,
    engine: r.engine,
    reason: r.reason,
    requested_by: r.requested_by,
    requested_at: iso(r.requested_at)!,
    decided_by: r.decided_by,
    decided_at: iso(r.decided_at),
    outcome_reason: r.outcome_reason,
    can_decide: c.ok,
    blocked_reason: c.reason,
    version: r.version,
  };
}

/** The order's latest release request (null when it never needed one). */
export async function latestReleaseRequest(db: Queryable, orderId: string, principal: Principal) {
  const r = await first<ReleaseRow>(
    db,
    sql`SELECT * FROM production.release_request WHERE order_id = ${orderId}
        ORDER BY requested_at DESC, id DESC LIMIT 1`,
  );
  return r ? view(db, r, principal) : null;
}

const requestData = (r: ReleaseRow, orderNumber: string, extra: Record<string, unknown> = {}) => ({
  release_request_id: r.id,
  request_number: r.request_number,
  order_id: r.order_id,
  order_number: orderNumber,
  site_id: r.site_id,
  status: r.status,
  engine: r.engine,
  requested_by: r.requested_by,
  ...extra,
});

function toWorkflow(
  r: ReleaseRow,
  tenantId: string,
  at: Date,
  name: 'submitted' | 'withdrawn' | 'executed',
  data: Record<string, unknown>,
) {
  return new Message('workflow_request', r.order_id, tenantId).event(
    workflowSubmissionEvent('production', name),
    at,
    { source_module: 'production', source_request_key: r.id, ...data },
    r.site_id,
  );
}

type Exec = Awaited<ReturnType<typeof loadExecution>>;

/**
 * `release` on an order that needs approval: every release check now, then the pending request
 * (one per order). The order stays planned.
 */
export async function requestRelease(
  ctx: CommandContext,
  exec: Exec,
  reason: string | null,
  policy: PolicyRow,
): Promise<void> {
  const { order } = exec;
  if (await awaiting(ctx.tx, order.id)) {
    throw new InvalidStateTransition(`Order ${order.orderNumber} already awaits release approval`, {
      code: 'RELEASE_PENDING',
    });
  }
  await releaseOrder(ctx.tx, exec, ctx.now, ctx.principal.id, reason, { checkOnly: true });
  const id = uuid7();
  const number = await nextNumber(ctx, 'RR');
  await ctx.tx.execute(sql`
    INSERT INTO production.release_request (id, tenant_id, site_id, order_id, request_number, status, engine,
      reason, requested_by, requested_at, version)
    VALUES (${id}, ${ctx.tenantId}, ${order.siteId}, ${order.id}, ${number}, 'awaiting_approval',
      ${policy.approval_engine}, ${reason}, ${ctx.principal.id}, ${ctx.now}, 1)`);
  const r = (await first<ReleaseRow>(
    ctx.tx,
    sql`SELECT * FROM production.release_request WHERE id = ${id}`,
  ))!;
  ctx.track(
    new Message('production_order', order.id, ctx.tenantId).event(
      PRODUCTION_EVENTS.ORDER_RELEASE_REQUESTED,
      ctx.now,
      requestData(r, order.orderNumber, { reason }),
      order.siteId,
    ),
  );
  if (r.engine === 'workflow') {
    ctx.track(
      toWorkflow(r, ctx.tenantId, ctx.now, 'submitted', {
        source_type: 'production_order',
        source_id: order.id,
        source_reference: order.orderNumber,
        site_id: order.siteId,
        category: 'production',
        request_type: 'order_release',
        title: `Release ${order.orderNumber} (${order.itemCode})`.slice(0, 200),
        description: reason,
        requester_id: ctx.principal.id,
        priority: order.priority <= 10 ? 'high' : 'normal',
        context: {
          order_number: order.orderNumber,
          item_id: order.itemId,
          item_code: order.itemCode,
          planned_quantity: order.plannedQuantity.toFixed(),
          order_priority: order.priority,
          planned_start_at: order.plannedStartAt?.toISOString() ?? null,
          planned_end_at: order.plannedEndAt?.toISOString() ?? null,
          release_request_number: number,
        },
      }),
    );
  }
  ctx.audit({
    resourceType: 'release_request',
    resourceId: id,
    changes: { status: { from: null, to: 'awaiting_approval' } },
  });
}

async function close(
  db: Queryable,
  r: ReleaseRow,
  status: ReleaseRequestStatus,
  by: string | null,
  at: Date,
  why: string | null,
) {
  await db.execute(sql`
    UPDATE production.release_request SET status = ${status}, decided_by = ${by}, decided_at = ${at},
      outcome_reason = ${why}, version = version + 1
    WHERE id = ${r.id}`);
  return { ...r, status, decided_by: by, outcome_reason: why, version: r.version + 1 };
}

const closedEvent = (r: ReleaseRow, tenantId: string, at: Date, orderNumber: string) =>
  new Message('production_order', r.order_id, tenantId).event(
    PRODUCTION_EVENTS.ORDER_RELEASE_REQUEST_CLOSED,
    at,
    requestData(r, orderNumber, { decided_by: r.decided_by, outcome_reason: r.outcome_reason }),
    r.site_id,
  );

/** The order left `planned` some other way: its awaiting request no longer applies. */
export async function cancelAwaitingRelease(ctx: CommandContext, orderId: string, why: string) {
  const r = await awaiting(ctx.tx, orderId, true);
  if (!r) return;
  const after = await close(ctx.tx, r, 'cancelled', ctx.principal.id, ctx.now, why);
  const o = await new OrderRepository(ctx.tx).get(orderId);
  ctx.track(closedEvent(after, ctx.tenantId, ctx.now, o.orderNumber));
  if (r.engine === 'workflow') {
    ctx.track(toWorkflow(r, ctx.tenantId, ctx.now, 'withdrawn', { reason: why }));
  }
}

/** POST /production-orders/{id}/release-request/approve | reject | cancel. */
export const ReleaseRequestAction = defineCommand({
  type: 'production.ReleaseRequestAction.v1',
  permission: null,
  schema: z
    .object({ order_id: z.uuid(), action: z.enum(['approve', 'reject', 'cancel']) })
    .extend(ReleaseDecisionBody.shape),
  async handle({ order_id, action, comments }, ctx) {
    const r = await awaiting(ctx.tx, order_id, true);
    if (!r) {
      throw new InvalidStateTransition('The order has no release request awaiting approval', {
        code: 'NO_RELEASE_REQUEST',
      });
    }
    const expected = ctx.meta.expectedVersion;
    if (expected !== null && expected !== undefined && expected !== r.version) {
      throw new VersionConflict(`Release request ${r.request_number} was modified`, {
        details: { expected_version: expected, current_version: r.version },
      });
    }
    const why = comments?.trim() || null;
    if (action === 'cancel') {
      if (r.requested_by !== ctx.principal.id) authorize(ctx, PERMISSIONS.ORDER_RELEASE, r.site_id);
      await cancelAwaitingRelease(ctx, order_id, why ?? 'Release request cancelled');
      ctx.audit({ resourceType: 'release_request', resourceId: r.id });
      return (await latestReleaseRequest(ctx.tx, order_id, ctx.principal))!;
    }
    if (r.engine === 'workflow') {
      throw new InvalidStateTransition(
        `Release request ${r.request_number} is decided in Workflow & Approval`,
        { code: 'APPROVAL_IN_WORKFLOW' },
      );
    }
    authorize(ctx, PERMISSIONS.ORDER_RELEASE, r.site_id);
    if (r.requested_by === ctx.principal.id) {
      throw new PermissionDenied('The requester cannot approve their own release', {
        code: 'SELF_APPROVAL',
      });
    }
    const exec = await loadExecution(ctx.tx, order_id);
    if (action === 'reject') {
      if (!why) {
        throw new ValidationFailed('A reason is required to reject a release', {
          code: 'REASON_REQUIRED',
          violations: [{ field: 'comments', message: 'Required', code: 'REQUIRED' }],
        });
      }
      const after = await close(ctx.tx, r, 'rejected', ctx.principal.id, ctx.now, why);
      ctx.track(closedEvent(after, ctx.tenantId, ctx.now, exec.order.orderNumber));
    } else {
      ORDER_LIFECYCLE.target(exec.order.status, 'release');
      await releaseOrder(ctx.tx, exec, ctx.now, ctx.principal.id, r.reason ?? why);
      await saveExecution(ctx, exec);
      const after = await close(ctx.tx, r, 'released', ctx.principal.id, ctx.now, why);
      ctx.track(closedEvent(after, ctx.tenantId, ctx.now, exec.order.orderNumber));
    }
    ctx.audit({
      resourceType: 'release_request',
      resourceId: r.id,
      changes: { status: { from: r.status, to: action === 'approve' ? 'released' : 'rejected' } },
    });
    return (await latestReleaseRequest(ctx.tx, order_id, ctx.principal))!;
  },
});

// -- Workflow & Approval outcome (consumer) ------------------------------------------------------
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Applies a Workflow & Approval outcome to the release request it was raised for: approved →
 * re-check and release in the final approver's name (or `failed` with the reason); otherwise the
 * request is rejected (rejected, returned) or cancelled. Stale and repeated outcomes change
 * nothing.
 */
export async function onReleaseOutcome(event: CloudEvent, tx: Tx, db: Database): Promise<void> {
  const parsed = WorkflowOutcomeData.safeParse(event.data);
  if (!parsed.success) return;
  const d = parsed.data;
  if (d.source_module !== 'production' || !d.source_request_key) return;
  if (!UUID.test(d.source_request_key)) return;
  const r = await first<ReleaseRow>(
    tx,
    sql`SELECT * FROM production.release_request WHERE id = ${d.source_request_key} FOR UPDATE`,
  );
  if (!r || r.status !== 'awaiting_approval' || r.engine !== 'workflow') return;
  const now = new Date();
  const by = d.decided_by ?? SYSTEM_USER;
  const actor: Actor = {
    type: 'system',
    id: SYSTEM_USER,
    name: 'workflow-outcome',
    onbehalfof: by,
  };
  const options = {
    tenantId: event.tenantid,
    actor,
    actorId: by,
    correlationId: event.correlationid ?? undefined,
  };
  const why = d.reason?.trim() || `${d.outcome} in Workflow & Approval (${d.request_number})`;
  const order = await new OrderRepository(tx).get(r.order_id);
  const out: AggregateRoot[] = [];
  if (d.outcome === 'approved') {
    try {
      await tx.transaction(async (sp) => {
        const exec = await loadExecution(sp, r.order_id);
        ORDER_LIFECYCLE.target(exec.order.status, 'release');
        await releaseOrder(sp, exec, now, by, r.reason ?? why);
        await new OrderRepository(sp).save(exec.order);
        const snapshots = new SnapshotRepository(sp);
        for (const op of exec.operations) await snapshots.saveOperation(op);
        const workOrders = new WorkOrderRepository(sp);
        for (const wo of exec.workOrders) await workOrders.save(wo);
        await appendAggregates(
          sp,
          db.platform,
          [exec.order, ...exec.operations, ...exec.workOrders],
          options,
          now,
        );
        const after = await close(sp, r, 'released', by, now, null);
        out.push(closedEvent(after, event.tenantid, now, exec.order.orderNumber));
      });
      out.push(
        toWorkflow(r, event.tenantid, now, 'executed', {
          status: 'executed',
          reference: order.orderNumber,
        }),
      );
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      const after = await close(tx, r, 'failed', by, now, error.message);
      out.length = 0;
      out.push(
        closedEvent(after, event.tenantid, now, order.orderNumber),
        toWorkflow(r, event.tenantid, now, 'executed', {
          status: 'failed',
          reference: order.orderNumber,
          details: error.message,
        }),
      );
    }
  } else {
    const status: ReleaseRequestStatus =
      d.outcome === 'rejected' || d.outcome === 'returned' ? 'rejected' : 'cancelled';
    const after = await close(tx, r, status, d.decided_by ?? null, now, why);
    out.push(closedEvent(after, event.tenantid, now, order.orderNumber));
    if (d.outcome === 'returned') {
      out.push(
        toWorkflow(r, event.tenantid, now, 'withdrawn', {
          reason: 'Returned: request the release again when ready',
        }),
      );
    }
  }
  await appendAggregates(tx, db.platform, out, options, now);
}
