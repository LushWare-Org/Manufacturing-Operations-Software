/**
 * Configuration (plan §5.4): the quality policy, checkpoint types (how a checkpoint is evaluated),
 * the defect / root-cause taxonomy, the checkpoint library (reusable checkpoint specifications)
 * and approval delegations. Also the checkpoint specification helpers shared with plan versions.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CheckpointSpecBody,
  CreateCheckpointTypeBody,
  CreateQualityCodeBody,
  DelegationBody,
  UpdateCheckpointTemplateBody,
  UpdateCheckpointTypeBody,
  UpdateQualityCodeBody,
  UpdateQualityPolicyBody,
  type ApprovalDelegation,
  type CheckpointTemplate,
  type CheckpointType,
  type EvaluationKind,
  type QualityCode,
  type QualityCodeType,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { planProblems, type CheckpointForValidation } from '../domain/evaluation';
import { iso, one, rows, where } from '../infrastructure/sql';
import {
  authorizeAny,
  changed,
  checkVersion,
  conflict,
  trimDec,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  policyView,
  requireCode,
  settingsOf,
  withConflicts,
} from './common';

const STATUS = z.enum(['activate', 'deactivate']);
const statusOf = (a: z.infer<typeof STATUS>) => (a === 'activate' ? 'active' : 'inactive');

/** SET clause for the given changed fields (undefined = unchanged). */
export function setFields(changes: Record<string, unknown>, fields: readonly string[]): SQL[] {
  return fields
    .filter((f) => changes[f] !== undefined)
    .map((f) => sql`${sql.raw(f)} = ${(changes[f] as never) ?? null}`);
}

// -- policy --------------------------------------------------------------------------------------
export async function getPolicy(db: Queryable) {
  return policyView(await loadPolicy(db));
}

