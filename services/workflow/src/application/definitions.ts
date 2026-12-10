/**
 * Workflow definitions (plan §4.8, §6.2): definitions with versions; a draft's graph is edited
 * freely and validated on every save; publishing freezes it (database trigger), retires the
 * previous published version and makes it the one new requests run. Running instances keep the
 * version they started with. Templates copy into a new draft; simulation walks a graph with
 * sample facts without creating anything.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WfCreateDefinitionBody,
  WfFromTemplateBody,
  WfGraphBody,
  WfPublishBody,
  WfUpdateDefinitionBody,
  WfVersionSettings,
  type WfAssignee,
  type WfCategory,
  type WfDefinition,
  type WfDefinitionDetail,
  type WfGraphBody as GraphBody,
  type WfSimulateBody,
  type WfSimulation,
  type WfSimulationStep,
  type WfValidationIssue,
  type WfVersion,
} from '@mom/contracts';
import { uuid7, ValidationFailed } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import type { Facts } from '../domain/conditions';
import {
  approvalConfig,
  incoming,
  nodeOf,
  normalizeConfig,
  selectTransitions,
  validateGraph,
  type Graph,
} from '../domain/graph';
import { WorkflowRecord } from '../domain/record';
import { TEMPLATES, templateOf } from '../domain/templates';
import { csv, escapeLike, iso, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  inList,
  invalid,
  logActivity,
  notFound,
  PERMISSIONS as P,
  userRefs,
  withConflicts,
} from './common';
import { ensureDefaults } from './defaults';
import { knownRoles, usersWithRole } from './directory';
import { loadGraph } from './engine';
import { commandEnv } from './events';
import { policyCodes } from './policies';

interface DefinitionRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  description: string | null;
  category: WfCategory;
  trigger_type: WfDefinition['trigger_type'];
  subject_type: string | null;
  site_id: string | null;
  status: 'active' | 'inactive';
  current_version_id: string | null;
  template_code: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}
interface VersionRow {
  id: string;
  tenant_id: string;
  definition_id: string;
  version_no: number;
  status: 'draft' | 'published' | 'retired';
  settings: WfVersion['settings'];
  trigger_conditions: WfVersion['trigger_conditions'];
  validation: WfValidationIssue[];
  change_note: string | null;
  published_at: unknown;
  published_by: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

const definitionRecord = (d: { id: string; tenant_id: string; version?: number }) =>
  WorkflowRecord.of('WorkflowDefinition', 'definition', d);

/** A minimal valid graph for a new definition: one approval by the department manager. */
const DEFAULT_GRAPH: GraphBody = {
  nodes: [
    { key: 'start', type: 'start', config: {} },
    {
      key: 'approval',
      type: 'approval',
      name: 'Approval',
      config: {
        mode: 'any',
        assignees: [{ type: 'role', role_code: 'department_manager', scope: 'site' }],
      },
    },
    { key: 'approved', type: 'end', name: 'Approved', config: { outcome: 'approved' } },
    { key: 'rejected', type: 'end', name: 'Rejected', config: { outcome: 'rejected' } },
  ],
  transitions: [
    { from: 'start', to: 'approval', priority: 100 },
    { from: 'approval', to: 'approved', on: 'approved', priority: 100 },
    { from: 'approval', to: 'rejected', on: 'rejected', priority: 100 },
  ],
};

const graphOf = (g: GraphBody): Graph => ({
  nodes: g.nodes.map((n) => ({
    key: n.key,
    type: n.type,
    name: n.name ?? null,
    config: normalizeConfig(n.type, n.config ?? {}).config,
    position: n.position ?? null,
  })),
  transitions: g.transitions.map((t) => ({
    from: t.from,
    to: t.to,
    on: t.on ?? null,
    condition: t.condition ?? null,
    priority: t.priority ?? 100,
  })),
});

async function validate(db: Queryable, graph: Graph): Promise<WfValidationIssue[]> {
  return validateGraph(graph, { policies: await policyCodes(db), roles: await knownRoles(db) });
}

