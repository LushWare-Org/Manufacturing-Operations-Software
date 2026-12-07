/**
 * Batch (lot) quality (plan §4.7, §8.3): the quality status of a lot at a plant, the append-only
 * decision history and the inventory instruction contract.
 *
 * A decision with an inventory target publishes `batch.disposition_instructed` (instruction id =
 * decision id); inventory applies the status and answers `lot.quality_instruction_processed`.
 * Quality never writes stock. Unanswered instructions are re-sent (same id) by the maintenance job
 * and fail after the policy's attempts; refusals are kept with inventory's code; a status change
 * made directly in inventory that contradicts the decision marks the batch `diverged`.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BatchActionBody,
  QUALITY_EVENTS,
  type BatchActionResult,
  type BatchDecision,
  type BatchDecisionType,
  type BatchHistory,
  type BatchInstructionData,
  type BatchListQuery,
  type BatchQuality,
  type BatchQualityStatus,
  type InspectionResult,
  type LotQualitySummary,
  type QualityInstructionProcessedData,
  type StockStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type CommandContext,
  type Queryable,
} from '@mom/service-kit';
import { BATCH_DECISIONS, checkDecision, QualityRecord } from '../domain/rules';
import { escapeLike, iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import { cancelPendingApprovals, levelsFor, requestApproval } from './approvals';
import {
  authorize,
  conflict,
  csv,
  findItems,
  findLots,
  guardedUpdate,
  inList,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  requireActiveSite,
  requireLot,
  type LotRow,
  type PolicyRow,
} from './common';
import { commandEnv, type Env } from './events';

// -- rows ----------------------------------------------------------------------------------------
export interface BatchRow {
  id: string;
  tenant_id: string;
  site_id: string;
  lot_id: string;
  item_id: string;
  lot_number: string;
  quality_status: BatchQualityStatus;
  status_reason: string | null;
  plan_missing: boolean;
  last_inspection_id: string | null;
  last_decision_id: string | null;
  inventory_status: StockStatus | null;
  sync_status: BatchQuality['sync_status'];
  version: number;
  updated_at: unknown;
}

export interface DecisionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  batch_id: string;
  lot_id: string;
  decision: BatchDecisionType;
  from_status: BatchQualityStatus | null;
  to_status: BatchQualityStatus;
  reason: string;
  inspection_id: string | null;
  ncr_id: string | null;
  approval_request_id: string | null;
  decided_by: string;
  decided_at: unknown;
  inventory_target: StockStatus | null;
  instruction_status: BatchDecision['instruction_status'];
  instruction_attempts: number;
  instruction_sent_at: unknown;
  instruction_completed_at: unknown;
  instruction_error_code: string | null;
  instruction_error: string | null;
  inventory_movement_ids: string[];
  version: number;
}

export const batchRow = (db: Queryable, id: string) =>
  one<BatchRow>(db, sql`SELECT * FROM quality.batch_quality WHERE id = ${id}`);

export const batchByLot = (db: Queryable, siteId: string, lotId: string) =>
  one<BatchRow>(
    db,
    sql`SELECT * FROM quality.batch_quality WHERE site_id = ${siteId} AND lot_id = ${lotId}`,
  );

const decisionRow = (db: Queryable, id: string) =>
  one<DecisionRow>(db, sql`SELECT * FROM quality.batch_decision WHERE id = ${id}`);

/** Quality status a new batch starts with, derived from the lot's inventory status. */
const INITIAL: Record<StockStatus, BatchQualityStatus> = {
  available: 'released',
  inspection: 'awaiting_inspection',
  quarantine: 'quarantined',
  blocked: 'on_hold',
  rejected: 'rejected',
};

/**
 * The batch of `lot` at the plant, created when missing (status from `status`, else from the lot's
 * inventory status). Concurrent creators meet the unique (tenant, site, lot) constraint: the loser
 * reads the winner's row.
 */