export const PutPolicy = defineCommand({
  type: 'quality.PutPolicy.v1',
  permission: P.CONFIG_MANAGE,
  schema: UpdateQualityPolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The quality policy');
    const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
    const next = { ...settingsOf(current), ...given };
    if (next.rca_methods.length === 0) {
      throw invalid('RCA_METHODS_REQUIRED', 'At least one RCA method is required', 'rca_methods');
    }
    const version = current.version + 1;
    await ctx.tx.execute(sql`
      INSERT INTO quality.quality_policy (tenant_id, settings, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${JSON.stringify(next)}::jsonb, ${version}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings, version = EXCLUDED.version,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({ resourceType: 'quality_policy', resourceId: ctx.tenantId, changes: changed(b) });
    return getPolicy(ctx.tx);
  },
});

// -- checkpoint types ----------------------------------------------------------------------------
interface TypeRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  evaluation: EvaluationKind;
  measurement_kind: CheckpointType['measurement_kind'];
  default_unit: string | null;
  status: 'active' | 'inactive';
  version: number;
}

const typeRow = (db: Queryable, id: string) =>
  one<TypeRow>(db, sql`SELECT * FROM quality.checkpoint_type WHERE id = ${id}`);

export async function requireCheckpointType(db: Queryable, id: string, field: string) {
  const t = await typeRow(db, id);
  if (!t) throw invalid('CHECKPOINT_TYPE_NOT_FOUND', 'Checkpoint type not found', field);
  if (t.status !== 'active') {
    throw invalid('CHECKPOINT_TYPE_INACTIVE', `Checkpoint type ${t.code} is inactive`, field);
  }
  return t;
}

const typeView = (t: TypeRow): CheckpointType => ({
  id: t.id,
  code: t.code,
  name: t.name,
  evaluation: t.evaluation,
  measurement_kind: t.measurement_kind,
  default_unit: t.default_unit,
  status: t.status,
  version: t.version,
});

export async function listCheckpointTypes(db: Queryable, status?: string) {
  const r = await rows<TypeRow>(
    db,
    sql`SELECT * FROM quality.checkpoint_type WHERE ${where([status ? sql`status = ${status}` : null])}
        ORDER BY code`,
  );
  return r.map(typeView);
}

async function insertType(
  db: Queryable,
  tenantId: string,
  userId: string,
  now: Date,
  b: z.output<typeof CreateCheckpointTypeBody>,
) {
  const id = uuid7();
  await withConflicts(() =>
    db.execute(sql`
      INSERT INTO quality.checkpoint_type (id, tenant_id, code, name, evaluation, measurement_kind, default_unit,
        status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.evaluation},
        ${b.measurement_kind ?? null}, ${b.default_unit ?? null}, 'active', 1, ${now}, ${now}, ${userId}, ${userId})`),
  );
  return id;
}

export const CreateCheckpointType = defineCommand({
  type: 'quality.CreateCheckpointType.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateCheckpointTypeBody,
  successStatus: 201,
  async handle(b, ctx) {
    if (b.measurement_kind && b.evaluation !== 'numeric') {
      throw invalid(
        'MEASUREMENT_KIND_NUMERIC_ONLY',
        'Only numeric types have a measurement kind',
        'measurement_kind',
      );
    }
    const id = await insertType(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, b);
    ctx.audit({ resourceType: 'checkpoint_type', resourceId: id });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

export const UpdateCheckpointType = defineCommand({
  type: 'quality.UpdateCheckpointType.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateCheckpointTypeBody }),
  async handle({ id, changes }, ctx) {
    const t = await typeRow(ctx.tx, id);
    if (!t) throw notFound('CHECKPOINT_TYPE_NOT_FOUND', 'Checkpoint type not found');
    checkVersion(ctx, t.version, `Checkpoint type ${t.code}`);
    if (changes.measurement_kind && t.evaluation !== 'numeric') {
      throw invalid(
        'MEASUREMENT_KIND_NUMERIC_ONLY',
        'Only numeric types have a measurement kind',
        'measurement_kind',
      );
    }
    const set = setFields(changes, ['name', 'measurement_kind', 'default_unit']);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'checkpoint_type',
        id,
        t.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'checkpoint_type', resourceId: id, changes: changed(changes) });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

export const SetCheckpointTypeStatus = defineCommand({
  type: 'quality.SetCheckpointTypeStatus.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), action: STATUS }),
  async handle({ id, action }, ctx) {
    const t = await typeRow(ctx.tx, id);
    if (!t) throw notFound('CHECKPOINT_TYPE_NOT_FOUND', 'Checkpoint type not found');
    checkVersion(ctx, t.version, `Checkpoint type ${t.code}`);
    await guardedUpdate(
      ctx.tx,
      'checkpoint_type',
      id,
      t.version,
      sql`status = ${statusOf(action)}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'checkpoint_type',
      resourceId: id,
      changes: changed({ status: statusOf(action) }),
    });
    return typeView((await typeRow(ctx.tx, id))!);
  },
});

/** The checkpoint types of plan §2.1 (dimensional, weight, temperature, …). */
const DEFAULT_TYPES: z.input<typeof CreateCheckpointTypeBody>[] = [
  {
    code: 'DIMENSION',
    name: 'Dimensional measurement',
    evaluation: 'numeric',
    measurement_kind: 'dimensional',
    default_unit: 'mm',
  },
  {
    code: 'WEIGHT',
    name: 'Weight',
    evaluation: 'numeric',
    measurement_kind: 'weight',
    default_unit: 'kg',
  },
  {
    code: 'TEMPERATURE',
    name: 'Temperature',
    evaluation: 'numeric',
    measurement_kind: 'temperature',
    default_unit: '°C',
  },
  {
    code: 'PRESSURE',
    name: 'Pressure',
    evaluation: 'numeric',
    measurement_kind: 'pressure',
    default_unit: 'bar',
  },
  {
    code: 'PERCENT',
    name: 'Percentage',
    evaluation: 'numeric',
    measurement_kind: 'percentage',
    default_unit: '%',
  },
  {
    code: 'COUNT',
    name: 'Count',
    evaluation: 'numeric',
    measurement_kind: 'count',
    default_unit: 'pcs',
  },
  {
    code: 'NUMERIC',
    name: 'Other numeric value',
    evaluation: 'numeric',
    measurement_kind: 'other',
  },
  { code: 'PASS_FAIL', name: 'Pass / fail', evaluation: 'boolean' },
  { code: 'CHOICE', name: 'Selection from a list', evaluation: 'categorical' },
  { code: 'VISUAL', name: 'Visual inspection', evaluation: 'visual' },
  { code: 'TEXT', name: 'Text observation', evaluation: 'text' },
  { code: 'DOCUMENT', name: 'Document / certificate check', evaluation: 'document' },
];