/**
 * Re-runs validation of the draft and published versions after something they refer to changed
 * (a role mapping, J §13.3), so stored warnings such as UNKNOWN_ROLE follow. Validation is
 * derived: the version's own `version` is left alone so nobody's edit conflicts.
 */
export async function revalidateVersions(db: Queryable): Promise<void> {
  const versions = await rows<{ id: string }>(
    db,
    sql`SELECT id FROM workflow.workflow_definition_version WHERE status IN ('draft', 'published')`,
  );
  const context = { policies: await policyCodes(db), roles: await knownRoles(db) };
  for (const v of versions) {
    const issues = validateGraph(await loadGraph(db, v.id), context);
    await db.execute(sql`
      UPDATE workflow.workflow_definition_version SET validation = ${JSON.stringify(issues)}::jsonb
      WHERE id = ${v.id}`);
  }
}

/** Replace a draft's nodes, transitions, settings and validation. */
async function writeGraph(
  ctx: CommandContext,
  versionId: string,
  body: GraphBody,
): Promise<WfValidationIssue[]> {
  const graph = graphOf(body);
  const issues = await validate(ctx.tx, graph);
  await ctx.tx.execute(
    sql`DELETE FROM workflow.workflow_transition WHERE version_id = ${versionId}`,
  );
  await ctx.tx.execute(sql`DELETE FROM workflow.workflow_node WHERE version_id = ${versionId}`);
  const seen = new Set<string>();
  for (const n of graph.nodes) {
    if (seen.has(n.key)) continue; // reported as DUPLICATE_NODE; stored once
    seen.add(n.key);
    await ctx.tx.execute(sql`
      INSERT INTO workflow.workflow_node (id, tenant_id, version_id, node_key, node_type, name, config, position)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${versionId}, ${n.key}, ${n.type}, ${n.name}, ${JSON.stringify(n.config)}::jsonb,
        ${n.position ? JSON.stringify(n.position) : null}::jsonb)`);
  }
  for (const t of graph.transitions) {
    if (!seen.has(t.from) || !seen.has(t.to)) continue; // UNKNOWN_NODE is reported
    await ctx.tx.execute(sql`
      INSERT INTO workflow.workflow_transition (id, tenant_id, version_id, from_key, to_key, on_outcome, condition, priority)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${versionId}, ${t.from}, ${t.to}, ${t.on},
        ${t.condition ? JSON.stringify(t.condition) : null}::jsonb, ${t.priority})`);
  }
  const settings = WfVersionSettings.parse(body.settings ?? {});
  await ctx.tx.execute(sql`
    UPDATE workflow.workflow_definition_version SET settings = ${JSON.stringify(settings)}::jsonb,
      trigger_conditions = ${body.trigger_conditions ? JSON.stringify(body.trigger_conditions) : null}::jsonb,
      validation = ${JSON.stringify(issues)}::jsonb, version = version + 1, updated_at = ${ctx.now},
      updated_by = ${ctx.principal.id}
    WHERE id = ${versionId}`);
  return issues;
}

async function newVersion(
  ctx: CommandContext,
  definitionId: string,
  body: GraphBody,
  changeNote: string | null = null,
) {
  const n = await one<{ n: number }>(
    ctx.tx,
    sql`SELECT COALESCE(max(version_no), 0) + 1 AS n FROM workflow.workflow_definition_version WHERE definition_id = ${definitionId}`,
  );
  const id = uuid7();
  await withConflicts(() =>
    ctx.tx.execute(sql`
      INSERT INTO workflow.workflow_definition_version (id, tenant_id, definition_id, version_no, status, settings,
        change_note, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${definitionId}, ${n!.n}, 'draft', '{}'::jsonb, ${changeNote}, 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`),
  );
  await writeGraph(ctx, id, body);
  return id;
}

/** Definitions of one plant need the permission there; organization-wide ones organization-wide. */
const authorizeDefinition = (ctx: CommandContext, permission: string, siteId: string | null) =>
  authorize(ctx.principal, permission, siteId);