export async function ensureBatch(
  env: Env,
  siteId: string,
  lot: Pick<LotRow, 'id' | 'item_id' | 'lot_number' | 'inventory_status'>,
  options: { status?: BatchQualityStatus; plan_missing?: boolean } = {},
): Promise<BatchRow> {
  const existing = await batchByLot(env.tx, siteId, lot.id);
  if (existing) {
    if (options.plan_missing !== undefined && existing.plan_missing !== options.plan_missing) {
      await env.tx.execute(
        sql`UPDATE quality.batch_quality SET plan_missing = ${options.plan_missing} WHERE id = ${existing.id}`,
      );
      existing.plan_missing = options.plan_missing;
    }
    return existing;
  }
  const status =
    options.status ??
    INITIAL[(lot.inventory_status as StockStatus | null) ?? 'inspection'] ??
    'awaiting_inspection';
  await env.tx.execute(sql`
    INSERT INTO quality.batch_quality (id, tenant_id, site_id, lot_id, item_id, lot_number, quality_status,
      plan_missing, inventory_status, sync_status, version, created_at, updated_at, created_by, updated_by)
    VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${lot.id}, ${lot.item_id}, ${lot.lot_number}, ${status},
      ${options.plan_missing ?? false}, ${lot.inventory_status ?? null}, 'in_sync', 1, ${env.now}, ${env.now},
      ${env.userId}, ${env.userId})
    ON CONFLICT (tenant_id, site_id, lot_id) DO NOTHING`);
  return (await batchByLot(env.tx, siteId, lot.id))!;
}

/** Lock the batch row for a decision. */
async function lockBatch(env: Env, id: string): Promise<BatchRow> {
  const b = await one<BatchRow>(
    env.tx,
    sql`SELECT * FROM quality.batch_quality WHERE id = ${id} FOR UPDATE`,
  );
  if (!b) throw notFound('BATCH_NOT_FOUND', 'Batch not found');
  return b;
}

// -- release blockers ----------------------------------------------------------------------------
/**
 * Why releasing the lot is refused (plan §2.4 #10): an open critical or major NCR whose
 * disposition is not decided, or a failed latest inspection without a decided NCR disposition.
 * Conditional acceptance is the disposition itself and is blocked only by an open critical NCR.
 */
export async function releaseBlocker(
  db: Queryable,
  batch: BatchRow,
  decision: BatchDecisionType,
): Promise<string | null> {
  if (decision !== 'release' && decision !== 'conditional_accept') return null;
  const severities = decision === 'release' ? ['critical', 'major'] : ['critical'];
  const ncr = await one<{ ncr_number: string; severity: string }>(
    db,
    sql`SELECT n.ncr_number, n.severity FROM quality.non_conformance n
        WHERE n.status IN ('draft', 'reported', 'under_review', 'containment_required', 'under_investigation',
                           'awaiting_disposition', 'corrective_action_required', 'pending_verification')
          AND n.disposition_status <> 'decided' AND ${inList(sql`n.severity`, severities)}
          AND (n.lot_id = ${batch.lot_id}
               OR EXISTS (SELECT 1 FROM quality.ncr_lot l WHERE l.ncr_id = n.id AND l.lot_id = ${batch.lot_id}))
        LIMIT 1`,
  );
  if (ncr)
    return `Open ${ncr.severity} non-conformance ${ncr.ncr_number} has no decided disposition`;
  if (decision === 'release') {
    const failed = await one<{ inspection_number: string }>(
      db,
      sql`SELECT i.inspection_number FROM quality.inspection i
          WHERE i.lot_id = ${batch.lot_id} AND i.site_id = ${batch.site_id} AND i.status = 'completed'
            AND i.result = 'failed'
            AND i.completed_at = (SELECT max(completed_at) FROM quality.inspection
                                  WHERE lot_id = ${batch.lot_id} AND site_id = ${batch.site_id} AND status = 'completed')
            AND NOT EXISTS (SELECT 1 FROM quality.non_conformance n
                            WHERE n.inspection_id = i.id AND n.disposition_status = 'decided')
          LIMIT 1`,
    );
    if (failed)
      return `Inspection ${failed.inspection_number} failed and has no decided disposition`;
  }
  return null;
}

// -- decisions -----------------------------------------------------------------------------------
export interface DecideOptions {
  reason: string;
  inspection_id?: string | null;
  ncr_id?: string | null;
  approval_request_id?: string | null;
}

const batchRecord = (b: BatchRow) => QualityRecord.of('batch_quality', 'batch', b);

function instructionData(
  b: BatchRow,
  d: DecisionRow,
  attempt: number,
  refs: { inspection_number?: string | null; ncr_number?: string | null },
): BatchInstructionData {
  return {
    instruction_id: d.id,
    batch_id: b.id,
    lot_id: b.lot_id,
    lot_number: b.lot_number,
    item_id: b.item_id,
    site_id: b.site_id,
    decision: d.decision,
    target_status: d.inventory_target!,
    reason: d.reason,
    attempt,
    inspection_number: refs.inspection_number ?? null,
    ncr_number: refs.ncr_number ?? null,
  };
}