export const SeedCheckpointTypes = defineCommand({
  type: 'quality.SeedCheckpointTypes.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    const existing = new Set(
      (await rows<{ code: string }>(ctx.tx, sql`SELECT code FROM quality.checkpoint_type`)).map(
        (r) => r.code,
      ),
    );
    let created = 0;
    for (const t of DEFAULT_TYPES) {
      if (existing.has(t.code)) continue;
      await insertType(
        ctx.tx,
        ctx.tenantId,
        ctx.principal.id,
        ctx.now,
        CreateCheckpointTypeBody.parse(t),
      );
      created += 1;
    }
    ctx.audit({
      resourceType: 'checkpoint_type',
      resourceId: ctx.tenantId,
      changes: changed({ seeded: created }),
    });
    return { created, items: await listCheckpointTypes(ctx.tx) };
  },
});

// -- taxonomy codes ------------------------------------------------------------------------------
interface CodeRow {
  id: string;
  tenant_id: string;
  code_type: QualityCodeType;
  code: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  parent_code: string | null;
  default_severity: QualityCode['default_severity'];
  status: 'active' | 'inactive';
  version: number;
}

const codeRow = (db: Queryable, id: string) =>
  one<CodeRow>(
    db,
    sql`SELECT c.*, p.code AS parent_code FROM quality.quality_code c
        LEFT JOIN quality.quality_code p ON p.id = c.parent_id WHERE c.id = ${id}`,
  );

const codeView = (c: CodeRow): QualityCode => ({
  id: c.id,
  code_type: c.code_type,
  code: c.code,
  name: c.name,
  description: c.description,
  parent_id: c.parent_id,
  parent_code: c.parent_code,
  default_severity: c.default_severity,
  status: c.status,
  version: c.version,
});

export async function listCodes(db: Queryable, q: { code_type?: string; status?: string }) {
  const r = await rows<CodeRow>(
    db,
    sql`SELECT c.*, p.code AS parent_code FROM quality.quality_code c
        LEFT JOIN quality.quality_code p ON p.id = c.parent_id
        WHERE ${where([
          q.code_type ? sql`c.code_type = ${q.code_type}` : null,
          q.status ? sql`c.status = ${q.status}` : null,
        ])}
        ORDER BY c.code_type, c.code`,
  );
  return r.map(codeView);
}

/** Defect codes hang below categories; other types are flat. */
const PARENT_TYPE: Partial<Record<QualityCodeType, QualityCodeType>> = {
  defect: 'defect_category',
};

async function insertCode(
  db: Queryable,
  tenantId: string,
  userId: string,
  now: Date,
  b: z.output<typeof CreateQualityCodeBody>,
) {
  if (b.parent_id) {
    const parent = await codeRow(db, b.parent_id);
    if (!parent || parent.code_type !== PARENT_TYPE[b.code_type]) {
      throw invalid(
        'PARENT_INVALID',
        b.code_type === 'defect'
          ? 'The parent must be a defect category'
          : 'This code type has no parent',
        'parent_id',
      );
    }
  }
  const id = uuid7();
  await withConflicts(() =>
    db.execute(sql`
      INSERT INTO quality.quality_code (id, tenant_id, code_type, code, name, description, parent_id,
        default_severity, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${tenantId}, ${b.code_type}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null},
        ${b.parent_id ?? null}, ${b.default_severity ?? null}, 'active', 1, ${now}, ${now}, ${userId}, ${userId})`),
  );
  return id;
}

