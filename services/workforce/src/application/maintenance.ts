/**
 * Workforce maintenance (plan §4.3, §4.5, §4.6): idempotent, run every few minutes.
 *
 * Per organization, in tenant transactions (so events go through the outbox exactly as a
 * command's would):
 *  1. generate shift instances for the next GENERATION_DAYS and rebuild rosters from patterns;
 *  2. reconcile attendance and working time for the last RECONCILE_DAYS (absences appear once
 *     a shift has ended without a clock-in);
 *  3. publish certification `expiring` / `expired` once per certificate (flag columns);
 *  4. lapse skills whose validity has passed;
 *  5. publish changed planning profiles (Module I feed).
 */
import { sql } from 'drizzle-orm';
import type { Database, Queryable } from '@mom/service-kit';
import { WorkforceRecord } from '../domain/lifecycle';
import { addDays, localDate } from '../domain/time';
import { day, dayOrNull, rows } from '../infrastructure/sql';
import { reconcileEmployee } from './attendance';
import { OutboxSink } from './events';
import { publishPlanningProfiles } from './planning-feed';
import { generateInstances, rebuildRoster } from './shifts';

export const GENERATION_DAYS = 14;
export const RECONCILE_DAYS = 2;

export interface WorkforceMaintenanceResult {
  tenants: number;
  instancesCreated: number;
  rosterCreated: number;
  rosterCancelled: number;
  employeesReconciled: number;
  certificationsExpiring: number;
  certificationsExpired: number;
  skillsLapsed: number;
  planningProfiles: number;
  failures: number;
}

