/**
 * People and permissions: profiles, memberships, role assignments, roles,
 * the permission catalog, invitations and notifications. Runs under RLS.
 */
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { MemberStatus, Permission } from '@mom/contracts';
import { NotFound, VersionConflict, uuid7 } from '@mom/kernel';
import type { Principal, Queryable } from '@mom/service-kit';
import { Invitation } from '../domain/invitation';
import { Member } from '../domain/member';
import { OWNER_ROLE, type ActorAccess, type RoleFacts } from '../domain/rbac';
import { Role } from '../domain/role';
import {
  invitationTable,
  memberRoleTable,
  memberTable,
  notificationTable,
  permissionTable,
  profileTable,
  rolePermissionTable,
  roleTable,
} from './tables';

function conflict(): VersionConflict {
  return new VersionConflict('The record was modified concurrently; reload and retry');
}

// -- profiles ----------------------------------------------------------------------------------

export type ProfileRow = typeof profileTable.$inferSelect;

export class ProfileRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Create the caller's profile on first use, refresh the email from the token,
   * and touch last_seen_at at most every 5 minutes.
   */
  async ensure(principal: Principal, now: Date): Promise<ProfileRow> {
    const email = principal.email ?? `${principal.id}@unknown.invalid`;
    const fullName = principal.displayName.includes('@') ? '' : principal.displayName;
    const [row] = await this.db
      .insert(profileTable)
      .values({
        id: principal.id,
        email,
        fullName: fullName.slice(0, 200),
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: profileTable.id,
        set: {
          email,
          lastSeenAt: sql`CASE WHEN ${profileTable.lastSeenAt} IS NULL
                                 OR ${profileTable.lastSeenAt} < ${now}::timestamptz - interval '5 minutes'
                               THEN ${now}::timestamptz ELSE ${profileTable.lastSeenAt} END`,
        },
        setWhere: sql`${profileTable.email} <> ${email} OR ${profileTable.lastSeenAt} IS NULL
                      OR ${profileTable.lastSeenAt} < ${now}::timestamptz - interval '5 minutes'`,
      })
      .returning();
    return row ?? (await this.get(principal.id));
  }

  async get(id: string): Promise<ProfileRow> {
    const [row] = await this.db.select().from(profileTable).where(eq(profileTable.id, id)).limit(1);
    if (!row) throw new NotFound('Profile not found', { code: 'PROFILE_NOT_FOUND' });
    return row;
  }

  async update(id: string, values: Partial<ProfileRow>): Promise<ProfileRow> {
    const [row] = await this.db
      .update(profileTable)
      .set(values)
      .where(eq(profileTable.id, id))
      .returning();
    if (!row) throw new NotFound('Profile not found', { code: 'PROFILE_NOT_FOUND' });
    return row;
  }
}

// -- permission catalog and roles --------------------------------------------------------------

export class RoleRepository {
  constructor(private readonly db: Queryable) {}

  async catalog(): Promise<Permission[]> {
    return this.db
      .select()
      .from(permissionTable)
      .orderBy(
        asc(permissionTable.module),
        asc(permissionTable.resource),
        asc(permissionTable.action),
      );
  }

  async catalogCodes(): Promise<Set<string>> {
    return new Set((await this.catalog()).map((p) => p.code));
  }

