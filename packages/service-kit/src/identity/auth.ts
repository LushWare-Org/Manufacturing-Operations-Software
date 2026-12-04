/**
 * Authentication = identity + access.
 *
 * 1. An `IdentityProvider` verifies *who* is calling (a token) and which
 *    organization the request is for (`X-Organization-Id`; a request, never trusted):
 *    - `DevIdentityProvider`: local development and tests only; refused when
 *      MOM_ENVIRONMENT=production. `Authorization: Bearer dev` +
 *      `X-Dev-User` [`X-Dev-Email`, `X-Dev-Roles`, `X-Dev-Kind`].
 *    - `SupabaseIdentityProvider`: Supabase Auth access tokens (HS256 secret or JWKS).
 *    - `OidcIdentityProvider`: Keycloak / any OIDC issuer (tenant from a claim).
 * 2. An `AccessResolver` turns the identity into a `Principal` with permissions:
 *    - `TemplateAccessResolver`: role names from the token/header → code templates
 *      (product-definition in local dev, legacy OIDC).
 *    - organization-service resolves memberships and roles from its database.
 *    - `RemoteAccessResolver`: other services ask organization-service (cached).
 */
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { AuthenticationRequired, DomainError, PermissionDenied, isUuid } from '@mom/kernel';
import { PRINCIPAL_KINDS, Principal, type PrincipalKind } from './principal';
import { resolvePermissions } from './roles';

export type HeaderBag = Record<string, string | string[] | undefined>;

export interface Identity {
  id: string;
  kind: PrincipalKind;
  displayName: string;
  email: string | null;
  /** Organization requested by the client (header or token claim); '' when none. */
  requestedTenantId: string;
  /** Role names carried by the token/dev headers (template resolution only). */
  tokenRoles: string[];
  /** The raw bearer token (forwarded by RemoteAccessResolver). */
  token: string;
}

export interface IdentityProvider {
  identify(headers: HeaderBag): Promise<Identity>;
}

export interface AccessOptions {
  /** false for user-level routes (/me, POST /organizations) that work without an organization. */
  tenantRequired: boolean;
}

export interface AccessResolver {
  resolve(identity: Identity, options: AccessOptions): Promise<Principal>;
}

/** What the HTTP guard calls. */
export interface AuthProvider {
  authenticate(headers: HeaderBag, options?: AccessOptions): Promise<Principal>;
}

export class CompositeAuth implements AuthProvider {
  constructor(
    readonly identities: IdentityProvider,
    readonly access: AccessResolver,
  ) {}

  async authenticate(
    headers: HeaderBag,
    options: AccessOptions = { tenantRequired: true },
  ): Promise<Principal> {
    return this.access.resolve(await this.identities.identify(headers), options);
  }
}