async function refNumbers(db: Queryable, inspectionId: string | null, ncrId: string | null) {
  const i = inspectionId
    ? await one<{ inspection_number: string }>(
        db,
        sql`SELECT inspection_number FROM quality.inspection WHERE id = ${inspectionId}`,
      )
    : null;
  const n = ncrId
    ? await one<{ ncr_number: string }>(
        db,
        sql`SELECT ncr_number FROM quality.non_conformance WHERE id = ${ncrId}`,
      )
    : null;
  return { inspection_number: i?.inspection_number ?? null, ncr_number: n?.ncr_number ?? null };
}

/**
 * Record an authorized decision: status change, append-only decision row, events and (when the
 * decision has an inventory target) the instruction to inventory. Earlier unanswered instructions
 * of the batch are superseded. A hold or quarantine cancels pending release approvals.
 */
export async function decide(
  env: Env,
  batchId: string,
  decision: BatchDecisionType,
  options: DecideOptions,
): Promise<{ batch: BatchRow; decision: DecisionRow }> {
  const b = await lockBatch(env, batchId);
  const rule = checkDecision(b.quality_status, decision);
  const id = uuid7();
  const target = rule.inventory;
  await env.tx.execute(sql`
    UPDATE quality.batch_decision SET instruction_status = 'superseded', version = version + 1
    WHERE batch_id = ${b.id} AND instruction_status IN ('pending', 'failed', 'rejected')`);
  await env.tx.execute(sql`
    INSERT INTO quality.batch_decision (id, tenant_id, site_id, batch_id, lot_id, decision, from_status, to_status,
      reason, inspection_id, ncr_id, approval_request_id, decided_by, decided_at, inventory_target,
      instruction_status, instruction_attempts, instruction_sent_at, version)
    VALUES (${id}, ${env.tenantId}, ${b.site_id}, ${b.id}, ${b.lot_id}, ${decision}, ${b.quality_status},
      ${rule.to}, ${options.reason}, ${options.inspection_id ?? null}, ${options.ncr_id ?? null},
      ${options.approval_request_id ?? null}, ${env.userId}, ${env.now}, ${target},
      ${target ? 'pending' : 'not_required'}, ${target ? 1 : 0}, ${target ? env.now : null}, 1)`);
  await guardedUpdate(
    env.tx,
    'batch_quality',
    b.id,
    b.version,
    sql`quality_status = ${rule.to}, status_reason = ${options.reason}, last_decision_id = ${id},
        sync_status = ${target ? 'pending' : b.sync_status}, version = version + 1, updated_at = ${env.now},
        updated_by = ${env.userId}`,
  );
  if (decision === 'hold' || decision === 'quarantine' || decision === 'reject') {
    await cancelPendingApprovals(
      env,
      [b.id],
      `Batch ${decision.replace('_', ' ')}: ${options.reason}`,
    );
  }
  const d = (await decisionRow(env.tx, id))!;
  const data = {
    batch_id: b.id,
    decision_id: id,
    lot_id: b.lot_id,
    lot_number: b.lot_number,
    item_id: b.item_id,
    site_id: b.site_id,
    decision,
    from: b.quality_status,
    to: rule.to,
    reason: options.reason,
    inspection_id: options.inspection_id ?? null,
    ncr_id: options.ncr_id ?? null,
    approval_request_id: options.approval_request_id ?? null,
    inventory_target: target,
  };
  const r = batchRecord(b)
    .transition(decision, b.quality_status, rule.to, env.now, options.reason)
    .event(QUALITY_EVENTS.BATCH_STATUS_CHANGED, env.now, data, b.site_id);
  if (decision === 'hold' || decision === 'quarantine') {
    r.event(QUALITY_EVENTS.BATCH_ON_HOLD, env.now, data, b.site_id);
  }
  if (decision === 'release' || decision === 'conditional_accept') {
    r.event(QUALITY_EVENTS.BATCH_RELEASED, env.now, data, b.site_id);
  }
  if (decision === 'reject') r.event(QUALITY_EVENTS.BATCH_REJECTED, env.now, data, b.site_id);
  if (target) {
    const refs = await refNumbers(env.tx, d.inspection_id, d.ncr_id);
    r.event(
      QUALITY_EVENTS.BATCH_DISPOSITION_INSTRUCTED,
      env.now,
      instructionData(b, d, 1, refs),
      b.site_id,
    );
  }
  env.sink(r);
  return { batch: (await batchRow(env.tx, b.id))!, decision: d };
}

