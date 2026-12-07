/**
 * Inspections (plan §4.2, §4.3): creation with the plan version in effect frozen and the samples
 * computed, result recording with exact evaluation and a criteria snapshot per result, retests as
 * new attempts, submission with completeness checks, review by someone other than the submitter
 * and the completion effects (batch status, release approval request, hold, NCR).
 *
 * Automatic creation (receipts, operations, orders) is idempotent by `source_key`.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateInspectionBody,
  QUALITY_EVENTS,
  RecordResultsBody,
  RetestBody,
  ReviewInspectionBody,
  SubmitInspectionBody,
  type CheckpointResultView,
  type Inspection,
  type InspectionDetail,
  type InspectionListQuery,
  type InspectionResult,
  type InspectionSource,
  type InspectionStatus,
  type InspectionType,
  type Outcome,
  type SampleResult,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type CommandContext,
  type Queryable,
} from '@mom/service-kit';
import {
  evaluate,
  inspectionOutcome,
  sampleSize,
  type Criteria,
  type ResultFact,
} from '../domain/evaluation';
import {
  BATCH_DECISIONS,
  guard,
  INSPECTION_FROM,
  OPEN_INSPECTION,
  QualityRecord,
} from '../domain/rules';
import { escapeLike, iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import { levelsFor } from './approvals';
import { batchByLot, decide, ensureBatch, releaseBlocker, requestDecision } from './batches';
import { criteriaOf, trimDec } from './catalog';
import {
  authorize,
  changed,
  checkVersion,
  conflict,
  csv,
  decOrNull,
  differentPerson,
  findItems,
  findLots,
  findMachines,
  findOrders,
  guardedUpdate,
  inList,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  optionalEmployee,
  PERMISSIONS as P,
  personRefs,
  reasonRequired,
  requireActiveSite,
  requireItem,
  requireLot,
  requireMachine,
  withConflicts,
  type PolicyRow,
} from './common';
import { commandEnv, type Env } from './events';
import { createNcr } from './ncrs';
import {
  checkpointRows,
  checkpointView,
  requirePlan,
  resolvePlan,
  versionInEffect,
  versionRow,
  type CheckpointRow,
} from './plans';

// -- rows ----------------------------------------------------------------------------------------
export interface InspectionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  inspection_number: string;
  inspection_type: InspectionType;
  plan_id: string;
  plan_version_id: string;
  status: InspectionStatus;
  result: InspectionResult;
  first_pass_result: InspectionResult;
  source_type: InspectionSource;
  source_key: string | null;
  item_id: string;
  lot_id: string | null;
  lot_number: string | null;
  production_order_id: string | null;
  operation_id: string | null;
  operation_code: string | null;
  machine_id: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  purchase_order_reference: string | null;
  lot_quantity: string | null;
  uom: string | null;
  sample_size: number;
  acceptance_number: number;
  inspected_quantity: string | null;
  defective_samples: number;
  retest_count: number;
  inspector_employee_id: string | null;
  scheduled_for: unknown;
  started_by: string | null;
  started_at: unknown;
  submitted_by: string | null;
  submitted_at: unknown;
  completed_at: unknown;
  reviewed_by: string | null;
  reviewed_at: unknown;
  review_notes: string | null;
  reinspection_of_id: string | null;
  cancel_reason: string | null;
  attributes: Record<string, unknown>;
  created_at: unknown;
  version: number;
}

interface ResultRow {
  id: string;
  inspection_id: string;
  checkpoint_id: string;
  sample_id: string | null;
  sample_no: number | null;
  attempt_no: number;
  is_current: boolean;
  status: CheckpointResultView['status'];
  outcome: Outcome | null;
  value: string | null;
  evaluated_value: string | null;
  deviation: string | null;
  boolean_value: boolean | null;
  selected_value: string | null;
  text_value: string | null;
  criteria: Record<string, unknown>;
  instrument_machine_id: string | null;
  instrument_code: string | null;
  calibration_reference: string | null;
  evidence_document_ids: string[];
  comment: string | null;
  retest_reason: string | null;
  recorded_by: string | null;
  recorded_at: unknown;
  version: number;
}

export const inspectionRow = (db: Queryable, id: string) =>
  one<InspectionRow>(db, sql`SELECT * FROM quality.inspection WHERE id = ${id}`);

async function lockInspection(ctx: CommandContext, id: string): Promise<InspectionRow> {
  const i = await one<InspectionRow>(
    ctx.tx,
    sql`SELECT * FROM quality.inspection WHERE id = ${id} FOR UPDATE`,
  );
  if (!i) throw notFound('INSPECTION_NOT_FOUND', 'Inspection not found');
  return i;
}

const resultRows = (db: Queryable, inspectionId: string, currentOnly = false) =>
  rows<ResultRow>(
    db,
    sql`SELECT r.*, s.sample_no FROM quality.checkpoint_result r
        LEFT JOIN quality.inspection_sample s ON s.id = r.sample_id
        WHERE r.inspection_id = ${inspectionId} ${currentOnly ? sql`AND r.is_current` : sql``}
        ORDER BY r.checkpoint_id, s.sample_no NULLS FIRST, r.attempt_no`,
  );

const sampleRows = (db: Queryable, inspectionId: string) =>
  rows<{ id: string; sample_no: number; sample_reference: string | null; result: SampleResult }>(
    db,
    sql`SELECT id, sample_no, sample_reference, result FROM quality.inspection_sample
        WHERE inspection_id = ${inspectionId} ORDER BY sample_no`,
  );

const record = (i: InspectionRow) => QualityRecord.of('inspection', 'inspection', i);

export const inspectionData = (i: InspectionRow, extra: Record<string, unknown> = {}) => ({
  inspection_id: i.id,
  inspection_number: i.inspection_number,
  inspection_type: i.inspection_type,
  site_id: i.site_id,
  plan_id: i.plan_id,
  plan_version_id: i.plan_version_id,
  source_type: i.source_type,
  item_id: i.item_id,
  lot_id: i.lot_id,
  lot_number: i.lot_number,
  production_order_id: i.production_order_id,
  operation_code: i.operation_code,
  machine_id: i.machine_id,
  supplier_code: i.supplier_code,
  status: i.status,
  result: i.result,
  first_pass_result: i.first_pass_result,
  sample_size: i.sample_size,
  defective_samples: i.defective_samples,
  ...extra,
});

// -- result facts --------------------------------------------------------------------------------
/** One fact per required (checkpoint, sample) from the given results (current or attempt 1). */
function facts(
  checkpoints: readonly CheckpointRow[],
  size: number,
  results: readonly ResultRow[],
): ResultFact[] {
  const out: ResultFact[] = [];
  for (const c of checkpoints) {
    const samples =
      c.sample_scope === 'per_sample' ? Array.from({ length: size }, (_, k) => k + 1) : [null];
    for (const n of samples) {
      const r = results.find((x) => x.checkpoint_id === c.id && (x.sample_no ?? null) === n);
      out.push({
        checkpoint_id: c.id,
        sample_no: n,
        mandatory: c.is_mandatory,
        critical: c.criticality === 'critical',
        outcome: !r
          ? null
          : r.status === 'not_applicable'
            ? 'not_applicable'
            : r.status === 'recorded'
              ? r.outcome
              : null,
      });
    }
  }
  return out;
}