  private async permissionsOf(roleIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (roleIds.length === 0) return map;
    const rows = await this.db
      .select()
      .from(rolePermissionTable)
      .where(inArray(rolePermissionTable.roleId, roleIds));
    for (const r of rows) map.set(r.roleId, [...(map.get(r.roleId) ?? []), r.permissionCode]);
    return map;
  }

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Role> {
    const query = this.db.select().from(roleTable).where(eq(roleTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound('Role not found', { code: 'ROLE_NOT_FOUND' });
    const perms = await this.permissionsOf([row.id]);
    return Role.rehydrate({ ...row, permissions: perms.get(row.id) ?? [] });
  }

  /** Pass `tenantId` on the owner connection (no RLS); API calls rely on RLS. */
  async findByCode(code: string, tenantId?: string): Promise<Role | null> {
    const where = tenantId
      ? and(eq(roleTable.code, code), eq(roleTable.tenantId, tenantId))
      : eq(roleTable.code, code);
    const [row] = await this.db.select().from(roleTable).where(where).limit(1);
    if (!row) return null;
    const perms = await this.permissionsOf([row.id]);
    return Role.rehydrate({ ...row, permissions: perms.get(row.id) ?? [] });
  }

  async facts(ids: string[]): Promise<Map<string, RoleFacts>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.select().from(roleTable).where(inArray(roleTable.id, ids));
    const perms = await this.permissionsOf(rows.map((r) => r.id));
    return new Map(
      rows.map((r) => [
        r.id,
        {
          id: r.id,
          code: r.code,
          isSystem: r.isSystem,
          allPermissions: r.allPermissions,
          permissions: perms.get(r.id) ?? [],
        },
      ]),
    );
  }

  async list(): Promise<{ role: Role; memberCount: number }[]> {
    const rows = await this.db
      .select()
      .from(roleTable)
      .orderBy(desc(roleTable.isSystem), asc(roleTable.name));
    const perms = await this.permissionsOf(rows.map((r) => r.id));
    const counts = await this.db
      .select({
        roleId: memberRoleTable.roleId,
        n: sql<number>`count(DISTINCT ${memberRoleTable.memberId})::int`,
      })
      .from(memberRoleTable)
      .innerJoin(memberTable, eq(memberTable.id, memberRoleTable.memberId))
      .where(eq(memberTable.status, 'active'))
      .groupBy(memberRoleTable.roleId);
    const byRole = new Map(counts.map((c) => [c.roleId, c.n]));
    return rows.map((r) => ({
      role: Role.rehydrate({ ...r, permissions: perms.get(r.id) ?? [] }),
      memberCount: byRole.get(r.id) ?? 0,
    }));
  }

  async assignmentCount(roleId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(memberRoleTable)
      .where(eq(memberRoleTable.roleId, roleId));
    return row?.n ?? 0;
  }

  async pendingInvitationCount(roleId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(invitationTable)
      .where(and(eq(invitationTable.roleId, roleId), eq(invitationTable.status, 'pending')));
    return row?.n ?? 0;
  }

  async save(role: Role): Promise<void> {
    const values = {
      code: role.code,
      name: role.name,
      description: role.description,
      version: role.version,
      updatedAt: role.updatedAt,
      updatedBy: role.updatedBy,
    };
    if (role.isNew) {
      await this.db.insert(roleTable).values({
        ...values,
        id: role.id,
        tenantId: role.tenantId,
        isSystem: role.isSystem,
        allPermissions: role.allPermissions,
        createdAt: role.createdAt,
        createdBy: role.createdBy,
      });
    } else if (role.version !== role.persistedVersion) {
      const updated = await this.db
        .update(roleTable)
        .set(values)
        .where(and(eq(roleTable.id, role.id), eq(roleTable.version, role.persistedVersion)))
        .returning({ id: roleTable.id });
      if (updated.length === 0) throw conflict();
    }
    const added = role.permissions.filter((p) => !role.persistedPermissions.has(p) || role.isNew);
    const removed = [...role.persistedPermissions].filter((p) => !role.permissions.includes(p));
    if (removed.length > 0 && !role.isNew) {
      await this.db
        .delete(rolePermissionTable)
        .where(
          and(
            eq(rolePermissionTable.roleId, role.id),
            inArray(rolePermissionTable.permissionCode, removed),
          ),
        );
    }
    if (added.length > 0) {
      await this.db
        .insert(rolePermissionTable)
        .values(
          added.map((p) => ({ tenantId: role.tenantId, roleId: role.id, permissionCode: p })),
        );
    }
    role.markPersisted();
  }

  async delete(role: Role): Promise<void> {
    const deleted = await this.db
      .delete(roleTable)
      .where(and(eq(roleTable.id, role.id), eq(roleTable.version, role.persistedVersion)))
      .returning({ id: roleTable.id });
    if (deleted.length === 0) throw conflict();
  }
}

// -- members and role assignments --------------------------------------------------------------

export interface Assignment {
  roleId: string;
  siteId: string | null;
}

export interface AssignmentView {
  role_id: string;
  role_code: string;
  role_name: string;
  site_id: string | null;
}

export interface MemberWithProfile {
  member: Member;
  email: string;
  fullName: string;
  roles: AssignmentView[];
}

export const assignmentKey = (a: { roleId: string; siteId: string | null }) =>
  `${a.roleId}|${a.siteId ?? ''}`;

/**
 * Members of one organization. RLS also shows the caller their own memberships
 * in other organizations, so every query here filters by tenant explicitly.
 */
export class MemberRepository {
  constructor(
    private readonly db: Queryable,
    private readonly tenantId: string,
  ) {}

