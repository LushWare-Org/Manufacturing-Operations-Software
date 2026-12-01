/**
 * Authentication providers.
 *
 * - `DevAuthProvider`: local development and tests only; refused when
 *   MOM_ENVIRONMENT=production (see settings).
 *   `Authorization: Bearer dev` + `X-Tenant-Id` [+ `X-Dev-User`, `X-Dev-Roles`, `X-Dev-Kind`].
 * - `OidcAuthProvider`: validates Keycloak (or any OIDC) access tokens via JWKS.
 *   The tenant comes from a token claim, never from a client header.
 */
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { AuthenticationRequired, isUuid } from '@mom/kernel';
import { PRINCIPAL_KINDS, Principal, type PrincipalKind } from './principal';
import { resolvePermissions } from './roles';

export type HeaderBag = Record<string, string | string[] | undefined>;

export interface AuthProvider {
  authenticate(headers: HeaderBag): Promise<Principal>;
}

function header(headers: HeaderBag, name: string): string | undefined {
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

export class DevAuthProvider implements AuthProvider {
  async authenticate(headers: HeaderBag): Promise<Principal> {
    if (bearer(headers) !== 'dev') {
      throw new AuthenticationRequired("Dev auth expects 'Authorization: Bearer dev'");
    }
    const tenantId = header(headers, 'x-tenant-id') ?? '';
    if (!isUuid(tenantId)) {
      throw new AuthenticationRequired('Dev auth requires a valid X-Tenant-Id header');
    }
    const user = header(headers, 'x-dev-user') ?? 'dev-admin';
    const roles = (header(headers, 'x-dev-roles') ?? 'tenant_admin')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    return new Principal({
      id: isUuid(user) ? user : nameUuid(user),
      kind: principalKind(header(headers, 'x-dev-kind')),
      tenantId: tenantId.toLowerCase(),
      displayName: user,
      roles,
      permissions: resolvePermissions(roles),
    });
  }
}

export class OidcAuthProvider implements AuthProvider {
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

  async authenticate(headers: HeaderBag): Promise<Principal> {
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
    if (!isUuid(tenantId) || !isUuid(subject)) {
      throw new AuthenticationRequired('Token lacks tenant or subject claims');
    }
    const realmAccess = claims.realm_access as { roles?: string[] } | undefined;
    const roles = realmAccess?.roles ?? [];
    return new Principal({
      id: subject,
      kind: principalKind(claims.mom_principal_kind),
      tenantId,
      displayName: String(claims.preferred_username ?? subject),
      roles,
      permissions: resolvePermissions(roles),
    });
  }
}
