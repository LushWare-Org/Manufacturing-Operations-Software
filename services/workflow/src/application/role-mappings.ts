/**
 * Role mapping (docs/DEV_SECTIONS/J-workflow-approval-management.md §13.3). Templates and
 * definitions name roles by code (`factory_manager`); an organization may call that role
 * something else, or split it over several roles. A mapping says which of the organization's
 * roles stand for a code. Role resolution everywhere (assignees, eligibility, escalation,
 * simulation, authority-limit and SoD role lookups) reads it through `roleMatches` / `rolesOf`.
 *
 * Organization-wide; managed with workflow.definition.manage, readable with definition read.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WF_ROLE_CODE,
  WfRoleMappingBody,
  type WfRoleMapping,
  type WfRoleMappingOverview,
  type WfUnresolvedRole,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { WorkflowRecord } from '../domain/record';
import { iso, one, rows } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  invalid,
  logActivity,
  notFound,
  PERMISSIONS as P,
  withConflicts,
} from './common';
import { revalidateVersions } from './definitions';
import { commandEnv } from './events';

interface MappingRow {
  id: string;
  tenant_id: string;
  role_code: string;
  maps_to: string[];
  description: string | null;
  version: number;
  updated_at: unknown;
}

const record = (r: Pick<MappingRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  WorkflowRecord.of('RoleMapping', 'rule', r, { created });

const log = (summary: string, id: string) => ({
  site_id: null,
  subject_kind: 'rule' as const,
  subject_id: id,
  activity_type: 'rule.changed',
  summary,
});

export async function listRoleMappings(db: Queryable): Promise<WfRoleMapping[]> {
  const list = await rows<MappingRow & { holder_count: number }>(
    db,
    sql`SELECT m.*, (SELECT count(DISTINCT r.user_id)::int FROM workflow.member_role r
          JOIN workflow.member_directory d ON d.id = r.member_id AND d.status = 'active'
          WHERE r.role_code = ANY (m.maps_to)) AS holder_count
        FROM workflow.role_mapping m ORDER BY m.role_code`,
  );
  return list.map((m) => ({
    id: m.id,
    role_code: m.role_code,
    maps_to: m.maps_to,
    description: m.description,
    holder_count: m.holder_count,
    version: m.version,
    updated_at: iso(m.updated_at),
  }));
}

/**
 * Role codes that definitions (their published and draft versions) assign to, that no member
 * holds and that are not mapped: what an administrator still has to map.
 */
export async function unresolvedRoles(db: Queryable): Promise<WfUnresolvedRole[]> {
  const list = await rows<{ role_code: string; id: string; code: string; name: string }>(
    db,
    sql`WITH used AS (
          SELECT DISTINCT d.id, d.code, d.name, a->>'role_code' AS role_code
          FROM workflow.workflow_definition d
          JOIN workflow.workflow_definition_version v ON v.definition_id = d.id
            AND (v.id = d.current_version_id OR v.status = 'draft')
          JOIN workflow.workflow_node n ON n.version_id = v.id
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(n.config->'assignees') = 'array' THEN n.config->'assignees' ELSE '[]'::jsonb END) a
          WHERE a->>'type' = 'role'
          UNION
          SELECT DISTINCT d.id, d.code, d.name, n.config->>'role_code'
          FROM workflow.workflow_definition d
          JOIN workflow.workflow_definition_version v ON v.definition_id = d.id
            AND (v.id = d.current_version_id OR v.status = 'draft')
          JOIN workflow.workflow_node n ON n.version_id = v.id
          WHERE n.node_type = 'escalation' AND n.config->>'role_code' IS NOT NULL)
        SELECT u.role_code, u.id, u.code, u.name FROM used u
        WHERE NOT EXISTS (SELECT 1 FROM workflow.member_role r WHERE r.role_code = u.role_code)
          AND NOT EXISTS (SELECT 1 FROM workflow.role_mapping m WHERE m.role_code = u.role_code)
        ORDER BY u.role_code, u.code`,
  );
  const map = new Map<string, WfUnresolvedRole>();
  for (const r of list) {
    const e = map.get(r.role_code) ?? { role_code: r.role_code, definitions: [] };
    e.definitions.push({ id: r.id, code: r.code, name: r.name });
    map.set(r.role_code, e);
  }
  return [...map.values()];
}