async function lockDefinition(ctx: CommandContext, id: string): Promise<DefinitionRow> {
  const d = await one<DefinitionRow>(
    ctx.tx,
    sql`SELECT * FROM workflow.workflow_definition WHERE id = ${id} FOR UPDATE`,
  );
  if (!d) throw notFound('DEFINITION_NOT_FOUND', 'Workflow definition not found');
  return d;
}

async function draftOf(db: Queryable, definitionId: string) {
  return one<VersionRow>(
    db,
    sql`SELECT * FROM workflow.workflow_definition_version WHERE definition_id = ${definitionId} AND status = 'draft'`,
  );
}

// -- views ---------------------------------------------------------------------------------------
async function definitionViews(db: Queryable, list: DefinitionRow[]): Promise<WfDefinition[]> {
  if (list.length === 0) return [];
  const ids = sql.join(
    list.map((d) => sql`${d.id}`),
    sql`, `,
  );
  const versions = await rows<{
    definition_id: string;
    id: string;
    version_no: number;
    status: string;
  }>(
    db,
    sql`SELECT definition_id, id, version_no, status FROM workflow.workflow_definition_version WHERE definition_id IN (${ids})`,
  );
  const active = await rows<{ definition_id: string; n: number }>(
    db,
    sql`SELECT definition_id, count(*)::int AS n FROM workflow.workflow_instance
        WHERE definition_id IN (${ids}) AND status IN ('running', 'waiting') GROUP BY definition_id`,
  );
  return list.map((d) => ({
    id: d.id,
    code: d.code,
    name: d.name,
    description: d.description,
    category: d.category,
    trigger_type: d.trigger_type,
    subject_type: d.subject_type,
    site_id: d.site_id,
    status: d.status,
    template_code: d.template_code,
    current_version_id: d.current_version_id,
    current_version_no: versions.find((v) => v.id === d.current_version_id)?.version_no ?? null,
    draft_version_id:
      versions.find((v) => v.definition_id === d.id && v.status === 'draft')?.id ?? null,
    active_instances: active.find((a) => a.definition_id === d.id)?.n ?? 0,
    version: d.version,
    created_at: iso(d.created_at),
    updated_at: iso(d.updated_at),
  }));
}

export async function listDefinitions(
  db: Queryable,
  q: { category?: string; status?: string; q?: string; limit: number },
) {
  const list = await rows<DefinitionRow>(
    db,
    sql`SELECT * FROM workflow.workflow_definition d WHERE ${where([
      q.category ? inList(sql`d.category`, csv(q.category)) : null,
      q.status ? inList(sql`d.status`, csv(q.status)) : null,
      q.q
        ? sql`(d.code ILIKE ${`%${escapeLike(q.q)}%`} OR d.name ILIKE ${`%${escapeLike(q.q)}%`})`
        : null,
    ])} ORDER BY d.category, d.code LIMIT ${q.limit}`,
  );
  return { items: await definitionViews(db, list), next_cursor: null };
}

export async function definitionDetail(db: Queryable, id: string): Promise<WfDefinitionDetail> {
  const d = await one<DefinitionRow>(
    db,
    sql`SELECT * FROM workflow.workflow_definition WHERE id = ${id}`,
  );
  if (!d) throw notFound('DEFINITION_NOT_FOUND', 'Workflow definition not found');
  const [base] = await definitionViews(db, [d]);
  const versions = await rows<VersionRow & { instance_count: number }>(
    db,
    sql`SELECT v.*, (SELECT count(*)::int FROM workflow.workflow_instance i WHERE i.version_id = v.id) AS instance_count
        FROM workflow.workflow_definition_version v WHERE v.definition_id = ${id} ORDER BY v.version_no DESC`,
  );
  return {
    ...base!,
    versions: versions.map((v) => ({
      id: v.id,
      version_no: v.version_no,
      status: v.status,
      published_at: isoOrNull(v.published_at),
      change_note: v.change_note,
      instance_count: v.instance_count,
    })),
  };
}