export async function runWorkforceMaintenance(
  db: Database,
  now: Date,
): Promise<WorkforceMaintenanceResult> {
  const result: WorkforceMaintenanceResult = {
    tenants: 0,
    instancesCreated: 0,
    rosterCreated: 0,
    rosterCancelled: 0,
    employeesReconciled: 0,
    certificationsExpiring: 0,
    certificationsExpired: 0,
    skillsLapsed: 0,
    planningProfiles: 0,
    failures: 0,
  };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT DISTINCT tenant_id FROM workforce.employee ORDER BY tenant_id`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      // One organization's failure must not block the others; the next run retries.
      result.failures += 1;
      console.error(`workforce maintenance failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

async function maintainTenant(
  db: Database,
  tenantId: string,
  now: Date,
  result: WorkforceMaintenanceResult,
) {
  const sites = await db.tenantTx(tenantId, (tx) =>
    rows<{ id: string; time_zone: string }>(
      tx,
      sql`SELECT id, time_zone FROM workforce.site_ref WHERE status = 'active' ORDER BY id`,
    ),
  );
  // 1. Instances and rosters, one transaction per plant.
  for (const site of sites) {
    await db.tenantTx(tenantId, async (tx) => {
      const today = localDate(now, site.time_zone);
      const to = addDays(today, GENERATION_DAYS);
      result.instancesCreated += await generateInstances(
        tx,
        tenantId,
        site.id,
        site.time_zone,
        today,
        to,
        now,
      );
      const r = await rebuildRoster({ tx, tenantId, now }, site.id, today, to);
      result.rosterCreated += r.created;
      result.rosterCancelled += r.cancelled;
    });
  }
  // 2. Attendance reconciliation, one transaction per employee and plant.
  for (const site of sites) {
    const today = localDate(now, site.time_zone);
    const from = addDays(today, -RECONCILE_DAYS);
    const employees = await db.tenantTx(tenantId, (tx) =>
      rows<{ employee_id: string }>(
        tx,
        sql`SELECT DISTINCT employee_id FROM (
              SELECT employee_id FROM workforce.roster_entry
               WHERE site_id = ${site.id} AND work_date BETWEEN ${from}::date - 1 AND ${today}::date AND starts_at <= ${now}
              UNION
              SELECT employee_id FROM workforce.attendance_event
               WHERE site_id = ${site.id} AND employee_id IS NOT NULL AND occurred_at >= ${from}::date - 1
            ) x ORDER BY employee_id`,
      ),
    );
    for (const { employee_id: employeeId } of employees) {
      await db.tenantTx(tenantId, async (tx) => {
        const outbox = new OutboxSink();
        await reconcileEmployee(
          { tx, tenantId, now, sink: outbox.sink },
          employeeId,
          site.id,
          from,
          today,
        );
        await outbox.flush(tx, db, { tenantId }, now);
      });
      result.employeesReconciled += 1;
    }
  }
  // 3 + 4. Certificates and skills.
  await db.tenantTx(tenantId, async (tx) => {
    const outbox = new OutboxSink();
    await certificationExpiry(tx, tenantId, now, outbox, result);
    await lapseSkills(tx, now, outbox, result);
    await outbox.flush(tx, db, { tenantId }, now);
  });
  // 5. Planning profiles (after rosters and skills changed above).
  await db.tenantTx(tenantId, async (tx) => {
    const outbox = new OutboxSink();
    result.planningProfiles += await publishPlanningProfiles(tx, tenantId, now, outbox);
    await outbox.flush(tx, db, { tenantId }, now);
  });
}

async function certificationExpiry(
  tx: Queryable,
  tenantId: string,
  now: Date,
  outbox: OutboxSink,
  result: WorkforceMaintenanceResult,
) {
  const due = await rows<{
    id: string;
    tenant_id: string;
    version: number;
    employee_id: string;
    site_id: string | null;
    primary_site_id: string;
    certification_type_id: string;
    type_code: string;
    expires_on: unknown;
    renewal_warning_days: number;
    time_zone: string | null;
    expiry_warned_at: unknown;
    expired_notified_at: unknown;
  }>(
    tx,
    sql`SELECT c.id, c.tenant_id, c.version, c.employee_id, c.site_id, e.primary_site_id, c.certification_type_id,
               t.code AS type_code, c.expires_on, t.renewal_warning_days, s.time_zone, c.expiry_warned_at, c.expired_notified_at
        FROM workforce.employee_certification c
        JOIN workforce.certification_type t ON t.id = c.certification_type_id
        JOIN workforce.employee e ON e.id = c.employee_id
        LEFT JOIN workforce.site_ref s ON s.id = e.primary_site_id
        WHERE c.status = 'active' AND c.expires_on IS NOT NULL AND c.expired_notified_at IS NULL
          AND c.expires_on <= current_date + t.renewal_warning_days + 1
          AND NOT EXISTS (SELECT 1 FROM workforce.employee_certification n WHERE n.renews_certification_id = c.id)
        ORDER BY c.id FOR UPDATE OF c`,
  );
  for (const c of due) {
    const today = localDate(now, c.time_zone ?? 'UTC');
    const expires = day(c.expires_on);
    const expired = expires < today;
    const warn =
      !expired && expires <= addDays(today, c.renewal_warning_days) && !c.expiry_warned_at;
    if (!expired && !warn) continue;
    const record = WorkforceRecord.existing('EmployeeCertification', 'employee', {
      id: c.id,
      tenant_id: tenantId,
      version: c.version,
    });
    record.event(
      expired ? 'certification_expired' : 'certification_expiring',
      now,
      {
        employee_id: c.employee_id,
        certification_id: c.id,
        certification_type_id: c.certification_type_id,
        certification_type_code: c.type_code,
        expires_on: expires,
      },
      c.site_id ?? c.primary_site_id,
    );
    await tx.execute(sql`
      UPDATE workforce.employee_certification
         SET ${expired ? sql`expired_notified_at = ${now}` : sql`expiry_warned_at = ${now}`},
             version = ${record.version}, updated_at = ${now}
       WHERE id = ${c.id}`);
    outbox.sink(record);
    if (expired) result.certificationsExpired += 1;
    else result.certificationsExpiring += 1;
  }
}

async function lapseSkills(
  tx: Queryable,
  now: Date,
  outbox: OutboxSink,
  result: WorkforceMaintenanceResult,
) {
  const due = await rows<{
    id: string;
    tenant_id: string;
    version: number;
    employee_id: string;
    skill_id: string;
    level_rank: number;
    valid_until: unknown;
    primary_site_id: string;
    time_zone: string | null;
  }>(
    tx,
    sql`SELECT k.id, k.tenant_id, k.version, k.employee_id, k.skill_id, k.level_rank, k.valid_until, e.primary_site_id, s.time_zone
        FROM workforce.employee_skill k
        JOIN workforce.employee e ON e.id = k.employee_id
        LEFT JOIN workforce.site_ref s ON s.id = e.primary_site_id
        WHERE k.status = 'active' AND k.valid_until IS NOT NULL AND k.valid_until < current_date + 1
        ORDER BY k.id FOR UPDATE OF k`,
  );
  for (const k of due) {
    const until = dayOrNull(k.valid_until)!;
    if (until >= localDate(now, k.time_zone ?? 'UTC')) continue;
    const record = WorkforceRecord.existing('EmployeeSkill', 'employee', {
      id: k.id,
      tenant_id: k.tenant_id,
      version: k.version,
    });
    record.event(
      'skill_updated',
      now,
      {
        employee_id: k.employee_id,
        skill_id: k.skill_id,
        level_rank: k.level_rank,
        status: 'lapsed',
        valid_until: until,
      },
      k.primary_site_id,
    );
    await tx.execute(sql`
      UPDATE workforce.employee_skill SET status = 'lapsed', version = ${record.version}, updated_at = ${now} WHERE id = ${k.id}`);
    outbox.sink(record);
    result.skillsLapsed += 1;
  }
}
