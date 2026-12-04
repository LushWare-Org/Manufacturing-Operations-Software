/**
 * Membership-based access resolution (organization-service is the source of
 * truth for memberships and roles). The requested organization is only a
 * request: without an active membership in an active organization, the caller
 * gets nothing (403 NOT_A_MEMBER / MEMBERSHIP_SUSPENDED / ORGANIZATION_SUSPENDED).
 */
import { sql } from 'drizzle-orm';
import { AuthenticationRequired, PermissionDenied } from '@mom/kernel';
import {
  Principal,
  type AccessOptions,
  type AccessResolver,
  type Database,
  type Identity,
} from '@mom/service-kit';

interface AccessRow {
  member_id: string;
  member_status: string;
  tenant_status: string;
  role_code: string | null;
  all_permissions: boolean | null;
  site_id: string | null;
  permission_code: string | null;
  [key: string]: unknown;
}

export interface ResolvedAccess {
  memberId: string;
  roles: string[];
  permissions: string[];
  sitePermissions: Record<string, string[]>;
}

export function foldAccess(rows: AccessRow[]): ResolvedAccess {
  const roles = new Set<string>();
  const permissions = new Set<string>();
  const sites = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.role_code) continue;
    roles.add(r.role_code);
    const target = r.site_id
      ? (sites.get(r.site_id) ?? sites.set(r.site_id, new Set()).get(r.site_id)!)
      : permissions;
    if (r.all_permissions) target.add('*');
    if (r.permission_code) target.add(r.permission_code);
  }
  return {
    memberId: rows[0]!.member_id,
    roles: [...roles].sort(),
    permissions: [...permissions].sort(),
    sitePermissions: Object.fromEntries([...sites].map(([s, p]) => [s, [...p].sort()])),
  };
}

export class MembershipAccessResolver implements AccessResolver {
  constructor(private readonly db: Database) {}

  async resolve(identity: Identity, options: AccessOptions): Promise<Principal> {
    const base = {
      id: identity.id,
      kind: identity.kind,
      displayName: identity.displayName,
      email: identity.email,
    };
    const tenantId = identity.requestedTenantId;
    if (!tenantId) {
      if (options.tenantRequired) {
        throw new AuthenticationRequired('Choose an organization (X-Organization-Id header)', {
          code: 'ORGANIZATION_REQUIRED',
        });
      }
      return new Principal({ ...base, tenantId: '', roles: [], permissions: [] });
    }
    const access = await this.lookup(identity, tenantId);
    return new Principal({
      ...base,
      tenantId,
      roles: access.roles,
      permissions: access.permissions,
      sitePermissions: access.sitePermissions,
    });
  }

  async lookup(identity: Identity, tenantId: string): Promise<ResolvedAccess> {
    const result = await this.db.tenantTx(
      { tenantId, userId: identity.id, email: identity.email },
      (tx) => tx.execute<AccessRow>(sql`SELECT * FROM organization.my_access()`),
    );
    const rows = result.rows;
    const first = rows[0];
    if (!first || first.member_status === 'removed') {
      throw new PermissionDenied('You are not a member of this organization', {
        code: 'NOT_A_MEMBER',
      });
    }
    if (first.tenant_status !== 'active') {
      throw new PermissionDenied('This organization is suspended', {
        code: 'ORGANIZATION_SUSPENDED',
      });
    }
    if (first.member_status !== 'active') {
      throw new PermissionDenied('Your membership in this organization is suspended', {
        code: 'MEMBERSHIP_SUSPENDED',
      });
    }
    return foldAccess(rows);
  }
}
