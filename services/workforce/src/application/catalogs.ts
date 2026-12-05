/**
 * Organization-level catalogs (plan §3.3): job titles, employee categories, skill categories,
 * proficiency scales (with ordered levels), skills and certification types.
 * Reads need workforce.employee.read in any plant; changes need workforce.catalog.manage.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateCertificationTypeBody,
  CreateEmployeeCategoryBody,
  CreateJobTitleBody,
  CreateProficiencyScaleBody,
  CreateSkillBody,
  CreateSkillCategoryBody,
  UpdateCertificationTypeBody,
  UpdateEmployeeCategoryBody,
  UpdateJobTitleBody,
  UpdateProficiencyScaleBody,
  UpdateSkillBody,
  UpdateSkillCategoryBody,
  type ProficiencyLevelInput,
  type WorkforceCatalogEntry,
  type WorkforceCatalogKind,
} from '@mom/contracts';
import { Conflict, NotFound, uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type CommandDefinition,
  type Queryable,
} from '@mom/service-kit';
import { CATALOG_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import { escapeLike, iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import { guardedUpdate, invalid, PERMISSIONS as P, withConflicts } from './common';

const CODE = /^[A-Z0-9][A-Z0-9._/-]*$/;

/** Per-kind extra columns (API field = column name). */
const EXTRA: Record<WorkforceCatalogKind, string[]> = {
  job_title: [],
  employee_category: ['category_kind'],
  skill_category: [],
  proficiency_scale: [],
  skill: ['skill_category_id', 'proficiency_scale_id', 'reassessment_months'],
  certification_type: ['issuing_authority', 'validity_months', 'renewal_warning_days'],
};

const LABEL: Record<WorkforceCatalogKind, string> = {
  job_title: 'Job title',
  employee_category: 'Employee category',
  skill_category: 'Skill category',
  proficiency_scale: 'Proficiency scale',
  skill: 'Skill',
  certification_type: 'Certification type',
};

type CatalogRow = Record<string, unknown> & {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  description: string | null;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
};

const table = (kind: WorkforceCatalogKind) => sql.raw(`workforce.${kind}`);

