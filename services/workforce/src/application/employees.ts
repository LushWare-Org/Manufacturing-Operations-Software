/**
 * Employee registry (plan §3.4, §4.1): registration, master data with effective-dated history,
 * lifecycle, plant memberships, private details, user link and attendance identifiers.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddEmployeeSiteBody,
  CreateEmployeeBody,
  CreateIdentifierBody,
  EMPLOYEE_ACTIONS,
  EmployeeActionBody,
  EmployeePrivateBody,
  EndEmployeeSiteBody,
  LinkUserBody,
  SetPrimarySiteBody,
  UpdateEmployeeBody,
  type Employee,
  type EmployeeIdentifier,
  type EmployeePrivate,
} from '@mom/contracts';
import { Conflict, NotFound, toJson, uuid7, VersionConflict, type JsonObject } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { displayName, EMPLOYEE_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import { dayOrNull, iso, isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';
import {
  activeSiteIds,
  authorize,
  authorizeForEmployee,
  CONFLICT_CODES,
  employeeSnapshot,
  employmentEvent,
  getEmployee,
  getSite,
  guardedUpdate,
  invalid,
  nextNumber,
  PERMISSIONS as P,
  requireActiveSite,
  todayIn,
  withConflicts,
  type EmployeeRow,
} from './common';

// -- views ---------------------------------------------------------------------------------------
export async function employeeViews(db: Queryable, list: EmployeeRow[]): Promise<Employee[]> {
  if (list.length === 0) return [];
  const ids = list.map((e) => e.id);
  const sites = await rows<{
    employee_id: string;
    site_id: string;
    code: string | null;
    name: string | null;
    status: 'active' | 'ended';
    start_date: unknown;
    end_date: unknown;
  }>(
    db,
    sql`SELECT es.employee_id, es.site_id, s.code, s.name, es.status, es.start_date, es.end_date
        FROM workforce.employee_site es LEFT JOIN workforce.site_ref s ON s.id = es.site_id
        WHERE es.employee_id = ANY(${uuidArray(ids)}) ORDER BY es.start_date, s.code`,
  );
  const refs = async (tbl: string, idList: (string | null)[], extra = '') => {
    const wanted = [...new Set(idList.filter((x): x is string => Boolean(x)))];
    if (wanted.length === 0) return new Map<string, Record<string, string>>();
    const r = await rows<Record<string, string>>(
      db,
      sql`SELECT id, code, name ${sql.raw(extra)} FROM ${sql.raw(`workforce.${tbl}`)} WHERE id = ANY(${uuidArray(wanted)})`,
    );
    return new Map(r.map((x) => [x.id!, x]));
  };
  const titles = await refs(
    'job_title',
    list.map((e) => e.job_title_id),
  );
  const categories = await refs(
    'employee_category',
    list.map((e) => e.employee_category_id),
    ', category_kind',
  );
  const departments = await refs(
    'department_ref',
    list.map((e) => e.department_id),
  );
  const managerIds = [
    ...new Set(list.map((e) => e.reporting_manager_id).filter((x): x is string => Boolean(x))),
  ];
  const managers = new Map(
    managerIds.length
      ? (
          await rows<EmployeeRow>(
            db,
            sql`SELECT id, employee_number, first_name, last_name, preferred_name, employment_status
                FROM workforce.employee WHERE id = ANY(${uuidArray(managerIds)})`,
          )
        ).map((m) => [
          m.id,
          {
            id: m.id,
            employee_number: m.employee_number,
            display_name: displayName(m),
            employment_status: m.employment_status,
          },
        ])
      : [],
  );
  const summaryOf = (map: Map<string, Record<string, string>>, id: string | null) => {
    const r = id ? map.get(id) : undefined;
    return r ? { id: r.id!, code: r.code!, name: r.name! } : null;
  };
  return list.map((e) => {
    const category = e.employee_category_id ? categories.get(e.employee_category_id) : undefined;
    return {
      id: e.id,
      employee_number: e.employee_number,
      first_name: e.first_name,
      last_name: e.last_name,
      preferred_name: e.preferred_name,
      display_name: displayName(e),
      work_email: e.work_email,
      work_phone: e.work_phone,
      employment_type: e.employment_type as Employee['employment_type'],
      employment_status: e.employment_status,
      job_title: summaryOf(titles, e.job_title_id),
      category: category
        ? {
            id: category.id!,
            code: category.code!,
            name: category.name!,
            kind: category.category_kind as never,
          }
        : null,
      department: summaryOf(departments, e.department_id),
      primary_site_id: e.primary_site_id,
      sites: sites
        .filter((s) => s.employee_id === e.id)
        .map((s) => ({
          site_id: s.site_id,
          code: s.code ?? '',
          name: s.name ?? '',
          status: s.status,
          start_date: dayOrNull(s.start_date)!,
          end_date: dayOrNull(s.end_date),
          is_primary: s.site_id === e.primary_site_id,
        })),
      reporting_manager: e.reporting_manager_id
        ? (managers.get(e.reporting_manager_id) ?? {
            id: e.reporting_manager_id,
            employee_number: '',
            display_name: '(restricted)',
            employment_status: 'unknown',
          })
        : null,
      employment_start_date: dayOrNull(e.employment_start_date)!,
      employment_end_date: dayOrNull(e.employment_end_date),
      user_id: e.user_id,
      profile_photo_path: e.profile_photo_path,
      notes: e.notes,
      allowed_actions: EMPLOYEE_LIFECYCLE.allowedActions(e.employment_status),
      version: e.version,
      created_at: iso(e.created_at),
      updated_at: iso(e.updated_at),
    };
  });
}

export async function employeeView(db: Queryable, id: string): Promise<Employee> {
  const [view] = await employeeViews(db, [await getEmployee(db, id)]);
  return view!;
}

// -- reference checks ----------------------------------------------------------------------------
async function requireCatalog(
  ctx: CommandContext,
  tbl: string,
  id: string,
  field: string,
  label: string,
) {
  const r = await one<{ status: string }>(
    ctx.tx,
    sql`SELECT status FROM ${sql.raw(`workforce.${tbl}`)} WHERE id = ${id}`,
  );
  if (!r) throw invalid('NOT_FOUND', `${label} not found`, field);
  if (r.status !== 'active') throw invalid('INACTIVE', `${label} is inactive`, field);
}

async function checkReferences(
  ctx: CommandContext,
  body: Record<string, unknown>,
  selfId: string | null,
) {
  if (body.job_title_id)
    await requireCatalog(
      ctx,
      'job_title',
      body.job_title_id as string,
      'job_title_id',
      'Job title',
    );
  if (body.employee_category_id) {
    await requireCatalog(
      ctx,
      'employee_category',
      body.employee_category_id as string,
      'employee_category_id',
      'Employee category',
    );
  }
  if (body.department_id)
    await requireCatalog(
      ctx,
      'department_ref',
      body.department_id as string,
      'department_id',
      'Department',
    );
  if (body.reporting_manager_id) {
    const managerId = body.reporting_manager_id as string;
    if (managerId === selfId)
      throw invalid(
        'MANAGER_CYCLE',
        'An employee cannot report to themselves',
        'reporting_manager_id',
      );
    const manager = await one<{ employment_status: string }>(
      ctx.tx,
      sql`SELECT employment_status FROM workforce.employee WHERE id = ${managerId}`,
    );
    if (!manager) throw invalid('NOT_FOUND', 'Manager not found', 'reporting_manager_id');
    if (['terminated', 'archived'].includes(manager.employment_status)) {
      throw invalid(
        'EMPLOYEE_NOT_ACTIVE',
        'The manager has left the organization',
        'reporting_manager_id',
      );
    }
    if (selfId) {
      // Walk up from the new manager; reaching this employee would create a cycle.
      const chain = await rows<{ id: string }>(
        ctx.tx,
        sql`WITH RECURSIVE up(id, depth) AS (
              SELECT ${managerId}::uuid, 0
              UNION ALL
              SELECT e.reporting_manager_id, up.depth + 1 FROM workforce.employee e
              JOIN up ON e.id = up.id WHERE e.reporting_manager_id IS NOT NULL AND up.depth < 50)
            SELECT id FROM up`,
      );
      if (chain.some((c) => c.id === selfId)) {
        throw invalid(
          'MANAGER_CYCLE',
          'The reporting line would form a cycle',
          'reporting_manager_id',
        );
      }
    }
  }
  if (body.user_id) await requireMember(ctx, body.user_id as string);
}

async function requireMember(ctx: CommandContext, userId: string) {
  const m = await one<{ status: string }>(
    ctx.tx,
    sql`SELECT status FROM workforce.member_ref WHERE user_id = ${userId}`,
  );
  if (!m || m.status !== 'active') {
    throw invalid(
      'USER_NOT_MEMBER',
      'The user is not an active member of the organization',
      'user_id',
    );
  }
}

async function finish(ctx: CommandContext, record: WorkforceRecord, id: string): Promise<Employee> {
  record.withSnapshot(await employeeSnapshot(ctx.tx, id));
  ctx.track(record);
  return employeeView(ctx.tx, id);
}

async function insertMembership(
  ctx: CommandContext,
  employeeId: string,
  siteId: string,
  startDate: string,
) {
  await ctx.tx.execute(sql`
    INSERT INTO workforce.employee_site (id, tenant_id, site_id, employee_id, status, start_date, created_at, created_by)
    VALUES (${uuid7()}, ${ctx.tenantId}, ${siteId}, ${employeeId}, 'active', ${startDate}, ${ctx.now}, ${ctx.principal.id})`);
}

// -- commands ------------------------------------------------------------------------------------
export const RegisterEmployee = defineCommand({
  type: 'workforce.RegisterEmployee.v1',
  permission: P.EMPLOYEE_CREATE,
  schema: CreateEmployeeBody,
  siteId: (p) => p.primary_site_id,
  successStatus: 201,
  async handle(body, ctx) {
    await requireActiveSite(ctx.tx, body.primary_site_id, 'primary_site_id');
    const additional = [...new Set(body.additional_site_ids)].filter(
      (s) => s !== body.primary_site_id,
    );
    for (const [i, siteId] of additional.entries()) {
      await requireActiveSite(ctx.tx, siteId, `additional_site_ids.${i}`);
      authorize(ctx.principal, P.EMPLOYEE_CREATE, siteId);
    }
    await checkReferences(ctx, body, null);
    const id = uuid7();
    const number =
      body.employee_number?.trim() || (await nextNumber(ctx.tx, ctx.tenantId, 'employee', 'EMP-'));
    await withConflicts(ctx, CONFLICT_CODES, async () => {
      await ctx.tx.execute(sql`
        INSERT INTO workforce.employee (id, tenant_id, employee_number, first_name, last_name, preferred_name,
          work_email, work_phone, employment_type, employment_status, job_title_id, employee_category_id,
          department_id, primary_site_id, reporting_manager_id, employment_start_date, user_id, notes,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${number}, ${body.first_name}, ${body.last_name}, ${body.preferred_name ?? null},
          ${body.work_email ?? null}, ${body.work_phone ?? null}, ${body.employment_type}, ${body.initial_status},
          ${body.job_title_id ?? null}, ${body.employee_category_id ?? null}, ${body.department_id ?? null},
          ${body.primary_site_id}, ${body.reporting_manager_id ?? null}, ${body.employment_start_date},
          ${body.user_id ?? null}, ${body.notes ?? null}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
      for (const siteId of [body.primary_site_id, ...additional]) {
        await insertMembership(ctx, id, siteId, body.employment_start_date);
      }
    });
    await employmentEvent(
      ctx,
      id,
      'hired',
      body.employment_start_date,
      {
        status: body.initial_status,
        primary_site_id: body.primary_site_id,
        site_ids: [body.primary_site_id, ...additional],
        job_title_id: body.job_title_id ?? null,
        department_id: body.department_id ?? null,
      },
      null,
    );
    if (body.user_id) {
      await employmentEvent(
        ctx,
        id,
        'user_linked',
        body.employment_start_date,
        { user_id: body.user_id },
        null,
      );
    }
    const record = WorkforceRecord.created('Employee', 'employee', id, ctx.tenantId, {
      publishesState: true,
    })
      .event(
        'registered',
        ctx.now,
        { employee_id: id, employee_number: number, status: body.initial_status },
        body.primary_site_id,
      )
      .transition('register', null, body.initial_status, ctx.now);
    ctx.audit({ resourceType: 'employee', resourceId: id });
    return finish(ctx, record, id);
  },
});

const HISTORY_FIELDS: [string, string][] = [
  ['job_title_id', 'job_title_changed'],
  ['department_id', 'department_changed'],
  ['employee_category_id', 'category_changed'],
  ['employment_type', 'employment_type_changed'],
  ['reporting_manager_id', 'manager_changed'],
];
const UPDATABLE = [
  'first_name',
  'last_name',
  'preferred_name',
  'work_email',
  'work_phone',
  'employment_type',
  'job_title_id',
  'employee_category_id',
  'department_id',
  'reporting_manager_id',
  'employment_start_date',
  'profile_photo_path',
  'notes',
] as const;

export const UpdateEmployee = defineCommand({
  type: 'workforce.UpdateEmployee.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateEmployeeBody }),
  async handle({ id, changes }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    if (e.employment_status === 'archived') {
      throw new Conflict('Archived employees are read-only', { code: 'EMPLOYEE_ARCHIVED' });
    }
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    ctx.requireVersion(record);
    const changed = UPDATABLE.filter(
      (f) =>
        changes[f] !== undefined &&
        (changes[f] ?? null) !== ((e as unknown as Record<string, unknown>)[f] ?? null),
    );
    const refs = Object.fromEntries(changed.map((f) => [f, changes[f]]));
    await checkReferences(ctx, refs, id);
    if (changed.length === 0) return employeeView(ctx.tx, id);
    const primary = await getSite(ctx.tx, e.primary_site_id);
    const effective = changes.effective_date ?? todayIn(primary?.time_zone ?? 'UTC', ctx.now);
    const audit: Record<string, { from: unknown; to: unknown }> = {};
    for (const f of changed)
      audit[f] = {
        from: (e as unknown as Record<string, unknown>)[f] ?? null,
        to: changes[f] ?? null,
      };
    for (const [field, type] of HISTORY_FIELDS) {
      if (audit[field])
        await employmentEvent(ctx, id, type, effective, toJson(audit[field]), changes.reason);
    }
    record.event('updated', ctx.now, { employee_id: id, changes: audit }, e.primary_site_id);
    const sets: SQL[] = changed.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'employee', id, record.persistedVersion, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'employee', resourceId: id, changes: audit });
    return finish(ctx, record, id);
  },
});

/** Ends assignments and future plans of a leaving employee (plan §4.1 terminate). */
async function closeOutEmployee(
  ctx: CommandContext,
  e: EmployeeRow,
  endDate: string,
  reason: string,
) {
  await ctx.tx.execute(sql`
    UPDATE workforce.employee_shift_assignment
    SET status = CASE WHEN effective_from > ${endDate}::date THEN 'cancelled' ELSE status END,
        effective_to = CASE WHEN effective_from > ${endDate}::date THEN effective_to ELSE ${endDate}::date END,
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
    WHERE employee_id = ${e.id} AND status = 'active' AND (effective_to IS NULL OR effective_to > ${endDate}::date)`);
  await ctx.tx.execute(sql`
    UPDATE workforce.roster_entry SET status = 'cancelled', updated_at = ${ctx.now}
    WHERE employee_id = ${e.id} AND status = 'scheduled' AND work_date > ${endDate}::date`);
  await ctx.tx.execute(sql`
    UPDATE workforce.employee_workstation_assignment
    SET status = 'ended', end_at = GREATEST(start_at + interval '1 second', LEAST(COALESCE(end_at, ${ctx.now}), ${ctx.now})),
        ended_at = ${ctx.now}, ended_by = ${ctx.principal.id}, version = version + 1, updated_at = ${ctx.now}
    WHERE employee_id = ${e.id} AND status = 'active'`);
  await ctx.tx.execute(sql`
    UPDATE workforce.task_time_log
    SET ended_at = ${ctx.now}, minutes = GREATEST(0, floor(extract(epoch FROM (${ctx.now}::timestamptz - started_at)) / 60)::int),
        ended_by = ${ctx.principal.id}
    WHERE employee_id = ${e.id} AND ended_at IS NULL`);
  await ctx.tx.execute(sql`
    UPDATE workforce.employee_task_assignment t
    SET status = 'cancelled', cancel_reason = ${reason},
        worked_minutes = COALESCE((SELECT sum(minutes) FROM workforce.task_time_log l WHERE l.task_assignment_id = t.id), 0),
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
    WHERE employee_id = ${e.id} AND status IN ('planned', 'in_progress', 'paused')`);
  await ctx.tx.execute(sql`
    UPDATE workforce.employee_identifier SET status = 'revoked', revoked_at = ${ctx.now}
    WHERE employee_id = ${e.id} AND status = 'active'`);
}