async function evaluateInspection(db: Queryable, i: InspectionRow) {
  const checkpoints = await checkpointRows(db, i.plan_version_id);
  const all = await resultRows(db, i.id);
  const current = all.filter((r) => r.is_current);
  const first = all.filter((r) => r.attempt_no === 1);
  const final = inspectionOutcome(
    facts(checkpoints, i.sample_size, current),
    i.sample_size,
    i.acceptance_number,
  );
  const firstPass = inspectionOutcome(
    facts(checkpoints, i.sample_size, first),
    i.sample_size,
    i.acceptance_number,
  );
  return { checkpoints, current, final, firstPass };
}

async function storeSampleResults(
  db: Queryable,
  inspectionId: string,
  results: Map<number, SampleResult>,
) {
  for (const [n, result] of results) {
    await db.execute(sql`
      UPDATE quality.inspection_sample SET result = ${result}
      WHERE inspection_id = ${inspectionId} AND sample_no = ${n} AND result <> ${result}`);
  }
}

// -- creation ------------------------------------------------------------------------------------
export interface NewInspection {
  site_id: string;
  inspection_type: InspectionType;
  plan_id: string;
  item_id: string;
  lot_id?: string | null;
  lot_number?: string | null;
  production_order_id?: string | null;
  operation_id?: string | null;
  operation_code?: string | null;
  machine_id?: string | null;
  supplier_code?: string | null;
  supplier_name?: string | null;
  purchase_order_reference?: string | null;
  lot_quantity?: string | null;
  uom?: string | null;
  inspector_employee_id?: string | null;
  scheduled_for?: Date | null;
  source_type: InspectionSource;
  source_key?: string | null;
  reinspection_of_id?: string | null;
  attributes?: Record<string, unknown>;
}

/**
 * Create an inspection with the plan version in effect now and its samples. With a source key the
 * call is idempotent: an existing inspection for (source key, plan) is returned unchanged.
 */
export async function createInspection(
  env: Env,
  n: NewInspection,
): Promise<{ row: InspectionRow; created: boolean }> {
  if (n.source_key) {
    const existing = await one<InspectionRow>(
      env.tx,
      sql`SELECT * FROM quality.inspection WHERE source_key = ${n.source_key} AND plan_id = ${n.plan_id}`,
    );
    if (existing) return { row: existing, created: false };
  }
  const version = await versionInEffect(env.tx, n.plan_id, env.now);
  if (!version) {
    throw invalid('PLAN_NOT_EFFECTIVE', 'The plan has no approved version in effect', 'plan_id');
  }
  const size = sampleSize(version, n.lot_quantity ?? null);
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'inspection', 'QI-');
  const inserted = await env.tx.execute(sql`
    INSERT INTO quality.inspection (id, tenant_id, site_id, inspection_number, inspection_type, plan_id, plan_version_id,
      status, result, first_pass_result, source_type, source_key, item_id, lot_id, lot_number, production_order_id,
      operation_id, operation_code, machine_id, supplier_code, supplier_name, purchase_order_reference, lot_quantity,
      uom, sample_size, acceptance_number, inspector_employee_id, scheduled_for, reinspection_of_id, attributes,
      version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${n.site_id}, ${number}, ${n.inspection_type}, ${n.plan_id}, ${version.id},
      'planned', 'pending', 'pending', ${n.source_type}, ${n.source_key ?? null}, ${n.item_id}, ${n.lot_id ?? null},
      ${n.lot_number ?? null}, ${n.production_order_id ?? null}, ${n.operation_id ?? null}, ${n.operation_code ?? null},
      ${n.machine_id ?? null}, ${n.supplier_code ?? null}, ${n.supplier_name ?? null},
      ${n.purchase_order_reference ?? null}, ${n.lot_quantity ?? null}, ${n.uom ?? null}, ${size},
      ${version.acceptance_number}, ${n.inspector_employee_id ?? null}, ${n.scheduled_for ?? null},
      ${n.reinspection_of_id ?? null}, ${JSON.stringify(n.attributes ?? {})}::jsonb, 1, ${env.now}, ${env.now},
      ${env.userId}, ${env.userId})
    ON CONFLICT (tenant_id, source_key, plan_id) WHERE source_key IS NOT NULL DO NOTHING`);
  if ((inserted.rowCount ?? 0) === 0) {
    const existing = await one<InspectionRow>(
      env.tx,
      sql`SELECT * FROM quality.inspection WHERE source_key = ${n.source_key!} AND plan_id = ${n.plan_id}`,
    );
    return { row: existing!, created: false };
  }
  await env.tx.execute(sql`
    INSERT INTO quality.inspection_sample (id, tenant_id, site_id, inspection_id, sample_no, result)
    SELECT gen_random_uuid(), ${env.tenantId}, ${n.site_id}, ${id}, g, 'pending' FROM generate_series(1, ${size}) g`);
  const row = (await inspectionRow(env.tx, id))!;
  env.sink(
    record(row)
      .transition('create', null, 'planned', env.now)
      .event(
        QUALITY_EVENTS.INSPECTION_CREATED,
        env.now,
        inspectionData(row, { version_no: version.version_no }),
        row.site_id,
      ),
  );
  return { row, created: true };
}

