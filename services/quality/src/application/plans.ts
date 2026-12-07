/**
 * Inspection plans (plan §4.1): plan headers, immutable versions with four-eyes approval, typed
 * checkpoints with acceptance criteria, assignments (plan level, so they survive versions) and the
 * resolution of the plan version that applies to an inspection context.
 *
 * Resolution rule: a plan applies when, for every assignment target type the plan uses (at the
 * plant or organization-wide), the context matches one of its assignments — a plan assigned to
 * item X and operation OP20 applies to X at OP20 only. Among applicable plans the most specific
 * wins: more matched target types, then the most specific type (item > operation > machine >
 * supplier > item type), plant-specific before organization-wide, priority, plan code.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateInspectionPlanBody,
  NewPlanVersionBody,
  PlanAssignmentBody,
  PlanVersionDecisionBody,
  PlanVersionSettingsBody,
  PutPlanCheckpointsBody,
  QUALITY_EVENTS,
  UpdateInspectionPlanBody,
  type AssignmentTarget,
  type InspectionPlan,
  type InspectionPlanDetail,
  type InspectionType,
  type PlanAssignment,
  type PlanCheckpoint,
  type PlanCheckpointInput,
  type PlanResolution,
  type PlanVersion,
  type PlanVersionDetail,
  type PlanVersionStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { planProblems } from '../domain/evaluation';
import { guard, PLAN_VERSION_FROM, QualityRecord, type PlanVersionAction } from '../domain/rules';
import { escapeLike, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  criteriaOf,
  resolveSpec,
  SPEC_COLUMN_LIST,
  specValues,
  specView,
  templateRow,
  type SpecRow,
} from './catalog';
import {
  changed,
  checkVersion,
  conflict,
  trimDec,
  findItems,
  findMachines,
  guardedUpdate,
  invalid,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  differentPerson,
  withConflicts,
} from './common';

// -- rows and views ------------------------------------------------------------------------------
interface PlanRow {
  id: string;
  tenant_id: string;
  plan_code: string;
  name: string;
  description: string | null;
  inspection_type: InspectionType;
  status: InspectionPlan['status'];
  attributes: Record<string, unknown>;
  version: number;
  updated_at: unknown;
}

export interface VersionRow {
  id: string;
  tenant_id: string;
  plan_id: string;
  version_no: number;
  status: PlanVersionStatus;
  sampling_method: PlanVersion['sampling_method'];
  sample_size: number | null;
  sample_percent: string | null;
  min_sample: number | null;
  max_sample: number | null;
  acceptance_number: number;
  frequency: PlanVersion['frequency'];
  frequency_value: number | null;
  instructions: string | null;
  required_skills: PlanVersion['required_skills'];
  effective_from: unknown;
  effective_to: unknown;
  change_note: string | null;
  submitted_by: string | null;
  submitted_at: unknown;
  approved_by: string | null;
  approved_at: unknown;
  rejection_reason: string | null;
  version: number;
  checkpoint_count?: number;
}

export interface CheckpointRow extends SpecRow {
  id: string;
  plan_version_id: string;
  seq: number;
  template_id: string | null;
}

interface AssignmentRow {
  id: string;
  plan_id: string;
  site_id: string | null;
  target_type: AssignmentTarget;
  target_id: string | null;
  target_code: string | null;
  priority: number;
  status: 'active' | 'inactive';
}

export const planRow = (db: Queryable, id: string) =>
  one<PlanRow>(db, sql`SELECT * FROM quality.inspection_plan WHERE id = ${id}`);

export async function requirePlan(db: Queryable, id: string) {
  const p = await planRow(db, id);
  if (!p) throw notFound('PLAN_NOT_FOUND', 'Inspection plan not found');
  return p;
}

const VERSION_SELECT = sql`SELECT v.*, (SELECT count(*)::int FROM quality.plan_checkpoint c
  WHERE c.plan_version_id = v.id) AS checkpoint_count FROM quality.inspection_plan_version v`;

export const versionRow = (db: Queryable, id: string) =>
  one<VersionRow>(db, sql`${VERSION_SELECT} WHERE v.id = ${id}`);

async function requireVersion(db: Queryable, id: string) {
  const v = await versionRow(db, id);
  if (!v) throw notFound('PLAN_VERSION_NOT_FOUND', 'Plan version not found');
  return v;
}

export async function checkpointRows(db: Queryable, versionId: string) {
  return rows<CheckpointRow>(
    db,
    sql`SELECT c.*, ct.code AS checkpoint_type_code FROM quality.plan_checkpoint c
        JOIN quality.checkpoint_type ct ON ct.id = c.checkpoint_type_id
        WHERE c.plan_version_id = ${versionId} ORDER BY c.seq`,
  );
}

export const checkpointView = (c: CheckpointRow): PlanCheckpoint => ({
  id: c.id,
  plan_version_id: c.plan_version_id,
  seq: Number(c.seq),
  template_id: c.template_id,
  ...specView(c),
});

export const versionView = (v: VersionRow): PlanVersion => ({
  id: v.id,
  plan_id: v.plan_id,
  version_no: v.version_no,
  status: v.status,
  sampling_method: v.sampling_method,
  sample_size: v.sample_size,
  sample_percent: trimDec(v.sample_percent),
  min_sample: v.min_sample,
  max_sample: v.max_sample,
  acceptance_number: v.acceptance_number,
  frequency: v.frequency,
  frequency_value: v.frequency_value,
  instructions: v.instructions,
  required_skills: v.required_skills ?? [],
  effective_from: isoOrNull(v.effective_from),
  effective_to: isoOrNull(v.effective_to),
  change_note: v.change_note,
  submitted_by: v.submitted_by,
  submitted_at: isoOrNull(v.submitted_at),
  approved_by: v.approved_by,
  approved_at: isoOrNull(v.approved_at),
  rejection_reason: v.rejection_reason,
  checkpoint_count: Number(v.checkpoint_count ?? 0),
  version: v.version,
});

async function planViews(db: Queryable, list: PlanRow[]): Promise<InspectionPlan[]> {
  if (list.length === 0) return [];
  const planIds = uuidArray(list.map((p) => p.id));
  const versions = await rows<{
    plan_id: string;
    id: string;
    version_no: number;
    status: PlanVersionStatus;
  }>(
    db,
    sql`SELECT plan_id, id, version_no, status FROM quality.inspection_plan_version
        WHERE plan_id = ANY(${planIds}) AND status IN ('active', 'draft', 'pending_approval')`,
  );
  const counts = await rows<{ plan_id: string; n: number }>(
    db,
    sql`SELECT plan_id, count(*)::int AS n FROM quality.plan_assignment
        WHERE plan_id = ANY(${planIds}) AND status = 'active' GROUP BY plan_id`,
  );
  return list.map((p) => {
    const active = versions.find((v) => v.plan_id === p.id && v.status === 'active');
    const draft = versions.find((v) => v.plan_id === p.id && v.status !== 'active');
    return {
      id: p.id,
      plan_code: p.plan_code,
      name: p.name,
      description: p.description,
      inspection_type: p.inspection_type,
      status: p.status,
      active_version_id: active?.id ?? null,
      active_version_no: active?.version_no ?? null,
      draft_version_id: draft?.id ?? null,
      draft_status: draft?.status ?? null,
      assignment_count: counts.find((c) => c.plan_id === p.id)?.n ?? 0,
      attributes: p.attributes ?? {},
      version: p.version,
      updated_at: isoOrNull(p.updated_at)!,
    };
  });
}

async function assignmentViews(db: Queryable, list: AssignmentRow[]): Promise<PlanAssignment[]> {
  const items = await findItems(
    db,
    list.filter((a) => a.target_type === 'item').map((a) => a.target_id),
  );
  const machines = await findMachines(
    db,
    list.filter((a) => a.target_type === 'machine').map((a) => a.target_id),
  );
  return list.map((a) => {
    let label = a.target_code ?? a.target_id ?? '';
    if (a.target_type === 'item' && a.target_id) {
      const i = items.get(a.target_id);
      label = i ? `${i.code} — ${i.name}` : '(unknown item)';
    }
    if (a.target_type === 'machine' && a.target_id) {
      const m = machines.get(a.target_id);
      label = m ? `${m.machine_code} — ${m.name}` : '(unknown machine)';
    }
    return {
      id: a.id,
      plan_id: a.plan_id,
      target_type: a.target_type,
      target_id: a.target_id,
      target_code: a.target_code,
      target_label: label,
      site_id: a.site_id,
      priority: a.priority,
      status: a.status,
    };
  });
}

export async function listPlans(
  db: Queryable,
  q: { inspection_type?: string; status?: string; q?: string },
) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<PlanRow>(
    db,
    sql`SELECT * FROM quality.inspection_plan WHERE ${where([
      q.inspection_type ? sql`inspection_type = ${q.inspection_type}` : null,
      q.status ? sql`status = ${q.status}` : sql`status <> 'archived'`,
      term ? sql`(plan_code ILIKE ${term} OR name ILIKE ${term})` : null,
    ])} ORDER BY plan_code LIMIT 500`,
  );
  return planViews(db, list);
}

export async function planDetail(db: Queryable, id: string): Promise<InspectionPlanDetail> {
  const p = await requirePlan(db, id);
  const [base] = await planViews(db, [p]);
  const versions = await rows<VersionRow>(
    db,
    sql`${VERSION_SELECT} WHERE v.plan_id = ${id} ORDER BY v.version_no DESC`,
  );
  const assignments = await rows<AssignmentRow>(
    db,
    sql`SELECT * FROM quality.plan_assignment WHERE plan_id = ${id} ORDER BY priority, target_type, id`,
  );
  return {
    ...base!,
    versions: versions.map(versionView),
    assignments: await assignmentViews(db, assignments),
  };
}

export async function versionDetail(db: Queryable, id: string): Promise<PlanVersionDetail> {
  const v = await requireVersion(db, id);
  return { ...versionView(v), checkpoints: (await checkpointRows(db, id)).map(checkpointView) };
}

/** The checkpoints of the plan version in effect now (or the latest draft when none is). */
export async function currentCheckpoints(db: Queryable, planId: string, now: Date) {
  const v =
    (await versionInEffect(db, planId, now)) ??
    (await one<VersionRow>(
      db,
      sql`${VERSION_SELECT} WHERE v.plan_id = ${planId} ORDER BY v.version_no DESC LIMIT 1`,
    ));
  if (!v) return [];
  return (await checkpointRows(db, v.id)).map(checkpointView);
}