export const ChangeEmployeeLifecycle = defineCommand({
  type: 'workforce.ChangeEmployeeLifecycle.v1',
  permission: null,
  schema: EmployeeActionBody.extend({ id: z.uuid(), action: z.enum(EMPLOYEE_ACTIONS) }),
  async handle({ id, action, reason, effective_date }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.EMPLOYEE_LIFECYCLE, e);
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    ctx.requireVersion(record);
    const to = EMPLOYEE_LIFECYCLE.target(e.employment_status, action);
    const primary = await getSite(ctx.tx, e.primary_site_id);
    const date = effective_date ?? todayIn(primary?.time_zone ?? 'UTC', ctx.now);
    const sets: SQL[] = [sql`employment_status = ${to}`];
    if (action === 'terminate') {
      if (date < e.employment_start_date) {
        throw invalid(
          'INVALID_DATE',
          'The end date is before the employment start date',
          'effective_date',
        );
      }
      sets.push(sql`employment_end_date = ${date}`);
      await closeOutEmployee(ctx, e, date, reason?.trim() || 'Employee terminated');
    }
    if (action === 'rehire')
      sets.push(sql`employment_end_date = NULL`, sql`employment_start_date = ${date}`);
    const eventName = {
      activate: 'activated',
      deactivate: 'deactivated',
      terminate: 'terminated',
      rehire: 'rehired',
      archive: 'archived',
    }[action];
    await employmentEvent(ctx, id, eventName, date, { from: e.employment_status, to }, reason);
    record
      .event(
        eventName,
        ctx.now,
        {
          employee_id: id,
          from: e.employment_status,
          to,
          effective_date: date,
          reason: reason ?? null,
        },
        e.primary_site_id,
      )
      .transition(action, e.employment_status, to, ctx.now, reason ?? null);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'employee', id, record.persistedVersion, sql.join(sets, sql`, `));
    return finish(ctx, record, id);
  },
});