export const CreateQualityCode = defineCommand({
  type: 'quality.CreateQualityCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateQualityCodeBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = await insertCode(ctx.tx, ctx.tenantId, ctx.principal.id, ctx.now, b);
    ctx.audit({ resourceType: 'quality_code', resourceId: id });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

export const UpdateQualityCode = defineCommand({
  type: 'quality.UpdateQualityCode.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateQualityCodeBody }),
  async handle({ id, changes }, ctx) {
    const c = await codeRow(ctx.tx, id);
    if (!c) throw notFound('CODE_NOT_FOUND', 'Code not found');
    checkVersion(ctx, c.version, `Code ${c.code}`);
    const set = setFields(changes, ['name', 'description', 'default_severity']);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'quality_code',
        id,
        c.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'quality_code', resourceId: id, changes: changed(changes) });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

export const SetQualityCodeStatus = defineCommand({
  type: 'quality.SetQualityCodeStatus.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.uuid(), action: STATUS }),
  async handle({ id, action }, ctx) {
    const c = await codeRow(ctx.tx, id);
    if (!c) throw notFound('CODE_NOT_FOUND', 'Code not found');
    checkVersion(ctx, c.version, `Code ${c.code}`);
    await guardedUpdate(
      ctx.tx,
      'quality_code',
      id,
      c.version,
      sql`status = ${statusOf(action)}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'quality_code',
      resourceId: id,
      changes: changed({ status: statusOf(action) }),
    });
    return codeView((await codeRow(ctx.tx, id))!);
  },
});

/** A starter taxonomy: categories with defect codes, locations and root causes (6M). */
const DEFAULT_CODES: {
  type: QualityCodeType;
  code: string;
  name: string;
  parent?: string;
  severity?: string;
}[] = [
  { type: 'defect_category', code: 'DIM', name: 'Dimensional' },
  { type: 'defect_category', code: 'SURF', name: 'Surface / appearance' },
  { type: 'defect_category', code: 'MAT', name: 'Material' },
  { type: 'defect_category', code: 'FUNC', name: 'Functional' },
  { type: 'defect_category', code: 'PACK', name: 'Packaging / labelling' },
  { type: 'defect_category', code: 'DOC', name: 'Documentation' },
  { type: 'defect', code: 'OVERSIZE', name: 'Oversize', parent: 'DIM', severity: 'major' },
  { type: 'defect', code: 'UNDERSIZE', name: 'Undersize', parent: 'DIM', severity: 'major' },
  { type: 'defect', code: 'SCRATCH', name: 'Scratch', parent: 'SURF', severity: 'minor' },
  { type: 'defect', code: 'DENT', name: 'Dent', parent: 'SURF', severity: 'minor' },
  {
    type: 'defect',
    code: 'CONTAMINATION',
    name: 'Contamination',
    parent: 'MAT',
    severity: 'critical',
  },
  {
    type: 'defect',
    code: 'WRONG_MATERIAL',
    name: 'Wrong material',
    parent: 'MAT',
    severity: 'critical',
  },
  {
    type: 'defect',
    code: 'NOT_WORKING',
    name: 'Does not function',
    parent: 'FUNC',
    severity: 'critical',
  },
  { type: 'defect', code: 'LABEL_ERROR', name: 'Label error', parent: 'PACK', severity: 'major' },
  {
    type: 'defect',
    code: 'DAMAGED_PACK',
    name: 'Damaged packaging',
    parent: 'PACK',
    severity: 'minor',
  },
  {
    type: 'defect',
    code: 'MISSING_CERT',
    name: 'Missing certificate',
    parent: 'DOC',
    severity: 'major',
  },
  { type: 'defect_location', code: 'SURFACE', name: 'Surface' },
  { type: 'defect_location', code: 'EDGE', name: 'Edge' },
  { type: 'defect_location', code: 'INTERNAL', name: 'Internal' },
  { type: 'defect_location', code: 'PACKAGING', name: 'Packaging' },
  { type: 'root_cause', code: 'MAN', name: 'People / training' },
  { type: 'root_cause', code: 'MACHINE', name: 'Machine / equipment' },
  { type: 'root_cause', code: 'METHOD', name: 'Method / procedure' },
  { type: 'root_cause', code: 'MATERIAL', name: 'Material / supplier' },
  { type: 'root_cause', code: 'MEASUREMENT', name: 'Measurement' },
  { type: 'root_cause', code: 'ENVIRONMENT', name: 'Environment' },
];

export const SeedQualityCodes = defineCommand({
  type: 'quality.SeedQualityCodes.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    const existing = await rows<{ id: string; code_type: string; code: string }>(
      ctx.tx,
      sql`SELECT id, code_type, code FROM quality.quality_code`,
    );
    const key = (t: string, c: string) => `${t}|${c}`;
    const ids = new Map(existing.map((r) => [key(r.code_type, r.code), r.id]));
    let created = 0;
    for (const c of DEFAULT_CODES) {
      if (ids.has(key(c.type, c.code))) continue;
      const parentId = c.parent ? (ids.get(key('defect_category', c.parent)) ?? null) : null;
      const id = await insertCode(
        ctx.tx,
        ctx.tenantId,
        ctx.principal.id,
        ctx.now,
        CreateQualityCodeBody.parse({
          code_type: c.type,
          code: c.code,
          name: c.name,
          parent_id: parentId,
          default_severity: c.severity ?? null,
        }),
      );
      ids.set(key(c.type, c.code), id);
      created += 1;
    }
    ctx.audit({
      resourceType: 'quality_code',
      resourceId: ctx.tenantId,
      changes: changed({ seeded: created }),
    });
    return { created, items: await listCodes(ctx.tx, {}) };
  },
});

// -- checkpoint specification (library and plan checkpoints) -------------------------------------
export type SpecInput = z.output<typeof CheckpointSpecBody>;

/** Spec columns in INSERT order. */
export const SPEC_COLUMNS = [
  'code',
  'name',
  'checkpoint_type_id',
  'evaluation',
  'stage',
  'description',
  'instructions',
  'measurement_method',
  'unit',
  'target_value',
  'lower_limit',
  'upper_limit',
  'lower_conditional_limit',
  'upper_conditional_limit',
  'decimals',
  'rounding_mode',
  'aggregate',
  'min_readings',
  'expected_boolean',
  'allowed_values',
  'criticality',
  'is_mandatory',
  'requires_evidence',
  'sample_scope',
  'instrument_type',
  'defect_code_id',
] as const;

export interface SpecRow {
  code: string;
  name: string;
  checkpoint_type_id: string;
  checkpoint_type_code: string;
  evaluation: EvaluationKind;
  stage: string | null;
  description: string | null;
  instructions: string | null;
  measurement_method: string | null;
  unit: string | null;
  target_value: string | null;
  lower_limit: string | null;
  upper_limit: string | null;
  lower_conditional_limit: string | null;
  upper_conditional_limit: string | null;
  decimals: number;
  rounding_mode: CheckpointTemplate['rounding_mode'];
  aggregate: CheckpointTemplate['aggregate'];
  min_readings: number;
  expected_boolean: boolean | null;
  allowed_values: CheckpointTemplate['allowed_values'];
  criticality: CheckpointTemplate['criticality'];
  is_mandatory: boolean;
  requires_evidence: boolean;
  sample_scope: CheckpointTemplate['sample_scope'];
  instrument_type: string | null;
  defect_code_id: string | null;
}

/** Spec fields as returned by the API (decimal strings normalised). */
export const specView = (r: SpecRow) => ({
  code: r.code,
  name: r.name,
  checkpoint_type_id: r.checkpoint_type_id,
  checkpoint_type_code: r.checkpoint_type_code,
  evaluation: r.evaluation,
  stage: r.stage,
  description: r.description,
  instructions: r.instructions,
  measurement_method: r.measurement_method,
  unit: r.unit,
  target_value: trimDec(r.target_value),
  lower_limit: trimDec(r.lower_limit),
  upper_limit: trimDec(r.upper_limit),
  lower_conditional_limit: trimDec(r.lower_conditional_limit),
  upper_conditional_limit: trimDec(r.upper_conditional_limit),
  decimals: Number(r.decimals),
  rounding_mode: r.rounding_mode,
  aggregate: r.aggregate,
  min_readings: Number(r.min_readings),
  expected_boolean: r.expected_boolean,
  allowed_values: r.allowed_values ?? [],
  criticality: r.criticality,
  is_mandatory: r.is_mandatory,
  requires_evidence: r.requires_evidence,
  sample_scope: r.sample_scope,
  instrument_type: r.instrument_type,
  defect_code_id: r.defect_code_id,
});

export { trimDec };

/**
 * Resolve a spec against its checkpoint type (evaluation, default unit), check the referenced
 * defect code and the per-checkpoint rules of plan §4.1. Returns the values to store.
 */
export async function resolveSpec(
  db: Queryable,
  spec: SpecInput,
  field: string,
): Promise<SpecInput & { evaluation: EvaluationKind; unit: string | null }> {
  const type = await requireCheckpointType(
    db,
    spec.checkpoint_type_id,
    `${field}.checkpoint_type_id`,
  );
  await requireCode(db, spec.defect_code_id, 'defect', `${field}.defect_code_id`);
  const resolved = {
    ...spec,
    code: spec.code.toUpperCase(),
    evaluation: type.evaluation,
    unit: spec.unit ?? type.default_unit,
  };
  const problems = planProblems(
    {
      sampling_method: 'full',
      sample_size: null,
      sample_percent: null,
      min_sample: null,
      max_sample: null,
      acceptance_number: 0,
    },
    [criteriaOf(resolved)],
  ).filter((p) => p.field !== 'checkpoints');
  if (problems.length > 0) {
    throw invalid('CHECKPOINT_INVALID', problems[0]!.message, field, { problems });
  }
  if (resolved.evaluation !== 'numeric' && (resolved.lower_limit || resolved.upper_limit)) {
    throw invalid('LIMITS_NUMERIC_ONLY', 'Only numeric checkpoints have limits', field);
  }
  return resolved;
}

export const criteriaOf = (s: {
  code: string;
  evaluation: EvaluationKind;
  target_value?: string | null;
  lower_limit?: string | null;
  upper_limit?: string | null;
  lower_conditional_limit?: string | null;
  upper_conditional_limit?: string | null;
  decimals: number;
  rounding_mode: SpecInput['rounding_mode'];
  aggregate: SpecInput['aggregate'];
  min_readings: number;
  expected_boolean?: boolean | null;
  allowed_values: SpecInput['allowed_values'];
}): CheckpointForValidation => ({
  code: s.code,
  evaluation: s.evaluation,
  target_value: s.target_value ?? null,
  lower_limit: s.lower_limit ?? null,
  upper_limit: s.upper_limit ?? null,
  lower_conditional_limit: s.lower_conditional_limit ?? null,
  upper_conditional_limit: s.upper_conditional_limit ?? null,
  decimals: Number(s.decimals),
  rounding_mode: s.rounding_mode,
  aggregate: s.aggregate,
  min_readings: Number(s.min_readings),
  expected_boolean: s.expected_boolean ?? null,
  allowed_values: s.allowed_values ?? [],
});

/** VALUES fragment of the spec columns, in SPEC_COLUMNS order. */
export const specValues = (s: SpecInput & { evaluation: EvaluationKind }): SQL =>
  sql.join(
    [
      sql`${s.code}`,
      sql`${s.name}`,
      sql`${s.checkpoint_type_id}`,
      sql`${s.evaluation}`,
      sql`${s.stage ?? null}`,
      sql`${s.description ?? null}`,
      sql`${s.instructions ?? null}`,
      sql`${s.measurement_method ?? null}`,
      sql`${s.unit ?? null}`,
      sql`${s.target_value ?? null}`,
      sql`${s.lower_limit ?? null}`,
      sql`${s.upper_limit ?? null}`,
      sql`${s.lower_conditional_limit ?? null}`,
      sql`${s.upper_conditional_limit ?? null}`,
      sql`${s.decimals}`,
      sql`${s.rounding_mode}`,
      sql`${s.aggregate}`,
      sql`${s.min_readings}`,
      sql`${s.expected_boolean ?? null}`,
      sql`${JSON.stringify(s.allowed_values ?? [])}::jsonb`,
      sql`${s.criticality}`,
      sql`${s.is_mandatory}`,
      sql`${s.requires_evidence}`,
      sql`${s.sample_scope}`,
      sql`${s.instrument_type ?? null}`,
      sql`${s.defect_code_id ?? null}`,
    ],
    sql`, `,
  );

export const SPEC_COLUMN_LIST = sql.raw(SPEC_COLUMNS.join(', '));

// -- checkpoint library --------------------------------------------------------------------------
interface TemplateRow extends SpecRow {
  id: string;
  tenant_id: string;
  status: 'active' | 'inactive';
  version: number;
}

const TEMPLATE_SELECT = sql`SELECT t.*, ct.code AS checkpoint_type_code FROM quality.checkpoint_template t
  JOIN quality.checkpoint_type ct ON ct.id = t.checkpoint_type_id`;

export const templateRow = (db: Queryable, id: string) =>
  one<TemplateRow>(db, sql`${TEMPLATE_SELECT} WHERE t.id = ${id}`);

const templateView = (t: TemplateRow): CheckpointTemplate => ({
  id: t.id,
  ...specView(t),
  status: t.status,
  version: t.version,
});

export async function listTemplates(db: Queryable, q: { status?: string; q?: string }) {
  const term = q.q ? `%${q.q}%` : null;
  const r = await rows<TemplateRow>(
    db,
    sql`${TEMPLATE_SELECT} WHERE ${where([
      q.status ? sql`t.status = ${q.status}` : null,
      term ? sql`(t.code ILIKE ${term} OR t.name ILIKE ${term})` : null,
    ])} ORDER BY t.code`,
  );
  return r.map(templateView);
}

export async function getTemplate(db: Queryable, id: string) {
  const t = await templateRow(db, id);
  if (!t) throw notFound('CHECKPOINT_NOT_FOUND', 'Library checkpoint not found');
  return templateView(t);
}

export const CreateCheckpointTemplate = defineCommand({
  type: 'quality.CreateCheckpointTemplate.v1',
  permission: P.PLAN_MANAGE,
  schema: CheckpointSpecBody,
  successStatus: 201,
  async handle(b, ctx) {
    const s = await resolveSpec(ctx.tx, b, 'checkpoint');
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO quality.checkpoint_template (id, tenant_id, ${SPEC_COLUMN_LIST}, status, version,
          created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${specValues(s)}, 'active', 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'checkpoint_template', resourceId: id });
    return getTemplate(ctx.tx, id);
  },
});

export const UpdateCheckpointTemplate = defineCommand({
  type: 'quality.UpdateCheckpointTemplate.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateCheckpointTemplateBody }),
  async handle({ id, changes }, ctx) {
    const t = await templateRow(ctx.tx, id);
    if (!t) throw notFound('CHECKPOINT_NOT_FOUND', 'Library checkpoint not found');
    checkVersion(ctx, t.version, `Library checkpoint ${t.code}`);
    const { checkpoint_type_code: _code, evaluation: _evaluation, ...base } = specView(t);
    const merged = CheckpointSpecBody.parse({
      ...base,
      ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)),
    });
    const s = await resolveSpec(ctx.tx, merged, 'checkpoint');
    // Library edits never change plan checkpoints: plans copy the specification.
    await withConflicts(() =>
      guardedUpdate(
        ctx.tx,
        'checkpoint_template',
        id,
        t.version,
        sql`(${SPEC_COLUMN_LIST}) = (${specValues(s)}), version = version + 1, updated_at = ${ctx.now},
            updated_by = ${ctx.principal.id}`,
      ),
    );
    ctx.audit({ resourceType: 'checkpoint_template', resourceId: id, changes: changed(changes) });
    return getTemplate(ctx.tx, id);
  },
});

export const SetCheckpointTemplateStatus = defineCommand({
  type: 'quality.SetCheckpointTemplateStatus.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), action: STATUS }),
  async handle({ id, action }, ctx) {
    const t = await templateRow(ctx.tx, id);
    if (!t) throw notFound('CHECKPOINT_NOT_FOUND', 'Library checkpoint not found');
    checkVersion(ctx, t.version, `Library checkpoint ${t.code}`);
    await guardedUpdate(
      ctx.tx,
      'checkpoint_template',
      id,
      t.version,
      sql`status = ${statusOf(action)}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'checkpoint_template',
      resourceId: id,
      changes: changed({ status: statusOf(action) }),
    });
    return getTemplate(ctx.tx, id);
  },
});

// -- approval delegations ------------------------------------------------------------------------
interface DelegationRow {
  id: string;
  tenant_id: string;
  delegator_user_id: string;
  delegate_user_id: string;
  site_id: string | null;
  subject_types: string[];
  valid_from: unknown;
  valid_to: unknown;
  reason: string | null;
  status: 'active' | 'revoked';
  version: number;
}

const delegationView = (d: DelegationRow): ApprovalDelegation => ({
  id: d.id,
  delegator_user_id: d.delegator_user_id,
  delegate_user_id: d.delegate_user_id,
  site_id: d.site_id,
  subject_types: (d.subject_types ?? []) as ApprovalDelegation['subject_types'],
  valid_from: iso(d.valid_from),
  valid_to: iso(d.valid_to),
  reason: d.reason,
  status: d.status,
  version: d.version,
});

/** Delegations the user gave or received (managers: all). */
export async function listDelegations(db: Queryable, userId: string, all: boolean) {
  const r = await rows<DelegationRow>(
    db,
    sql`SELECT * FROM quality.approval_delegation
        WHERE ${where([all ? null : sql`(delegator_user_id = ${userId} OR delegate_user_id = ${userId})`])}
        ORDER BY valid_from DESC, id DESC LIMIT 200`,
  );
  return r.map(delegationView);
}

/** Active delegations that let `delegateUserId` decide for others at `at`. */
export async function delegatorsOf(
  db: Queryable,
  delegateUserId: string,
  subject: string,
  siteId: string,
  at: Date,
): Promise<string[]> {
  const r = await rows<{ delegator_user_id: string }>(
    db,
    sql`SELECT delegator_user_id FROM quality.approval_delegation
        WHERE delegate_user_id = ${delegateUserId} AND status = 'active'
          AND valid_from <= ${at} AND valid_to > ${at}
          AND (site_id IS NULL OR site_id = ${siteId})
          AND (cardinality(subject_types) = 0 OR ${subject} = ANY(subject_types))`,
  );
  return r.map((x) => x.delegator_user_id);
}

export const CreateDelegation = defineCommand({
  type: 'quality.CreateDelegation.v1',
  permission: P.APPROVAL_DECIDE,
  schema: DelegationBody,
  successStatus: 201,
  siteId: (b) => b.site_id ?? null,
  async handle(b, ctx) {
    const delegator = b.delegator_user_id ?? ctx.principal.id;
    // Delegating for someone else is configuration.
    if (delegator !== ctx.principal.id) authorizeAny(ctx.principal, P.CONFIG_MANAGE);
    if (delegator === b.delegate_user_id) {
      throw conflict('SELF_DELEGATION', 'A delegation needs two different people');
    }
    const from = new Date(b.valid_from);
    const to = new Date(b.valid_to);
    if (to <= from)
      throw invalid('WINDOW_INVALID', 'The delegation must end after it starts', 'valid_to');
    if (to <= ctx.now)
      throw invalid('WINDOW_INVALID', 'The delegation would already have ended', 'valid_to');
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO quality.approval_delegation (id, tenant_id, delegator_user_id, delegate_user_id, site_id,
          subject_types, valid_from, valid_to, reason, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${delegator}, ${b.delegate_user_id}, ${b.site_id ?? null},
          ${`{${b.subject_types.join(',')}}`}::text[], ${from}, ${to}, ${b.reason ?? null}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'approval_delegation', resourceId: id, changes: changed(b) });
    return delegationView(
      (await one<DelegationRow>(
        ctx.tx,
        sql`SELECT * FROM quality.approval_delegation WHERE id = ${id}`,
      ))!,
    );
  },
});

export const RevokeDelegation = defineCommand({
  type: 'quality.RevokeDelegation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const d = await one<DelegationRow>(
      ctx.tx,
      sql`SELECT * FROM quality.approval_delegation WHERE id = ${id}`,
    );
    if (!d) throw notFound('DELEGATION_NOT_FOUND', 'Delegation not found');
    if (d.delegator_user_id !== ctx.principal.id) authorizeAny(ctx.principal, P.CONFIG_MANAGE);
    checkVersion(ctx, d.version, 'The delegation');
    if (d.status === 'revoked') throw conflict('NO_CHANGE', 'The delegation is already revoked');
    await guardedUpdate(
      ctx.tx,
      'approval_delegation',
      id,
      d.version,
      sql`status = 'revoked', version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'approval_delegation',
      resourceId: id,
      changes: changed({ status: 'revoked' }),
    });
    return delegationView(
      (await one<DelegationRow>(
        ctx.tx,
        sql`SELECT * FROM quality.approval_delegation WHERE id = ${id}`,
      ))!,
    );
  },
});

export const CATALOG_COMMANDS = [
  PutPolicy,
  CreateCheckpointType,
  UpdateCheckpointType,
  SetCheckpointTypeStatus,
  SeedCheckpointTypes,
  CreateQualityCode,
  UpdateQualityCode,
  SetQualityCodeStatus,
  SeedQualityCodes,
  CreateCheckpointTemplate,
  UpdateCheckpointTemplate,
  SetCheckpointTemplateStatus,
  CreateDelegation,
  RevokeDelegation,
];