export const CreateInspection = defineCommand({
  type: 'quality.CreateInspection.v1',
  permission: P.INSPECTION_CREATE,
  schema: CreateInspectionBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    const item = await requireItem(ctx.tx, b.item_id);
    const lot = b.lot_id ? await requireLot(ctx.tx, b.lot_id, b.item_id) : null;
    if (b.production_order_id) {
      const o = (await findOrders(ctx.tx, [b.production_order_id])).get(b.production_order_id);
      if (!o) throw invalid('ORDER_NOT_FOUND', 'Production order not found', 'production_order_id');
      if (o.site_id !== b.site_id)
        throw invalid('WRONG_PLANT', 'The order belongs to another plant', 'production_order_id');
    }
    if (b.machine_id) await requireMachine(ctx.tx, b.machine_id, b.site_id);
    const inspector = await optionalEmployee(
      ctx.tx,
      b.inspector_employee_id,
      b.site_id,
      'inspector_employee_id',
    );
    const supplierCode = b.supplier_code ?? lot?.supplier_code ?? null;
    let planId = b.plan_id ?? null;
    if (planId) {
      const plan = await requirePlan(ctx.tx, planId);
      if (plan.inspection_type !== b.inspection_type) {
        throw invalid(
          'PLAN_TYPE_MISMATCH',
          `Plan ${plan.plan_code} is a ${plan.inspection_type} plan`,
          'plan_id',
        );
      }
      if (plan.status !== 'active')
        throw invalid('PLAN_INACTIVE', `Plan ${plan.plan_code} is ${plan.status}`, 'plan_id');
    } else {
      const resolved = await resolvePlan(ctx.tx, {
        inspection_type: b.inspection_type,
        site_id: b.site_id,
        item_id: b.item_id,
        operation_code: b.operation_code ?? null,
        machine_id: b.machine_id ?? null,
        supplier_code: supplierCode,
        at: ctx.now,
      });
      if (!resolved) {
        throw invalid(
          'PLAN_NOT_FOUND_FOR_CONTEXT',
          `No active ${b.inspection_type.replace('_', ' ')} plan applies to ${item.code}`,
          'plan_id',
        );
      }
      planId = resolved.plan_id;
    }
    const env = commandEnv(ctx);
    const { row } = await createInspection(env, {
      site_id: b.site_id,
      inspection_type: b.inspection_type,
      plan_id: planId,
      item_id: b.item_id,
      lot_id: lot?.id ?? null,
      lot_number: lot?.lot_number ?? null,
      production_order_id: b.production_order_id ?? null,
      operation_code: b.operation_code ?? null,
      machine_id: b.machine_id ?? null,
      supplier_code: supplierCode,
      supplier_name: b.supplier_name ?? lot?.supplier_name ?? null,
      purchase_order_reference: b.purchase_order_reference ?? lot?.purchase_order_reference ?? null,
      lot_quantity: b.lot_quantity ?? null,
      uom: b.uom ?? item.base_uom,
      inspector_employee_id: inspector,
      scheduled_for: b.scheduled_for ? new Date(b.scheduled_for) : null,
      source_type: 'manual',
      attributes: b.attributes,
    });
    if (lot) await ensureBatch(env, b.site_id, lot);
    ctx.audit({
      resourceType: 'inspection',
      resourceId: row.id,
      changes: changed({ inspection_number: row.inspection_number }),
    });
    return inspectionDetail(ctx.tx, row.id);
  },
});

// -- execution -----------------------------------------------------------------------------------
async function begin(
  ctx: CommandContext,
  id: string,
  action: keyof typeof INSPECTION_FROM,
  permission: string,
) {
  const i = await lockInspection(ctx, id);
  authorize(ctx.principal, permission, i.site_id);
  checkVersion(ctx, i.version, `Inspection ${i.inspection_number}`);
  guard('inspection', action, i.status, INSPECTION_FROM[action]);
  return i;
}

