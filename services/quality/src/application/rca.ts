/**
 * Root cause analyses (plan §4.6): one or more analyses per NCR or CAPA with a method from the
 * policy list (five whys, fishbone, …) and method-specific analysis data. Completing an analysis
 * of an NCR records its root cause on the NCR when it has none yet.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { CreateQualityRcaBody, UpdateQualityRcaBody, type QualityRca } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { isoOrNull, one, rows } from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkVersion,
  codeRefs,
  conflict,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  requireCode,
} from './common';

interface RcaRow {
  id: string;
  tenant_id: string;
  site_id: string;
  ncr_id: string | null;
  capa_id: string | null;
  method: string;
  problem_statement: string | null;
  analysis: Record<string, unknown>;
  root_cause: string | null;
  root_cause_code_id: string | null;
  contributing_factors: string | null;
  status: 'draft' | 'completed';
  completed_by: string | null;
  completed_at: unknown;
  version: number;
}

export async function rcaViews(db: Queryable, filter: SQL): Promise<QualityRca[]> {
  const list = await rows<RcaRow>(
    db,
    sql`SELECT * FROM quality.root_cause_analysis WHERE ${filter} ORDER BY created_at`,
  );
  const codes = await codeRefs(
    db,
    list.map((r) => r.root_cause_code_id),
  );
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    ncr_id: r.ncr_id,
    capa_id: r.capa_id,
    method: r.method,
    problem_statement: r.problem_statement,
    analysis: r.analysis ?? {},
    root_cause: r.root_cause,
    root_cause_code: codes(r.root_cause_code_id),
    contributing_factors: r.contributing_factors,
    status: r.status,
    completed_by: r.completed_by,
    completed_at: isoOrNull(r.completed_at),
    version: r.version,
  }));
}

export async function rcaDetail(db: Queryable, id: string) {
  const [r] = await rcaViews(db, sql`id = ${id}`);
  if (!r) throw notFound('RCA_NOT_FOUND', 'Root cause analysis not found');
  return r;
}

/** NCR analyses need ncr.manage, CAPA analyses capa.manage, at the subject's plant. */
async function subjectSite(ctx: CommandContext, ncrId: string | null, capaId: string | null) {
  if (ncrId) {
    const n = await one<{ site_id: string; status: string }>(
      ctx.tx,
      sql`SELECT site_id, status FROM quality.non_conformance WHERE id = ${ncrId}`,
    );
    if (!n) throw invalid('NCR_NOT_FOUND', 'Non-conformance not found', 'ncr_id');
    authorize(ctx.principal, P.NCR_MANAGE, n.site_id);
    return n.site_id;
  }
  const c = await one<{ site_id: string }>(
    ctx.tx,
    sql`SELECT site_id FROM quality.capa WHERE id = ${capaId}`,
  );
  if (!c) throw invalid('CAPA_NOT_FOUND', 'CAPA not found', 'capa_id');
  authorize(ctx.principal, P.CAPA_MANAGE, c.site_id);
  return c.site_id;
}

export const CreateRca = defineCommand({
  type: 'quality.CreateRca.v1',
  permission: null,
  schema: CreateQualityRcaBody,
  successStatus: 201,
  async handle(b, ctx) {
    if (!b.ncr_id && !b.capa_id)
      throw invalid('SUBJECT_REQUIRED', 'An NCR or a CAPA is required', 'ncr_id');
    const siteId = await subjectSite(ctx, b.ncr_id ?? null, b.capa_id ?? null);
    if (b.capa_id && b.ncr_id) await subjectSite(ctx, null, b.capa_id);
    const policy = await loadPolicy(ctx.tx);
    if (!policy.rca_methods.includes(b.method)) {
      throw invalid('RCA_METHOD_UNKNOWN', `Method ${b.method} is not configured`, 'method', {
        allowed: policy.rca_methods,
      });
    }
    await requireCode(ctx.tx, b.root_cause_code_id, 'root_cause', 'root_cause_code_id');
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO quality.root_cause_analysis (id, tenant_id, site_id, ncr_id, capa_id, method, problem_statement,
        analysis, root_cause, root_cause_code_id, contributing_factors, status, version, created_at, updated_at,
        created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${siteId}, ${b.ncr_id ?? null}, ${b.capa_id ?? null}, ${b.method},
        ${b.problem_statement ?? null}, ${JSON.stringify(b.analysis)}::jsonb, ${b.root_cause ?? null},
        ${b.root_cause_code_id ?? null}, ${b.contributing_factors ?? null}, 'draft', 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({
      resourceType: 'root_cause_analysis',
      resourceId: id,
      changes: changed({ method: b.method }),
    });
    return rcaDetail(ctx.tx, id);
  },
});

async function lockRca(ctx: CommandContext, id: string) {
  const r = await one<RcaRow>(
    ctx.tx,
    sql`SELECT * FROM quality.root_cause_analysis WHERE id = ${id} FOR UPDATE`,
  );
  if (!r) throw notFound('RCA_NOT_FOUND', 'Root cause analysis not found');
  await subjectSite(ctx, r.ncr_id, r.capa_id);
  checkVersion(ctx, r.version, 'The analysis');
  if (r.status === 'completed') throw conflict('RCA_COMPLETED', 'The analysis is completed');
  return r;
}

export const UpdateRca = defineCommand({
  type: 'quality.UpdateRca.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateQualityRcaBody }),
  async handle({ id, changes }, ctx) {
    const r = await lockRca(ctx, id);
    await requireCode(ctx.tx, changes.root_cause_code_id, 'root_cause', 'root_cause_code_id');
    const set = (
      ['problem_statement', 'root_cause', 'root_cause_code_id', 'contributing_factors'] as const
    )
      .filter((k) => changes[k] !== undefined)
      .map((k) => sql`${sql.raw(k)} = ${(changes[k] as never) ?? null}`);
    if (changes.analysis !== undefined)
      set.push(sql`analysis = ${JSON.stringify(changes.analysis)}::jsonb`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'root_cause_analysis',
        id,
        r.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'root_cause_analysis', resourceId: id, changes: changed(changes) });
    return rcaDetail(ctx.tx, id);
  },
});

export const CompleteRca = defineCommand({
  type: 'quality.CompleteRca.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await lockRca(ctx, id);
    if (!r.root_cause?.trim())
      throw invalid('ROOT_CAUSE_REQUIRED', 'Record the root cause first', 'root_cause');
    await guardedUpdate(
      ctx.tx,
      'root_cause_analysis',
      id,
      r.version,
      sql`status = 'completed', completed_by = ${ctx.principal.id}, completed_at = ${ctx.now}, version = version + 1,
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    if (r.ncr_id) {
      await ctx.tx.execute(sql`
        UPDATE quality.non_conformance SET root_cause = ${r.root_cause},
          root_cause_code_id = COALESCE(root_cause_code_id, ${r.root_cause_code_id}), version = version + 1,
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${r.ncr_id} AND root_cause IS NULL`);
    }
    ctx.audit({
      resourceType: 'root_cause_analysis',
      resourceId: id,
      changes: changed({ status: 'completed' }),
    });
    return rcaDetail(ctx.tx, id);
  },
});

export const RCA_COMMANDS = [CreateRca, UpdateRca, CompleteRca];
