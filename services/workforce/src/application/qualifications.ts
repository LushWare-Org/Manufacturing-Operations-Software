/**
 * Skills, certifications, workforce requirements and qualification checks (plan §4.2–§4.4).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CERTIFICATION_ACTIONS,
  CreateRequirementBody,
  RecordCertificationBody,
  RecordSkillAssessmentBody,
  RenewCertificationBody,
  UpdateRequirementBody,
  type AssignmentRole,
  type CertificationAction,
  type EmployeeCertification,
  type EmployeeSkill,
  type RequirementTargetType,
  type SkillAssessment,
  type WorkforceRequirement,
} from '@mom/contracts';
import { Conflict, NotFound, uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { CATALOG_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import {
  certificationValidity,
  defaultExpiry,
  evaluateQualification,
  skillValidOn,
  type CertificationFacts,
  type QualificationOutcome,
  type RequirementFacts,
  type SkillFacts,
} from '../domain/qualification';
import { addMonths, localDate } from '../domain/time';
import { day, dayOrNull, iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  authorizeForEmployee,
  employeeSummaries,
  getEmployee,
  getSite,
  guardedUpdate,
  hiddenSummary,
  invalid,
  PERMISSIONS as P,
  reasonRequired,
  requireMembership,
  todayIn,
  withConflicts,
  type EmployeeRow,
} from './common';

// -- skills --------------------------------------------------------------------------------------
interface SkillRow {
  id: string;
  employee_id: string;
  skill_id: string;
  level_rank: number;
  status: 'active' | 'lapsed' | 'revoked';
  last_assessed_at: unknown;
  last_result: string | null;
  valid_until: unknown;
  version: number;
  code: string;
  name: string;
  category_name: string | null;
  proficiency_scale_id: string;
  level_name: string | null;
  max_rank: number;
}

const SKILL_SELECT = sql`
  SELECT es.*, s.code, s.name, s.proficiency_scale_id, sc.name AS category_name,
         pl.name AS level_name,
         (SELECT max(rank) FROM workforce.proficiency_level m WHERE m.scale_id = s.proficiency_scale_id) AS max_rank
  FROM workforce.employee_skill es
  JOIN workforce.skill s ON s.id = es.skill_id
  LEFT JOIN workforce.skill_category sc ON sc.id = s.skill_category_id
  LEFT JOIN workforce.proficiency_level pl ON pl.scale_id = s.proficiency_scale_id AND pl.rank = es.level_rank`;

export async function employeeSkills(
  db: Queryable,
  employeeId: string,
  today: string,
): Promise<EmployeeSkill[]> {
  const list = await rows<SkillRow>(
    db,
    sql`${SKILL_SELECT} WHERE es.employee_id = ${employeeId} ORDER BY s.code`,
  );
  return list.map((r) => skillView(r, today));
}

function skillView(r: SkillRow, today: string): EmployeeSkill {
  const validUntil = dayOrNull(r.valid_until);
  return {
    id: r.id,
    employee_id: r.employee_id,
    skill: {
      id: r.skill_id,
      code: r.code,
      name: r.name,
      category_name: r.category_name,
      proficiency_scale_id: r.proficiency_scale_id,
    },
    level_rank: r.level_rank,
    level_name: r.level_name ?? `Level ${r.level_rank}`,
    max_rank: Number(r.max_rank ?? r.level_rank),
    status: r.status,
    last_assessed_at: isoOrNull(r.last_assessed_at),
    last_result: (r.last_result as EmployeeSkill['last_result']) ?? null,
    valid_until: validUntil,
    is_valid: skillValidOn(
      { skill_id: r.skill_id, level_rank: r.level_rank, status: r.status, valid_until: validUntil },
      today,
    ),
    version: r.version,
  };
}

export async function assessments(
  db: Queryable,
  employeeId: string,
  skillId?: string,
): Promise<SkillAssessment[]> {
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT a.*, s.code AS skill_code, s.name AS skill_name, pl.name AS level_name
        FROM workforce.employee_skill_assessment a
        JOIN workforce.skill s ON s.id = a.skill_id
        LEFT JOIN workforce.proficiency_level pl ON pl.scale_id = s.proficiency_scale_id AND pl.rank = a.level_rank
        WHERE ${where([sql`a.employee_id = ${employeeId}`, skillId ? sql`a.skill_id = ${skillId}` : null])}
        ORDER BY a.assessed_at DESC, a.id DESC`,
  );
  return list.map((a) => ({
    id: a.id as string,
    employee_id: a.employee_id as string,
    skill_id: a.skill_id as string,
    skill_code: a.skill_code as string,
    skill_name: a.skill_name as string,
    level_rank: a.level_rank as number,
    level_name: (a.level_name as string) ?? `Level ${String(a.level_rank)}`,
    result: a.result as SkillAssessment['result'],
    method: a.method as SkillAssessment['method'],
    assessed_at: iso(a.assessed_at),
    assessor_user_id: (a.assessor_user_id as string) ?? null,
    assessor_name: (a.assessor_name as string) ?? null,
    valid_until: dayOrNull(a.valid_until),
    training_reference: (a.training_reference as string) ?? null,
    notes: (a.notes as string) ?? null,
    created_at: iso(a.created_at),
  }));
}

async function assessmentSite(
  ctx: CommandContext,
  e: EmployeeRow,
  siteId: string | null | undefined,
) {
  const site = siteId ?? e.primary_site_id;
  await requireMembership(ctx.tx, e, site);
  return site;
}

export const RecordSkillAssessment = defineCommand({
  type: 'workforce.RecordSkillAssessment.v1',
  permission: null,
  schema: RecordSkillAssessmentBody.extend({ employee_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const siteId = await assessmentSite(ctx, e, body.site_id);
    authorize(ctx.principal, P.SKILL_ASSESS, siteId);
    if (['terminated', 'archived'].includes(e.employment_status)) {
      throw new Conflict('The employee has left', { code: 'EMPLOYEE_NOT_ACTIVE' });
    }
    const skill = await one<{
      status: string;
      proficiency_scale_id: string;
      reassessment_months: number | null;
    }>(
      ctx.tx,
      sql`SELECT status, proficiency_scale_id, reassessment_months FROM workforce.skill WHERE id = ${body.skill_id}`,
    );
    if (!skill) throw invalid('NOT_FOUND', 'Skill not found', 'skill_id');
    if (skill.status !== 'active') throw invalid('INACTIVE', 'The skill is inactive', 'skill_id');
    const level = await one(
      ctx.tx,
      sql`SELECT 1 FROM workforce.proficiency_level WHERE scale_id = ${skill.proficiency_scale_id} AND rank = ${body.level_rank}`,
    );
    if (!level)
      throw invalid(
        'LEVEL_NOT_IN_SCALE',
        'The level does not exist in the skill’s scale',
        'level_rank',
      );
    const assessedAt = body.assessed_at ? new Date(body.assessed_at) : ctx.now;
    if (assessedAt.getTime() > ctx.now.getTime() + 5 * 60_000) {
      throw invalid('INVALID_DATE', 'The assessment cannot be in the future', 'assessed_at');
    }
    const site = await getSite(ctx.tx, siteId);
    const assessedDay = localDate(assessedAt, site?.time_zone ?? 'UTC');
    const validUntil =
      body.valid_until ??
      (skill.reassessment_months ? addMonths(assessedDay, skill.reassessment_months) : null);
    const assessmentId = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO workforce.employee_skill_assessment (id, tenant_id, site_id, employee_id, skill_id, level_rank, result,
        method, assessed_at, assessor_user_id, assessor_name, valid_until, training_reference, notes, recorded_by, created_at)
      VALUES (${assessmentId}, ${ctx.tenantId}, ${siteId}, ${e.id}, ${body.skill_id}, ${body.level_rank}, ${body.result},
        ${body.method}, ${assessedAt}, ${ctx.principal.id}, ${body.assessor_name ?? ctx.principal.displayName},
        ${validUntil}, ${body.training_reference ?? null}, ${body.notes ?? null}, ${ctx.principal.id}, ${ctx.now})`);
    const current = await one<{
      id: string;
      version: number;
      level_rank: number;
      last_assessed_at: unknown;
    }>(
      ctx.tx,
      sql`SELECT id, version, level_rank, last_assessed_at FROM workforce.employee_skill
          WHERE employee_id = ${e.id} AND skill_id = ${body.skill_id} FOR UPDATE`,
    );
    // A failed attempt keeps the current level; an older (back-dated) assessment never overrides a newer one.
    const newer =
      !current?.last_assessed_at || assessedAt >= new Date(iso(current.last_assessed_at));
    if (body.result !== 'failed' && newer) {
      if (current) {
        await ctx.tx.execute(sql`
          UPDATE workforce.employee_skill SET level_rank = ${body.level_rank}, status = 'active', last_assessed_at = ${assessedAt},
            last_result = ${body.result}, valid_until = ${validUntil}, last_assessment_id = ${assessmentId},
            version = version + 1, updated_at = ${ctx.now}
          WHERE id = ${current.id}`);
      } else {
        await ctx.tx.execute(sql`
          INSERT INTO workforce.employee_skill (id, tenant_id, employee_id, skill_id, level_rank, status, last_assessed_at,
            last_result, valid_until, last_assessment_id, version, created_at, updated_at)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${e.id}, ${body.skill_id}, ${body.level_rank}, 'active', ${assessedAt},
            ${body.result}, ${validUntil}, ${assessmentId}, 1, ${ctx.now}, ${ctx.now})`);
      }
    } else if (current && newer) {
      await ctx.tx
        .execute(sql`UPDATE workforce.employee_skill SET last_result = 'failed', updated_at = ${ctx.now},
                               version = version + 1 WHERE id = ${current.id}`);
    }
    ctx.track(
      WorkforceRecord.created(
        'EmployeeSkillAssessment',
        'employee',
        assessmentId,
        ctx.tenantId,
      ).event(
        'skill_updated',
        ctx.now,
        {
          employee_id: e.id,
          skill_id: body.skill_id,
          level_rank: body.level_rank,
          result: body.result,
          previous_rank: current?.level_rank ?? null,
          valid_until: validUntil,
        },
        siteId,
      ),
    );
    ctx.audit({ resourceType: 'employee_skill_assessment', resourceId: assessmentId });
    const [view] = await assessments(ctx.tx, e.id, body.skill_id);
    return view!;
  },
});

export const RevokeSkill = defineCommand({
  type: 'workforce.RevokeSkill.v1',
  permission: null,
  schema: z.object({
    employee_id: z.uuid(),
    skill_id: z.uuid(),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ employee_id, skill_id, reason }, ctx) {
    const e = await getEmployee(ctx.tx, employee_id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.SKILL_ASSESS, e);
    const why = reasonRequired(reason);
    const s = await one<{ id: string; status: string }>(
      ctx.tx,
      sql`SELECT id, status FROM workforce.employee_skill WHERE employee_id = ${employee_id} AND skill_id = ${skill_id} FOR UPDATE`,
    );
    if (!s) throw new NotFound('The employee has no such skill', { code: 'NOT_FOUND' });
    if (s.status === 'revoked')
      throw new Conflict('Already revoked', { code: 'INVALID_STATE_TRANSITION' });
    await ctx.tx.execute(
      sql`UPDATE workforce.employee_skill SET status = 'revoked', version = version + 1, updated_at = ${ctx.now} WHERE id = ${s.id}`,
    );
    const record = WorkforceRecord.existing('EmployeeSkill', 'employee', {
      id: s.id,
      tenant_id: ctx.tenantId,
      version: 1,
    });
    record
      .event(
        'skill_updated',
        ctx.now,
        { employee_id, skill_id, status: 'revoked', reason: why },
        e.primary_site_id,
      )
      .transition('revoke_skill', s.status, 'revoked', ctx.now, why);
    ctx.track(record);
    const site = await getSite(ctx.tx, e.primary_site_id);
    return {
      items: await employeeSkills(ctx.tx, employee_id, todayIn(site?.time_zone ?? 'UTC', ctx.now)),
    };
  },
});

// -- certifications ------------------------------------------------------------------------------
interface CertRow {
  id: string;
  tenant_id: string;
  site_id: string;
  employee_id: string;
  certification_type_id: string;
  certificate_number: string | null;
  issued_by: string | null;
  issued_on: unknown;
  expires_on: unknown;
  verification_status: CertificationFacts['verification_status'];
  verified_by: string | null;
  verified_at: unknown;
  document_id: string | null;
  status: CertificationFacts['status'];
  renews_certification_id: string | null;
  revoked_reason: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  type_code: string;
  type_name: string;
  renewal_warning_days: number;
  time_zone: string | null;
  renewed: boolean;
}

export const CERT_SELECT = sql`
  SELECT c.*, t.code AS type_code, t.name AS type_name, t.renewal_warning_days, s.time_zone,
         EXISTS (SELECT 1 FROM workforce.employee_certification n WHERE n.renews_certification_id = c.id) AS renewed
  FROM workforce.employee_certification c
  JOIN workforce.certification_type t ON t.id = c.certification_type_id
  LEFT JOIN workforce.site_ref s ON s.id = c.site_id`;

const certFacts = (r: CertRow): CertificationFacts => ({
  id: r.id,
  certification_type_id: r.certification_type_id,
  issued_on: day(r.issued_on),
  expires_on: dayOrNull(r.expires_on),
  verification_status: r.verification_status,
  status: r.status,
});

function certActions(r: CertRow): CertificationAction[] {
  const actions: CertificationAction[] = [];
  if (r.status !== 'active') return actions;
  if (r.verification_status === 'pending') actions.push('verify', 'reject');
  if (!r.renewed) actions.push('renew');
  actions.push('revoke');
  return actions;
}

export async function certificationViews(
  db: Queryable,
  list: CertRow[],
  now: Date,
): Promise<EmployeeCertification[]> {
  const people = await employeeSummaries(
    db,
    list.map((r) => r.employee_id),
  );
  return list.map((r) => {
    const today = localDate(now, r.time_zone ?? 'UTC');
    const { validity, daysToExpiry } = certificationValidity(
      certFacts(r),
      today,
      r.renewal_warning_days,
    );
    return {
      id: r.id,
      site_id: r.site_id,
      employee: people.get(r.employee_id) ?? hiddenSummary(r.employee_id),
      certification_type: { id: r.certification_type_id, code: r.type_code, name: r.type_name },
      certificate_number: r.certificate_number,
      issued_by: r.issued_by,
      issued_on: day(r.issued_on),
      expires_on: dayOrNull(r.expires_on),
      verification_status: r.verification_status,
      verified_by: r.verified_by,
      verified_at: isoOrNull(r.verified_at),
      document_id: r.document_id,
      status: r.status,
      renews_certification_id: r.renews_certification_id,
      revoked_reason: r.revoked_reason,
      validity,
      days_to_expiry: daysToExpiry,
      notes: r.notes,
      allowed_actions: certActions(r),
      version: r.version,
      created_at: iso(r.created_at),
    };
  });
}

export async function certificationRows(db: Queryable, condition: SQL): Promise<CertRow[]> {
  return rows<CertRow>(
    db,
    sql`${CERT_SELECT} WHERE ${condition} ORDER BY c.expires_on NULLS LAST, c.issued_on DESC, c.id`,
  );
}

async function certView(ctx: CommandContext, id: string) {
  const [row] = await certificationRows(ctx.tx, sql`c.id = ${id}`);
  const [view] = await certificationViews(ctx.tx, [row!], ctx.now);
  return view!;
}

async function loadType(ctx: CommandContext, id: string) {
  const t = await one<{ status: string; validity_months: number | null }>(
    ctx.tx,
    sql`SELECT status, validity_months FROM workforce.certification_type WHERE id = ${id}`,
  );
  if (!t) throw invalid('NOT_FOUND', 'Certification type not found', 'certification_type_id');
  if (t.status !== 'active')
    throw invalid('INACTIVE', 'The certification type is inactive', 'certification_type_id');
  return t;
}

async function insertCertificate(
  ctx: CommandContext,
  e: EmployeeRow,
  siteId: string,
  typeId: string,
  body: z.output<typeof RenewCertificationBody>,
  validityMonths: number | null,
  renews: string | null,
): Promise<string> {
  const expires = body.expires_on ?? defaultExpiry(body.issued_on, validityMonths);
  if (expires && expires < body.issued_on)
    throw invalid('INVALID_DATE', 'Expiry is before the issue date', 'expires_on');
  const id = uuid7();
  await ctx.tx.execute(sql`
    INSERT INTO workforce.employee_certification (id, tenant_id, site_id, employee_id, certification_type_id,
      certificate_number, issued_by, issued_on, expires_on, verification_status, document_id, status,
      renews_certification_id, notes, version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${ctx.tenantId}, ${siteId}, ${e.id}, ${typeId}, ${body.certificate_number ?? null},
      ${body.issued_by ?? null}, ${body.issued_on}, ${expires}, 'pending', ${body.document_id ?? null}, 'active',
      ${renews}, ${body.notes ?? null}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
  return id;
}

export const RecordCertification = defineCommand({
  type: 'workforce.RecordCertification.v1',
  permission: null,
  schema: RecordCertificationBody.extend({ employee_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const siteId = await assessmentSite(ctx, e, body.site_id);
    authorize(ctx.principal, P.CERTIFICATION_MANAGE, siteId);
    if (['terminated', 'archived'].includes(e.employment_status)) {
      throw new Conflict('The employee has left', { code: 'EMPLOYEE_NOT_ACTIVE' });
    }
    const type = await loadType(ctx, body.certification_type_id);
    const id = await insertCertificate(
      ctx,
      e,
      siteId,
      body.certification_type_id,
      body,
      type.validity_months,
      null,
    );
    ctx.track(
      WorkforceRecord.created('EmployeeCertification', 'employee', id, ctx.tenantId).event(
        'certification_added',
        ctx.now,
        {
          employee_id: e.id,
          certification_id: id,
          certification_type_id: body.certification_type_id,
          issued_on: body.issued_on,
        },
        siteId,
      ),
    );
    return certView(ctx, id);
  },
});

export const CertificationActionCommand = defineCommand({
  type: 'workforce.CertificationAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(CERTIFICATION_ACTIONS),
    note: z.string().max(1000).nullish(),
    document_id: z.uuid().nullish(),
    renewal: RenewCertificationBody.nullish(),
  }),
  async handle({ id, action, note, document_id, renewal }, ctx) {
    const [row] = await certificationRows(ctx.tx, sql`c.id = ${id}`);
    if (!row) throw new NotFound('Certificate not found', { code: 'NOT_FOUND' });
    await ctx.tx.execute(
      sql`SELECT 1 FROM workforce.employee_certification WHERE id = ${id} FOR UPDATE`,
    );
    const record = WorkforceRecord.existing('EmployeeCertification', 'employee', row);
    ctx.requireVersion(record);
    if (!certActions(row).includes(action)) {
      throw new Conflict(`Cannot ${action} this certificate`, {
        code:
          row.status !== 'active'
            ? 'CERTIFICATION_NOT_ACTIVE'
            : row.renewed
              ? 'ALREADY_RENEWED'
              : 'INVALID_STATE_TRANSITION',
        details: { status: row.status, verification_status: row.verification_status },
      });
    }
    const e = await getEmployee(ctx.tx, row.employee_id);
    const audited = { verification_status: row.verification_status, status: row.status };
    if (action === 'verify' || action === 'reject') {
      authorize(ctx.principal, P.CERTIFICATION_VERIFY, row.site_id);
      const to = action === 'verify' ? 'verified' : 'rejected';
      if (action === 'reject') reasonRequired(note, 'note');
      record.event(
        `certification_${to}`,
        ctx.now,
        { employee_id: e.id, certification_id: id, note: note ?? null },
        row.site_id,
      );
      await guardedUpdate(
        ctx.tx,
        'employee_certification',
        id,
        record.persistedVersion,
        sql`
        verification_status = ${to}, verified_by = ${ctx.principal.id}, verified_at = ${ctx.now},
        document_id = COALESCE(${document_id ?? null}::uuid, document_id),
        notes = CASE WHEN ${note ?? null}::text IS NULL THEN notes ELSE concat_ws(E'\n', notes, ${note ?? null}::text) END,
        version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      );
      record.transition(action, row.verification_status, to, ctx.now, note ?? null);
      ctx.track(record);
      ctx.audit({
        resourceType: 'employee_certification',
        resourceId: id,
        changes: { verification_status: { from: audited.verification_status, to } },
      });
      return certView(ctx, id);
    }
    authorize(ctx.principal, P.CERTIFICATION_MANAGE, row.site_id);
    if (action === 'revoke') {
      const why = reasonRequired(note, 'note');
      record
        .event(
          'certification_revoked',
          ctx.now,
          { employee_id: e.id, certification_id: id, reason: why },
          row.site_id,
        )
        .transition('revoke', row.status, 'revoked', ctx.now, why);
      await guardedUpdate(
        ctx.tx,
        'employee_certification',
        id,
        record.persistedVersion,
        sql`
        status = 'revoked', revoked_reason = ${why}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      );
      ctx.track(record);
      return certView(ctx, id);
    }
    // renew: a new certificate replaces this one (chain via renews_certification_id).
    if (!renewal) throw invalid('RENEWAL_REQUIRED', 'Renewal details are required', 'renewal');
    if (renewal.issued_on < day(row.issued_on)) {
      throw invalid(
        'INVALID_DATE',
        'The renewal is issued before the current certificate',
        'issued_on',
      );
    }
    const type = await loadType(ctx, row.certification_type_id);
    const newId = await insertCertificate(
      ctx,
      e,
      row.site_id,
      row.certification_type_id,
      renewal,
      type.validity_months,
      id,
    );
    record
      .event(
        'certification_renewed',
        ctx.now,
        { employee_id: e.id, certification_id: id, renewed_by_certification_id: newId },
        row.site_id,
      )
      .transition('renew', row.status, 'superseded', ctx.now, null);
    await guardedUpdate(
      ctx.tx,
      'employee_certification',
      id,
      record.persistedVersion,
      sql`
      status = 'superseded', version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return certView(ctx, newId);
  },
});

// -- requirements --------------------------------------------------------------------------------
interface RequirementRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  target_type: RequirementTargetType;
  target_id: string;
  requirement_type: 'skill' | 'certification' | 'headcount';
  skill_id: string | null;
  min_level_rank: number | null;
  certification_type_id: string | null;
  assignment_role: AssignmentRole | null;
  quantity: number | null;
  is_mandatory: boolean;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  skill_code: string | null;
  skill_name: string | null;
  level_name: string | null;
  cert_code: string | null;
  cert_name: string | null;
  target_label: string | null;
}

const REQUIREMENT_SELECT = sql`
  SELECT r.*, s.code AS skill_code, s.name AS skill_name, pl.name AS level_name,
         ct.code AS cert_code, ct.name AS cert_name,
         COALESCE(wc.code || ' ' || wc.name, ws.code || ' ' || ws.name, m.machine_code || ' ' || m.name,
                  wo.work_order_number) AS target_label
  FROM workforce.workforce_requirement r
  LEFT JOIN workforce.skill s ON s.id = r.skill_id
  LEFT JOIN workforce.proficiency_level pl ON pl.scale_id = s.proficiency_scale_id AND pl.rank = r.min_level_rank
  LEFT JOIN workforce.certification_type ct ON ct.id = r.certification_type_id
  LEFT JOIN workforce.work_center_ref wc ON r.target_type = 'work_center' AND wc.id = r.target_id
  LEFT JOIN workforce.workstation_ref ws ON r.target_type = 'workstation' AND ws.id = r.target_id
  LEFT JOIN workforce.machine_ref m ON r.target_type = 'machine' AND m.id = r.target_id
  LEFT JOIN workforce.work_order_ref wo ON r.target_type = 'work_order' AND wo.id = r.target_id`;

export function requirementView(r: RequirementRow): WorkforceRequirement {
  return {
    id: r.id,
    site_id: r.site_id,
    target_type: r.target_type,
    target_id: r.target_id,
    target_label:
      r.target_label ?? `${r.target_type.replaceAll('_', ' ')} ${r.target_id.slice(0, 8)}`,
    requirement_type: r.requirement_type,
    skill: r.skill_id
      ? { id: r.skill_id, code: r.skill_code ?? '', name: r.skill_name ?? '' }
      : null,
    min_level_rank: r.min_level_rank,
    min_level_name: r.level_name,
    certification_type: r.certification_type_id
      ? { id: r.certification_type_id, code: r.cert_code ?? '', name: r.cert_name ?? '' }
      : null,
    assignment_role: r.assignment_role,
    quantity: r.quantity,
    is_mandatory: r.is_mandatory,
    notes: r.notes,
    status: r.status,
    version: r.version,
    created_at: iso(r.created_at),
  };
}

export async function listRequirements(db: Queryable, condition: SQL): Promise<RequirementRow[]> {
  return rows<RequirementRow>(
    db,
    sql`${REQUIREMENT_SELECT} WHERE ${condition} ORDER BY r.target_type, r.requirement_type, r.id`,
  );
}

async function requirementById(ctx: CommandContext, id: string) {
  const [row] = await listRequirements(ctx.tx, sql`r.id = ${id}`);
  if (!row) throw new NotFound('Requirement not found', { code: 'NOT_FOUND' });
  return row;
}

/** Plant of a requirement target (null for organization-wide targets such as machine categories). */
async function targetSite(
  db: Queryable,
  type: RequirementTargetType,
  id: string,
): Promise<string | null | undefined> {
  const tbl: Partial<Record<RequirementTargetType, string>> = {
    work_center: 'work_center_ref',
    workstation: 'workstation_ref',
    machine: 'machine_ref',
    work_order: 'work_order_ref',
  };
  const name = tbl[type];
  if (!name) return null;
  const r = await one<{ site_id: string }>(
    db,
    sql`SELECT site_id FROM ${sql.raw(`workforce.${name}`)} WHERE id = ${id}`,
  );
  return r ? r.site_id : undefined;
}