/**
 * A decision as requested by a person (or an approved NCR disposition): refused when blocked,
 * turned into an approval request when the policy requires approval levels, recorded otherwise.
 */
export async function requestDecision(
  env: Env,
  batch: BatchRow,
  decision: BatchDecisionType,
  options: DecideOptions & { approved?: boolean },
  policy: PolicyRow,
): Promise<BatchActionResult> {
  checkDecision(batch.quality_status, decision);
  const blocker = await releaseBlocker(env.tx, batch, decision);
  if (blocker) throw conflict('RELEASE_BLOCKED', blocker, { lot_id: batch.lot_id });
  const subject = BATCH_DECISIONS[decision].approval;
  const levels = subject && !options.approved ? levelsFor(policy, subject) : 0;
  if (subject && levels > 0) {
    const request = await requestApproval(env, {
      site_id: batch.site_id,
      subject_type: subject,
      subject_id: batch.id,
      lot_id: batch.lot_id,
      inspection_id: options.inspection_id ?? null,
      levels,
      summary: `${decision.replace('_', ' ')} lot ${batch.lot_number}: ${options.reason}`.slice(
        0,
        500,
      ),
      payload: {
        target: 'batch',
        batch_id: batch.id,
        decision,
        reason: options.reason,
        inspection_id: options.inspection_id ?? null,
        ncr_id: options.ncr_id ?? null,
      },
    });
    return {
      batch: (await batchViews(env.tx, [(await batchRow(env.tx, batch.id))!]))[0]!,
      decision: null,
      approval_request: {
        id: request.id,
        request_number: request.request_number,
        status: request.status,
      },
      pending_approval: true,
    };
  }
  const done = await decide(env, batch.id, decision, options);
  return {
    batch: (await batchViews(env.tx, [done.batch]))[0]!,
    decision: decisionView(done.decision),
    approval_request: null,
    pending_approval: false,
  };
}

const ACTION_DECISION = {
  hold: 'hold',
  quarantine: 'quarantine',
  release: 'release',
  reject: 'reject',
  rework: 'rework',
  'conditional-accept': 'conditional_accept',
  'awaiting-inspection': 'awaiting_inspection',
} as const satisfies Record<string, BatchDecisionType>;

export const BatchAction = defineCommand({
  type: 'quality.BatchAction.v1',
  permission: null,
  schema: z.object({
    lot_id: z.uuid(),
    action: z.enum(Object.keys(ACTION_DECISION) as [keyof typeof ACTION_DECISION]),
    body: BatchActionBody,
  }),
  siteId: (p) => p.body.site_id,
  async handle({ lot_id, action, body }, ctx) {
    const decision = ACTION_DECISION[action];
    authorize(ctx.principal, BATCH_DECISIONS[decision].permission, body.site_id);
    await requireActiveSite(ctx.tx, body.site_id);
    const lot = await requireLot(ctx.tx, lot_id, null);
    const env = commandEnv(ctx);
    const batch = await ensureBatch(env, body.site_id, lot);
    if (ctx.meta.expectedVersion !== null && ctx.meta.expectedVersion !== batch.version) {
      throw conflict('VERSION_CONFLICT', 'The batch was modified; reload and retry', {
        expected_version: ctx.meta.expectedVersion,
        current_version: batch.version,
      });
    }
    await checkRefs(ctx, body);
    const result = await requestDecision(
      env,
      batch,
      decision,
      { reason: body.reason, inspection_id: body.inspection_id, ncr_id: body.ncr_id },
      await loadPolicy(ctx.tx),
    );
    ctx.audit({
      resourceType: 'batch_quality',
      resourceId: batch.id,
      changes: {
        [decision]: {
          from: batch.quality_status,
          to: result.pending_approval ? 'pending_approval' : result.batch.quality_status,
        },
      },
    });
    return result;
  },
});

async function checkRefs(ctx: CommandContext, body: z.output<typeof BatchActionBody>) {
  if (body.inspection_id) {
    const i = await one(
      ctx.tx,
      sql`SELECT id FROM quality.inspection WHERE id = ${body.inspection_id}`,
    );
    if (!i) throw notFound('INSPECTION_NOT_FOUND', 'Inspection not found');
  }
  if (body.ncr_id) {
    const n = await one(
      ctx.tx,
      sql`SELECT id FROM quality.non_conformance WHERE id = ${body.ncr_id}`,
    );
    if (!n) throw notFound('NCR_NOT_FOUND', 'Non-conformance not found');
  }
}