export async function getCatalog(
  db: Queryable,
  kind: WorkforceCatalogKind,
  id: string,
  forUpdate = false,
) {
  const row = await one<CatalogRow>(
    db,
    sql`SELECT * FROM ${table(kind)} WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!row) throw new NotFound(`${LABEL[kind]} not found`, { code: 'NOT_FOUND' });
  return row;
}

export async function scaleLevels(db: Queryable, scaleIds: readonly string[]) {
  const map = new Map<
    string,
    { rank: number; code: string; name: string; description: string | null }[]
  >();
  if (scaleIds.length === 0) return map;
  const r = await rows<{
    scale_id: string;
    rank: number;
    code: string;
    name: string;
    description: string | null;
  }>(
    db,
    sql`SELECT scale_id, rank, code, name, description FROM workforce.proficiency_level
        WHERE scale_id = ANY(${uuidArray([...new Set(scaleIds)])}) ORDER BY scale_id, rank`,
  );
  for (const l of r) {
    const list = map.get(l.scale_id) ?? [];
    list.push({ rank: l.rank, code: l.code, name: l.name, description: l.description });
    map.set(l.scale_id, list);
  }
  return map;
}

export async function catalogViews(
  db: Queryable,
  kind: WorkforceCatalogKind,
  list: CatalogRow[],
): Promise<WorkforceCatalogEntry[]> {
  const levels =
    kind === 'proficiency_scale'
      ? await scaleLevels(
          db,
          list.map((r) => r.id),
        )
      : new Map();
  const categoryIds =
    kind === 'skill' ? list.map((r) => r.skill_category_id as string | null).filter(Boolean) : [];
  const categories = new Map(
    categoryIds.length
      ? (
          await rows<{ id: string; name: string }>(
            db,
            sql`SELECT id, name FROM workforce.skill_category WHERE id = ANY(${uuidArray(categoryIds as string[])})`,
          )
        ).map((c) => [c.id, c.name])
      : [],
  );
  return list.map((r) => {
    const entry: WorkforceCatalogEntry = {
      id: r.id,
      kind,
      code: r.code,
      name: r.name,
      description: r.description,
      status: r.status,
      version: r.version,
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    };
    for (const field of EXTRA[kind]) (entry as Record<string, unknown>)[field] = r[field] ?? null;
    if (kind === 'skill') {
      entry.skill_category_name = categories.get(r.skill_category_id as string) ?? null;
    }
    if (kind === 'proficiency_scale') entry.levels = levels.get(r.id) ?? [];
    return entry;
  });
}

export async function listCatalog(
  db: Queryable,
  kind: WorkforceCatalogKind,
  q: { status?: string; q?: string },
): Promise<WorkforceCatalogEntry[]> {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<CatalogRow>(
    db,
    sql`SELECT * FROM ${table(kind)} WHERE ${where([
      q.status ? sql`status = ${q.status}` : null,
      term ? sql`(code ILIKE ${term} OR name ILIKE ${term})` : null,
    ])} ORDER BY code`,
  );
  return catalogViews(db, kind, list);
}

function normalizeCode(code: string): string {
  const upper = code.trim().toUpperCase();
  if (!CODE.test(upper)) {
    throw invalid('INVALID_CODE', 'Code: letters, digits and . _ / - only', 'code');
  }
  return upper;
}

function validateLevels(levels: ProficiencyLevelInput[]): void {
  const ranks = new Set<number>();
  const codes = new Set<string>();
  levels.forEach((l, i) => {
    if (ranks.has(l.rank))
      throw invalid('DUPLICATE_RANK', 'Each level needs its own rank', `levels.${i}.rank`);
    const code = l.code.toUpperCase();
    if (codes.has(code))
      throw invalid('DUPLICATE_CODE', 'Each level needs its own code', `levels.${i}.code`);
    ranks.add(l.rank);
    codes.add(code);
  });
}

async function writeLevels(ctx: CommandContext, scaleId: string, levels: ProficiencyLevelInput[]) {
  validateLevels(levels);
  const used = await rows<{ rank: number }>(
    ctx.tx,
    sql`SELECT DISTINCT es.level_rank AS rank FROM workforce.employee_skill es
        JOIN workforce.skill s ON s.id = es.skill_id WHERE s.proficiency_scale_id = ${scaleId}
        UNION SELECT DISTINCT r.min_level_rank FROM workforce.workforce_requirement r
        JOIN workforce.skill s ON s.id = r.skill_id
        WHERE s.proficiency_scale_id = ${scaleId} AND r.min_level_rank IS NOT NULL`,
  );
  const ranks = new Set(levels.map((l) => l.rank));
  const missing = used.map((u) => u.rank).filter((r) => !ranks.has(r));
  if (missing.length > 0) {
    throw new Conflict(`Ranks ${missing.join(', ')} are in use and must remain`, {
      code: 'LEVEL_NOT_IN_SCALE',
      details: { ranks: missing },
    });
  }
  await ctx.tx.execute(sql`DELETE FROM workforce.proficiency_level WHERE scale_id = ${scaleId}`);
  for (const l of levels) {
    await ctx.tx.execute(sql`
      INSERT INTO workforce.proficiency_level (tenant_id, scale_id, rank, code, name, description)
      VALUES (${ctx.tenantId}, ${scaleId}, ${l.rank}, ${l.code.trim().toUpperCase()}, ${l.name}, ${l.description ?? null})`);
  }
}

async function requireActiveRef(
  ctx: CommandContext,
  kind: WorkforceCatalogKind,
  id: string,
  field: string,
) {
  const row = await one<{ status: string }>(
    ctx.tx,
    sql`SELECT status FROM ${table(kind)} WHERE id = ${id}`,
  );
  if (!row) throw invalid('NOT_FOUND', `${LABEL[kind]} not found`, field);
  if (row.status !== 'active') throw invalid('INACTIVE', `${LABEL[kind]} is inactive`, field);
}

async function checkRefs(
  ctx: CommandContext,
  kind: WorkforceCatalogKind,
  body: Record<string, unknown>,
) {
  if (kind === 'skill') {
    if (body.proficiency_scale_id) {
      await requireActiveRef(
        ctx,
        'proficiency_scale',
        body.proficiency_scale_id as string,
        'proficiency_scale_id',
      );
    }
    if (body.skill_category_id) {
      await requireActiveRef(
        ctx,
        'skill_category',
        body.skill_category_id as string,
        'skill_category_id',
      );
    }
  }
}

const CODE_CONFLICTS = (kind: WorkforceCatalogKind) => ({
  [`uq_${kind}_code`]: { code: 'CODE_EXISTS', message: `${LABEL[kind]} code is already used` },
});

const sqlValue = (v: unknown) => (v === undefined ? null : v);

function createCommand(kind: WorkforceCatalogKind, schema: z.ZodObject) {
  return defineCommand({
    type: `workforce.Create${kind}.v1`,
    permission: P.CATALOG_MANAGE,
    schema,
    successStatus: 201,
    async handle(body: Record<string, unknown>, ctx) {
      const id = uuid7();
      const code = normalizeCode(body.code as string);
      await checkRefs(ctx, kind, body);
      const extras = EXTRA[kind];
      await withConflicts(ctx, CODE_CONFLICTS(kind), () =>
        ctx.tx.execute(sql`
          INSERT INTO ${table(kind)} (id, tenant_id, code, name, description, status, version,
            created_at, updated_at, created_by, updated_by
            ${extras.length ? sql`, ${sql.raw(extras.join(', '))}` : sql``})
          VALUES (${id}, ${ctx.tenantId}, ${code}, ${body.name}, ${sqlValue(body.description)}, 'active', 1,
            ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id}
            ${
              extras.length
                ? sql`, ${sql.join(
                    extras.map((f) => sql`${sqlValue(body[f])}`),
                    sql`, `,
                  )}`
                : sql``
            })`),
      );
      if (kind === 'proficiency_scale') {
        await writeLevels(ctx, id, body.levels as ProficiencyLevelInput[]);
      }
      ctx.track(
        WorkforceRecord.created(LABEL[kind], 'catalog', id, ctx.tenantId).event(
          'created',
          ctx.now,
          { kind, id, code },
        ),
      );
      ctx.audit({ resourceType: kind, resourceId: id });
      const [view] = await catalogViews(ctx.tx, kind, [await getCatalog(ctx.tx, kind, id)]);
      return view!;
    },
  });
}

const changesPayload = (schema: z.ZodObject) => z.object({ id: z.uuid(), changes: schema });

function updateCommand(kind: WorkforceCatalogKind, schema: z.ZodObject) {
  return defineCommand({
    type: `workforce.Update${kind}.v1`,
    permission: P.CATALOG_MANAGE,
    schema: changesPayload(schema),
    async handle({ id, changes }: { id: string; changes: Record<string, unknown> }, ctx) {
      const row = await getCatalog(ctx.tx, kind, id, true);
      const record = WorkforceRecord.existing(LABEL[kind], 'catalog', row);
      ctx.requireVersion(record);
      await checkRefs(ctx, kind, changes);
      const fields = ['name', 'description', ...EXTRA[kind]].filter(
        (f) => f !== 'proficiency_scale_id' && changes[f] !== undefined,
      );
      const before: Record<string, unknown> = {};
      for (const f of fields) before[f] = row[f];
      record.event('updated', ctx.now, {
        kind,
        id,
        changes: Object.fromEntries(fields.map((f) => [f, changes[f]])),
      });
      const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${sqlValue(changes[f])}`);
      sets.push(
        sql`version = ${record.version}`,
        sql`updated_at = ${ctx.now}`,
        sql`updated_by = ${ctx.principal.id}`,
      );
      await guardedUpdate(ctx.tx, kind, id, record.persistedVersion, sql.join(sets, sql`, `));
      if (kind === 'proficiency_scale' && changes.levels) {
        await writeLevels(ctx, id, changes.levels as ProficiencyLevelInput[]);
      }
      ctx.track(record);
      ctx.audit({
        resourceType: kind,
        resourceId: id,
        changes: Object.fromEntries(
          fields.map((f) => [f, { from: before[f] ?? null, to: changes[f] ?? null }]),
        ),
      });
      const [view] = await catalogViews(ctx.tx, kind, [await getCatalog(ctx.tx, kind, id)]);
      return view!;
    },
  });
}

