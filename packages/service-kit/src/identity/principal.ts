/**
 * Principals: who is acting, and what they may do in one organization (tenant).
 *
 * Humans, integrations, shop-floor devices and (future) AI agents are all
 * principals and go through the same command pipeline (docs/05 §5.1).
 *
 * Permissions come in two scopes:
 * - `permissions`: granted organization-wide (every site);
 * - `sitePermissions`: granted for one site (plant) only.
 */

export type PrincipalKind = 'user' | 'integration' | 'device' | 'agent';
export const PRINCIPAL_KINDS: readonly PrincipalKind[] = ['user', 'integration', 'device', 'agent'];

export interface Actor {
  /** 'system' = platform tooling acting outside any tenant session (e.g. tenant provisioning). */
  type: PrincipalKind | 'system';
  id: string;
  name: string;
  onbehalfof: string | null;
}

/** fnmatch-style glob ('*' any chars, '?' one char), case-sensitive. */
export function globMatch(value: string, pattern: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${regex}$`).test(value);
}

function matchesAny(permission: string, patterns: Iterable<string>): boolean {
  for (const pattern of patterns) if (globMatch(permission, pattern)) return true;
  return false;
}

export class Principal {
  readonly id: string;
  readonly kind: PrincipalKind;
  /** Active organization; '' for user-level requests made without one. */
  readonly tenantId: string;
  readonly displayName: string;
  /** Verified email (Supabase / OIDC); null for non-human principals. */
  readonly email: string | null;
  readonly roles: ReadonlySet<string>;
  /** Organization-wide permission patterns, e.g. "product_definition.item.*" or "*". */
  readonly permissions: ReadonlySet<string>;
  /** Site-scoped permission patterns by site id. */
  readonly sitePermissions: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Legacy site restriction: null = all sites; otherwise the only sites this
   * principal may act on with its organization-wide permissions.
   */
  readonly siteScope: ReadonlySet<string> | null;
  readonly onBehalfOf: string | null;

  constructor(init: {
    id: string;
    kind: PrincipalKind;
    tenantId: string;
    displayName: string;
    email?: string | null;
    roles: Iterable<string>;
    permissions: Iterable<string>;
    sitePermissions?: Iterable<[string, Iterable<string>]> | Record<string, Iterable<string>>;
    siteScope?: Iterable<string> | null;
    onBehalfOf?: string | null;
  }) {
    this.id = init.id;
    this.kind = init.kind;
    this.tenantId = init.tenantId;
    this.displayName = init.displayName;
    this.email = init.email ? init.email.toLowerCase() : null;
    this.roles = new Set(init.roles);
    this.permissions = new Set(init.permissions);
    const entries = init.sitePermissions
      ? Symbol.iterator in init.sitePermissions
        ? [...(init.sitePermissions as Iterable<[string, Iterable<string>]>)]
        : Object.entries(init.sitePermissions as Record<string, Iterable<string>>)
      : [];
    this.sitePermissions = new Map(entries.map(([site, perms]) => [site, new Set(perms)]));
    this.siteScope = init.siteScope ? new Set(init.siteScope) : null;
    this.onBehalfOf = init.onBehalfOf ?? null;
    Object.freeze(this);
  }

  get hasTenant(): boolean {
    return this.tenantId !== '';
  }

  /** Granted organization-wide. */
  hasPermission(permission: string): boolean {
    return matchesAny(permission, this.permissions);
  }

  /** Granted organization-wide or for at least one site (list screens filter per site). */
  hasAnyPermission(permission: string): boolean {
    if (this.hasPermission(permission)) return true;
    for (const perms of this.sitePermissions.values())
      if (matchesAny(permission, perms)) return true;
    return false;
  }

  /** Sites where `permission` is granted, or null when granted organization-wide. */
  sitesWith(permission: string): Set<string> | null {
    if (this.hasPermission(permission) && this.siteScope === null) return null;
    const sites = new Set<string>();
    if (this.hasPermission(permission) && this.siteScope)
      for (const s of this.siteScope) sites.add(s);
    for (const [site, perms] of this.sitePermissions)
      if (matchesAny(permission, perms)) sites.add(site);
    return sites;
  }

  inScope(siteId: string | null | undefined): boolean {
    return !siteId || this.siteScope === null || this.siteScope.has(siteId);
  }

  /**
   * May the principal perform `permission` on a record of `siteId`?
   * Without a site, only organization-wide grants count.
   */
  can(permission: string, siteId?: string | null): boolean {
    if (this.hasPermission(permission) && this.inScope(siteId)) return true;
    if (!siteId) return false;
    const perms = this.sitePermissions.get(siteId);
    return perms ? matchesAny(permission, perms) : false;
  }

  /** Compact actor representation written to audit records and events. */
  asActor(): Actor {
    return { type: this.kind, id: this.id, name: this.displayName, onbehalfof: this.onBehalfOf };
  }
}
