/**
 * Quality lifecycles (plan §4.1, §4.2, §4.5, §4.6, §4.7, §4.9) and the event-recording aggregate
 * that quality commands hand to the command bus.
 *
 * Each lifecycle is a table of allowed source states per action plus a target, so a refused
 * action always answers INVALID_STATE_TRANSITION with the allowed source states.
 */
import type {
  ApprovalSubject,
  BatchDecisionType,
  BatchQualityStatus,
  CapaStatus,
  Disposition,
  InspectionStatus,
  NcrStatus,
  PlanVersionStatus,
  QualitySeverity,
  StockStatus,
} from '@mom/contracts';
import { AggregateRoot, InvalidStateTransition, type AggregateMeta } from '@mom/kernel';

/** Refuse `action` unless `from` is one of `allowed`. */
export function guard<S extends string>(
  entity: string,
  action: string,
  from: S,
  allowed: readonly S[],
): void {
  if (!allowed.includes(from)) {
    throw new InvalidStateTransition(
      `Cannot ${action.replace(/_/g, ' ')} a ${entity} in state ${from.replace(/_/g, ' ')}`,
      { details: { entity, action, from, allowed_from: [...allowed].sort() } },
    );
  }
}

// -- plan versions -------------------------------------------------------------------------------
export type PlanVersionAction = 'submit' | 'approve' | 'reject' | 'retire' | 'edit' | 'discard';
export const PLAN_VERSION_FROM: Record<PlanVersionAction, readonly PlanVersionStatus[]> = {
  submit: ['draft'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  retire: ['active'],
  edit: ['draft'],
  discard: ['draft'],
};

// -- inspections ---------------------------------------------------------------------------------
export type InspectionAction =
  'start' | 'record' | 'retest' | 'submit' | 'review' | 'request_changes' | 'cancel' | 'reinspect';
export const INSPECTION_FROM: Record<InspectionAction, readonly InspectionStatus[]> = {
  start: ['planned'],
  record: ['planned', 'in_progress'],
  retest: ['in_progress'],
  submit: ['in_progress'],
  review: ['submitted'],
  request_changes: ['submitted'],
  cancel: ['planned', 'in_progress'],
  reinspect: ['completed'],
};
export const OPEN_INSPECTION: readonly InspectionStatus[] = ['planned', 'in_progress', 'submitted'];

export function inspectionActions(status: InspectionStatus): InspectionAction[] {
  return (Object.keys(INSPECTION_FROM) as InspectionAction[]).filter((a) =>
    INSPECTION_FROM[a].includes(status),
  );
}

// -- NCR -----------------------------------------------------------------------------------------
/** User actions plus the steps driven by recorded data (root cause, disposition, verification). */
export type NcrStep =
  | 'submit'
  | 'review'
  | 'reject'
  | 'require_containment'
  | 'investigate'
  | 'root_cause'
  | 'disposition'
  | 'ready_for_verification'
  | 'verify'
  | 'verify_failed'
  | 'close'
  | 'reopen';

export const NCR_FROM: Record<NcrStep, readonly NcrStatus[]> = {
  submit: ['draft'],
  review: ['reported'],
  reject: ['reported', 'under_review'],
  require_containment: ['under_review'],
  investigate: ['under_review', 'containment_required'],
  root_cause: ['under_investigation', 'awaiting_disposition'],
  disposition: ['awaiting_disposition'],
  ready_for_verification: ['corrective_action_required'],
  verify: ['pending_verification'],
  verify_failed: ['pending_verification'],
  close: ['resolved'],
  reopen: ['closed'],
};

export const NCR_TARGET: Record<Exclude<NcrStep, 'disposition'>, NcrStatus> = {
  submit: 'reported',
  review: 'under_review',
  reject: 'rejected',
  require_containment: 'containment_required',
  investigate: 'under_investigation',
  root_cause: 'awaiting_disposition',
  ready_for_verification: 'pending_verification',
  verify: 'resolved',
  verify_failed: 'under_investigation',
  close: 'closed',
  reopen: 'under_investigation',
};

/** Disposition decided: CAPA required → corrective_action_required, else pending_verification. */
export const ncrAfterDisposition = (requiresCapa: boolean): NcrStatus =>
  requiresCapa ? 'corrective_action_required' : 'pending_verification';

/** Actions the NCR page offers in a state (permissions are checked by the command). */
export const NCR_USER_ACTIONS: readonly NcrStep[] = [
  'submit',
  'review',
  'reject',
  'require_containment',
  'investigate',
  'root_cause',
  'disposition',
  'ready_for_verification',
  'verify',
  'close',
  'reopen',
];
export const ncrActions = (status: NcrStatus): NcrStep[] =>
  NCR_USER_ACTIONS.filter((a) => NCR_FROM[a].includes(status));

export const OPEN_NCR: readonly NcrStatus[] = [
  'draft',
  'reported',
  'under_review',
  'containment_required',
  'under_investigation',
  'awaiting_disposition',
  'corrective_action_required',
  'pending_verification',
];

// -- CAPA ----------------------------------------------------------------------------------------
export type CapaStep =
  | 'submit'
  | 'start_investigation'
  | 'plan_actions'
  | 'actions_done'
  | 'verify_effective'
  | 'verify_not_effective'
  | 'cancel'
  | 'reopen';

export const CAPA_FROM: Record<CapaStep, readonly CapaStatus[]> = {
  submit: ['draft'],
  start_investigation: ['open'],
  plan_actions: ['investigating'],
  actions_done: ['actions_in_progress'],
  verify_effective: ['pending_verification'],
  verify_not_effective: ['pending_verification'],
  cancel: ['draft', 'open', 'investigating', 'actions_in_progress'],
  reopen: ['closed'],
};

export const CAPA_TARGET: Record<CapaStep, CapaStatus> = {
  submit: 'open',
  start_investigation: 'investigating',
  plan_actions: 'actions_in_progress',
  actions_done: 'pending_verification',
  verify_effective: 'closed',
  verify_not_effective: 'actions_in_progress',
  cancel: 'cancelled',
  reopen: 'actions_in_progress',
};

const CAPA_USER_ACTIONS: readonly CapaStep[] = [
  'submit',
  'start_investigation',
  'plan_actions',
  'verify_effective',
  'cancel',
  'reopen',
];
export const capaActions = (status: CapaStatus): string[] =>
  CAPA_USER_ACTIONS.filter((a) => CAPA_FROM[a].includes(status)).map((a) =>
    a === 'verify_effective' ? 'verify' : a,
  );

export const OPEN_CAPA: readonly CapaStatus[] = [
  'draft',
  'open',
  'investigating',
  'actions_in_progress',
  'pending_verification',
];

// -- batch decisions -----------------------------------------------------------------------------
const ALL_BATCH: readonly BatchQualityStatus[] = [
  'awaiting_inspection',
  'on_hold',
  'quarantined',
  'accepted',
  'conditional_acceptance',
  'rework_required',
  'rejected',
  'released',
];

export interface DecisionRule {
  from: readonly BatchQualityStatus[];
  to: BatchQualityStatus;
  /** Inventory lot status the decision instructs; null = inventory unchanged. */
  inventory: StockStatus | null;
  /** Approval subject whose levels apply; null = immediate. */
  approval: ApprovalSubject | null;
  permission: string;
}

/** Plan §4.7. */
export const BATCH_DECISIONS: Record<BatchDecisionType, DecisionRule> = {
  awaiting_inspection: {
    from: ALL_BATCH.filter((s) => s !== 'released' && s !== 'rejected'),
    to: 'awaiting_inspection',
    inventory: 'inspection',
    approval: null,
    permission: 'quality.batch.hold',
  },
  hold: {
    from: ALL_BATCH,
    to: 'on_hold',
    inventory: 'blocked',
    approval: null,
    permission: 'quality.batch.hold',
  },
  quarantine: {
    from: ALL_BATCH,
    to: 'quarantined',
    inventory: 'quarantine',
    approval: null,
    permission: 'quality.batch.hold',
  },
  accept: {
    from: ['awaiting_inspection'],
    to: 'accepted',
    inventory: null,
    approval: null,
    permission: 'quality.inspection.execute',
  },
  release: {
    from: ['accepted', 'conditional_acceptance', 'on_hold', 'quarantined', 'awaiting_inspection'],
    to: 'released',
    inventory: 'available',
    approval: 'batch_release',
    permission: 'quality.batch.release',
  },
  conditional_accept: {
    from: ['awaiting_inspection', 'on_hold', 'quarantined'],
    to: 'conditional_acceptance',
    inventory: 'available',
    approval: 'deviation',
    permission: 'quality.batch.release',
  },
  rework: {
    from: ALL_BATCH.filter((s) => s !== 'released'),
    to: 'rework_required',
    inventory: 'blocked',
    approval: 'batch_rework',
    permission: 'quality.batch.reject',
  },
  reject: {
    from: ALL_BATCH,
    to: 'rejected',
    inventory: 'rejected',
    approval: 'batch_reject',
    permission: 'quality.batch.reject',
  },
};

/** Refuse a decision from the wrong status, and a decision to the status the batch already has. */
export function checkDecision(
  current: BatchQualityStatus,
  decision: BatchDecisionType,
): DecisionRule {
  const rule = BATCH_DECISIONS[decision];
  if (current === rule.to) {
    throw new InvalidStateTransition(`The batch is already ${current.replace(/_/g, ' ')}`, {
      code: 'NO_CHANGE',
      details: { entity: 'batch', action: decision, from: current },
    });
  }
  guard('batch', decision, current, rule.from);
  return rule;
}

/** Batch decision implied by an NCR disposition on its affected lots (plan §4.5). */
export const DISPOSITION_DECISION: Record<Disposition, BatchDecisionType | null> = {
  use_as_is: 'conditional_accept',
  conditional_acceptance: 'conditional_accept',
  rework: 'rework',
  repair: 'rework',
  scrap: 'reject',
  return_to_supplier: 'reject',
  regrade: null,
};

/** Approval subject per decision type (for the approval request). */
export const APPROVAL_PERMISSION: Record<ApprovalSubject, string> = {
  batch_release: 'quality.batch.release',
  batch_reject: 'quality.batch.reject',
  batch_rework: 'quality.batch.reject',
  deviation: 'quality.ncr.disposition',
  ncr_disposition: 'quality.ncr.disposition',
};

export const SEVERITY_RANK: Record<QualitySeverity, number> = {
  critical: 0,
  major: 1,
  minor: 2,
  cosmetic: 3,
};

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string): AggregateMeta {
  const key = `${aggregateType}|${entity}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.quality.${entity}`, publishesState: false };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a quality row: `entity` is the event entity (inspection, defect,
 * non_conformance, capa, batch, approval, plan, measurement). Rows are persisted with SQL by the
 * application layer; this records events and transitions for the command bus (or an OutboxSink in
 * consumers and jobs).
 */
export class QualityRecord extends AggregateRoot {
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
  ): QualityRecord {
    const r = new QualityRecord(aggregateType, entity, row.id, row.tenant_id, row.version ?? 1);
    if (options.created) r.markNew();
    return r;
  }

  /** `type` is a full event type of this record's entity (QUALITY_EVENTS) or its short name. */
  event(type: string, at: Date, data: unknown, siteId: string | null = null): this {
    let name = type;
    if (type.startsWith('mom.')) {
      const prefix = `${this.meta.eventPrefix}.`;
      const m = /^(.*)\.v(\d+)$/.exec(type);
      if (!type.startsWith(prefix) || !m) {
        throw new Error(`Event ${type} does not belong to ${this.meta.eventPrefix}`);
      }
      name = m[1]!.slice(prefix.length);
    }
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