// -- versions in effect and resolution -----------------------------------------------------------
/** The approved version of the plan in effect at `at` (effective_from ≤ at < effective_to). */
export async function versionInEffect(db: Queryable, planId: string, at: Date) {
  return one<VersionRow>(
    db,
    sql`${VERSION_SELECT} WHERE v.plan_id = ${planId}
          AND v.status IN ('active', 'superseded', 'retired')
          AND v.effective_from <= ${at} AND (v.effective_to IS NULL OR v.effective_to > ${at})
        ORDER BY v.version_no DESC LIMIT 1`,
  );
}

export interface ResolutionContext {
  inspection_type: InspectionType;
  site_id: string | null;
  item_id: string | null;
  operation_code: string | null;
  machine_id: string | null;
  supplier_code: string | null;
  at: Date;
}

const RANK: Record<AssignmentTarget, number> = {
  item: 0,
  operation: 1,
  machine: 2,
  supplier: 3,
  item_type: 4,
};

/** All applicable plans for a context, best first (§ module comment). */
export async function resolvePlans(db: Queryable, c: ResolutionContext): Promise<PlanResolution[]> {
  const itemType = c.item_id ? (await findItems(db, [c.item_id])).get(c.item_id)?.item_type : null;
  const assignments = await rows<AssignmentRow & { plan_code: string }>(
    db,
    sql`SELECT a.*, p.plan_code FROM quality.plan_assignment a
        JOIN quality.inspection_plan p ON p.id = a.plan_id
        WHERE p.inspection_type = ${c.inspection_type} AND p.status = 'active' AND a.status = 'active'
          AND ${c.site_id ? sql`(a.site_id IS NULL OR a.site_id = ${c.site_id})` : sql`a.site_id IS NULL`}`,
  );
  const matches = (a: AssignmentRow): boolean => {
    switch (a.target_type) {
      case 'item':
        return Boolean(c.item_id) && a.target_id === c.item_id;
      case 'item_type':
        return Boolean(itemType) && a.target_code === itemType;
      case 'operation':
        return Boolean(c.operation_code) && a.target_code === c.operation_code;
      case 'machine':
        return Boolean(c.machine_id) && a.target_id === c.machine_id;
      case 'supplier':
        return Boolean(c.supplier_code) && a.target_code === c.supplier_code;
    }
  };
  const byPlan = new Map<string, (AssignmentRow & { plan_code: string })[]>();
  for (const a of assignments) byPlan.set(a.plan_id, [...(byPlan.get(a.plan_id) ?? []), a]);
  const candidates: {
    plan_id: string;
    plan_code: string;
    matched: AssignmentTarget[];
    siteSpecific: boolean;
    priority: number;
  }[] = [];
  for (const [planId, list] of byPlan) {
    const types = [...new Set(list.map((a) => a.target_type))];
    const hit = list.filter(matches);
    if (!types.every((t) => hit.some((a) => a.target_type === t))) continue;
    candidates.push({
      plan_id: planId,
      plan_code: list[0]!.plan_code,
      matched: types.sort((a, b) => RANK[a] - RANK[b]),
      siteSpecific: hit.some((a) => a.site_id !== null),
      priority: Math.min(...hit.map((a) => a.priority)),
    });
  }
  candidates.sort(
    (a, b) =>
      b.matched.length - a.matched.length ||
      RANK[a.matched[0]!] - RANK[b.matched[0]!] ||
      Number(b.siteSpecific) - Number(a.siteSpecific) ||
      a.priority - b.priority ||
      a.plan_code.localeCompare(b.plan_code),
  );
  const out: PlanResolution[] = [];
  for (const cand of candidates) {
    const v = await versionInEffect(db, cand.plan_id, c.at);
    if (!v) continue;
    out.push({
      plan_id: cand.plan_id,
      plan_code: cand.plan_code,
      plan_version_id: v.id,
      version_no: v.version_no,
      matched_by: cand.matched[0]!,
    });
  }
  return out;
}