// -- private details -----------------------------------------------------------------------------
export async function privateView(db: Queryable, employeeId: string): Promise<EmployeePrivate> {
  const r = await one<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.employee_private WHERE employee_id = ${employeeId}`,
  );
  return {
    employee_id: employeeId,
    personal_email: (r?.personal_email as string) ?? null,
    personal_phone: (r?.personal_phone as string) ?? null,
    address: (r?.address as string) ?? null,
    date_of_birth: dayOrNull(r?.date_of_birth),
    national_id_reference: (r?.national_id_reference as string) ?? null,
    emergency_contact_name: (r?.emergency_contact_name as string) ?? null,
    emergency_contact_phone: (r?.emergency_contact_phone as string) ?? null,
    emergency_contact_relationship: (r?.emergency_contact_relationship as string) ?? null,
    version: (r?.version as number) ?? 0,
    updated_at: isoOrNull(r?.updated_at),
  };
}

const PRIVATE_FIELDS = [
  'personal_email',
  'personal_phone',
  'address',
  'date_of_birth',
  'national_id_reference',
  'emergency_contact_name',
  'emergency_contact_phone',
  'emergency_contact_relationship',
] as const;

export const UpdateEmployeePrivate = defineCommand({
  type: 'workforce.UpdateEmployeePrivate.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: EmployeePrivateBody }),
  async handle({ id, changes }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    await authorizeForEmployee(ctx, P.EMPLOYEE_READ_PRIVATE, e);
    const current = await privateView(ctx.tx, id);
    const expected = ctx.meta.expectedVersion;
    if (expected !== null && expected !== current.version) {
      throw new VersionConflict(
        `Private details were modified (expected version ${expected}, current ${current.version})`,
      );
    }
    const merged = {
      ...current,
      ...Object.fromEntries(
        PRIVATE_FIELDS.filter((f) => changes[f] !== undefined).map((f) => [f, changes[f]]),
      ),
    };
    const values = PRIVATE_FIELDS.map((f) => sql`${merged[f] ?? null}`);
    await ctx.tx.execute(sql`
      INSERT INTO workforce.employee_private (employee_id, tenant_id, site_id, ${sql.raw(PRIVATE_FIELDS.join(', '))}, version, updated_at, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${e.primary_site_id}, ${sql.join(values, sql`, `)}, 1, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (employee_id) DO UPDATE SET
        ${sql.join(
          PRIVATE_FIELDS.map((f) => sql`${sql.raw(f)} = excluded.${sql.raw(f)}`),
          sql`, `,
        )},
        site_id = excluded.site_id, version = workforce.employee_private.version + 1,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
    // Audit records which fields changed, never their values.
    ctx.audit({
      resourceType: 'employee_private',
      resourceId: id,
      changes: Object.fromEntries(
        PRIVATE_FIELDS.filter((f) => changes[f] !== undefined).map((f) => [
          f,
          { from: '(private)', to: '(private)' },
        ]),
      ),
    });
    return privateView(ctx.tx, id);
  },
});