  private get inTenant() {
    return eq(memberTable.tenantId, this.tenantId);
  }

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Member> {
    const query = this.db
      .select()
      .from(memberTable)
      .where(and(this.inTenant, eq(memberTable.id, id)))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound('Member not found', { code: 'MEMBER_NOT_FOUND' });
    return Member.rehydrate(row);
  }

  async findByUser(userId: string, options: { forUpdate?: boolean } = {}): Promise<Member | null> {
    const query = this.db
      .select()
      .from(memberTable)
      .where(and(this.inTenant, eq(memberTable.userId, userId)))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? Member.rehydrate(row) : null;
  }

  /** Membership of the user with this email in the current organization (via profile). */
  async findByEmail(email: string): Promise<Member | null> {
    const [row] = await this.db
      .select({ member: memberTable })
      .from(memberTable)
      .innerJoin(profileTable, eq(profileTable.id, memberTable.userId))
      .where(and(this.inTenant, eq(profileTable.email, email.toLowerCase())))
      .limit(1);
    return row ? Member.rehydrate(row.member) : null;
  }

  async assignments(memberIds: string[]): Promise<Map<string, AssignmentView[]>> {
    const map = new Map<string, AssignmentView[]>();
    if (memberIds.length === 0) return map;
    const rows = await this.db
      .select({
        memberId: memberRoleTable.memberId,
        roleId: memberRoleTable.roleId,
        siteId: memberRoleTable.siteId,
        code: roleTable.code,
        name: roleTable.name,
      })
      .from(memberRoleTable)
      .innerJoin(roleTable, eq(roleTable.id, memberRoleTable.roleId))
      .where(
        and(
          eq(memberRoleTable.tenantId, this.tenantId),
          inArray(memberRoleTable.memberId, memberIds),
        ),
      )
      .orderBy(asc(roleTable.name));
    for (const r of rows) {
      map.set(r.memberId, [
        ...(map.get(r.memberId) ?? []),
        { role_id: r.roleId, role_code: r.code, role_name: r.name, site_id: r.siteId },
      ]);
    }
    return map;
  }

  async list(filters: { status?: MemberStatus; q?: string } = {}): Promise<MemberWithProfile[]> {
    const where: SQL[] = [this.inTenant];
    if (filters.status) where.push(eq(memberTable.status, filters.status));
    else where.push(sql`${memberTable.status} <> 'removed'`);
    if (filters.q?.trim()) {
      const like = `%${filters.q.trim().replace(/[%_\\]/g, '\\$&')}%`;
      where.push(or(ilike(profileTable.email, like), ilike(profileTable.fullName, like))!);
    }
    const rows = await this.db
      .select({ member: memberTable, email: profileTable.email, fullName: profileTable.fullName })
      .from(memberTable)
      .innerJoin(profileTable, eq(profileTable.id, memberTable.userId))
      .where(and(...where))
      .orderBy(asc(profileTable.fullName), asc(profileTable.email));
    const roles = await this.assignments(rows.map((r) => r.member.id));
    return rows.map((r) => ({
      member: Member.rehydrate(r.member),
      email: r.email,
      fullName: r.fullName,
      roles: roles.get(r.member.id) ?? [],
    }));
  }

  async getWithProfile(id: string): Promise<MemberWithProfile> {
    const [row] = await this.db
      .select({ member: memberTable, email: profileTable.email, fullName: profileTable.fullName })
      .from(memberTable)
      .innerJoin(profileTable, eq(profileTable.id, memberTable.userId))
      .where(and(this.inTenant, eq(memberTable.id, id)))
      .limit(1);
    if (!row) throw new NotFound('Member not found', { code: 'MEMBER_NOT_FOUND' });
    const roles = await this.assignments([id]);
    return {
      member: Member.rehydrate(row.member),
      email: row.email,
      fullName: row.fullName,
      roles: roles.get(id) ?? [],
    };
  }

  /**
   * Record the member's access snapshot event (after its assignments were written). Removed
   * members publish an empty assignment list.
   */
  async publishAccess(member: Member, now: Date): Promise<void> {
    const [profile] = await this.db
      .select({ email: profileTable.email, fullName: profileTable.fullName })
      .from(profileTable)
      .where(eq(profileTable.id, member.userId))
      .limit(1);
    const roles =
      member.status === 'removed'
        ? []
        : ((await this.assignments([member.id])).get(member.id) ?? []);
    member.accessChanged(
      {
        email: profile?.email ?? null,
        fullName: profile?.fullName || null,
        assignments: roles.map((r) => ({
          role_id: r.role_id,
          role_code: r.role_code,
          role_name: r.role_name,
          site_id: r.site_id,
        })),
      },
      now,
    );
  }