/** planned → in_progress (explicitly or by the first recording). */
async function start(ctx: CommandContext, i: InspectionRow): Promise<InspectionRow> {
  await guardedUpdate(
    ctx.tx,
    'inspection',
    i.id,
    i.version,
    sql`status = 'in_progress', started_by = ${ctx.principal.id}, started_at = ${ctx.now}, version = version + 1,
        updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
  );
  const next = (await inspectionRow(ctx.tx, i.id))!;
  ctx.track(
    record(i)
      .transition('start', 'planned', 'in_progress', ctx.now)
      .event(QUALITY_EVENTS.INSPECTION_STARTED, ctx.now, inspectionData(next), i.site_id),
  );
  return next;
}

export const StartInspection = defineCommand({
  type: 'quality.StartInspection.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const i = await begin(ctx, id, 'start', P.INSPECTION_EXECUTE);
    await start(ctx, i);
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ status: 'in_progress' }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

const criteriaSnapshot = (c: CheckpointRow) => ({
  evaluation: c.evaluation,
  unit: c.unit,
  target_value: trimDec(c.target_value),
  lower_limit: trimDec(c.lower_limit),
  upper_limit: trimDec(c.upper_limit),
  lower_conditional_limit: trimDec(c.lower_conditional_limit),
  upper_conditional_limit: trimDec(c.upper_conditional_limit),
  decimals: Number(c.decimals),
  rounding_mode: c.rounding_mode,
  aggregate: c.aggregate,
  min_readings: Number(c.min_readings),
  expected_boolean: c.expected_boolean,
  allowed_values: c.allowed_values ?? [],
  criticality: c.criticality,
});

const criteriaFor = (c: CheckpointRow): Criteria => {
  const v = criteriaOf({ ...c, code: c.code });
  return v;
};

export const RecordResults = defineCommand({
  type: 'quality.RecordInspectionResults.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: RecordResultsBody }),
  async handle({ id, body }, ctx) {
    let i = await begin(ctx, id, 'record', P.INSPECTION_EXECUTE);
    if (i.status === 'planned') i = await start(ctx, i);
    const checkpoints = new Map(
      (await checkpointRows(ctx.tx, i.plan_version_id)).map((c) => [c.id, c]),
    );
    const samples = new Map((await sampleRows(ctx.tx, id)).map((s) => [s.sample_no, s.id]));
    const current = await resultRows(ctx.tx, id, true);
    const measuredAt = body.measured_at ? new Date(body.measured_at) : ctx.now;
    if (measuredAt > ctx.now)
      throw invalid('FUTURE_TIME', 'Measurements cannot be in the future', 'measured_at');
    const seen = new Set<string>();
    const recorded: Record<string, unknown>[] = [];
    for (const [k, e] of body.entries.entries()) {
      const field = `entries.${k}`;
      const c = checkpoints.get(e.checkpoint_id);
      if (!c)
        throw invalid(
          'CHECKPOINT_NOT_IN_PLAN',
          'The checkpoint is not part of the inspection plan',
          `${field}.checkpoint_id`,
        );
      let sampleNo: number | null = null;
      if (c.sample_scope === 'per_sample') {
        if (!e.sample_no)
          throw invalid(
            'SAMPLE_REQUIRED',
            `${c.code} is measured per sample`,
            `${field}.sample_no`,
          );
        if (e.sample_no > i.sample_size) {
          throw invalid(
            'SAMPLE_OUT_OF_RANGE',
            `Sample ${e.sample_no} does not exist (sample size ${i.sample_size})`,
            `${field}.sample_no`,
          );
        }
        sampleNo = e.sample_no;
      } else if (e.sample_no) {
        throw invalid(
          'SAMPLE_NOT_ALLOWED',
          `${c.code} is measured once per inspection`,
          `${field}.sample_no`,
        );
      }
      const key = `${c.id}|${sampleNo ?? ''}`;
      if (seen.has(key))
        throw invalid('DUPLICATE_ENTRY', `${c.code} is listed twice for the same sample`, field);
      seen.add(key);
      const sampleId = sampleNo === null ? null : samples.get(sampleNo)!;
      let status: 'recorded' | 'not_applicable' = 'recorded';
      let ev = {
        outcome: null as Outcome | null,
        value: null as string | null,
        evaluated_value: null as string | null,
        deviation: null as string | null,
      };
      if (e.not_applicable) {
        if (c.is_mandatory)
          throw invalid('NOT_APPLICABLE_MANDATORY', `${c.code} is mandatory`, field);
        status = 'not_applicable';
      } else {
        const result = evaluate(criteriaFor(c), {
          readings: e.readings ?? null,
          boolean_value: e.boolean_value ?? null,
          selected_value: e.selected_value ?? null,
          outcome: e.outcome ?? null,
        });
        if (result.outcome === null)
          throw invalid('RESULT_INCOMPLETE', `${c.code}: ${result.problem}`, field);
        ev = result;
      }
      if (e.instrument_machine_id) {
        const m = (await findMachines(ctx.tx, [e.instrument_machine_id])).get(
          e.instrument_machine_id,
        );
        if (!m)
          throw invalid(
            'MACHINE_NOT_FOUND',
            'Instrument not found',
            `${field}.instrument_machine_id`,
          );
      }
      const existing = current.find(
        (r) => r.checkpoint_id === c.id && (r.sample_no ?? null) === sampleNo,
      );
      const resultId = existing?.id ?? uuid7();
      const values = sql`status = ${status}, outcome = ${ev.outcome}, value = ${ev.value},
        evaluated_value = ${ev.evaluated_value}, deviation = ${ev.deviation}, boolean_value = ${e.boolean_value ?? null},
        selected_value = ${e.selected_value ?? null}, text_value = ${e.text_value ?? null},
        criteria = ${JSON.stringify(criteriaSnapshot(c))}::jsonb, instrument_machine_id = ${e.instrument_machine_id ?? null},
        instrument_code = ${e.instrument_code ?? null}, calibration_reference = ${e.calibration_reference ?? null},
        evidence_document_ids = ${`{${(e.evidence_document_ids ?? []).join(',')}}`}::uuid[], comment = ${e.comment ?? null},
        recorded_by = ${ctx.principal.id}, recorded_at = ${measuredAt}`;
      if (existing) {
        await ctx.tx.execute(
          sql`UPDATE quality.checkpoint_result SET ${values}, version = version + 1 WHERE id = ${existing.id}`,
        );
      } else {
        await withConflicts(() =>
          ctx.tx.execute(sql`
            INSERT INTO quality.checkpoint_result (id, tenant_id, site_id, inspection_id, checkpoint_id, sample_id,
              attempt_no, is_current, status, version)
            VALUES (${resultId}, ${ctx.tenantId}, ${i.site_id}, ${id}, ${c.id}, ${sampleId}, 1, true, 'pending', 1)`),
        );
        await ctx.tx.execute(
          sql`UPDATE quality.checkpoint_result SET ${values} WHERE id = ${resultId}`,
        );
      }
      for (const raw of e.readings ?? []) {
        await ctx.tx.execute(sql`
          INSERT INTO quality.measurement (id, tenant_id, site_id, checkpoint_result_id, reading_no, raw_value,
            numeric_value, unit, measured_at, measured_by)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${i.site_id}, ${resultId},
            (SELECT coalesce(max(reading_no), 0) + 1 FROM quality.measurement WHERE checkpoint_result_id = ${resultId}),
            ${raw}, ${raw}, ${c.unit}, ${measuredAt}, ${ctx.principal.id})`);
      }
      recorded.push({
        checkpoint_id: c.id,
        checkpoint_code: c.code,
        sample_no: sampleNo,
        attempt_no: existing?.attempt_no ?? 1,
        status,
        outcome: ev.outcome,
        evaluated_value: ev.evaluated_value,
        unit: c.unit,
      });
    }
    const { final } = await evaluateInspection(ctx.tx, i);
    await storeSampleResults(ctx.tx, id, final.sample_results);
    await guardedUpdate(
      ctx.tx,
      'inspection',
      id,
      i.version,
      sql`defective_samples = ${final.defective_samples}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(
      QualityRecord.of('inspection', 'measurement', i).event(
        QUALITY_EVENTS.MEASUREMENT_RECORDED,
        ctx.now,
        {
          inspection_id: id,
          inspection_number: i.inspection_number,
          item_id: i.item_id,
          lot_id: i.lot_id,
          entries: recorded,
        },
        i.site_id,
      ),
    );
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ results: recorded.length }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