export async function resolvePlan(db: Queryable, c: ResolutionContext) {
  return (await resolvePlans(db, c))[0] ?? null;
}

// -- writers -------------------------------------------------------------------------------------
type Settings = z.output<typeof PlanVersionSettingsBody>;

async function insertCheckpoints(
  ctx: CommandContext,
  versionId: string,
  list: readonly z.output<typeof PutPlanCheckpointsBody>['checkpoints'][number][],
) {
  const seen = new Set<string>();
  for (const [i, input] of list.entries()) {
    const field = `checkpoints.${i}`;
    if (seen.has(input.code.toUpperCase())) {
      throw invalid('CHECKPOINT_CODE_EXISTS', `Checkpoint ${input.code} is listed twice`, field);
    }
    seen.add(input.code.toUpperCase());
    if (input.template_id && !(await templateRow(ctx.tx, input.template_id))) {
      throw invalid('CHECKPOINT_NOT_FOUND', 'Library checkpoint not found', `${field}.template_id`);
    }
    const s = await resolveSpec(ctx.tx, input, field);
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO quality.plan_checkpoint (id, tenant_id, plan_version_id, seq, ${SPEC_COLUMN_LIST}, template_id)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${versionId}, ${(i + 1) * 10}, ${specValues(s)},
          ${input.template_id ?? null})`),
    );
  }
}

async function insertVersion(
  ctx: CommandContext,
  planId: string,
  versionNo: number,
  s: Settings,
  base: VersionRow | null,
): Promise<string> {
  const id = uuid7();
  const pick = <K extends keyof Settings & keyof VersionRow>(k: K, fallback: unknown) =>
    s[k] !== undefined ? s[k] : base ? base[k] : fallback;
  await withConflicts(() =>
    ctx.tx.execute(sql`
      INSERT INTO quality.inspection_plan_version (id, tenant_id, plan_id, version_no, status, sampling_method,
        sample_size, sample_percent, min_sample, max_sample, acceptance_number, frequency, frequency_value,
        instructions, required_skills, change_note, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${planId}, ${versionNo}, 'draft', ${pick('sampling_method', 'fixed')},
        ${pick('sample_size', 1)}, ${pick('sample_percent', null)}, ${pick('min_sample', null)},
        ${pick('max_sample', null)}, ${pick('acceptance_number', 0)}, ${pick('frequency', 'every_lot')},
        ${pick('frequency_value', null)}, ${pick('instructions', null)},
        ${JSON.stringify(pick('required_skills', []))}::jsonb, ${s.change_note ?? null}, 1,
        ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
  );
  return id;
}