const DUPLICATE_REQUIREMENT = {
  uq_workforce_requirement_active: {
    code: 'DUPLICATE_REQUIREMENT',
    message: 'The target already has this requirement',
  },
};

export const CreateRequirement = defineCommand({
  type: 'workforce.CreateRequirement.v1',
  permission: null,
  schema: CreateRequirementBody,
  successStatus: 201,
  async handle(body, ctx) {
    const known = await targetSite(ctx.tx, body.target_type, body.target_id);
    if (known === undefined)
      throw invalid('TARGET_NOT_FOUND', 'The target was not found', 'target_id');
    const siteId = known ?? body.site_id ?? null;
    if (known && body.site_id && body.site_id !== known)
      throw invalid('WRONG_PLANT', 'The target belongs to another plant', 'site_id');
    authorize(ctx.principal, P.REQUIREMENT_MANAGE, siteId);
    if (body.requirement_type === 'skill') {
      if (!body.skill_id || !body.min_level_rank)
        throw invalid('INVALID_REQUIREMENT', 'Skill and minimum level are required', 'skill_id');
      const lvl = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.skill s JOIN workforce.proficiency_level l
        ON l.scale_id = s.proficiency_scale_id AND l.rank = ${body.min_level_rank} WHERE s.id = ${body.skill_id} AND s.status = 'active'`,
      );
      if (!lvl)
        throw invalid(
          'LEVEL_NOT_IN_SCALE',
          'The skill is inactive or the level is not in its scale',
          'min_level_rank',
        );
    } else if (body.requirement_type === 'certification') {
      if (!body.certification_type_id)
        throw invalid(
          'INVALID_REQUIREMENT',
          'Certification type is required',
          'certification_type_id',
        );
      await loadType(ctx, body.certification_type_id);
    } else if (!body.assignment_role || !body.quantity) {
      throw invalid(
        'INVALID_REQUIREMENT',
        'Headcount requirements need a role and a quantity',
        'quantity',
      );
    }
    const id = uuid7();
    const isSkill = body.requirement_type === 'skill';
    const isCert = body.requirement_type === 'certification';
    const isHead = body.requirement_type === 'headcount';
    await withConflicts(ctx, DUPLICATE_REQUIREMENT, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.workforce_requirement (id, tenant_id, site_id, target_type, target_id, requirement_type,
          skill_id, min_level_rank, certification_type_id, assignment_role, quantity, is_mandatory, notes, status,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${siteId}, ${body.target_type}, ${body.target_id}, ${body.requirement_type},
          ${isSkill ? body.skill_id! : null}, ${isSkill ? body.min_level_rank! : null}, ${isCert ? body.certification_type_id! : null},
          ${body.assignment_role ?? null}, ${isHead ? body.quantity! : null}, ${body.is_mandatory}, ${body.notes ?? null}, 'active',
          1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'workforce_requirement', resourceId: id });
    return requirementView(await requirementById(ctx, id));
  },
});

export const UpdateRequirement = defineCommand({
  type: 'workforce.UpdateRequirement.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateRequirementBody }),
  async handle({ id, changes }, ctx) {
    const row = await requirementById(ctx, id);
    authorize(ctx.principal, P.REQUIREMENT_MANAGE, row.site_id);
    const record = WorkforceRecord.existing('WorkforceRequirement', 'requirement', row);
    ctx.requireVersion(record);
    if (changes.min_level_rank !== undefined) {
      if (row.requirement_type !== 'skill')
        throw invalid(
          'INVALID_REQUIREMENT',
          'Only skill requirements have a level',
          'min_level_rank',
        );
      const lvl = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.skill s JOIN workforce.proficiency_level l
        ON l.scale_id = s.proficiency_scale_id AND l.rank = ${changes.min_level_rank} WHERE s.id = ${row.skill_id}`,
      );
      if (!lvl)
        throw invalid(
          'LEVEL_NOT_IN_SCALE',
          'The level is not in the skill’s scale',
          'min_level_rank',
        );
    }
    if (changes.quantity !== undefined && row.requirement_type !== 'headcount') {
      throw invalid(
        'INVALID_REQUIREMENT',
        'Only headcount requirements have a quantity',
        'quantity',
      );
    }
    const fields = (
      ['min_level_rank', 'assignment_role', 'quantity', 'is_mandatory', 'notes'] as const
    ).filter((f) => changes[f] !== undefined);
    if (row.requirement_type === 'headcount' && changes.assignment_role === null) {
      throw invalid('INVALID_REQUIREMENT', 'Headcount requirements need a role', 'assignment_role');
    }
    record.event('requirement_updated', ctx.now, {
      id,
      changes: Object.fromEntries(fields.map((f) => [f, changes[f]])),
    });
    const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(
      ctx.tx,
      'workforce_requirement',
      id,
      record.persistedVersion,
      sql.join(sets, sql`, `),
    );
    return requirementView(await requirementById(ctx, id));
  },
});