export function header(headers: HeaderBag, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function bearer(headers: HeaderBag): string {
  const [scheme, token] = (header(headers, 'authorization') ?? '').split(' ', 2);
  if (scheme?.toLowerCase() !== 'bearer' || !token?.trim()) {
    throw new AuthenticationRequired('Missing bearer token');
  }
  return token.trim();
}

/** `X-Organization-Id` (preferred) or the legacy `X-Tenant-Id`; '' when absent. */
export function requestedOrganization(headers: HeaderBag): string {
  const value = (
    header(headers, 'x-organization-id') ??
    header(headers, 'x-tenant-id') ??
    ''
  ).trim();
  if (value === '') return '';
  if (!isUuid(value)) {
    throw new DomainError('X-Organization-Id must be a UUID', { code: 'VALIDATION_FAILED' });
  }
  return value.toLowerCase();
}

/** Deterministic name-based UUID (v5-style, SHA-1) so dev users keep a stable id. */
export function nameUuid(name: string, namespace = '6f1c1c39-7d0e-4c7b-9b2a-4b8f1a1d2e3f'): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function principalKind(value: unknown): PrincipalKind {
  const kind = (value ?? 'user') as PrincipalKind;
  if (!PRINCIPAL_KINDS.includes(kind))
    throw new AuthenticationRequired(`Unknown principal kind ${String(value)}`);
  return kind;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class DevIdentityProvider implements IdentityProvider {
  async identify(headers: HeaderBag): Promise<Identity> {
    if (bearer(headers) !== 'dev') {
      throw new AuthenticationRequired("Dev auth expects 'Authorization: Bearer dev'");
    }
    const user = (header(headers, 'x-dev-user') ?? 'dev-admin').trim() || 'dev-admin';
    const emailHeader = header(headers, 'x-dev-email')?.trim().toLowerCase();
    const email =
      emailHeader && EMAIL.test(emailHeader)
        ? emailHeader
        : `${user.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}@dev.local`;
    return {
      id: isUuid(user) ? user.toLowerCase() : nameUuid(user),
      kind: principalKind(header(headers, 'x-dev-kind')),
      displayName: user,
      email,
      requestedTenantId: requestedOrganization(headers),
      tokenRoles: (header(headers, 'x-dev-roles') ?? 'tenant_admin')
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean),
      token: 'dev',
    };
  }
}

/**
 * Supabase Auth access tokens. New projects sign with asymmetric keys (verified
 * through the project's JWKS); legacy projects use the HS256 JWT secret.
 */
export class SupabaseIdentityProvider implements IdentityProvider {
  private readonly issuer: string;
  private readonly key: Uint8Array | ReturnType<typeof createRemoteJWKSet>;

  constructor(options: { url: string; jwtSecret?: string | null }) {
    const base = options.url.replace(/\/$/, '');
    this.issuer = `${base}/auth/v1`;
    this.key = options.jwtSecret
      ? new TextEncoder().encode(options.jwtSecret)
      : createRemoteJWKSet(new URL(`${this.issuer}/.well-known/jwks.json`));
  }

  async identify(headers: HeaderBag): Promise<Identity> {
    const token = bearer(headers);
    let claims: JWTPayload & Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(token, this.key as Uint8Array, {
        issuer: this.issuer,
        audience: 'authenticated',
        algorithms: ['HS256', 'RS256', 'ES256'],
      }));
    } catch {
      throw new AuthenticationRequired('Invalid access token');
    }
    const subject = String(claims.sub ?? '');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!isUuid(subject) || claims.role !== 'authenticated' || claims.is_anonymous === true) {
      throw new AuthenticationRequired('Token is not a signed-in user');
    }
    if (!EMAIL.test(email)) throw new AuthenticationRequired('Token has no email');
    const meta = (claims.user_metadata ?? {}) as Record<string, unknown>;
    const name = [meta.full_name, meta.name].find((v) => typeof v === 'string' && v.trim());
    return {
      id: subject.toLowerCase(),
      kind: 'user',
      displayName: typeof name === 'string' ? name.trim() : email,
      email,
      requestedTenantId: requestedOrganization(headers),
      tokenRoles: [],
      token,
    };
  }
}

export class OidcIdentityProvider implements IdentityProvider {
  private readonly issuer: string;
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    issuer: string,
    private readonly audience: string,
    private readonly tenantClaim: string,
  ) {
    this.issuer = issuer.replace(/\/$/, '');
    this.jwks = createRemoteJWKSet(new URL(`${this.issuer}/protocol/openid-connect/certs`));
  }

  async identify(headers: HeaderBag): Promise<Identity> {
    const token = bearer(headers);
    let claims: JWTPayload & Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(token, this.jwks, {
        issuer: this.issuer,
        audience: this.audience,
        algorithms: ['RS256', 'ES256'],
      }));
    } catch {
      throw new AuthenticationRequired('Invalid access token');
    }
    const tenantId = String(claims[this.tenantClaim] ?? '');
    const subject = String(claims.sub ?? '');
    if (!isUuid(subject)) throw new AuthenticationRequired('Token lacks a subject claim');
    const realmAccess = claims.realm_access as { roles?: string[] } | undefined;
    return {
      id: subject,
      kind: principalKind(claims.mom_principal_kind),
      displayName: String(claims.preferred_username ?? subject),
      email: typeof claims.email === 'string' ? claims.email.toLowerCase() : null,
      requestedTenantId: isUuid(tenantId) ? tenantId : '',
      tokenRoles: realmAccess?.roles ?? [],
      token,
    };
  }
}