export const CreateInspectionPlan = defineCommand({
  type: 'quality.CreateInspectionPlan.v1',
  permission: P.PLAN_MANAGE,
  schema: CreateInspectionPlanBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO quality.inspection_plan (id, tenant_id, plan_code, name, description, inspection_type, status,
          attributes, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.plan_code.toUpperCase()}, ${b.name}, ${b.description ?? null},
          ${b.inspection_type}, 'active', ${JSON.stringify(b.attributes)}::jsonb, 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    const versionId = await insertVersion(ctx, id, 1, b.settings, null);
    await insertCheckpoints(ctx, versionId, b.checkpoints);
    ctx.audit({
      resourceType: 'inspection_plan',
      resourceId: id,
      changes: changed({ plan_code: b.plan_code }),
    });
    return planDetail(ctx.tx, id);
  },
});

export const UpdateInspectionPlan = defineCommand({
  type: 'quality.UpdateInspectionPlan.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateInspectionPlanBody }),
  async handle({ id, changes }, ctx) {
    const p = await requirePlan(ctx.tx, id);
    checkVersion(ctx, p.version, `Plan ${p.plan_code}`);
    const set = [
      changes.name !== undefined ? sql`name = ${changes.name}` : null,
      changes.description !== undefined ? sql`description = ${changes.description}` : null,
      changes.attributes !== undefined
        ? sql`attributes = ${JSON.stringify(changes.attributes)}::jsonb`
        : null,
    ].filter((x) => x !== null);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'inspection_plan',
        id,
        p.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'inspection_plan', resourceId: id, changes: changed(changes) });
    return planDetail(ctx.tx, id);
  },
});