export const ChangeRequirementStatus = defineCommand({
  type: 'workforce.ChangeRequirementStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const row = await requirementById(ctx, id);
    authorize(ctx.principal, P.REQUIREMENT_MANAGE, row.site_id);
    const record = WorkforceRecord.existing('WorkforceRequirement', 'requirement', row);
    ctx.requireVersion(record);
    const to = CATALOG_LIFECYCLE.target(row.status, action);
    record
      .event('requirement_status_changed', ctx.now, { id, from: row.status, to })
      .transition(action, row.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'workforce_requirement',
      id,
      record.persistedVersion,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return requirementView(await requirementById(ctx, id));
  },
});

// -- qualification service -----------------------------------------------------------------------
export interface TargetChain {
  siteId: string | null;
  pairs: [RequirementTargetType, string][];
}

/** Requirement targets that apply to a work order or workstation (plan §4.4). */
export async function targetChain(
  db: Queryable,
  type: RequirementTargetType,
  id: string,
): Promise<TargetChain> {
  const pairs: [RequirementTargetType, string][] = [[type, id]];
  let siteId: string | null = null;
  let workstationId: string | null = null;
  if (type === 'work_order') {
    const wo = await one<{
      site_id: string;
      operation_id: string;
      workstation_id: string | null;
      work_center_id: string;
    }>(
      db,
      sql`SELECT site_id, operation_id, workstation_id, work_center_id FROM workforce.work_order_ref WHERE id = ${id}`,
    );
    if (!wo) throw new NotFound('Work order not found', { code: 'WORK_ORDER_NOT_FOUND' });
    siteId = wo.site_id;
    pairs.push(['production_operation', wo.operation_id], ['work_center', wo.work_center_id]);
    workstationId = wo.workstation_id;
    if (workstationId) pairs.push(['workstation', workstationId]);
  } else if (type === 'workstation') {
    const ws = await one<{ site_id: string; work_center_id: string }>(
      db,
      sql`SELECT site_id, work_center_id FROM workforce.workstation_ref WHERE id = ${id}`,
    );
    if (!ws) throw new NotFound('Workstation not found', { code: 'WORKSTATION_NOT_FOUND' });
    siteId = ws.site_id;
    workstationId = id;
    pairs.push(['work_center', ws.work_center_id]);
  } else if (type === 'machine') {
    const m = await one<{ site_id: string; category_id: string }>(
      db,
      sql`SELECT site_id, category_id FROM workforce.machine_ref WHERE id = ${id}`,
    );
    if (m) {
      siteId = m.site_id;
      pairs.push(['machine_category', m.category_id]);
    }
  } else if (type === 'work_center') {
    siteId =
      (
        await one<{ site_id: string }>(
          db,
          sql`SELECT site_id FROM workforce.work_center_ref WHERE id = ${id}`,
        )
      )?.site_id ?? null;
  }
  if (workstationId) {
    const machines = await rows<{ id: string; category_id: string }>(
      db,
      sql`SELECT id, category_id FROM workforce.machine_ref
          WHERE workstations @> ${JSON.stringify([{ workstation_id: workstationId }])}::jsonb
            AND lifecycle_status NOT IN ('retired', 'disposed')`,
    );
    for (const m of machines) {
      const ws = (
        await one<{ t: string }>(
          db,
          sql`SELECT elem->>'assignment_type' AS t FROM workforce.machine_ref,
        jsonb_array_elements(workstations) elem WHERE id = ${m.id} AND elem->>'workstation_id' = ${workstationId}`,
        )
      )?.t;
      if (ws && !['primary', 'secondary'].includes(ws)) continue;
      pairs.push(['machine', m.id], ['machine_category', m.category_id]);
    }
  }
  return { siteId, pairs };
}

