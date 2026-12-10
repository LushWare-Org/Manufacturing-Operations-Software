/**
 * Member directory (plan §5.1): who exists in the organization and which roles they hold in which
 * plant, projected from organization's `member.access_changed` feed. Approver resolution and the
 * live "does this person still hold the role?" check at decision time read it.
 */
import { sql, type SQL } from 'drizzle-orm';
import { MemberAccessChangedData, type CloudEvent, type WfDirectoryEntry } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { escapeLike, one, rows, uuidArray } from '../infrastructure/sql';

/** Replace one member's directory entry and role rows (version-guarded: stale events are ignored). */
export async function onAccessChanged(tx: Queryable, event: CloudEvent): Promise<void> {
  const d = MemberAccessChangedData.parse(event.data);
  const before = await one<{ version: number }>(
    tx,
    sql`SELECT version FROM workflow.member_directory WHERE id = ${d.member_id}`,
  );
  if (before && before.version >= event.aggregateversion) return;
  const name = d.full_name?.trim() || d.email || 'Member';
  const status = d.status === 'active' ? 'active' : d.status;
  await tx.execute(sql`
    INSERT INTO workflow.member_directory (id, tenant_id, user_id, display_name, email, status, version, synced_at)
    VALUES (${d.member_id}, ${event.tenantid}, ${d.user_id}, ${name.slice(0, 200)}, ${d.email}, ${status},
      ${event.aggregateversion}, now())
    ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name, email = excluded.email,
      status = excluded.status, version = excluded.version, synced_at = excluded.synced_at`);
  await tx.execute(sql`DELETE FROM workflow.member_role WHERE member_id = ${d.member_id}`);
  if (status !== 'active') return;
  for (const a of d.assignments) {
    await tx.execute(sql`
      INSERT INTO workflow.member_role (id, tenant_id, member_id, user_id, role_code, role_name, site_id)
      VALUES (${uuid7()}, ${event.tenantid}, ${d.member_id}, ${d.user_id}, ${a.role_code}, ${a.role_name}, ${a.site_id})`);
  }
}

/**
 * `column` holds `role`, or a role `role` is mapped to (J §13.3: a template's `factory_manager`
 * mapped to the organization's `plant_head`). `role` is a value or a column expression.
 */
export const roleMatches = (column: SQL, role: SQL | string): SQL =>
  sql`(${column} = ${role} OR ${column} = ANY (COALESCE(
        (SELECT rm.maps_to FROM workflow.role_mapping rm WHERE rm.role_code = ${role}), '{}'::text[])))`;
const R = sql.raw('r.role_code');

/**
 * Active users holding `role` in `siteId` (an organization-wide assignment counts in every
 * plant). With scope 'organization', any assignment of the role counts.
 */
export async function usersWithRole(
  db: Queryable,
  role: string,
  siteId: string | null,
  scope: 'site' | 'organization' = 'site',
): Promise<string[]> {
  const list = await rows<{ user_id: string }>(
    db,
    sql`SELECT DISTINCT r.user_id FROM workflow.member_role r
        JOIN workflow.member_directory m ON m.id = r.member_id AND m.status = 'active'
        WHERE ${roleMatches(R, role)}
          ${scope === 'site' && siteId ? sql`AND (r.site_id IS NULL OR r.site_id = ${siteId})` : sql``}
        ORDER BY 1`,
  );
  return list.map((r) => r.user_id);
}

/** Does `userId` hold `role` (live, from the directory) where the task lives? */
export async function holdsRole(
  db: Queryable,
  userId: string,
  role: string,
  siteId: string | null,
  scope: 'site' | 'organization' = 'site',
): Promise<boolean> {
  return (await usersWithRole(db, role, siteId, scope)).includes(userId);
}

/**
 * Role codes of a user in a plant (organization-wide assignments included), plus the mapped role
 * codes those roles stand for (J §13.3).
 */
export async function rolesOf(db: Queryable, userId: string, siteId: string | null) {
  const list = await rows<{ role_code: string }>(
    db,
    sql`WITH held AS (
          SELECT DISTINCT r.role_code::text AS role_code FROM workflow.member_role r
          JOIN workflow.member_directory m ON m.id = r.member_id AND m.status = 'active'
          WHERE r.user_id = ${userId}
            ${siteId ? sql`AND (r.site_id IS NULL OR r.site_id = ${siteId})` : sql``})
        SELECT role_code FROM held
        UNION SELECT rm.role_code FROM workflow.role_mapping rm
          WHERE rm.maps_to && ARRAY(SELECT role_code FROM held)`,
  );
  return list.map((r) => r.role_code);
}

export async function isActiveMember(db: Queryable, userId: string): Promise<boolean> {
  const m = await one(
    db,
    sql`SELECT 1 FROM workflow.member_directory WHERE user_id = ${userId} AND status = 'active'`,
  );
  return Boolean(m);
}

/** Role codes anybody holds, and mapped codes (designer hints: unknown codes are warnings). */
export async function knownRoles(db: Queryable): Promise<Set<string>> {
  const list = await rows<{ role_code: string }>(
    db,
    sql`SELECT DISTINCT role_code FROM workflow.member_role
        UNION SELECT role_code FROM workflow.role_mapping`,
  );
  return new Set(list.map((r) => r.role_code));
}

export async function directory(
  db: Queryable,
  q: { q?: string; role_code?: string; site_id?: string; user_ids?: string[] },
): Promise<WfDirectoryEntry[]> {
  const list = await rows<{
    user_id: string;
    display_name: string;
    email: string | null;
    status: string;
    member_id: string;
  }>(
    db,
    sql`SELECT m.id AS member_id, m.user_id, m.display_name, m.email, m.status
        FROM workflow.member_directory m
        WHERE m.status = 'active'
          ${q.q ? sql`AND (m.display_name ILIKE ${`%${escapeLike(q.q)}%`} OR m.email ILIKE ${`%${escapeLike(q.q)}%`})` : sql``}
          ${q.user_ids ? sql`AND m.user_id = ANY(${uuidArray(q.user_ids)})` : sql``}
          ${
            q.role_code
              ? sql`AND EXISTS (SELECT 1 FROM workflow.member_role r WHERE r.member_id = m.id AND ${roleMatches(R, q.role_code)}
                  ${q.site_id ? sql`AND (r.site_id IS NULL OR r.site_id = ${q.site_id})` : sql``})`
              : sql``
          }
        ORDER BY m.display_name LIMIT 200`,
  );
  const roleRows = list.length
    ? await rows<{
        member_id: string;
        role_code: string;
        role_name: string;
        site_id: string | null;
      }>(
        db,
        sql`SELECT member_id, role_code, role_name, site_id FROM workflow.member_role
            WHERE member_id = ANY(${uuidArray(list.map((m) => m.member_id))}) ORDER BY role_code`,
      )
    : [];
  return list.map((m) => ({
    user_id: m.user_id,
    name: m.display_name,
    email: m.email,
    status: m.status,
    roles: roleRows
      .filter((r) => r.member_id === m.member_id)
      .map((r) => ({ role_code: r.role_code, role_name: r.role_name, site_id: r.site_id })),
  }));
}