  /** Active members holding the Owner role organization-wide. */
  async activeOwnerIds(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ id: memberTable.id })
      .from(memberTable)
      .innerJoin(memberRoleTable, eq(memberRoleTable.memberId, memberTable.id))
      .innerJoin(roleTable, eq(roleTable.id, memberRoleTable.roleId))
      .where(
        and(
          this.inTenant,
          eq(memberTable.status, 'active'),
          eq(roleTable.code, OWNER_ROLE),
          isNull(memberRoleTable.siteId),
        ),
      );
    return rows.map((r) => r.id);
  }

  async save(m: Member): Promise<void> {
    const values = {
      status: m.status,
      joinedAt: m.joinedAt,
      invitedBy: m.invitedBy,
      version: m.version,
      updatedAt: m.updatedAt,
      updatedBy: m.updatedBy,
    };
    if (m.isNew) {
      await this.db.insert(memberTable).values({
        ...values,
        id: m.id,
        tenantId: m.tenantId,
        userId: m.userId,
        createdAt: m.createdAt,
        createdBy: m.createdBy,
      });
    } else {
      const updated = await this.db
        .update(memberTable)
        .set(values)
        .where(and(eq(memberTable.id, m.id), eq(memberTable.version, m.persistedVersion)))
        .returning({ id: memberTable.id });
      if (updated.length === 0) throw conflict();
    }
    m.markPersisted();
  }

  async addAssignments(
    memberId: string,
    assignments: Assignment[],
    now: Date,
    actorId: string | null,
  ): Promise<void> {
    if (assignments.length === 0) return;
    await this.db.insert(memberRoleTable).values(
      assignments.map((a) => ({
        id: uuid7(),
        tenantId: this.tenantId,
        memberId,
        roleId: a.roleId,
        siteId: a.siteId,
        assignedAt: now,
        assignedBy: actorId,
      })),
    );
  }

  async removeAssignments(memberId: string, assignments: Assignment[]): Promise<void> {
    for (const a of assignments) {
      await this.db
        .delete(memberRoleTable)
        .where(
          and(
            eq(memberRoleTable.tenantId, this.tenantId),
            eq(memberRoleTable.memberId, memberId),
            eq(memberRoleTable.roleId, a.roleId),
            a.siteId === null
              ? isNull(memberRoleTable.siteId)
              : eq(memberRoleTable.siteId, a.siteId),
          ),
        );
    }
  }

  async removeAllAssignments(memberId: string): Promise<void> {
    await this.db
      .delete(memberRoleTable)
      .where(
        and(eq(memberRoleTable.tenantId, this.tenantId), eq(memberRoleTable.memberId, memberId)),
      );
  }
}

/** What the acting member may grant (escalation checks). */
export async function loadActorAccess(
  db: Queryable,
  principal: Principal,
  tenantId: string,
): Promise<ActorAccess> {
  const members = new MemberRepository(db, tenantId);
  const member = await members.findByUser(principal.id);
  if (!member || member.status !== 'active') {
    throw new NotFound('You are not an active member of this organization', {
      code: 'NOT_A_MEMBER',
    });
  }
  const assignments = (await members.assignments([member.id])).get(member.id) ?? [];
  const isOwner = assignments.some((a) => a.role_code === OWNER_ROLE && a.site_id === null);
  const facts = await new RoleRepository(db).facts(
    assignments.filter((a) => a.site_id === null).map((a) => a.role_id),
  );
  const permissions = new Set<string>();
  for (const f of facts.values()) for (const p of f.permissions) permissions.add(p);
  return { memberId: member.id, isOwner, permissions };
}

// -- invitations -------------------------------------------------------------------------------

type InvitationRow = typeof invitationTable.$inferSelect;

export interface InvitationWithNames {
  invitation: Invitation;
  roleName: string | null;
  invitedByName: string | null;
}

/**
 * Invitations of one organization (RLS also shows the caller invitations addressed
 * to them elsewhere, so queries filter by tenant). `tenantOf` is the exception.
 */
export class InvitationRepository {
  constructor(
    private readonly db: Queryable,
    private readonly tenantId: string,
  ) {}

  private get inTenant() {
    return eq(invitationTable.tenantId, this.tenantId);
  }