// -- plants --------------------------------------------------------------------------------------
export const AddEmployeeSite = defineCommand({
  type: 'workforce.AddEmployeeSite.v1',
  permission: null,
  schema: AddEmployeeSiteBody.extend({ id: z.uuid() }),
  async handle({ id, site_id, start_date, reason }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    authorize(ctx.principal, P.EMPLOYEE_UPDATE, site_id);
    const site = await requireActiveSite(ctx.tx, site_id);
    const date = start_date ?? todayIn(site.time_zone, ctx.now);
    const existing = await one<{ status: string }>(
      ctx.tx,
      sql`SELECT status FROM workforce.employee_site WHERE employee_id = ${id} AND site_id = ${site_id}`,
    );
    if (existing?.status === 'active') {
      throw new Conflict('The employee already works at this plant', { code: 'ALREADY_MEMBER' });
    }
    if (existing) {
      await ctx.tx
        .execute(sql`UPDATE workforce.employee_site SET status = 'active', end_date = NULL, ended_by = NULL
                               WHERE employee_id = ${id} AND site_id = ${site_id}`);
    } else await insertMembership(ctx, id, site_id, date);
    await employmentEvent(ctx, id, 'site_added', date, { site_id }, reason);
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    record.event('site_added', ctx.now, { employee_id: id, site_id }, site_id);
    await guardedUpdate(
      ctx.tx,
      'employee',
      id,
      record.persistedVersion,
      sql`version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    return finish(ctx, record, id);
  },
});

export const EndEmployeeSite = defineCommand({
  type: 'workforce.EndEmployeeSite.v1',
  permission: null,
  schema: EndEmployeeSiteBody.extend({ id: z.uuid(), site_id: z.uuid() }),
  async handle({ id, site_id, end_date, reason }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    authorize(ctx.principal, P.EMPLOYEE_UPDATE, site_id);
    if (e.primary_site_id === site_id) {
      throw new Conflict('Change the primary plant before ending this membership', {
        code: 'PRIMARY_SITE_REQUIRED',
      });
    }
    const membership = await one<{ status: string; start_date: unknown }>(
      ctx.tx,
      sql`SELECT status, start_date FROM workforce.employee_site WHERE employee_id = ${id} AND site_id = ${site_id}`,
    );
    if (!membership || membership.status !== 'active') {
      throw new NotFound('The employee does not work at this plant', {
        code: 'EMPLOYEE_NOT_IN_PLANT',
      });
    }
    const site = await getSite(ctx.tx, site_id);
    const date = end_date ?? todayIn(site?.time_zone ?? 'UTC', ctx.now);
    if (date < dayOrNull(membership.start_date)!)
      throw invalid('INVALID_DATE', 'End date is before the start', 'end_date');
    await ctx.tx
      .execute(sql`UPDATE workforce.employee_site SET status = 'ended', end_date = ${date}, ended_by = ${ctx.principal.id}
                             WHERE employee_id = ${id} AND site_id = ${site_id}`);
    await ctx.tx.execute(sql`
      UPDATE workforce.employee_shift_assignment
      SET status = CASE WHEN effective_from > ${date}::date THEN 'cancelled' ELSE status END,
          effective_to = CASE WHEN effective_from > ${date}::date THEN effective_to ELSE ${date}::date END,
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE employee_id = ${id} AND site_id = ${site_id} AND status = 'active'
        AND (effective_to IS NULL OR effective_to > ${date}::date)`);
    await ctx.tx
      .execute(sql`UPDATE workforce.roster_entry SET status = 'cancelled', updated_at = ${ctx.now}
                             WHERE employee_id = ${id} AND site_id = ${site_id} AND status = 'scheduled' AND work_date > ${date}::date`);
    await ctx.tx.execute(sql`
      UPDATE workforce.employee_workstation_assignment
      SET status = 'ended', end_at = GREATEST(start_at + interval '1 second', LEAST(COALESCE(end_at, ${ctx.now}), ${ctx.now})),
          ended_at = ${ctx.now}, ended_by = ${ctx.principal.id}, version = version + 1, updated_at = ${ctx.now}
      WHERE employee_id = ${id} AND site_id = ${site_id} AND status = 'active'`);
    await employmentEvent(ctx, id, 'site_ended', date, { site_id }, reason);
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    record.event('site_ended', ctx.now, { employee_id: id, site_id, end_date: date }, site_id);
    await guardedUpdate(
      ctx.tx,
      'employee',
      id,
      record.persistedVersion,
      sql`version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    return finish(ctx, record, id);
  },
});

export const SetPrimarySite = defineCommand({
  type: 'workforce.SetPrimarySite.v1',
  permission: null,
  schema: SetPrimarySiteBody.extend({ id: z.uuid() }),
  async handle({ id, site_id, reason }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    authorize(ctx.principal, P.EMPLOYEE_UPDATE, site_id);
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    if (!(await activeSiteIds(ctx.tx, id)).includes(site_id)) {
      throw new Conflict('Add the plant to the employee first', { code: 'EMPLOYEE_NOT_IN_PLANT' });
    }
    if (e.primary_site_id === site_id) return employeeView(ctx.tx, id);
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    ctx.requireVersion(record);
    const site = await getSite(ctx.tx, site_id);
    await employmentEvent(
      ctx,
      id,
      'primary_site_changed',
      todayIn(site?.time_zone ?? 'UTC', ctx.now),
      { from: e.primary_site_id, to: site_id },
      reason,
    );
    record.event(
      'primary_site_changed',
      ctx.now,
      { employee_id: id, from: e.primary_site_id, to: site_id },
      site_id,
    );
    await guardedUpdate(
      ctx.tx,
      'employee',
      id,
      record.persistedVersion,
      sql`primary_site_id = ${site_id}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    await ctx.tx.execute(
      sql`UPDATE workforce.employee_private SET site_id = ${site_id} WHERE employee_id = ${id}`,
    );
    return finish(ctx, record, id);
  },
});

export const LinkEmployeeUser = defineCommand({
  type: 'workforce.LinkEmployeeUser.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), user_id: LinkUserBody.shape.user_id.nullable() }),
  async handle({ id, user_id }, ctx) {
    const e = await getEmployee(ctx.tx, id, { forUpdate: true });
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    if (user_id) await requireMember(ctx, user_id);
    if ((e.user_id ?? null) === user_id) return employeeView(ctx.tx, id);
    const record = WorkforceRecord.existing('Employee', 'employee', e, { publishesState: true });
    const site = await getSite(ctx.tx, e.primary_site_id);
    const date = todayIn(site?.time_zone ?? 'UTC', ctx.now);
    await employmentEvent(
      ctx,
      id,
      user_id ? 'user_linked' : 'user_unlinked',
      date,
      { from: e.user_id, to: user_id },
      null,
    );
    record.event(
      user_id ? 'user_linked' : 'user_unlinked',
      ctx.now,
      { employee_id: id, user_id },
      e.primary_site_id,
    );
    await withConflicts(ctx, CONFLICT_CODES, () =>
      guardedUpdate(
        ctx.tx,
        'employee',
        id,
        record.persistedVersion,
        sql`user_id = ${user_id}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      ),
    );
    return finish(ctx, record, id);
  },
});