/** Send the latest unanswered, failed or refused instruction of the batch again. */
export const ResendInstruction = defineCommand({
  type: 'quality.ResendInstruction.v1',
  permission: null,
  schema: z.object({ lot_id: z.uuid(), site_id: z.uuid() }),
  async handle({ lot_id, site_id }, ctx) {
    authorize(ctx.principal, P.BATCH_HOLD, site_id);
    const batch = await batchByLot(ctx.tx, site_id, lot_id);
    if (!batch) throw notFound('BATCH_NOT_FOUND', 'The lot has no quality record at this plant');
    const d = batch.last_decision_id ? await decisionRow(ctx.tx, batch.last_decision_id) : null;
    if (
      !d ||
      !d.inventory_target ||
      !['pending', 'failed', 'rejected'].includes(d.instruction_status)
    ) {
      throw conflict('NOTHING_TO_RESEND', 'The batch has no unanswered or refused instruction');
    }
    await sendAgain(commandEnv(ctx), batch, d);
    ctx.audit({
      resourceType: 'batch_decision',
      resourceId: d.id,
      changes: { instruction_status: { from: d.instruction_status, to: 'pending' } },
    });
    return batchStatus(ctx.tx, site_id, lot_id);
  },
});

async function sendAgain(env: Env, batch: BatchRow, d: DecisionRow) {
  const attempt = d.instruction_attempts + 1;
  await env.tx.execute(sql`
    UPDATE quality.batch_decision SET instruction_status = 'pending', instruction_attempts = ${attempt},
      instruction_sent_at = ${env.now}, instruction_error_code = NULL, instruction_error = NULL, version = version + 1
    WHERE id = ${d.id}`);
  await env.tx.execute(sql`
    UPDATE quality.batch_quality SET sync_status = 'pending', version = version + 1, updated_at = ${env.now}
    WHERE id = ${batch.id}`);
  const refs = await refNumbers(env.tx, d.inspection_id, d.ncr_id);
  env.sink(
    batchRecord(batch).event(
      QUALITY_EVENTS.BATCH_DISPOSITION_INSTRUCTED,
      env.now,
      instructionData(batch, d, attempt, refs),
      batch.site_id,
    ),
  );
}

// -- inventory feedback --------------------------------------------------------------------------
/** Inventory's answer to an instruction (consumer). */
export async function applyInstructionOutcome(env: Env, data: QualityInstructionProcessedData) {
  const d = await one<DecisionRow>(
    env.tx,
    sql`SELECT * FROM quality.batch_decision WHERE id = ${data.instruction_id} FOR UPDATE`,
  );
  if (!d) return;
  const ok = data.outcome === 'applied' || data.outcome === 'already_applied';
  if (d.instruction_status === 'pending' || d.instruction_status === 'failed') {
    await env.tx.execute(sql`
      UPDATE quality.batch_decision SET instruction_status = ${ok ? 'applied' : 'rejected'},
        instruction_completed_at = ${env.now}, instruction_error_code = ${ok ? null : (data.error_code ?? 'REJECTED')},
        instruction_error = ${ok ? null : (data.error_message ?? null)},
        inventory_movement_ids = ${`{${(data.movement_ids ?? []).join(',')}}`}::uuid[], version = version + 1
      WHERE id = ${d.id}`);
  }
  const b = await batchRow(env.tx, d.batch_id);
  if (!b) return;
  const current = b.last_decision_id === d.id;
  await env.tx.execute(sql`
    UPDATE quality.batch_quality SET
      inventory_status = COALESCE(${data.quality_status ?? null}, inventory_status),
      sync_status = ${current && d.instruction_status !== 'superseded' ? (ok ? 'in_sync' : 'failed') : sql`sync_status`},
      version = version + 1, updated_at = ${env.now}
    WHERE id = ${b.id}`);
}

/**
 * Inventory changed a lot's status (consumer). Changes caused by a quality instruction only update
 * the projection; any other change that contradicts the applied decision marks the batch diverged.
 */