  /** Organization of an invitation addressed to the caller (RLS: invitee read policy). */
  static async tenantOf(db: Queryable, id: string): Promise<string | null> {
    const [row] = await db
      .select({ tenantId: invitationTable.tenantId })
      .from(invitationTable)
      .where(eq(invitationTable.id, id))
      .limit(1);
    return row?.tenantId ?? null;
  }

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Invitation> {
    const query = this.db
      .select()
      .from(invitationTable)
      .where(and(this.inTenant, eq(invitationTable.id, id)))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound('Invitation not found', { code: 'INVITATION_NOT_FOUND' });
    return Invitation.rehydrate(row);
  }

  async findPending(email: string): Promise<Invitation | null> {
    const [row] = await this.db
      .select()
      .from(invitationTable)
      .where(
        and(this.inTenant, eq(invitationTable.email, email), eq(invitationTable.status, 'pending')),
      )
      .limit(1);
    return row ? Invitation.rehydrate(row) : null;
  }

  async list(filters: { status?: InvitationRow['status'] } = {}): Promise<InvitationWithNames[]> {
    const rows = await this.db
      .select({
        invitation: invitationTable,
        roleName: roleTable.name,
        invitedByName: profileTable.fullName,
      })
      .from(invitationTable)
      .leftJoin(roleTable, eq(roleTable.id, invitationTable.roleId))
      .leftJoin(profileTable, eq(profileTable.id, invitationTable.invitedBy))
      .where(
        filters.status
          ? and(this.inTenant, eq(invitationTable.status, filters.status))
          : this.inTenant,
      )
      .orderBy(desc(invitationTable.createdAt));
    return rows.map((r) => ({
      invitation: Invitation.rehydrate(r.invitation),
      roleName: r.roleName,
      invitedByName: r.invitedByName || null,
    }));
  }

  async save(inv: Invitation): Promise<void> {
    if (inv.isNew) {
      await this.db.insert(invitationTable).values({
        id: inv.id,
        tenantId: inv.tenantId,
        email: inv.email,
        roleId: inv.roleId,
        siteId: inv.siteId,
        status: inv.status,
        message: inv.message,
        expiresAt: inv.expiresAt,
        invitedBy: inv.invitedBy,
        respondedAt: inv.respondedAt,
        respondedBy: inv.respondedBy,
        version: inv.version,
        createdAt: inv.createdAt,
        updatedAt: inv.updatedAt,
      });
    } else {
      const updated = await this.db
        .update(invitationTable)
        .set({
          status: inv.status,
          respondedAt: inv.respondedAt,
          respondedBy: inv.respondedBy,
          version: inv.version,
          updatedAt: inv.updatedAt,
        })
        .where(
          and(
            this.inTenant,
            eq(invitationTable.id, inv.id),
            eq(invitationTable.version, inv.persistedVersion),
          ),
        )
        .returning({ id: invitationTable.id });
      if (updated.length === 0) throw conflict();
    }
    inv.markPersisted();
  }
}

// -- notifications -----------------------------------------------------------------------------

export type NotificationRow = typeof notificationTable.$inferSelect;

export interface NewNotification {
  recipientUserId: string;
  type: string;
  title: string;
  body?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
}

export class NotificationRepository {
  constructor(private readonly db: Queryable) {}

  async add(tenantId: string, items: NewNotification[], now: Date): Promise<void> {
    if (items.length === 0) return;
    await this.db.insert(notificationTable).values(
      items.map((n) => ({
        id: uuid7(),
        tenantId,
        recipientUserId: n.recipientUserId,
        notificationType: n.type,
        title: n.title.slice(0, 200),
        body: n.body ?? null,
        resourceType: n.resourceType ?? null,
        resourceId: n.resourceId ?? null,
        createdAt: now,
      })),
    );
  }

  /** The caller's notifications across organizations (RLS: recipient only). */
  async list(options: { unreadOnly?: boolean; before?: string | null; limit: number }) {
    const where: SQL[] = [];
    if (options.unreadOnly) where.push(isNull(notificationTable.readAt));
    if (options.before) where.push(lt(notificationTable.id, options.before));
    return this.db
      .select()
      .from(notificationTable)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(notificationTable.id))
      .limit(options.limit + 1);
  }

  async unreadCount(): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(notificationTable)
      .where(isNull(notificationTable.readAt));
    return row?.n ?? 0;
  }

  async markRead(now: Date, id?: string): Promise<number> {
    const rows = await this.db
      .update(notificationTable)
      .set({ readAt: now })
      .where(
        id
          ? and(eq(notificationTable.id, id), isNull(notificationTable.readAt))
          : isNull(notificationTable.readAt),
      )
      .returning({ id: notificationTable.id });
    return rows.length;
  }
}