export async function versionDetail(db: Queryable, versionId: string): Promise<WfVersion> {
  const v = await one<VersionRow & { instance_count: number }>(
    db,
    sql`SELECT v.*, (SELECT count(*)::int FROM workflow.workflow_instance i WHERE i.version_id = v.id) AS instance_count
        FROM workflow.workflow_definition_version v WHERE v.id = ${versionId}`,
  );
  if (!v) throw notFound('VERSION_NOT_FOUND', 'Workflow version not found');
  const graph = await loadGraph(db, versionId);
  const refs = await userRefs(db, [v.published_by]);
  void refs;
  return {
    id: v.id,
    definition_id: v.definition_id,
    version_no: v.version_no,
    status: v.status,
    settings: WfVersionSettings.parse(v.settings ?? {}),
    trigger_conditions: v.trigger_conditions,
    nodes: graph.nodes,
    transitions: graph.transitions,
    validation: v.validation ?? [],
    change_note: v.change_note,
    published_at: isoOrNull(v.published_at),
    published_by: v.published_by,
    instance_count: v.instance_count,
    version: v.version,
    created_at: iso(v.created_at),
    updated_at: iso(v.updated_at),
  };
}

export const templates = () => TEMPLATES;

/** Validate a graph without saving it (the designer's live check). */
export async function validateBody(db: Queryable, body: GraphBody) {
  return validate(db, graphOf(body));
}

// -- commands ------------------------------------------------------------------------------------
export const CreateDefinition = defineCommand({
  type: 'workflow.CreateDefinition.v1',
  successStatus: 201,
  permission: null,
  schema: WfCreateDefinitionBody,
  async handle(b, ctx) {
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, b.site_id ?? null);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO workflow.workflow_definition (id, tenant_id, code, name, description, category, trigger_type,
          subject_type, site_id, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code}, ${b.name}, ${b.description ?? null}, ${b.category}, ${b.trigger_type},
          ${b.subject_type ?? null}, ${b.site_id ?? null}, 'inactive', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    await newVersion(ctx, id, b.graph ?? DEFAULT_GRAPH);
    await logActivity(commandEnv(ctx), {
      site_id: b.site_id ?? null,
      subject_kind: 'definition',
      subject_id: id,
      activity_type: 'definition.created',
      summary: `Workflow ${b.code} created`,
    });
    ctx.track(definitionRecord({ id, tenant_id: ctx.tenantId }));
    ctx.audit({ resourceType: 'workflow_definition', resourceId: id });
    return definitionDetail(ctx.tx, id);
  },
});

export const CreateFromTemplate = defineCommand({
  type: 'workflow.CreateFromTemplate.v1',
  successStatus: 201,
  permission: null,
  schema: WfFromTemplateBody,
  async handle(b, ctx) {
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, b.site_id ?? null);
    const t = templateOf(b.template_code);
    if (!t) throw invalid('TEMPLATE_NOT_FOUND', 'Unknown workflow template', 'template_code');
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO workflow.workflow_definition (id, tenant_id, code, name, description, category, trigger_type,
          subject_type, site_id, status, template_code, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code}, ${b.name ?? t.name}, ${t.description}, ${t.category}, 'manual',
          NULL, ${b.site_id ?? null}, 'inactive', ${t.code}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await newVersion(ctx, id, t.graph, `From template ${t.code}`);
    await logActivity(commandEnv(ctx), {
      site_id: b.site_id ?? null,
      subject_kind: 'definition',
      subject_id: id,
      activity_type: 'definition.created',
      summary: `Workflow ${b.code} created from template ${t.code}`,
    });
    ctx.track(definitionRecord({ id, tenant_id: ctx.tenantId }));
    ctx.audit({ resourceType: 'workflow_definition', resourceId: id });
    return definitionDetail(ctx.tx, id);
  },
});