export async function lotStatusChanged(
  env: Env,
  data: { lot_id: string; to: string; quality_instruction_id?: string | null },
) {
  const batches = await rows<
    BatchRow & { target: string | null; instruction_status: string | null }
  >(
    env.tx,
    sql`SELECT b.*, d.inventory_target AS target, d.instruction_status FROM quality.batch_quality b
        LEFT JOIN quality.batch_decision d ON d.id = b.last_decision_id
        WHERE b.lot_id = ${data.lot_id}`,
  );
  for (const b of batches) {
    let sync = b.sync_status;
    if (
      !data.quality_instruction_id &&
      b.target &&
      b.instruction_status === 'applied' &&
      data.to !== b.target
    ) {
      sync = 'diverged';
    } else if (b.sync_status === 'diverged' && b.target === data.to) {
      sync = 'in_sync';
    }
    await env.tx.execute(sql`
      UPDATE quality.batch_quality SET inventory_status = ${data.to}, sync_status = ${sync},
        version = version + 1, updated_at = ${env.now}
      WHERE id = ${b.id}`);
  }
}

/** Re-send unanswered instructions; fail them after the policy's attempts (maintenance job). */
export async function retryInstructions(
  env: Env,
  policy: PolicyRow,
): Promise<{ resent: number; failed: number }> {
  const cutoff = new Date(env.now.getTime() - policy.instruction_retry_minutes * 60_000);
  const due = await rows<DecisionRow>(
    env.tx,
    sql`SELECT * FROM quality.batch_decision WHERE instruction_status = 'pending' AND instruction_sent_at < ${cutoff}
        ORDER BY instruction_sent_at LIMIT 200 FOR UPDATE SKIP LOCKED`,
  );
  let resent = 0;
  let failed = 0;
  for (const d of due) {
    const b = await batchRow(env.tx, d.batch_id);
    if (!b) continue;
    if (d.instruction_attempts >= policy.instruction_max_attempts) {
      await env.tx.execute(sql`
        UPDATE quality.batch_decision SET instruction_status = 'failed', instruction_error_code = 'NO_RESPONSE',
          instruction_error = ${`No answer from inventory after ${d.instruction_attempts} attempts`}, version = version + 1
        WHERE id = ${d.id}`);
      if (b.last_decision_id === d.id) {
        await env.tx.execute(sql`
          UPDATE quality.batch_quality SET sync_status = 'failed', version = version + 1, updated_at = ${env.now}
          WHERE id = ${b.id}`);
      }
      failed += 1;
    } else {
      await sendAgain(env, b, d);
      resent += 1;
    }
  }
  return { resent, failed };
}

// -- views ---------------------------------------------------------------------------------------
export const decisionView = (d: DecisionRow): BatchDecision => ({
  id: d.id,
  batch_id: d.batch_id,
  lot_id: d.lot_id,
  decision: d.decision,
  from_status: d.from_status,
  to_status: d.to_status,
  reason: d.reason,
  inspection_id: d.inspection_id,
  ncr_id: d.ncr_id,
  approval_request_id: d.approval_request_id,
  decided_by: d.decided_by,
  decided_at: iso(d.decided_at),
  inventory_target: d.inventory_target,
  instruction_status: d.instruction_status,
  instruction_attempts: d.instruction_attempts,
  instruction_sent_at: isoOrNull(d.instruction_sent_at),
  instruction_completed_at: isoOrNull(d.instruction_completed_at),
  instruction_error_code: d.instruction_error_code,
  instruction_error: d.instruction_error,
  inventory_movement_ids: d.inventory_movement_ids ?? [],
});