export const RetestResults = defineCommand({
  type: 'quality.RetestInspectionResults.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: RetestBody }),
  async handle({ id, body }, ctx) {
    const i = await lockInspection(ctx, id);
    authorize(ctx.principal, P.INSPECTION_EXECUTE, i.site_id);
    checkVersion(ctx, i.version, `Inspection ${i.inspection_number}`);
    if (i.status !== 'in_progress') {
      throw conflict(
        'RETEST_NOT_ALLOWED',
        i.status === 'completed' || i.status === 'submitted'
          ? 'The inspection was submitted; create a re-inspection instead'
          : `Cannot retest an inspection in state ${i.status}`,
      );
    }
    const current = await resultRows(ctx.tx, id, true);
    for (const rid of new Set(body.result_ids)) {
      const r = current.find((x) => x.id === rid);
      if (!r)
        throw invalid(
          'RESULT_NOT_CURRENT',
          'Only current results of the inspection can be retested',
          'result_ids',
        );
      if (r.status !== 'recorded')
        throw invalid('RESULT_NOT_RECORDED', 'The result has not been recorded yet', 'result_ids');
      await ctx.tx.execute(
        sql`UPDATE quality.checkpoint_result SET is_current = false, version = version + 1 WHERE id = ${rid}`,
      );
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO quality.checkpoint_result (id, tenant_id, site_id, inspection_id, checkpoint_id, sample_id,
            attempt_no, is_current, status, criteria, retest_reason, supersedes_id, version)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${i.site_id}, ${id}, ${r.checkpoint_id}, ${r.sample_id},
            ${r.attempt_no + 1}, true, 'pending', ${JSON.stringify(r.criteria)}::jsonb, ${body.reason}, ${rid}, 1)`),
      );
    }
    const { final } = await evaluateInspection(ctx.tx, i);
    await storeSampleResults(ctx.tx, id, final.sample_results);
    await guardedUpdate(
      ctx.tx,
      'inspection',
      id,
      i.version,
      sql`retest_count = retest_count + ${body.result_ids.length}, defective_samples = ${final.defective_samples},
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record(i).transition('retest', 'in_progress', 'in_progress', ctx.now, body.reason));
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ retest: body.result_ids, reason: body.reason }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

export const SubmitInspection = defineCommand({
  type: 'quality.SubmitInspection.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: SubmitInspectionBody }),
  async handle({ id, body }, ctx) {
    const i = await begin(ctx, id, 'submit', P.INSPECTION_EXECUTE);
    const { checkpoints, current, final, firstPass } = await evaluateInspection(ctx.tx, i);
    if (final.missing.length > 0) {
      const codes = new Map(checkpoints.map((c) => [c.id, c.code]));
      throw conflict(
        'INSPECTION_INCOMPLETE',
        `${final.missing.length} mandatory result(s) are missing`,
        {
          missing: final.missing.map((m) => ({
            ...m,
            checkpoint_code: codes.get(m.checkpoint_id),
          })),
        },
      );
    }
    const needEvidence = checkpoints.filter((c) => c.requires_evidence).map((c) => c.id);
    const noEvidence = current.filter(
      (r) =>
        needEvidence.includes(r.checkpoint_id) &&
        r.status === 'recorded' &&
        (r.evidence_document_ids ?? []).length === 0,
    );
    if (noEvidence.length > 0) {
      const codes = new Map(checkpoints.map((c) => [c.id, c.code]));
      throw conflict('EVIDENCE_REQUIRED', 'Evidence is required for some results', {
        results: noEvidence.map((r) => ({
          result_id: r.id,
          checkpoint_code: codes.get(r.checkpoint_id),
          sample_no: r.sample_no,
        })),
      });
    }
    const policy = await loadPolicy(ctx.tx);
    const review = policy.review_required_types.includes(i.inspection_type);
    await storeSampleResults(ctx.tx, id, final.sample_results);
    await guardedUpdate(
      ctx.tx,
      'inspection',
      id,
      i.version,
      sql`status = ${review ? 'submitted' : 'completed'}, result = ${final.result},
          first_pass_result = ${firstPass.result}, defective_samples = ${final.defective_samples},
          inspected_quantity = ${i.sample_size}, submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now},
          completed_at = ${review ? null : ctx.now}, review_notes = ${body.notes ?? null}, version = version + 1,
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    const next = (await inspectionRow(ctx.tx, id))!;
    const r = record(i).transition(
      'submit',
      'in_progress',
      next.status,
      ctx.now,
      body.notes ?? null,
    );
    r.event(QUALITY_EVENTS.INSPECTION_SUBMITTED, ctx.now, inspectionData(next), i.site_id);
    ctx.track(r);
    if (!review) await completionEffects(commandEnv(ctx), next, policy, r);
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ status: next.status, result: final.result }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

export const ReviewInspection = defineCommand({
  type: 'quality.ReviewInspection.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: ReviewInspectionBody }),
  async handle({ id, body }, ctx) {
    const i = await begin(ctx, id, 'review', P.INSPECTION_REVIEW);
    differentPerson(
      i.submitted_by,
      ctx.principal.id,
      'The inspector cannot review their own inspection',
    );
    const approve = body.decision === 'approve';
    const notes = approve ? (body.notes ?? null) : reasonRequired(body.notes, 'notes');
    await guardedUpdate(
      ctx.tx,
      'inspection',
      id,
      i.version,
      approve
        ? sql`status = 'completed', completed_at = ${ctx.now}, reviewed_by = ${ctx.principal.id}, reviewed_at = ${ctx.now},
              review_notes = ${notes}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`
        : sql`status = 'in_progress', result = 'pending', reviewed_by = ${ctx.principal.id}, reviewed_at = ${ctx.now},
              review_notes = ${notes}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    const next = (await inspectionRow(ctx.tx, id))!;
    const r = record(i).transition(
      approve ? 'review' : 'request_changes',
      'submitted',
      next.status,
      ctx.now,
      notes,
    );
    ctx.track(r);
    if (approve) await completionEffects(commandEnv(ctx), next, await loadPolicy(ctx.tx), r);
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ review: body.decision, notes }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

export const CancelInspection = defineCommand({
  type: 'quality.CancelInspection.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    body: z.object({ reason: z.string().trim().min(1).max(1000) }),
  }),
  async handle({ id, body }, ctx) {
    const i = await begin(ctx, id, 'cancel', P.INSPECTION_CREATE);
    await guardedUpdate(
      ctx.tx,
      'inspection',
      id,
      i.version,
      sql`status = 'cancelled', cancel_reason = ${body.reason}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    const next = (await inspectionRow(ctx.tx, id))!;
    ctx.track(
      record(i)
        .transition('cancel', i.status, 'cancelled', ctx.now, body.reason)
        .event(
          QUALITY_EVENTS.INSPECTION_CANCELLED,
          ctx.now,
          inspectionData(next, { reason: body.reason }),
          i.site_id,
        ),
    );
    ctx.audit({
      resourceType: 'inspection',
      resourceId: id,
      changes: changed({ status: 'cancelled', reason: body.reason }),
    });
    return inspectionDetail(ctx.tx, id);
  },
});

/** A new inspection of the same context (e.g. after rework), with the plan version now in effect. */
export const Reinspect = defineCommand({
  type: 'quality.Reinspect.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    body: z.object({ reason: z.string().trim().min(1).max(1000) }),
  }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const i = await begin(ctx, id, 'reinspect', P.INSPECTION_CREATE);
    const env = commandEnv(ctx);
    const { row } = await createInspection(env, {
      site_id: i.site_id,
      inspection_type: i.inspection_type,
      plan_id: i.plan_id,
      item_id: i.item_id,
      lot_id: i.lot_id,
      lot_number: i.lot_number,
      production_order_id: i.production_order_id,
      operation_id: i.operation_id,
      operation_code: i.operation_code,
      machine_id: i.machine_id,
      supplier_code: i.supplier_code,
      supplier_name: i.supplier_name,
      purchase_order_reference: i.purchase_order_reference,
      lot_quantity: decOrNull(i.lot_quantity),
      uom: i.uom,
      inspector_employee_id: i.inspector_employee_id,
      source_type: 'reinspection',
      reinspection_of_id: i.id,
      attributes: { reinspection_reason: body.reason },
    });
    ctx.audit({
      resourceType: 'inspection',
      resourceId: row.id,
      changes: changed({ reinspection_of: i.inspection_number, reason: body.reason }),
    });
    return inspectionDetail(ctx.tx, row.id);
  },
});

// -- completion effects --------------------------------------------------------------------------
/**
 * Effects of a completed inspection (plan §4.2), in the completing transaction: inspection events,
 * the batch's last inspection and acceptance, a release (or deviation) approval request — never a
 * release —, a hold and an NCR for a failure (policy switches).
 */
export async function completionEffects(
  env: Env,
  i: InspectionRow,
  policy: PolicyRow,
  r: QualityRecord,
): Promise<void> {
  const passed = i.result === 'passed' || i.result === 'conditional';
  const inProcess = i.inspection_type === 'in_process' || i.inspection_type === 'first_article';
  r.event(QUALITY_EVENTS.INSPECTION_COMPLETED, env.now, inspectionData(i), i.site_id);
  r.event(
    passed ? QUALITY_EVENTS.INSPECTION_PASSED : QUALITY_EVENTS.INSPECTION_FAILED,
    env.now,
    inspectionData(
      i,
      passed ? {} : { production_hold_recommended: inProcess && Boolean(i.production_order_id) },
    ),
    i.site_id,
  );
  if (i.lot_id) {
    const lot = (await findLots(env.tx, [i.lot_id])).get(i.lot_id);
    let batch =
      (await batchByLot(env.tx, i.site_id, i.lot_id)) ??
      (lot ? await ensureBatch(env, i.site_id, lot) : null);
    if (batch) {
      await env.tx.execute(sql`
        UPDATE quality.batch_quality SET last_inspection_id = ${i.id}, plan_missing = false, version = version + 1,
          updated_at = ${env.now} WHERE id = ${batch.id}`);
      batch = (await batchByLot(env.tx, i.site_id, i.lot_id))!;
      const reason = `Inspection ${i.inspection_number} ${i.result}`;
      const can = (d: keyof typeof BATCH_DECISIONS) =>
        BATCH_DECISIONS[d].from.includes(batch!.quality_status) &&
        BATCH_DECISIONS[d].to !== batch!.quality_status;
      if (i.result === 'passed') {
        if (can('accept')) {
          batch = (await decide(env, batch.id, 'accept', { reason, inspection_id: i.id })).batch;
        }
        if (
          policy.release_request_on_pass &&
          levelsFor(policy, 'batch_release') > 0 &&
          can('release')
        ) {
          if (!(await releaseBlocker(env.tx, batch, 'release'))) {
            await requestDecision(env, batch, 'release', { reason, inspection_id: i.id }, policy);
          }
        }
      } else if (i.result === 'conditional') {
        if (levelsFor(policy, 'deviation') > 0 && can('conditional_accept')) {
          if (!(await releaseBlocker(env.tx, batch, 'conditional_accept'))) {
            await requestDecision(
              env,
              batch,
              'conditional_accept',
              { reason, inspection_id: i.id },
              policy,
            );
          }
        }
      } else if (i.result === 'failed' && policy.hold_on_failure) {
        if (
          !['on_hold', 'quarantined', 'rejected', 'rework_required'].includes(batch.quality_status)
        ) {
          await decide(env, batch.id, 'hold', { reason, inspection_id: i.id });
        }
      }
    }
  }
  if (i.result === 'failed' && policy.ncr_on_failure) {
    await createNcr(env, {
      site_id: i.site_id,
      title: `Inspection ${i.inspection_number} failed`,
      description: `${i.defective_samples} defective sample(s) of ${i.sample_size}; acceptance number ${i.acceptance_number}.`,
      source_type: 'inspection',
      inspection_id: i.id,
      item_id: i.item_id,
      lot_id: i.lot_id,
      production_order_id: i.production_order_id,
      operation_code: i.operation_code,
      machine_id: i.machine_id,
      supplier_code: i.supplier_code,
      supplier_name: i.supplier_name,
      purchase_order_reference: i.purchase_order_reference,
      severity: (await hasCriticalFailure(env.tx, i)) ? 'critical' : 'major',
      affected_quantity: decOrNull(i.lot_quantity),
      uom: i.uom,
      submit: true,
    });
  }
}

async function hasCriticalFailure(db: Queryable, i: InspectionRow) {
  const r = await one(
    db,
    sql`SELECT 1 FROM quality.checkpoint_result r JOIN quality.plan_checkpoint c ON c.id = r.checkpoint_id
        WHERE r.inspection_id = ${i.id} AND r.is_current AND r.outcome = 'fail' AND c.criticality = 'critical' LIMIT 1`,
  );
  return Boolean(r);
}

// -- views ---------------------------------------------------------------------------------------
export async function inspectionViews(db: Queryable, list: InspectionRow[]): Promise<Inspection[]> {
  if (list.length === 0) return [];
  const plans = await rows<{ id: string; plan_code: string; name: string }>(
    db,
    sql`SELECT id, plan_code, name FROM quality.inspection_plan WHERE id = ANY(${uuidArray([...new Set(list.map((i) => i.plan_id))])})`,
  );
  const versions = await rows<{ id: string; version_no: number }>(
    db,
    sql`SELECT id, version_no FROM quality.inspection_plan_version
        WHERE id = ANY(${uuidArray([...new Set(list.map((i) => i.plan_version_id))])})`,
  );
  const items = await findItems(
    db,
    list.map((i) => i.item_id),
  );
  const orders = await findOrders(
    db,
    list.map((i) => i.production_order_id),
  );
  const machines = await findMachines(
    db,
    list.map((i) => i.machine_id),
  );
  const people = await personRefs(
    db,
    list.map((i) => i.inspector_employee_id),
  );
  return list.map((i) => {
    const plan = plans.find((p) => p.id === i.plan_id);
    const item = items.get(i.item_id);
    return {
      id: i.id,
      site_id: i.site_id,
      inspection_number: i.inspection_number,
      inspection_type: i.inspection_type,
      status: i.status,
      result: i.result,
      first_pass_result: i.first_pass_result,
      source_type: i.source_type,
      plan_id: i.plan_id,
      plan_code: plan?.plan_code ?? '?',
      plan_name: plan?.name ?? '(unknown plan)',
      plan_version_id: i.plan_version_id,
      version_no: versions.find((v) => v.id === i.plan_version_id)?.version_no ?? 0,
      item_id: i.item_id,
      item_code: item?.code ?? '?',
      item_name: item?.name ?? '(unknown item)',
      lot_id: i.lot_id,
      lot_number: i.lot_number,
      production_order_id: i.production_order_id,
      order_number: i.production_order_id
        ? (orders.get(i.production_order_id)?.order_number ?? null)
        : null,
      operation_code: i.operation_code,
      machine_id: i.machine_id,
      machine_code: i.machine_id ? (machines.get(i.machine_id)?.machine_code ?? null) : null,
      supplier_code: i.supplier_code,
      supplier_name: i.supplier_name,
      purchase_order_reference: i.purchase_order_reference,
      lot_quantity: trimDec(i.lot_quantity),
      uom: i.uom,
      sample_size: i.sample_size,
      acceptance_number: i.acceptance_number,
      defective_samples: i.defective_samples,
      retest_count: i.retest_count,
      inspector: people(i.inspector_employee_id),
      scheduled_for: isoOrNull(i.scheduled_for),
      started_at: isoOrNull(i.started_at),
      submitted_at: isoOrNull(i.submitted_at),
      submitted_by: i.submitted_by,
      completed_at: isoOrNull(i.completed_at),
      reviewed_by: i.reviewed_by,
      review_notes: i.review_notes,
      reinspection_of_id: i.reinspection_of_id,
      cancel_reason: i.cancel_reason,
      created_at: iso(i.created_at),
      version: i.version,
    };
  });
}

export async function inspectionsById(db: Queryable, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const list = await rows<InspectionRow>(
    db,
    sql`SELECT * FROM quality.inspection WHERE id = ANY(${uuidArray([...ids])}) ORDER BY id DESC`,
  );
  return inspectionViews(db, list);
}

export async function inspectionDetail(db: Queryable, id: string): Promise<InspectionDetail> {
  const i = await inspectionRow(db, id);
  if (!i) throw notFound('INSPECTION_NOT_FOUND', 'Inspection not found');
  const [base] = await inspectionViews(db, [i]);
  const version = await versionRow(db, i.plan_version_id);
  const { checkpoints, final } = await evaluateInspection(db, i);
  const all = await resultRows(db, id);
  const readings = all.length
    ? await rows<{
        id: string;
        checkpoint_result_id: string;
        reading_no: number;
        raw_value: string;
        numeric_value: string | null;
        unit: string | null;
        measured_at: unknown;
        measured_by: string | null;
      }>(
        db,
        sql`SELECT * FROM quality.measurement WHERE checkpoint_result_id = ANY(${uuidArray(all.map((r) => r.id))})
            ORDER BY reading_no`,
      )
    : [];
  const counts = await one<{ defects: number; ncrs: number }>(
    db,
    sql`SELECT (SELECT count(*)::int FROM quality.defect WHERE inspection_id = ${id}) AS defects,
               (SELECT count(*)::int FROM quality.non_conformance WHERE inspection_id = ${id}) AS ncrs`,
  );
  return {
    ...base!,
    instructions: version?.instructions ?? null,
    checkpoints: checkpoints.map(checkpointView),
    samples: await sampleRows(db, id),
    results: all.map((r) => ({
      id: r.id,
      checkpoint_id: r.checkpoint_id,
      sample_id: r.sample_id,
      sample_no: r.sample_no,
      attempt_no: r.attempt_no,
      is_current: r.is_current,
      status: r.status,
      outcome: r.outcome,
      value: trimDec(r.value),
      evaluated_value: trimDec(r.evaluated_value),
      deviation: trimDec(r.deviation),
      boolean_value: r.boolean_value,
      selected_value: r.selected_value,
      text_value: r.text_value,
      criteria: r.criteria ?? {},
      instrument_machine_id: r.instrument_machine_id,
      instrument_code: r.instrument_code,
      calibration_reference: r.calibration_reference,
      evidence_document_ids: r.evidence_document_ids ?? [],
      comment: r.comment,
      retest_reason: r.retest_reason,
      recorded_by: r.recorded_by,
      recorded_at: isoOrNull(r.recorded_at),
      readings: readings
        .filter((m) => m.checkpoint_result_id === r.id)
        .map((m) => ({
          id: m.id,
          reading_no: m.reading_no,
          raw_value: m.raw_value,
          numeric_value: trimDec(m.numeric_value),
          unit: m.unit,
          measured_at: iso(m.measured_at),
          measured_by: m.measured_by,
        })),
    })),
    defect_count: counts?.defects ?? 0,
    ncr_count: counts?.ncrs ?? 0,
    missing: i.status === 'planned' || i.status === 'in_progress' ? final.missing : [],
    attributes: i.attributes ?? {},
  };
}

export async function listInspections(db: Queryable, q: z.output<typeof InspectionListQuery>) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<InspectionRow>(
    db,
    sql`SELECT * FROM quality.inspection WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.open ? inList(sql`status`, OPEN_INSPECTION) : null,
      q.inspection_type ? sql`inspection_type = ${q.inspection_type}` : null,
      q.result ? sql`result = ${q.result}` : null,
      q.item_id ? sql`item_id = ${q.item_id}` : null,
      q.lot_id ? sql`lot_id = ${q.lot_id}` : null,
      q.production_order_id ? sql`production_order_id = ${q.production_order_id}` : null,
      q.supplier_code ? sql`supplier_code = ${q.supplier_code}` : null,
      term
        ? sql`(inspection_number ILIKE ${term} OR lot_number ILIKE ${term} OR operation_code ILIKE ${term})`
        : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await inspectionViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export const INSPECTION_COMMANDS = [
  CreateInspection,
  StartInspection,
  RecordResults,
  RetestResults,
  SubmitInspection,
  ReviewInspection,
  CancelInspection,
  Reinspect,
];