export const UpdateDefinition = defineCommand({
  type: 'workflow.UpdateDefinition.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfUpdateDefinitionBody.shape),
  async handle({ id, ...b }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, d.site_id);
    if (b.site_id !== undefined && b.site_id !== d.site_id)
      authorizeDefinition(ctx, P.DEFINITION_MANAGE, b.site_id ?? null);
    checkVersion(ctx, d.version, 'The workflow definition');
    await ctx.tx.execute(sql`
      UPDATE workflow.workflow_definition SET name = ${b.name ?? d.name},
        description = ${b.description === undefined ? d.description : b.description},
        trigger_type = ${b.trigger_type ?? d.trigger_type},
        subject_type = ${b.subject_type === undefined ? d.subject_type : b.subject_type},
        site_id = ${b.site_id === undefined ? d.site_id : b.site_id},
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(definitionRecord(d));
    ctx.audit({ resourceType: 'workflow_definition', resourceId: id });
    return definitionDetail(ctx.tx, id);
  },
});

/** Save the draft's graph (creating the draft from the published version when there is none). */
export const SaveDraft = defineCommand({
  type: 'workflow.SaveDraft.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfGraphBody.shape),
  async handle({ id, ...graph }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, d.site_id);
    let draft = await draftOf(ctx.tx, id);
    if (draft) checkVersion(ctx, draft.version, 'The draft');
    const versionId = draft ? draft.id : await newVersion(ctx, id, graph);
    if (draft) await writeGraph(ctx, versionId, graph);
    draft = await draftOf(ctx.tx, id);
    await logActivity(commandEnv(ctx), {
      site_id: d.site_id,
      subject_kind: 'definition',
      subject_id: id,
      activity_type: 'definition.draft_saved',
      summary: `Workflow ${d.code}: draft v${draft!.version_no} saved (${(draft!.validation ?? []).filter((i) => i.severity === 'error').length} errors)`,
    });
    ctx.track(definitionRecord(d));
    ctx.audit({ resourceType: 'workflow_definition_version', resourceId: versionId });
    return versionDetail(ctx.tx, versionId);
  },
});

export const CreateDraft = defineCommand({
  type: 'workflow.CreateDraft.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, d.site_id);
    if (await draftOf(ctx.tx, id))
      throw conflict('DRAFT_EXISTS', 'The definition already has a draft version');
    let body: GraphBody = DEFAULT_GRAPH;
    if (d.current_version_id) {
      const v = await versionDetail(ctx.tx, d.current_version_id);
      body = {
        nodes: v.nodes.map((n) => ({
          key: n.key,
          type: n.type,
          name: n.name ?? undefined,
          config: n.config,
          position: n.position ?? undefined,
        })),
        transitions: v.transitions.map((t) => ({
          from: t.from,
          to: t.to,
          on: t.on ?? undefined,
          condition: t.condition ?? undefined,
          priority: t.priority,
        })),
        settings: v.settings,
        trigger_conditions: v.trigger_conditions,
      };
    }
    const versionId = await newVersion(ctx, id, body);
    ctx.track(definitionRecord(d));
    ctx.audit({ resourceType: 'workflow_definition_version', resourceId: versionId });
    return versionDetail(ctx.tx, versionId);
  },
});

export const DiscardDraft = defineCommand({
  type: 'workflow.DiscardDraft.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_MANAGE, d.site_id);
    const draft = await draftOf(ctx.tx, id);
    if (!draft) throw notFound('DRAFT_NOT_FOUND', 'The definition has no draft');
    if (!d.current_version_id)
      throw conflict('LAST_VERSION', 'The only version of a definition cannot be discarded');
    await ctx.tx.execute(
      sql`DELETE FROM workflow.workflow_transition WHERE version_id = ${draft.id}`,
    );
    await ctx.tx.execute(sql`DELETE FROM workflow.workflow_node WHERE version_id = ${draft.id}`);
    await ctx.tx.execute(
      sql`DELETE FROM workflow.workflow_definition_version WHERE id = ${draft.id}`,
    );
    ctx.track(definitionRecord(d));
    ctx.audit({ resourceType: 'workflow_definition_version', resourceId: draft.id });
    return definitionDetail(ctx.tx, id);
  },
});

export const PublishDraft = defineCommand({
  type: 'workflow.PublishDraft.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfPublishBody.shape),
  async handle({ id, change_note }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_PUBLISH, d.site_id);
    const draft = await draftOf(ctx.tx, id);
    if (!draft) throw notFound('DRAFT_NOT_FOUND', 'The definition has no draft to publish');
    checkVersion(ctx, draft.version, 'The draft');
    const issues = await validate(ctx.tx, await loadGraph(ctx.tx, draft.id));
    const errors = issues.filter((i) => i.severity === 'error');
    if (errors.length > 0) {
      throw new ValidationFailed('The workflow has errors and cannot be published', {
        code: 'WORKFLOW_INVALID',
        violations: errors.map((e) => ({
          field: e.node_key ?? 'graph',
          message: e.message,
          code: e.code,
        })),
        details: { issues },
      });
    }
    await ctx.tx.execute(sql`
      UPDATE workflow.workflow_definition_version SET status = 'retired', version = version + 1, updated_at = ${ctx.now}
      WHERE definition_id = ${id} AND status = 'published'`);
    await withConflicts(() =>
      ctx.tx.execute(sql`
        UPDATE workflow.workflow_definition_version SET status = 'published', published_at = ${ctx.now},
          published_by = ${ctx.principal.id}, change_note = COALESCE(${change_note ?? null}, change_note),
          validation = ${JSON.stringify(issues)}::jsonb, version = version + 1, updated_at = ${ctx.now}
        WHERE id = ${draft.id}`),
    );
    await ctx.tx.execute(sql`
      UPDATE workflow.workflow_definition SET current_version_id = ${draft.id}, status = 'active', version = version + 1,
        updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(
      definitionRecord(d)
        .event(
          'published',
          ctx.now,
          {
            definition_id: id,
            code: d.code,
            category: d.category,
            version_id: draft.id,
            version_no: draft.version_no,
            previous_version_id: d.current_version_id,
            change_note: change_note ?? null,
          },
          d.site_id,
        )
        .transition('publish', d.status, 'active', ctx.now, change_note ?? null),
    );
    await logActivity(commandEnv(ctx), {
      site_id: d.site_id,
      subject_kind: 'definition',
      subject_id: id,
      activity_type: 'definition.published',
      summary: `Workflow ${d.code} v${draft.version_no} published${change_note ? `: ${change_note}` : ''}`,
    });
    ctx.audit({
      resourceType: 'workflow_definition',
      resourceId: id,
      changes: { current_version: { from: d.current_version_id, to: draft.id } },
    });
    return definitionDetail(ctx.tx, id);
  },
});

