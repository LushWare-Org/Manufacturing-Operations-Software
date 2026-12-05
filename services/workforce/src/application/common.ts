/**
 * Shared application helpers: permission catalog, plant/employee guards, number sequences,
 * version-guarded updates and the mapping of exclusion-constraint violations (23P01) to
 * stable conflict codes (plan §5.2).
 */
import { sql, type SQL } from 'drizzle-orm';
import type { CategoryKind, EmploymentStatus } from '@mom/contracts';
import {
  Conflict,
  DomainError,
  NotFound,
  PermissionDenied,
  ValidationFailed,
  VersionConflict,
  type JsonObject,
} from '@mom/kernel';
import { pgError, type CommandContext, type Principal, type Queryable } from '@mom/service-kit';
import { displayName, WorkforceRecord } from '../domain/lifecycle';
import { localDate } from '../domain/time';
import { day, one, rows, uuidArray } from '../infrastructure/sql';

export const PERMISSIONS = {
  EMPLOYEE_READ: 'workforce.employee.read',
  EMPLOYEE_READ_PRIVATE: 'workforce.employee.read_private',
  EMPLOYEE_CREATE: 'workforce.employee.create',
  EMPLOYEE_UPDATE: 'workforce.employee.update',
  EMPLOYEE_LIFECYCLE: 'workforce.employee.lifecycle',
  EMPLOYMENT_HISTORY_READ: 'workforce.employment_history.read',
  CATALOG_MANAGE: 'workforce.catalog.manage',
  SKILL_READ: 'workforce.skill.read',
  SKILL_ASSESS: 'workforce.skill.assess',
  CERTIFICATION_READ: 'workforce.certification.read',
  CERTIFICATION_MANAGE: 'workforce.certification.manage',
  CERTIFICATION_VERIFY: 'workforce.certification.verify',
  REQUIREMENT_MANAGE: 'workforce.requirement.manage',
  SHIFT_READ: 'workforce.shift.read',
  SHIFT_MANAGE: 'workforce.shift.manage',
  SHIFT_ASSIGN: 'workforce.shift.assign',
  WORKING_TIME_READ: 'workforce.working_time.read',
  WORKING_TIME_ADJUST: 'workforce.working_time.adjust',
  WORKING_TIME_APPROVE: 'workforce.working_time.approve',
  AVAILABILITY_READ: 'workforce.availability.read',
  AVAILABILITY_MANAGE: 'workforce.availability.manage',
  AVAILABILITY_APPROVE: 'workforce.availability.approve',
  ASSIGNMENT_MANAGE: 'workforce.assignment.manage',
  TASK_READ: 'workforce.task_assignment.read',
  TASK_CREATE: 'workforce.task_assignment.create',
  TASK_UPDATE: 'workforce.task_assignment.update',
  TASK_CANCEL: 'workforce.task_assignment.cancel',
  TASK_OVERRIDE: 'workforce.task_assignment.override',
  ATTENDANCE_READ: 'workforce.attendance.read',
  ATTENDANCE_RECORD: 'workforce.attendance.record',
  ATTENDANCE_CORRECT: 'workforce.attendance.correct',
  ATTENDANCE_INTEGRATION: 'workforce.attendance.integration',
  ATTENDANCE_INGEST: 'workforce.attendance.ingest',
  EVENT_READ: 'workforce.event.read',
  AUDIT_READ: 'workforce.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

export const reasonRequired = (reason: string | null | undefined, field = 'reason'): string => {
  const r = reason?.trim();
  if (!r) {
    throw new ValidationFailed('A reason is required', {
      code: 'REASON_REQUIRED',
      violations: [{ field, message: 'A reason is required', code: 'REQUIRED' }],
    });
  }
  return r;
};

export const invalid = (code: string, message: string, field?: string) =>
  new ValidationFailed(message, {
    code,
    violations: field ? [{ field, message, code }] : [],
  });

// -- plants --------------------------------------------------------------------------------------
export interface SiteRow {
  id: string;
  code: string;
  name: string;
  time_zone: string;
  status: string;
}

export async function getSite(db: Queryable, siteId: string): Promise<SiteRow | null> {
  return one<SiteRow>(
    db,
    sql`SELECT id, code, name, time_zone, status FROM workforce.site_ref WHERE id = ${siteId}`,
  );
}

export async function requireActiveSite(db: Queryable, siteId: string, field = 'site_id') {
  const site = await getSite(db, siteId);
  if (!site) throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
  if (site.status !== 'active') throw invalid('SITE_INACTIVE', 'The plant is inactive', field);
  return site;
}

export const todayIn = (timeZone: string, now: Date) => localDate(now, timeZone);

// -- employees -----------------------------------------------------------------------------------
export interface EmployeeRow {
  id: string;
  tenant_id: string;
  employee_number: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  work_email: string | null;
  work_phone: string | null;
  employment_type: string;
  employment_status: EmploymentStatus;
  job_title_id: string | null;
  employee_category_id: string | null;
  department_id: string | null;
  primary_site_id: string;
  reporting_manager_id: string | null;
  employment_start_date: string;
  employment_end_date: string | null;
  user_id: string | null;
  profile_photo_path: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function findEmployee(
  db: Queryable,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<EmployeeRow | null> {
  const row = await one<EmployeeRow>(
    db,
    sql`SELECT * FROM workforce.employee WHERE id = ${id} ${options.forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!row) return null;
  return {
    ...row,
    employment_start_date: day(row.employment_start_date),
    employment_end_date: row.employment_end_date ? day(row.employment_end_date) : null,
  };
}

export async function getEmployee(
  db: Queryable,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<EmployeeRow> {
  const e = await findEmployee(db, id, options);
  if (!e) throw new NotFound('Employee not found', { code: 'EMPLOYEE_NOT_FOUND' });
  return e;
}

export async function activeSiteIds(db: Queryable, employeeId: string): Promise<string[]> {
  const r = await rows<{ site_id: string }>(
    db,
    sql`SELECT site_id FROM workforce.employee_site WHERE employee_id = ${employeeId} AND status = 'active' ORDER BY site_id`,
  );
  return r.map((x) => x.site_id);
}

/** Employee-level permissions count in any plant the employee belongs to. */
export async function authorizeForEmployee(
  ctx: CommandContext,
  permission: string,
  employee: EmployeeRow,
): Promise<void> {
  const sites = new Set([employee.primary_site_id, ...(await activeSiteIds(ctx.tx, employee.id))]);
  if ([...sites].some((s) => ctx.principal.can(permission, s))) return;
  throw new PermissionDenied(`Missing permission ${permission}`, {
    details: { permission, employee_id: employee.id },
  });
}

export function requireActive(employee: EmployeeRow): void {
  if (employee.employment_status !== 'active') {
    throw new Conflict(`Employee ${employee.employee_number} is not active`, {
      code: 'EMPLOYEE_NOT_ACTIVE',
      details: { employee_id: employee.id, status: employee.employment_status },
    });
  }
}

export async function requireMembership(
  db: Queryable,
  employee: EmployeeRow,
  siteId: string,
): Promise<void> {
  const m = await one(
    db,
    sql`SELECT 1 FROM workforce.employee_site
        WHERE employee_id = ${employee.id} AND site_id = ${siteId} AND status = 'active'`,
  );
  if (!m) {
    throw new Conflict(`Employee ${employee.employee_number} does not work at this plant`, {
      code: 'EMPLOYEE_NOT_IN_PLANT',
      details: { employee_id: employee.id, site_id: siteId },
    });
  }
}

/** Employee aggregate handle; its events refresh the compacted employee.state topic. */
export function employeeRecord(employee: EmployeeRow): WorkforceRecord {
  return WorkforceRecord.existing('Employee', 'employee', employee, { publishesState: true });
}

export async function employeeSnapshot(db: Queryable, id: string): Promise<JsonObject> {
  const e = await getEmployee(db, id);
  const kind = e.employee_category_id
    ? await one<{ category_kind: CategoryKind }>(
        db,
        sql`SELECT category_kind FROM workforce.employee_category WHERE id = ${e.employee_category_id}`,
      )
    : null;
  return {
    employee_id: e.id,
    employee_number: e.employee_number,
    display_name: displayName(e),
    employment_status: e.employment_status,
    primary_site_id: e.primary_site_id,
    site_ids: await activeSiteIds(db, e.id),
    category_kind: kind?.category_kind ?? null,
    job_title_id: e.job_title_id,
    department_id: e.department_id,
    user_id: e.user_id,
  };
}

/** Record an employment history row (append-only). */
export async function employmentEvent(
  ctx: CommandContext,
  employeeId: string,
  eventType: string,
  effectiveDate: string,
  details: JsonObject,
  reason: string | null | undefined,
): Promise<void> {
  await ctx.tx.execute(sql`
    INSERT INTO workforce.employee_employment_event
      (id, tenant_id, employee_id, event_type, effective_date, details, reason, recorded_by, recorded_at)
    VALUES (gen_random_uuid(), ${ctx.tenantId}, ${employeeId}, ${eventType}, ${effectiveDate},
            ${JSON.stringify(details)}::jsonb, ${reason ?? null}, ${ctx.principal.id}, ${ctx.now})`);
}

// -- persistence helpers -------------------------------------------------------------------------
/** UPDATE … WHERE id AND version = expected; VERSION_CONFLICT when nothing matched. */
export async function guardedUpdate(
  db: Queryable,
  table: string,
  id: string,
  expectedVersion: number,
  set: SQL,
): Promise<void> {
  const result = await db.execute(
    sql`UPDATE ${sql.raw(`workforce.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. EMP-000001. */
export async function nextNumber(
  db: Queryable,
  tenantId: string,
  key: string,
  prefix: string,
): Promise<string> {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO workforce.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = workforce.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

/**
 * Run `fn`; translate an exclusion violation (23P01) into a conflict with the code mapped by
 * constraint name (the command transaction is rolled back by the bus).
 */
export async function withConflicts<T>(
  ctx: { tx: Queryable },
  codes: Record<string, { code: string; message: string }>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    const pg = pgError(error);
    if (pg?.code === '23P01' || pg?.code === '23505') {
      const mapped = pg.constraint ? codes[pg.constraint] : undefined;
      if (mapped) {
        throw new Conflict(mapped.message, {
          code: mapped.code,
          details: { constraint: pg.constraint ?? null },
        });
      }
      if (pg.code === '23P01') {
        throw new Conflict('The change overlaps an existing record', {
          code: 'OVERLAP',
          details: { constraint: pg.constraint ?? null },
        });
      }
    }
    throw error;
  }
}

export const CONFLICT_CODES = {
  ex_roster_entry_overlap: {
    code: 'ROSTER_CONFLICT',
    message: 'The employee is already rostered on an overlapping shift',
  },
  ex_employee_shift_assignment_regular: {
    code: 'SHIFT_ASSIGNMENT_CONFLICT',
    message: 'The employee already has a regular shift assignment for these dates',
  },
  ex_employee_shift_assignment_temporary: {
    code: 'SHIFT_ASSIGNMENT_CONFLICT',
    message: 'The employee already has a temporary shift assignment for these dates',
  },
  ex_employee_availability_period_overlap: {
    code: 'AVAILABILITY_CONFLICT',
    message: 'An approved unavailability period already covers this time',
  },
  ex_employee_workstation_assignment_overlap: {
    code: 'ASSIGNMENT_CONFLICT',
    message: 'The employee already has an overlapping workstation assignment',
  },
  uq_employee_workstation_assignment_default: {
    code: 'ASSIGNMENT_CONFLICT',
    message: 'The employee already has a default workstation',
  },
  ex_employee_task_assignment_overlap: {
    code: 'ASSIGNMENT_CONFLICT',
    message: 'The employee already has an overlapping exclusive assignment',
  },
  uq_employee_task_assignment_open: {
    code: 'ASSIGNMENT_CONFLICT',
    message: 'The employee is already assigned to this work order in this role',
  },
  ex_task_time_log_overlap: {
    code: 'ASSIGNMENT_CONFLICT',
    message: 'Task time overlaps another logged task',
  },
  uq_employee_number: { code: 'EMPLOYEE_NUMBER_EXISTS', message: 'The employee number is taken' },
  uq_employee_user: {
    code: 'USER_ALREADY_LINKED',
    message: 'The user is linked to another employee',
  },
  uq_employee_identifier_active: {
    code: 'IDENTIFIER_IN_USE',
    message: 'The identifier is already assigned to an employee',
  },
} as const;

// -- views ---------------------------------------------------------------------------------------
export interface EmployeeSummaryRow {
  id: string;
  employee_number: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  employment_status: string;
}

export const summary = (e: EmployeeSummaryRow) => ({
  id: e.id,
  employee_number: e.employee_number,
  display_name: displayName(e),
  employment_status: e.employment_status,
});

export async function employeeSummaries(db: Queryable, ids: readonly string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<string, ReturnType<typeof summary>>();
  const r = await rows<EmployeeSummaryRow>(
    db,
    sql`SELECT id, employee_number, first_name, last_name, preferred_name, employment_status
        FROM workforce.employee WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((e) => [e.id, summary(e)]));
}

/** Summary for ids the caller may not see (other plant): never leaks names. */
export const hiddenSummary = (id: string) => ({
  id,
  employee_number: '',
  display_name: '(restricted)',
  employment_status: 'unknown',
});