const PLAN_STATUS = { activate: 'active', deactivate: 'inactive', archive: 'archived' } as const;

export const SetPlanStatus = defineCommand({
  type: 'quality.SetPlanStatus.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'deactivate', 'archive']) }),
  async handle({ id, action }, ctx) {
    const p = await requirePlan(ctx.tx, id);
    checkVersion(ctx, p.version, `Plan ${p.plan_code}`);
    const to = PLAN_STATUS[action];
    if (p.status === to) throw conflict('NO_CHANGE', `The plan is already ${to}`);
    if (p.status === 'archived' && to !== 'active') {
      throw conflict('INVALID_STATE_TRANSITION', 'An archived plan can only be re-activated');
    }
    await guardedUpdate(
      ctx.tx,
      'inspection_plan',
      id,
      p.version,
      sql`status = ${to}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(
      QualityRecord.of('inspection_plan', 'plan', p).transition(action, p.status, to, ctx.now),
    );
    ctx.audit({
      resourceType: 'inspection_plan',
      resourceId: id,
      changes: changed({ status: to }),
    });
    return planDetail(ctx.tx, id);
  },
});

export const NewPlanVersion = defineCommand({
  type: 'quality.NewPlanVersion.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), body: NewPlanVersionBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const p = await requirePlan(ctx.tx, id);
    const latest = await one<VersionRow>(
      ctx.tx,
      sql`${VERSION_SELECT} WHERE v.plan_id = ${id} ORDER BY v.version_no DESC LIMIT 1`,
    );
    if (latest && (latest.status === 'draft' || latest.status === 'pending_approval')) {
      throw conflict(
        'DRAFT_EXISTS',
        `Version ${latest.version_no} of ${p.plan_code} is still open`,
        {
          plan_version_id: latest.id,
        },
      );
    }
    const base = body.copy_from_current ? latest : null;
    const versionId = await insertVersion(
      ctx,
      id,
      (latest?.version_no ?? 0) + 1,
      { change_note: body.change_note ?? null },
      base,
    );
    if (base) {
      await ctx.tx.execute(sql`
        INSERT INTO quality.plan_checkpoint (id, tenant_id, plan_version_id, seq, ${SPEC_COLUMN_LIST}, template_id)
        SELECT gen_random_uuid(), tenant_id, ${versionId}, seq, ${SPEC_COLUMN_LIST}, template_id
        FROM quality.plan_checkpoint WHERE plan_version_id = ${base.id}`);
    }
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: versionId,
      changes: changed({ plan_id: id }),
    });
    return versionDetail(ctx.tx, versionId);
  },
});

/** A version that may still be edited (draft). */
async function editableVersion(ctx: CommandContext, id: string, action: PlanVersionAction) {
  const v = await requireVersion(ctx.tx, id);
  checkVersion(ctx, v.version, `Plan version ${v.version_no}`);
  if (action === 'edit' && v.status !== 'draft') {
    throw conflict(
      'VERSION_LOCKED',
      `Version ${v.version_no} is ${v.status}; create a new version to change it`,
    );
  }
  guard('plan version', action, v.status, PLAN_VERSION_FROM[action]);
  return v;
}

export const UpdatePlanVersion = defineCommand({
  type: 'quality.UpdatePlanVersion.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), changes: PlanVersionSettingsBody }),
  async handle({ id, changes }, ctx) {
    const v = await editableVersion(ctx, id, 'edit');
    const cols = [
      'sampling_method',
      'sample_size',
      'sample_percent',
      'min_sample',
      'max_sample',
      'acceptance_number',
      'frequency',
      'frequency_value',
      'instructions',
      'change_note',
    ] as const;
    const set = cols
      .filter((c) => changes[c] !== undefined)
      .map((c) => sql`${sql.raw(c)} = ${(changes[c] as never) ?? null}`);
    if (changes.required_skills !== undefined) {
      set.push(sql`required_skills = ${JSON.stringify(changes.required_skills)}::jsonb`);
    }
    if (set.length > 0) {
      await withConflicts(() =>
        guardedUpdate(
          ctx.tx,
          'inspection_plan_version',
          id,
          v.version,
          sql.join(
            [
              ...set,
              sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
            ],
            sql`, `,
          ),
        ),
      );
    }
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed(changes),
    });
    return versionDetail(ctx.tx, id);
  },
});

export const PutPlanCheckpoints = defineCommand({
  type: 'quality.PutPlanCheckpoints.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), body: PutPlanCheckpointsBody }),
  async handle({ id, body }, ctx) {
    const v = await editableVersion(ctx, id, 'edit');
    await ctx.tx.execute(sql`DELETE FROM quality.plan_checkpoint WHERE plan_version_id = ${id}`);
    await insertCheckpoints(ctx, id, body.checkpoints);
    await guardedUpdate(
      ctx.tx,
      'inspection_plan_version',
      id,
      v.version,
      sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed({ checkpoints: body.checkpoints.map((c: PlanCheckpointInput) => c.code) }),
    });
    return versionDetail(ctx.tx, id);
  },
});

/** Problems that keep the version from being submitted. */
export async function versionProblems(db: Queryable, v: VersionRow) {
  const checkpoints = await checkpointRows(db, v.id);
  return planProblems(
    {
      sampling_method: v.sampling_method,
      sample_size: v.sample_size,
      sample_percent: v.sample_percent,
      min_sample: v.min_sample,
      max_sample: v.max_sample,
      acceptance_number: v.acceptance_number,
    },
    checkpoints.map((c) => criteriaOf({ ...c, ...specView(c) })),
  );
}

const versionRecord = (v: VersionRow) => QualityRecord.of('inspection_plan_version', 'plan', v);

export const SubmitPlanVersion = defineCommand({
  type: 'quality.SubmitPlanVersion.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const v = await editableVersion(ctx, id, 'submit');
    const problems = await versionProblems(ctx.tx, v);
    if (problems.length > 0) {
      throw invalid('PLAN_INVALID', 'The plan version is not complete', undefined, { problems });
    }
    await guardedUpdate(
      ctx.tx,
      'inspection_plan_version',
      id,
      v.version,
      sql`status = 'pending_approval', submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now},
          rejection_reason = NULL, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(versionRecord(v).transition('submit', v.status, 'pending_approval', ctx.now));
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed({ status: 'pending_approval' }),
    });
    return versionDetail(ctx.tx, id);
  },
});

