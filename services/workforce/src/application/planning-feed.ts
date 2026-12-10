/**
 * Planning profile feed (Module I dependency, docs/DEV_SECTIONS/I-planning-scheduling.md §1.3).
 *
 * Per employee: active skills (level, valid until), active certifications (expiry), roster entries
 * of the next PROFILE_DAYS and approved unavailability in the same window. The profile is published
 * as `mom.workforce.employee.planning_profile.v1` only when its digest differs from the last one
 * published (`planning_feed_state`), so the job is cheap when nothing changed. Workforce stays the
 * owner of all of it; planning keeps a read-only copy.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Queryable } from '@mom/service-kit';
import { WorkforceRecord } from '../domain/lifecycle';
import { dayOrNull, iso, rows } from '../infrastructure/sql';
import type { OutboxSink } from './events';

export const PROFILE_DAYS = 14;

interface EmployeeRow {
  id: string;
  employment_status: string;
  primary_site_id: string;
}

const groupBy = <T extends { employee_id: string }>(list: T[]) => {
  const map = new Map<string, T[]>();
  for (const x of list) map.set(x.employee_id, [...(map.get(x.employee_id) ?? []), x]);
  return map;
};

/** Publishes changed planning profiles of one organization; returns how many were published. */
export async function publishPlanningProfiles(
  tx: Queryable,
  tenantId: string,
  now: Date,
  outbox: OutboxSink,
): Promise<number> {
  const from = now;
  const to = new Date(now.getTime() + PROFILE_DAYS * 86_400_000);
  const employees = await rows<EmployeeRow>(
    tx,
    sql`SELECT id, employment_status, primary_site_id FROM workforce.employee ORDER BY id`,
  );
  if (employees.length === 0) return 0;
  const sites = groupBy(
    await rows<{ employee_id: string; site_id: string }>(
      tx,
      sql`SELECT employee_id, site_id FROM workforce.employee_site
          WHERE status = 'active' ORDER BY site_id`,
    ),
  );
  const skills = groupBy(
    await rows<{
      employee_id: string;
      skill_id: string;
      skill_code: string;
      level: number;
      valid_until: unknown;
    }>(
      tx,
      sql`SELECT es.employee_id, es.skill_id, s.code AS skill_code, es.level_rank AS level, es.valid_until
          FROM workforce.employee_skill es JOIN workforce.skill s ON s.id = es.skill_id
          WHERE es.status = 'active' ORDER BY s.code`,
    ),
  );
  const certs = groupBy(
    await rows<{
      employee_id: string;
      certification_type_id: string;
      code: string;
      expires_on: unknown;
    }>(
      tx,
      sql`SELECT c.employee_id, c.certification_type_id, t.code, c.expires_on
          FROM workforce.employee_certification c JOIN workforce.certification_type t ON t.id = c.certification_type_id
          WHERE c.status = 'active' AND (c.expires_on IS NULL OR c.expires_on >= current_date)
          ORDER BY t.code, c.expires_on`,
    ),
  );
  const roster = groupBy(
    await rows<{
      employee_id: string;
      site_id: string;
      shift_code: string | null;
      starts_at: unknown;
      ends_at: unknown;
    }>(
      tx,
      sql`SELECT r.employee_id, r.site_id, sh.code AS shift_code, r.starts_at, r.ends_at
          FROM workforce.roster_entry r
          JOIN workforce.shift_instance i ON i.id = r.shift_instance_id
          LEFT JOIN workforce.shift sh ON sh.id = i.shift_id
          WHERE r.status = 'scheduled' AND r.ends_at > ${from} AND r.starts_at < ${to}
          ORDER BY r.starts_at`,
    ),
  );
  const away = groupBy(
    await rows<{ employee_id: string; type: string; start_at: unknown; end_at: unknown }>(
      tx,
      sql`SELECT employee_id, availability_type AS type, start_at, end_at
          FROM workforce.employee_availability_period
          WHERE approval_status = 'approved' AND availability_type <> 'restricted'
            AND end_at > ${from} AND start_at < ${to}
          ORDER BY start_at`,
    ),
  );
  const state = new Map(
    (
      await rows<{ employee_id: string; digest: string; version: number }>(
        tx,
        sql`SELECT employee_id, digest, version FROM workforce.planning_feed_state`,
      )
    ).map((s) => [s.employee_id, s]),
  );

  let published = 0;
  for (const e of employees) {
    const content = {
      employee_id: e.id,
      employment_status: e.employment_status,
      primary_site_id: e.primary_site_id,
      site_ids: [
        ...new Set([e.primary_site_id, ...(sites.get(e.id) ?? []).map((s) => s.site_id)]),
      ].sort(),
      skills: (skills.get(e.id) ?? []).map((s) => ({
        skill_id: s.skill_id,
        skill_code: s.skill_code,
        level: Number(s.level),
        valid_until: dayOrNull(s.valid_until),
      })),
      certifications: (certs.get(e.id) ?? []).map((c) => ({
        certification_type_id: c.certification_type_id,
        code: c.code,
        expires_on: dayOrNull(c.expires_on),
      })),
      roster: (roster.get(e.id) ?? []).map((r) => ({
        site_id: r.site_id,
        shift_code: r.shift_code,
        starts_at: iso(r.starts_at),
        ends_at: iso(r.ends_at),
      })),
      unavailability: (away.get(e.id) ?? []).map((a) => ({
        type: a.type,
        start_at: iso(a.start_at),
        end_at: iso(a.end_at),
      })),
    };
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const prev = state.get(e.id);
    if (prev?.digest === digest) continue;
    const version = (prev?.version ?? 0) + 1;
    await tx.execute(sql`
      INSERT INTO workforce.planning_feed_state (tenant_id, employee_id, digest, version, published_at)
      VALUES (${tenantId}, ${e.id}, ${digest}, ${version}, ${now})
      ON CONFLICT (employee_id) DO UPDATE SET digest = excluded.digest, version = excluded.version,
        published_at = excluded.published_at`);
    // The feed's own version sequence (the employee aggregate's version belongs to employee commands).
    const record = WorkforceRecord.existing('Employee', 'employee', {
      id: e.id,
      tenant_id: tenantId,
      version: version - 1,
    });
    record.event(
      'planning_profile',
      now,
      {
        ...content,
        window_from: from.toISOString(),
        window_to: to.toISOString(),
        generated_at: now.toISOString(),
      },
      e.primary_site_id,
    );
    outbox.sink(record);
    published += 1;
  }
  return published;
}
