/**
 * Who the app acts as. In development the services accept dev auth
 * (`Bearer dev` + tenant/user/roles headers); the session lives in localStorage.
 * OIDC (Keycloak) replaces this before production: the token then carries the
 * tenant and roles, and only `authHeaders` changes.
 */
import { useSyncExternalStore } from 'react';

export interface DevSession {
  tenantId: string;
  user: string;
  roles: string;
}

const KEY = 'mom.dev-session';
const EMPTY: DevSession = { tenantId: '', user: 'dev-admin', roles: 'tenant_admin' };
const listeners = new Set<() => void>();

function read(): DevSession {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<DevSession>) } : EMPTY;
  } catch {
    return EMPTY;
  }
}

let current = read();

export function getSession(): DevSession {
  return current;
}

export function setSession(next: DevSession): void {
  current = { ...next, tenantId: next.tenantId.trim().toLowerCase() };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Private mode / blocked storage: keep the session in memory only.
  }
  listeners.forEach((l) => l());
}

export function useSession(): DevSession {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSession,
    getSession,
  );
}

export function authHeaders(session: DevSession = current): Record<string, string> {
  return {
    authorization: 'Bearer dev',
    'x-tenant-id': session.tenantId,
    'x-dev-user': session.user || 'dev-admin',
    'x-dev-roles': session.roles || 'tenant_admin',
  };
}

export function hasPermission(session: DevSession, permission: string): boolean {
  // Mirrors the server role templates closely enough to hide actions the user cannot run.
  // The server stays authoritative (it re-checks every command).
  const roles = session.roles.split(',').map((r) => r.trim());
  if (roles.includes('tenant_admin')) return true;
  const write = !permission.endsWith('.read');
  if (!write) return true;
  if (roles.includes('process_engineer')) return permission.startsWith('product_definition.');
  return false;
}
