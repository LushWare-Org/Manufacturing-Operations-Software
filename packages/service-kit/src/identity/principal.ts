/**
 * Principals: who is acting.
 *
 * Humans, integrations, shop-floor devices and (future) AI agents are all
 * principals and go through the same command pipeline (docs/05 §5.1).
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

export class Principal {
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly tenantId: string;
  readonly displayName: string;
  readonly roles: ReadonlySet<string>;
  /** Resolved permission patterns, e.g. "product_definition.item.*" or "*". */
  readonly permissions: ReadonlySet<string>;
  /** null = all sites in the tenant; otherwise the sites this principal may act on. */
  readonly siteScope: ReadonlySet<string> | null;
  readonly onBehalfOf: string | null;

  constructor(init: {
    id: string;
    kind: PrincipalKind;
    tenantId: string;
    displayName: string;
    roles: Iterable<string>;
    permissions: Iterable<string>;
    siteScope?: Iterable<string> | null;
    onBehalfOf?: string | null;
  }) {
    this.id = init.id;
    this.kind = init.kind;
    this.tenantId = init.tenantId;
    this.displayName = init.displayName;
    this.roles = new Set(init.roles);
    this.permissions = new Set(init.permissions);
    this.siteScope = init.siteScope ? new Set(init.siteScope) : null;
    this.onBehalfOf = init.onBehalfOf ?? null;
    Object.freeze(this);
  }

  hasPermission(permission: string): boolean {
    for (const pattern of this.permissions) if (globMatch(permission, pattern)) return true;
    return false;
  }

  inScope(siteId: string | null | undefined): boolean {
    return !siteId || this.siteScope === null || this.siteScope.has(siteId);
  }

  can(permission: string, siteId?: string | null): boolean {
    return this.hasPermission(permission) && this.inScope(siteId);
  }

  /** Compact actor representation written to audit records and events. */
  asActor(): Actor {
    return { type: this.kind, id: this.id, name: this.displayName, onbehalfof: this.onBehalfOf };
  }
}