export async function batchViews(db: Queryable, list: BatchRow[]): Promise<BatchQuality[]> {
  if (list.length === 0) return [];
  const items = await findItems(
    db,
    list.map((b) => b.item_id),
  );
  const lots = await findLots(
    db,
    list.map((b) => b.lot_id),
  );
  const inspections = await rows<{
    id: string;
    inspection_number: string;
    result: InspectionResult;
  }>(
    db,
    sql`SELECT id, inspection_number, result FROM quality.inspection
        WHERE id = ANY(${uuidArray(list.map((b) => b.last_inspection_id).filter((x): x is string => Boolean(x)))})`,
  );
  const lotIds = uuidArray([...new Set(list.map((b) => b.lot_id))]);
  const ncrs = await rows<{ lot_id: string; n: number }>(
    db,
    sql`SELECT x.lot_id, count(DISTINCT x.id)::int AS n FROM (
          SELECT n.id, n.lot_id FROM quality.non_conformance n WHERE n.lot_id = ANY(${lotIds})
            AND n.status NOT IN ('closed', 'rejected', 'resolved')
          UNION SELECT n.id, l.lot_id FROM quality.ncr_lot l JOIN quality.non_conformance n ON n.id = l.ncr_id
            WHERE l.lot_id = ANY(${lotIds}) AND n.status NOT IN ('closed', 'rejected', 'resolved')) x
        GROUP BY x.lot_id`,
  );
  const approvals = await rows<{ subject_id: string; id: string }>(
    db,
    sql`SELECT subject_id, id FROM quality.approval_request
        WHERE subject_id = ANY(${uuidArray(list.map((b) => b.id))}) AND status = 'pending'`,
  );
  return list.map((b) => {
    const item = items.get(b.item_id);
    const lot = lots.get(b.lot_id);
    const last = inspections.find((i) => i.id === b.last_inspection_id);
    return {
      id: b.id,
      site_id: b.site_id,
      lot_id: b.lot_id,
      lot_number: b.lot_number,
      item_id: b.item_id,
      item_code: item?.code ?? '?',
      item_name: item?.name ?? '(unknown item)',
      supplier_code: lot?.supplier_code ?? null,
      supplier_name: lot?.supplier_name ?? null,
      quality_status: b.quality_status,
      status_reason: b.status_reason,
      plan_missing: b.plan_missing,
      last_inspection_id: b.last_inspection_id,
      last_inspection_number: last?.inspection_number ?? null,
      last_inspection_result: last?.result ?? null,
      inventory_status: b.inventory_status,
      sync_status: b.sync_status,
      open_ncrs: ncrs.find((n) => n.lot_id === b.lot_id)?.n ?? 0,
      pending_approval_id: approvals.find((a) => a.subject_id === b.id)?.id ?? null,
      updated_at: iso(b.updated_at),
      version: b.version,
    };
  });
}

