/**
 * What the signed-in user may do in the active organization (GET /me/access).
 * Used only to hide or disable controls: every service re-checks every request,
 * so nothing here is a security boundary.
 */
import { useQuery } from '@tanstack/react-query';
import { AccessGrant } from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

function matches(permission: string, patterns: readonly string[]): boolean {
  return patterns.some(
    (p) =>
      p === permission || p === '*' || (p.endsWith('*') && permission.startsWith(p.slice(0, -1))),
  );
}

export interface Access {
  grant: AccessGrant | undefined;
  isLoading: boolean;
  /** Organization-wide, or for `siteId` when given. */
  can: (permission: string, siteId?: string | null) => boolean;
  /** Organization-wide or in at least one plant (list screens). */
  canAny: (permission: string) => boolean;
  isOwner: boolean;
}

export function accessFrom(grant: AccessGrant | undefined): Omit<Access, 'isLoading'> {
  const orgWide = (p: string) => Boolean(grant && matches(p, grant.permissions));
  return {
    grant,
    can: (p, siteId) =>
      orgWide(p) || Boolean(siteId && grant && matches(p, grant.site_permissions[siteId] ?? [])),
    canAny: (p) =>
      orgWide(p) ||
      Boolean(grant && Object.values(grant.site_permissions).some((ps) => matches(p, ps))),
    isOwner: Boolean(grant?.roles.includes('owner')),
  };
}

export function useAccess(): Access {
  const { organizationId, user } = useSession();
  const query = useQuery({
    queryKey: ['access', organizationId, user?.email],
    queryFn: () => api('/api/v1/me/access', { schema: AccessGrant }),
    enabled: Boolean(organizationId && user),
    staleTime: 30_000,
  });
  return { ...accessFrom(query.data), isLoading: query.isLoading };
}