export const ApprovePlanVersion = defineCommand({
  type: 'quality.ApprovePlanVersion.v1',
  permission: P.PLAN_APPROVE,
  schema: z.object({ id: z.uuid(), body: PlanVersionDecisionBody }),
  async handle({ id, body }, ctx) {
    const v = await editableVersion(ctx, id, 'approve');
    differentPerson(
      v.submitted_by,
      ctx.principal.id,
      'The submitter cannot approve the plan version',
    );
    const requested = body.effective_from ? new Date(body.effective_from) : ctx.now;
    const effective = requested > ctx.now ? requested : ctx.now;
    const plan = await requirePlan(ctx.tx, v.plan_id);
    const previous = await one<VersionRow>(
      ctx.tx,
      sql`${VERSION_SELECT} WHERE v.plan_id = ${v.plan_id} AND v.status = 'active'`,
    );
    if (previous) {
      // The previous version stays in effect until the new one starts.
      await guardedUpdate(
        ctx.tx,
        'inspection_plan_version',
        previous.id,
        previous.version,
        sql`status = 'superseded', effective_to = ${effective}, version = version + 1, updated_at = ${ctx.now},
            updated_by = ${ctx.principal.id}`,
      );
      ctx.track(versionRecord(previous).transition('supersede', 'active', 'superseded', ctx.now));
    }
    await guardedUpdate(
      ctx.tx,
      'inspection_plan_version',
      id,
      v.version,
      sql`status = 'active', approved_by = ${ctx.principal.id}, approved_at = ${ctx.now},
          effective_from = ${effective}, effective_to = NULL, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(
      versionRecord(v)
        .transition('approve', v.status, 'active', ctx.now, body.reason ?? null)
        .event(QUALITY_EVENTS.PLAN_VERSION_ACTIVATED, ctx.now, {
          plan_id: plan.id,
          plan_code: plan.plan_code,
          inspection_type: plan.inspection_type,
          plan_version_id: id,
          version_no: v.version_no,
          effective_from: effective.toISOString(),
          superseded_version_id: previous?.id ?? null,
        }),
    );
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed({ status: 'active' }),
    });
    return versionDetail(ctx.tx, id);
  },
});

export const RejectPlanVersion = defineCommand({
  type: 'quality.RejectPlanVersion.v1',
  permission: P.PLAN_APPROVE,
  schema: z.object({ id: z.uuid(), body: PlanVersionDecisionBody }),
  async handle({ id, body }, ctx) {
    const v = await editableVersion(ctx, id, 'reject');
    const reason = reasonRequired(body.reason);
    await guardedUpdate(
      ctx.tx,
      'inspection_plan_version',
      id,
      v.version,
      sql`status = 'draft', rejection_reason = ${reason}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(versionRecord(v).transition('reject', v.status, 'draft', ctx.now, reason));
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed({ status: 'draft', reason }),
    });
    return versionDetail(ctx.tx, id);
  },
});