export const DefinitionAction = defineCommand({
  type: 'workflow.DefinitionAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'deactivate']) }),
  async handle({ id, action }, ctx) {
    const d = await lockDefinition(ctx, id);
    authorizeDefinition(ctx, P.DEFINITION_PUBLISH, d.site_id);
    checkVersion(ctx, d.version, 'The workflow definition');
    const to = action === 'activate' ? 'active' : 'inactive';
    if (d.status === to) return definitionDetail(ctx.tx, id);
    if (to === 'active' && !d.current_version_id) {
      throw conflict('NOT_PUBLISHED', 'Publish a version before activating the workflow');
    }
    await ctx.tx.execute(sql`
      UPDATE workflow.workflow_definition SET status = ${to}, version = version + 1, updated_at = ${ctx.now},
        updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(
      definitionRecord(d)
        .event(
          action === 'activate' ? 'activated' : 'deactivated',
          ctx.now,
          { definition_id: id, code: d.code },
          d.site_id,
        )
        .transition(action, d.status, to, ctx.now),
    );
    await logActivity(commandEnv(ctx), {
      site_id: d.site_id,
      subject_kind: 'definition',
      subject_id: id,
      activity_type: `definition.${action}d`,
      summary: `Workflow ${d.code} ${action}d (running requests keep their version)`,
    });
    ctx.audit({
      resourceType: 'workflow_definition',
      resourceId: id,
      changes: { status: { from: d.status, to } },
    });
    return definitionDetail(ctx.tx, id);
  },
});

// -- simulation ----------------------------------------------------------------------------------
/**
 * Walk a version with sample facts: conditions are evaluated, approval steps take the outcome
 * given in `decisions` (default approved) and show who would be asked. Nothing is stored.
 */
export async function simulate(
  db: Queryable,
  versionId: string,
  body: WfSimulateBody,
  defaults: { category: WfCategory },
): Promise<WfSimulation> {
  const graph = await loadGraph(db, versionId);
  const issues = await validate(db, graph);
  const f = body.facts;
  const facts: Facts = {
    amount: f.amount ?? null,
    currency: f.currency ?? null,
    priority: f.priority ?? 'normal',
    category: defaults.category,
    request_type: f.request_type ?? 'general',
    emergency: f.emergency ?? false,
    site_id: f.site_id ?? '00000000-0000-0000-0000-000000000000',
    source_module: 'manual',
    source_type: null,
    department_id: null,
    requester_kind: 'user',
    context: f.context ?? {},
  };
  const steps: WfSimulationStep[] = [];
  const approvers: WfSimulation['approvers'] = [];
  const arrivals = new Map<string, number>();
  const queue: string[] = graph.nodes.filter((n) => n.type === 'start').map((n) => n.key);
  let outcome = 'incomplete';
  let guard = 0;
  while (queue.length > 0 && guard++ < 200) {
    const key = queue.shift()!;
    const node = nodeOf(graph, key);
    if (!node) break;
    let result: string | null = null;
    let detail: string;
    switch (node.type) {
      case 'approval':
      case 'review': {
        result = f.decisions?.[node.key] ?? 'approved';
        const cfg = approvalConfig(node);
        const people = await simulatePeople(db, cfg.assignees ?? [], f.site_id ?? null);
        const refs = await userRefs(db, people.users);
        approvers.push({
          node_key: node.key,
          name: node.name,
          candidates: people.users.map((u) => ({
            user_id: u,
            name: refs(u)?.name ?? 'Unknown user',
          })),
          assignees: people.labels,
        });
        detail = `${cfg.mode ?? 'any'}: ${people.labels.join(', ')} → ${result}`;
        break;
      }
      case 'parallel_join': {
        const n = (arrivals.get(key) ?? 0) + 1;
        arrivals.set(key, n);
        if (n < incoming(graph, key).length) {
          steps.push({
            node_key: key,
            node_type: node.type,
            name: node.name,
            outcome: null,
            detail: `waiting for branches (${n})`,
          });
          continue;
        }
        detail = 'all branches arrived';
        break;
      }
      case 'wait':
        detail = `waits ${(node.config as { minutes: number }).minutes} minutes`;
        break;
      case 'end':
        outcome = String((node.config as { outcome?: string }).outcome ?? 'approved');
        steps.push({
          node_key: key,
          node_type: node.type,
          name: node.name,
          outcome,
          detail: `ends: ${outcome}`,
        });
        queue.length = 0;
        continue;
      default:
        detail = node.type.replace('_', ' ');
    }
    const next = selectTransitions(graph, node, result, facts);
    if (next.length === 0 && (result === 'rejected' || result === 'returned')) {
      steps.push({ node_key: key, node_type: node.type, name: node.name, outcome: result, detail });
      outcome = result;
      queue.length = 0;
      continue;
    }
    if (node.type === 'condition') detail = `→ ${next[0]?.to ?? 'no branch matches'}`;
    steps.push({ node_key: key, node_type: node.type, name: node.name, outcome: result, detail });
    queue.push(...next.map((t) => t.to));
  }
  return { outcome, steps, approvers, issues };
}

async function simulatePeople(
  db: Queryable,
  assignees: readonly WfAssignee[],
  siteId: string | null,
) {
  const users: string[] = [];
  const labels: string[] = [];
  for (const a of assignees) {
    if (a.type === 'user') {
      users.push(a.user_id);
      labels.push('a named user');
    } else if (a.type === 'requester') labels.push('the requester');
    else if (a.type === 'context_user') labels.push(`the user in ${a.field}`);
    else {
      users.push(
        ...(await usersWithRole(
          db,
          a.role_code,
          siteId,
          siteId ? (a.scope ?? 'site') : 'organization',
        )),
      );
      labels.push(`role ${a.role_code}`);
    }
  }
  return { users: [...new Set(users)], labels };
}