function requireTenant(identity: Identity, options: AccessOptions): void {
  if (options.tenantRequired && !identity.requestedTenantId) {
    throw new AuthenticationRequired('Choose an organization (X-Organization-Id header)', {
      code: 'ORGANIZATION_REQUIRED',
    });
  }
}

/** Role names from the token/headers → code templates. Trusts the token's roles. */
export class TemplateAccessResolver implements AccessResolver {
  async resolve(identity: Identity, options: AccessOptions): Promise<Principal> {
    requireTenant(identity, options);
    return new Principal({
      id: identity.id,
      kind: identity.kind,
      tenantId: identity.requestedTenantId,
      displayName: identity.displayName,
      email: identity.email,
      roles: identity.tokenRoles,
      permissions: identity.requestedTenantId ? resolvePermissions(identity.tokenRoles) : [],
    });
  }
}

/** Body of organization-service `GET /api/v1/me/access`. */
export interface AccessGrant {
  organization_id: string;
  user_id: string;
  roles: string[];
  permissions: string[];
  site_permissions: Record<string, string[]>;
}

/**
 * Asks organization-service which permissions the caller has in the requested
 * organization, forwarding the caller's own token (so it can only learn its own
 * access). Answers are cached briefly; revocations apply within `ttlMs`.
 */
export class RemoteAccessResolver implements AccessResolver {
  private readonly cache = new Map<string, { at: number; grant: AccessGrant }>();

  constructor(
    private readonly baseUrl: string,
    private readonly options: { ttlMs?: number; fetchImpl?: typeof fetch } = {},
  ) {}

  async resolve(identity: Identity, options: AccessOptions): Promise<Principal> {
    requireTenant(identity, options);
    const base = { id: identity.id, kind: identity.kind, displayName: identity.displayName };
    if (!identity.requestedTenantId) {
      return new Principal({
        ...base,
        email: identity.email,
        tenantId: '',
        roles: [],
        permissions: [],
      });
    }
    const grant = await this.grant(identity);
    return new Principal({
      ...base,
      email: identity.email,
      tenantId: grant.organization_id,
      roles: grant.roles,
      permissions: grant.permissions,
      sitePermissions: grant.site_permissions,
    });
  }

  private async grant(identity: Identity): Promise<AccessGrant> {
    const key = createHash('sha256')
      .update(`${identity.id}|${identity.token}|${identity.requestedTenantId}`)
      .digest('hex');
    const ttl = this.options.ttlMs ?? 30_000;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.grant;

    const response = await (this.options.fetchImpl ?? fetch)(
      `${this.baseUrl.replace(/\/$/, '')}/api/v1/me/access`,
      {
        headers: {
          authorization: `Bearer ${identity.token}`,
          'x-organization-id': identity.requestedTenantId,
          ...(identity.token === 'dev'
            ? { 'x-dev-user': identity.displayName, 'x-dev-email': identity.email ?? '' }
            : {}),
        },
        signal: AbortSignal.timeout(2000),
      },
    );
    if (response.status === 401) throw new AuthenticationRequired('Invalid access token');
    if (response.status === 403) {
      const body = (await response.json().catch(() => ({}))) as { code?: string; title?: string };
      throw new PermissionDenied(body.title ?? 'Not a member of this organization', {
        code: body.code ?? 'NOT_A_MEMBER',
      });
    }
    if (!response.ok) throw new Error(`access lookup failed: HTTP ${response.status}`);
    const grant = (await response.json()) as AccessGrant;
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(key, { at: Date.now(), grant });
    return grant;
  }
}

// -- backwards-compatible providers (identity + template access) -----------------------------

/** Dev headers with role templates (the original behaviour; requires an organization). */
export class DevAuthProvider extends CompositeAuth {
  constructor() {
    super(new DevIdentityProvider(), new TemplateAccessResolver());
  }
}

export class OidcAuthProvider extends CompositeAuth {
  constructor(issuer: string, audience: string, tenantClaim: string) {
    super(new OidcIdentityProvider(issuer, audience, tenantClaim), new TemplateAccessResolver());
  }
}
