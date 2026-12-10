/**
 * Lifecycles (rates, adjustments, downtime, periods) and the event-recording aggregate that the
 * application layer hands to the command bus or an outbox sink.
 */
import type {
  CostAdjustmentAction,
  CostAdjustmentStatus,
  CpDowntimeAction,
  CpDowntimeStatus,
  RateAction,
  RateStatus,
} from '@mom/contracts';
import { AggregateRoot, InvalidStateTransition, type AggregateMeta } from '@mom/kernel';

export function guard<S extends string>(
  from: Record<string, readonly S[]>,
  action: string,
  status: S,
  label: string,
): void {
  if (!(from[action] ?? []).includes(status)) {
    throw new InvalidStateTransition(`Cannot ${action} a ${label} that is ${status}`, {
      code: 'INVALID_STATE_TRANSITION',
      details: { action, status },
    });
  }
}

const actionsOf = <A extends string, S extends string>(table: Record<A, readonly S[]>, s: S): A[] =>
  (Object.keys(table) as A[]).filter((a) => table[a].includes(s));

// -- rates and standard costs ------------------------------------------------------------------------
export const RATE_FROM: Record<RateAction, readonly RateStatus[]> = {
  submit: ['draft', 'rejected'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  retire: ['active', 'draft'],
};
export const RATE_TARGET: Record<RateAction, RateStatus> = {
  submit: 'pending_approval',
  approve: 'active',
  reject: 'rejected',
  retire: 'retired',
};
export const rateActions = (s: RateStatus) => actionsOf(RATE_FROM, s);

// -- adjustments -------------------------------------------------------------------------------------
export const ADJUSTMENT_FROM: Record<CostAdjustmentAction, readonly CostAdjustmentStatus[]> = {
  submit: ['draft'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  cancel: ['draft', 'pending_approval'],
  reverse: ['approved'],
};
export const adjustmentActions = (s: CostAdjustmentStatus, reversed: boolean) =>
  actionsOf(ADJUSTMENT_FROM, s).filter((a) => a !== 'reverse' || !reversed);

// -- downtime ----------------------------------------------------------------------------------------
export const DOWNTIME_FROM: Record<CpDowntimeAction, readonly CpDowntimeStatus[]> = {
  classify: ['open', 'closed'],
  resolve: ['open', 'closed'],
  close: ['open'],
  verify: ['closed'],
};
export const downtimeActions = (s: CpDowntimeStatus) => actionsOf(DOWNTIME_FROM, s);

// -- aggregate ---------------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string): AggregateMeta {
  const key = `${aggregateType}|${entity}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.cost_performance.${entity}`, publishesState: false };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a cost-performance row: `entity` is the event entity (production_cost,
 * machine_performance, downtime_event, cost_allocation, cost_rate, cost_adjustment, cost_period,
 * data_quality). Rows are persisted with SQL; this records events and transitions.
 */
export class CostRecord extends AggregateRoot {
  readonly meta: AggregateMeta;

  private constructor(
    aggregateType: string,
    entity: string,
    id: string,
    tenantId: string,
    version: number,
  ) {
    super(id, tenantId, version);
    this.meta = meta(aggregateType, entity);
  }

  static of(
    aggregateType: string,
    entity: string,
    row: { id: string; tenant_id: string; version?: number },
    options: { created?: boolean } = {},
  ): CostRecord {
    const r = new CostRecord(aggregateType, entity, row.id, row.tenant_id, row.version ?? 1);
    if (options.created) r.markNew();
    return r;
  }

  event(name: string, at: Date, data: unknown, siteId: string | null = null): this {
    this.recordEvent(name, at, data, { siteId });
    return this;
  }

  transition(
    action: string,
    from: string | null,
    to: string,
    at: Date,
    reason: string | null = null,
  ): this {
    this.recordTransition(action, from, to, at, reason);
    return this;
  }
}