function statusCommand(kind: WorkforceCatalogKind) {
  return defineCommand({
    type: `workforce.Change${kind}Status.v1`,
    permission: P.CATALOG_MANAGE,
    schema: z.object({
      id: z.uuid(),
      action: z.enum(['activate', 'deactivate']),
      reason: z.string().max(1000).nullish(),
    }),
    async handle({ id, action, reason }, ctx) {
      const row = await getCatalog(ctx.tx, kind, id, true);
      const record = WorkforceRecord.existing(LABEL[kind], 'catalog', row);
      ctx.requireVersion(record);
      const to = CATALOG_LIFECYCLE.target(row.status, action);
      record
        .event('status_changed', ctx.now, { kind, id, from: row.status, to })
        .transition(action, row.status, to, ctx.now, reason ?? null);
      await guardedUpdate(
        ctx.tx,
        kind,
        id,
        record.persistedVersion,
        sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      );
      ctx.track(record);
      const [view] = await catalogViews(ctx.tx, kind, [await getCatalog(ctx.tx, kind, id)]);
      return view!;
    },
  });
}

const SCHEMAS: Record<WorkforceCatalogKind, [z.ZodObject, z.ZodObject]> = {
  job_title: [CreateJobTitleBody, UpdateJobTitleBody],
  employee_category: [CreateEmployeeCategoryBody, UpdateEmployeeCategoryBody],
  skill_category: [CreateSkillCategoryBody, UpdateSkillCategoryBody],
  proficiency_scale: [CreateProficiencyScaleBody, UpdateProficiencyScaleBody],
  skill: [CreateSkillBody, UpdateSkillBody],
  certification_type: [CreateCertificationTypeBody, UpdateCertificationTypeBody],
};

export const CATALOG_COMMANDS = Object.fromEntries(
  (Object.keys(SCHEMAS) as WorkforceCatalogKind[]).map((kind) => [
    kind,
    [
      createCommand(kind, SCHEMAS[kind][0]),
      updateCommand(kind, SCHEMAS[kind][1]),
      statusCommand(kind),
    ],
  ]),
) as unknown as Record<
  WorkforceCatalogKind,
  [CommandDefinition, CommandDefinition, CommandDefinition]
>;

export const ALL_CATALOG_COMMANDS = Object.values(CATALOG_COMMANDS).flat();