export async function listBatches(db: Queryable, q: z.output<typeof BatchListQuery>) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.quality_status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<BatchRow>(
    db,
    sql`SELECT * FROM quality.batch_quality WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`quality_status`, statuses) : null,
      q.sync_status ? sql`sync_status = ${q.sync_status}` : null,
      q.item_id ? sql`item_id = ${q.item_id}` : null,
      term ? sql`lot_number ILIKE ${term}` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await batchViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

/** The lot's quality record(s): at one plant, or at every plant holding a record. */
export async function batchStatus(db: Queryable, siteId: string | null, lotId: string) {
  const list = await rows<BatchRow>(
    db,
    sql`SELECT * FROM quality.batch_quality WHERE lot_id = ${lotId}
        AND ${siteId ? sql`site_id = ${siteId}` : sql`TRUE`} ORDER BY site_id`,
  );
  const decisions = await rows<DecisionRow>(
    db,
    sql`SELECT * FROM quality.batch_decision WHERE lot_id = ${lotId}
        AND ${siteId ? sql`site_id = ${siteId}` : sql`TRUE`} ORDER BY decided_at DESC, id DESC LIMIT 100`,
  );
  return { batches: await batchViews(db, list), decisions: decisions.map(decisionView) };
}

/** Quality of related lots for the traceability view (plan §4.8). */
export async function qualitySummary(
  db: Queryable,
  lotIds: readonly string[],
): Promise<LotQualitySummary[]> {
  const ids = uuidArray([...new Set(lotIds)]);
  const lots = await findLots(db, lotIds);
  const items = await findItems(
    db,
    [...lots.values()].map((l) => l.item_id),
  );
  const batches = await rows<{
    lot_id: string;
    site_id: string;
    quality_status: BatchQualityStatus;
  }>(
    db,
    sql`SELECT lot_id, site_id, quality_status FROM quality.batch_quality WHERE lot_id = ANY(${ids})`,
  );
  const insp = await rows<{ lot_id: string; n: number; failed: number }>(
    db,
    sql`SELECT lot_id, count(*)::int AS n, count(*) FILTER (WHERE result = 'failed')::int AS failed
        FROM quality.inspection WHERE lot_id = ANY(${ids}) AND status <> 'cancelled' GROUP BY lot_id`,
  );
  const defects = await rows<{ lot_id: string; n: number }>(
    db,
    sql`SELECT lot_id, count(*)::int AS n FROM quality.defect WHERE lot_id = ANY(${ids}) AND status = 'open'
        GROUP BY lot_id`,
  );
  const ncrs = await rows<{ lot_id: string; n: number }>(
    db,
    sql`SELECT x.lot_id, count(DISTINCT x.id)::int AS n FROM (
          SELECT id, lot_id FROM quality.non_conformance WHERE lot_id = ANY(${ids})
            AND status NOT IN ('closed', 'rejected', 'resolved')
          UNION SELECT n.id, l.lot_id FROM quality.ncr_lot l JOIN quality.non_conformance n ON n.id = l.ncr_id
            WHERE l.lot_id = ANY(${ids}) AND n.status NOT IN ('closed', 'rejected', 'resolved')) x
        GROUP BY x.lot_id`,
  );
  return [...new Set(lotIds)].map((lotId) => {
    const lot = lots.get(lotId);
    const i = insp.find((x) => x.lot_id === lotId);
    return {
      lot_id: lotId,
      lot_number: lot?.lot_number ?? null,
      item_code: lot ? (items.get(lot.item_id)?.code ?? null) : null,
      statuses: batches
        .filter((b) => b.lot_id === lotId)
        .map((b) => ({ site_id: b.site_id, quality_status: b.quality_status })),
      inspections: i?.n ?? 0,
      failed_inspections: i?.failed ?? 0,
      open_defects: defects.find((x) => x.lot_id === lotId)?.n ?? 0,
      open_ncrs: ncrs.find((x) => x.lot_id === lotId)?.n ?? 0,
    };
  });
}

/** Everything quality knows about a lot (plan §4.8). Visible plants only (RLS). */
export async function batchHistory(
  db: Queryable,
  lotId: string,
  loaders: {
    inspections: (ids: string[]) => Promise<BatchHistory['inspections']>;
    defects: (ids: string[]) => Promise<BatchHistory['defects']>;
    ncrs: (ids: string[]) => Promise<BatchHistory['ncrs']>;
  },
): Promise<BatchHistory> {
  const lot = (await findLots(db, [lotId])).get(lotId);
  const batch = await one<BatchRow>(
    db,
    sql`SELECT * FROM quality.batch_quality WHERE lot_id = ${lotId} LIMIT 1`,
  );
  if (!lot && !batch) throw notFound('LOT_NOT_FOUND', 'Lot not found');
  const itemId = lot?.item_id ?? batch!.item_id;
  const item = (await findItems(db, [itemId])).get(itemId);
  const { batches, decisions } = await batchStatus(db, null, lotId);
  const inspectionIds = (
    await rows<{ id: string }>(
      db,
      sql`SELECT id FROM quality.inspection WHERE lot_id = ${lotId} ORDER BY id DESC`,
    )
  ).map((r) => r.id);
  const defectIds = (
    await rows<{ id: string }>(
      db,
      sql`SELECT id FROM quality.defect WHERE lot_id = ${lotId} ORDER BY id DESC`,
    )
  ).map((r) => r.id);
  const ncrIds = (
    await rows<{ id: string }>(
      db,
      sql`SELECT id FROM quality.non_conformance WHERE lot_id = ${lotId}
          UNION SELECT ncr_id FROM quality.ncr_lot WHERE lot_id = ${lotId}`,
    )
  ).map((r) => r.id);
  const capas = ncrIds.length
    ? await rows<{
        id: string;
        capa_number: string;
        status: BatchHistory['capas'][number]['status'];
        title: string;
      }>(
        db,
        sql`SELECT DISTINCT c.id, c.capa_number, c.status, c.title FROM quality.capa c
            JOIN quality.capa_link l ON l.capa_id = c.id WHERE l.ncr_id = ANY(${uuidArray(ncrIds)})`,
      )
    : [];
  return {
    lot: {
      id: lotId,
      lot_number: lot?.lot_number ?? batch!.lot_number,
      item_id: itemId,
      item_code: item?.code ?? '?',
      item_name: item?.name ?? '(unknown item)',
      origin: lot?.origin ?? null,
      supplier_code: lot?.supplier_code ?? null,
      supplier_name: lot?.supplier_name ?? null,
      supplier_lot_number: lot?.supplier_lot_number ?? null,
      purchase_order_reference: lot?.purchase_order_reference ?? null,
      production_order_id: lot?.production_order_id ?? null,
      inventory_status: (lot?.inventory_status as StockStatus | null) ?? null,
    },
    batches,
    decisions,
    inspections: await loaders.inspections(inspectionIds),
    defects: await loaders.defects(defectIds),
    ncrs: await loaders.ncrs(ncrIds),
    capas,
  };
}

export const BATCH_COMMANDS = [BatchAction, ResendInstruction];