export async function chainRequirements(
  db: Queryable,
  chain: TargetChain,
): Promise<RequirementRow[]> {
  if (chain.pairs.length === 0) return [];
  const conditions = chain.pairs.map(
    ([t, i]) => sql`(r.target_type = ${t} AND r.target_id = ${i})`,
  );
  return listRequirements(
    db,
    sql`r.status = 'active' AND (${sql.join(conditions, sql` OR `)})
        AND (r.site_id IS NULL ${chain.siteId ? sql`OR r.site_id = ${chain.siteId}` : sql``})`,
  );
}

export const requirementFacts = (r: RequirementRow): RequirementFacts => ({
  id: r.id,
  requirement_type: r.requirement_type,
  skill_id: r.skill_id,
  min_level_rank: r.min_level_rank,
  certification_type_id: r.certification_type_id,
  assignment_role: r.assignment_role,
  is_mandatory: r.is_mandatory,
  code: r.skill_code ?? r.cert_code ?? '',
  name: r.skill_name ?? r.cert_name ?? '',
  min_level_name: r.level_name,
});

/**
 * Skill requirements carried by a task (maintenance work orders): mandatory, for every role,
 * evaluated like registry requirements. Unknown skills are refused.
 */
export async function taskSkillRequirements(
  db: Queryable,
  skills: readonly { skill_id: string; min_level_rank?: number | null }[],
  field = 'required_skills',
): Promise<RequirementFacts[]> {
  if (skills.length === 0) return [];
  const found = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM workforce.skill WHERE id = ANY(${uuidArray(skills.map((s) => s.skill_id))})`,
  );
  const byId = new Map(found.map((s) => [s.id, s]));
  return skills.map((s, i) => {
    const skill = byId.get(s.skill_id);
    if (!skill) throw invalid('SKILL_NOT_FOUND', 'Skill not found', `${field}.${i}.skill_id`);
    return {
      id: `task-skill:${skill.id}`,
      requirement_type: 'skill' as const,
      skill_id: skill.id,
      min_level_rank: s.min_level_rank ?? 1,
      certification_type_id: null,
      assignment_role: null,
      is_mandatory: true,
      code: skill.code,
      name: skill.name,
    };
  });
}

/** Skills and certificates of employees, for evaluation. */
export async function qualificationFacts(db: Queryable, employeeIds: string[]) {
  const skills = new Map<string, SkillFacts[]>();
  const certs = new Map<string, CertificationFacts[]>();
  if (employeeIds.length === 0) return { skills, certs };
  const ids = uuidArray([...new Set(employeeIds)]);
  for (const s of await rows<{
    employee_id: string;
    skill_id: string;
    level_rank: number;
    status: SkillFacts['status'];
    valid_until: unknown;
  }>(
    db,
    sql`SELECT employee_id, skill_id, level_rank, status, valid_until FROM workforce.employee_skill WHERE employee_id = ANY(${ids})`,
  )) {
    const list = skills.get(s.employee_id) ?? [];
    list.push({
      skill_id: s.skill_id,
      level_rank: s.level_rank,
      status: s.status,
      valid_until: dayOrNull(s.valid_until),
    });
    skills.set(s.employee_id, list);
  }
  for (const c of await rows<CertRow>(
    db,
    sql`SELECT * FROM workforce.employee_certification c WHERE c.employee_id = ANY(${ids})`,
  )) {
    const list = certs.get(c.employee_id) ?? [];
    list.push(certFacts(c));
    certs.set(c.employee_id, list);
  }
  return { skills, certs };
}

export async function qualify(
  db: Queryable,
  employeeIds: string[],
  target: { type: RequirementTargetType; id: string } | null,
  role: AssignmentRole | null | undefined,
  window: { from: Date; to: Date },
  timeZone: string,
  /** Requirements of the task itself (e.g. a maintenance work order's skills). */
  extra: RequirementFacts[] = [],
): Promise<{ requirements: RequirementRow[]; outcomes: Map<string, QualificationOutcome> }> {
  const chain = target
    ? await targetChain(db, target.type, target.id)
    : { siteId: null, pairs: [] as [RequirementTargetType, string][] };
  const requirements = await chainRequirements(db, chain);
  const facts = [...requirements.map(requirementFacts), ...extra];
  const { skills, certs } = await qualificationFacts(db, employeeIds);
  const days = [...new Set([localDate(window.from, timeZone), localDate(window.to, timeZone)])];
  const outcomes = new Map<string, QualificationOutcome>();
  for (const id of employeeIds) {
    outcomes.set(
      id,
      evaluateQualification(facts, skills.get(id) ?? [], certs.get(id) ?? [], role, days),
    );
  }
  return { requirements, outcomes };
}

/** Snapshot stored with an assignment (the evaluation as it was when assigned). */
export const qualificationSnapshot = (o: QualificationOutcome, now: Date) => ({
  status: o.status,
  checked_at: now.toISOString(),
  unmet: o.unmet.map((u) => ({
    code: u.code,
    problem: u.problem,
    detail: u.detail,
    requirement_id: u.requirement_id,
  })),
  requirement_ids: o.requirementIds,
});

export const QUALIFICATION_COMMANDS = [
  RecordSkillAssessment,
  RevokeSkill,
  RecordCertification,
  CertificationActionCommand,
  CreateRequirement,
  UpdateRequirement,
  ChangeRequirementStatus,
];