// -- identifiers ---------------------------------------------------------------------------------
export function identifierView(r: Record<string, unknown>): EmployeeIdentifier {
  return {
    id: r.id as string,
    employee_id: r.employee_id as string,
    identifier_type: r.identifier_type as EmployeeIdentifier['identifier_type'],
    value: r.value as string,
    integration_id: (r.integration_id as string) ?? null,
    status: r.status as 'active' | 'revoked',
    valid_from: iso(r.valid_from),
    revoked_at: isoOrNull(r.revoked_at),
  };
}

export const AddEmployeeIdentifier = defineCommand({
  type: 'workforce.AddEmployeeIdentifier.v1',
  permission: null,
  schema: CreateIdentifierBody.extend({ id: z.uuid() }),
  successStatus: 201,
  async handle({ id, identifier_type, value, integration_id }, ctx) {
    const e = await getEmployee(ctx.tx, id);
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    if (['terminated', 'archived'].includes(e.employment_status)) {
      throw new Conflict('The employee has left', { code: 'EMPLOYEE_NOT_ACTIVE' });
    }
    if (integration_id) {
      const i = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.attendance_integration WHERE id = ${integration_id}`,
      );
      if (!i) throw invalid('NOT_FOUND', 'Integration not found', 'integration_id');
    }
    const identifierId = uuid7();
    await withConflicts(ctx, CONFLICT_CODES, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.employee_identifier (id, tenant_id, employee_id, identifier_type, value, integration_id,
          status, valid_from, created_at, created_by)
        VALUES (${identifierId}, ${ctx.tenantId}, ${id}, ${identifier_type}, ${value.trim()}, ${integration_id ?? null},
          'active', ${ctx.now}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'employee_identifier', resourceId: identifierId });
    const row = await one<Record<string, unknown>>(
      ctx.tx,
      sql`SELECT * FROM workforce.employee_identifier WHERE id = ${identifierId}`,
    );
    return identifierView(row!) as unknown as JsonObject;
  },
});

export const RevokeEmployeeIdentifier = defineCommand({
  type: 'workforce.RevokeEmployeeIdentifier.v1',
  permission: null,
  schema: z.object({ identifier_id: z.uuid() }),
  async handle({ identifier_id }, ctx) {
    const row = await one<Record<string, unknown>>(
      ctx.tx,
      sql`SELECT * FROM workforce.employee_identifier WHERE id = ${identifier_id} FOR UPDATE`,
    );
    if (!row) throw new NotFound('Identifier not found', { code: 'NOT_FOUND' });
    const e = await getEmployee(ctx.tx, row.employee_id as string);
    await authorizeForEmployee(ctx, P.EMPLOYEE_UPDATE, e);
    if (row.status === 'revoked')
      throw new Conflict('Already revoked', { code: 'INVALID_STATE_TRANSITION' });
    await ctx.tx.execute(
      sql`UPDATE workforce.employee_identifier SET status = 'revoked', revoked_at = ${ctx.now} WHERE id = ${identifier_id}`,
    );
    ctx.audit({ resourceType: 'employee_identifier', resourceId: identifier_id });
    const updated = await one<Record<string, unknown>>(
      ctx.tx,
      sql`SELECT * FROM workforce.employee_identifier WHERE id = ${identifier_id}`,
    );
    return identifierView(updated!) as unknown as JsonObject;
  },
});

export const EMPLOYEE_COMMANDS = [
  RegisterEmployee,
  UpdateEmployee,
  ChangeEmployeeLifecycle,
  UpdateEmployeePrivate,
  AddEmployeeSite,
  EndEmployeeSite,
  SetPrimarySite,
  LinkEmployeeUser,
  AddEmployeeIdentifier,
  RevokeEmployeeIdentifier,
];