export const RetirePlanVersion = defineCommand({
  type: 'quality.RetirePlanVersion.v1',
  permission: P.PLAN_APPROVE,
  schema: z.object({ id: z.uuid(), body: PlanVersionDecisionBody }),
  async handle({ id, body }, ctx) {
    const v = await editableVersion(ctx, id, 'retire');
    const reason = reasonRequired(body.reason);
    await guardedUpdate(
      ctx.tx,
      'inspection_plan_version',
      id,
      v.version,
      sql`status = 'retired', effective_to = ${ctx.now}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(versionRecord(v).transition('retire', v.status, 'retired', ctx.now, reason));
    ctx.audit({
      resourceType: 'inspection_plan_version',
      resourceId: id,
      changes: changed({ status: 'retired', reason }),
    });
    return versionDetail(ctx.tx, id);
  },
});

// -- assignments ---------------------------------------------------------------------------------
const ID_TARGETS: readonly AssignmentTarget[] = ['item', 'machine'];

export const AddPlanAssignment = defineCommand({
  type: 'quality.AddPlanAssignment.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid(), body: PlanAssignmentBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const p = await requirePlan(ctx.tx, id);
    const byId = ID_TARGETS.includes(body.target_type);
    if (byId && !body.target_id) {
      throw invalid(
        'TARGET_REQUIRED',
        `A ${body.target_type} assignment needs target_id`,
        'target_id',
      );
    }
    if (!byId && !body.target_code) {
      throw invalid(
        'TARGET_REQUIRED',
        `A ${body.target_type} assignment needs target_code`,
        'target_code',
      );
    }
    if (
      body.target_type === 'item' &&
      !(await findItems(ctx.tx, [body.target_id])).has(body.target_id!)
    ) {
      throw invalid('ITEM_NOT_FOUND', 'Item not found', 'target_id');
    }
    if (body.target_type === 'machine') {
      const m = (await findMachines(ctx.tx, [body.target_id])).get(body.target_id!);
      if (!m) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', 'target_id');
      if (body.site_id && m.site_id !== body.site_id) {
        throw invalid('WRONG_PLANT', 'The machine belongs to another plant', 'target_id');
      }
    }
    const aid = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO quality.plan_assignment (id, tenant_id, plan_id, site_id, target_type, target_id, target_code,
          priority, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${aid}, ${ctx.tenantId}, ${id}, ${body.site_id ?? null}, ${body.target_type},
          ${byId ? body.target_id! : null}, ${byId ? null : body.target_code!.trim()}, ${body.priority}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'plan_assignment',
      resourceId: aid,
      changes: changed({ plan_id: p.id, ...body }),
    });
    return planDetail(ctx.tx, id);
  },
});

export const RemovePlanAssignment = defineCommand({
  type: 'quality.RemovePlanAssignment.v1',
  permission: P.PLAN_MANAGE,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const a = await one<AssignmentRow>(
      ctx.tx,
      sql`SELECT * FROM quality.plan_assignment WHERE id = ${id}`,
    );
    if (!a) throw notFound('ASSIGNMENT_NOT_FOUND', 'Assignment not found');
    await ctx.tx.execute(sql`DELETE FROM quality.plan_assignment WHERE id = ${id}`);
    ctx.audit({
      resourceType: 'plan_assignment',
      resourceId: id,
      changes: changed({ removed: true }),
    });
    return planDetail(ctx.tx, a.plan_id);
  },
});

export const PLAN_COMMANDS = [
  CreateInspectionPlan,
  UpdateInspectionPlan,
  SetPlanStatus,
  NewPlanVersion,
  UpdatePlanVersion,
  PutPlanCheckpoints,
  SubmitPlanVersion,
  ApprovePlanVersion,
  RejectPlanVersion,
  RetirePlanVersion,
  AddPlanAssignment,
  RemovePlanAssignment,
];