export async function roleMappingOverview(db: Queryable): Promise<WfRoleMappingOverview> {
  const held = await rows<{ role_code: string; role_name: string | null; holders: number }>(
    db,
    sql`SELECT r.role_code, max(r.role_name) AS role_name, count(DISTINCT r.user_id)::int AS holders
        FROM workflow.member_role r
        JOIN workflow.member_directory d ON d.id = r.member_id AND d.status = 'active'
        GROUP BY r.role_code ORDER BY r.role_code`,
  );
  return {
    items: await listRoleMappings(db),
    unresolved: await unresolvedRoles(db),
    held_roles: held,
  };
}

/** Create or replace the mapping of a role code (If-Match applies to an existing mapping). */
export const PutRoleMapping = defineCommand({
  type: 'workflow.PutRoleMapping.v1',
  permission: null,
  schema: WfRoleMappingBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.DEFINITION_MANAGE, null);
    const targets = [...new Set(b.maps_to)];
    if (targets.includes(b.role_code)) {
      throw invalid('MAPPING_TO_ITSELF', 'A role cannot be mapped to itself', 'maps_to');
    }
    // No chains: a mapped code is resolved once, so a target must be a real role, not a mapping.
    const chained = await rows<{ role_code: string }>(
      ctx.tx,
      sql`SELECT role_code FROM workflow.role_mapping
          WHERE role_code = ANY (${`{${targets.join(',')}}`}::text[])`,
    );
    if (chained.length > 0) {
      throw invalid(
        'MAPPING_CHAIN',
        `${chained.map((c) => c.role_code).join(', ')} is itself mapped; map to the organization's roles directly`,
        'maps_to',
      );
    }
    const usedAsTarget = await one(
      ctx.tx,
      sql`SELECT 1 FROM workflow.role_mapping WHERE ${b.role_code} = ANY (maps_to)`,
    );
    if (usedAsTarget) {
      throw invalid(
        'MAPPING_CHAIN',
        `${b.role_code} is the target of another mapping; it cannot be mapped itself`,
        'role_code',
      );
    }
    const before = await one<MappingRow>(
      ctx.tx,
      sql`SELECT * FROM workflow.role_mapping WHERE role_code = ${b.role_code} FOR UPDATE`,
    );
    const array = `{${targets.join(',')}}`;
    let id: string;
    if (before) {
      checkVersion(ctx, before.version, `The mapping of ${b.role_code}`);
      id = before.id;
      await ctx.tx.execute(sql`
        UPDATE workflow.role_mapping SET maps_to = ${array}::text[], description = ${b.description ?? null},
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${id}`);
    } else {
      id = uuid7();
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO workflow.role_mapping (id, tenant_id, role_code, maps_to, description, version, created_at,
            updated_at, created_by, updated_by)
          VALUES (${id}, ${ctx.tenantId}, ${b.role_code}, ${array}::text[], ${b.description ?? null}, 1, ${ctx.now},
            ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
      );
    }
    await logActivity(
      commandEnv(ctx),
      log(`Role ${b.role_code} mapped to ${targets.join(', ')}`, id),
    );
    ctx.track(
      record(
        { id, tenant_id: ctx.tenantId, version: (before?.version ?? 0) + 1 },
        !before,
      ).transition(before ? 'update' : 'create', null, 'active', ctx.now),
    );
    await revalidateVersions(ctx.tx);
    ctx.audit({
      resourceType: 'workflow_role_mapping',
      resourceId: id,
      changes: { maps_to: { from: before?.maps_to ?? null, to: targets } },
    });
    return (await listRoleMappings(ctx.tx)).find((m) => m.id === id)!;
  },
});

export const DeleteRoleMapping = defineCommand({
  type: 'workflow.DeleteRoleMapping.v1',
  permission: null,
  schema: z.object({ role_code: z.string().regex(WF_ROLE_CODE) }),
  async handle({ role_code }, ctx) {
    authorize(ctx.principal, P.DEFINITION_MANAGE, null);
    const m = await one<MappingRow>(
      ctx.tx,
      sql`SELECT * FROM workflow.role_mapping WHERE role_code = ${role_code} FOR UPDATE`,
    );
    if (!m) throw notFound('MAPPING_NOT_FOUND', `No mapping for ${role_code}`);
    checkVersion(ctx, m.version, `The mapping of ${role_code}`);
    await ctx.tx.execute(sql`DELETE FROM workflow.role_mapping WHERE id = ${m.id}`);
    await logActivity(commandEnv(ctx), log(`Mapping of role ${role_code} removed`, m.id));
    await revalidateVersions(ctx.tx);
    ctx.audit({
      resourceType: 'workflow_role_mapping',
      resourceId: m.id,
      changes: { maps_to: { from: m.maps_to, to: null } },
    });
    return { deleted: true };
  },
});
