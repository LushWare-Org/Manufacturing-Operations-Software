/**
 * Who the app acts as, and in which organization and plant.
 *
 * - Supabase mode: the user signs in with Supabase Auth; requests carry the
 *   access token. Tokens are refreshed before they expire.
 * - Dev mode (no Supabase configured): requests carry `Bearer dev` and the dev
 *   user/email headers accepted by services running with MOM_AUTH_MODE=dev.
 *
 * The organization id is only a *request*: every service checks the caller's
 * membership and permissions. Nothing here grants access.
 */
import { useSyncExternalStore } from 'react';
import { supabaseAuth, supabaseConfigured, type AuthTokens } from './auth';

export interface SessionUser {
  id: string | null;
  email: string;
  name: string;
}

export interface Session {
  mode: 'supabase' | 'dev';
  user: SessionUser | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  /** Active organization ('' = none chosen yet). */
  organizationId: string;
  /** Plant filter for plant-specific screens ('' = all plants I can see). */
  siteId: string;
  /** Set after an invite/recovery link: the user must choose a password. */
  mustSetPassword?: boolean;
}

const KEY = 'mom.session';
const EMPTY: Session = {
  mode: supabaseConfigured ? 'supabase' : 'dev',
  user: null,
  accessToken: null,
  refreshToken: null,
  expiresAt: null,
  organizationId: '',
  siteId: '',
};
const listeners = new Set<() => void>();

function read(): Session {
  try {
    const raw = localStorage.getItem(KEY);
    const stored = raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<Session>) } : EMPTY;
    // A session from the other mode is useless (e.g. Supabase was configured since).
    return stored.mode === EMPTY.mode ? stored : EMPTY;
  } catch {
    return EMPTY;
  }
}

let current = read();

export function getSession(): Session {
  return current;
}

export function setSession(next: Partial<Session>): void {
  current = { ...current, ...next };
  current.organizationId = current.organizationId.trim().toLowerCase();
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Private mode / blocked storage: keep the session in memory only.
  }
  listeners.forEach((l) => l());
}

export function useSession(): Session {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSession,
    getSession,
  );
}

export const isSignedIn = (s: Session = current) => s.user !== null;

export function signInDev(name: string, email: string): void {
  setSession({
    mode: 'dev',
    user: { id: null, name: name.trim(), email: email.trim().toLowerCase() },
    organizationId: '',
    siteId: '',
  });
}

export function signInWithTokens(tokens: AuthTokens, extra: Partial<Session> = {}): void {
  const switchingUser = current.user?.id !== tokens.user.id;
  setSession({
    mode: 'supabase',
    user: tokens.user,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    ...(switchingUser ? { organizationId: '', siteId: '' } : {}),
    ...extra,
  });
}

export async function signOut(): Promise<void> {
  if (current.mode === 'supabase' && current.accessToken) {
    await supabaseAuth.signOut(current.accessToken);
  }
  setSession({ ...EMPTY });
}

let refreshing: Promise<void> | null = null;

/** Refresh the Supabase access token when it is about to expire. */
export async function ensureFreshToken(force = false): Promise<void> {
  const s = current;
  if (s.mode !== 'supabase' || !s.refreshToken) return;
  if (!force && s.expiresAt && s.expiresAt - Date.now() > 60_000) return;
  refreshing ??= supabaseAuth
    .refresh(s.refreshToken)
    .then((tokens) => signInWithTokens(tokens))
    .catch(() => setSession({ ...EMPTY }))
    .finally(() => {
      refreshing = null;
    });
  await refreshing;
}

export function authHeaders(
  session: Session = current,
  withOrganization = true,
): Record<string, string> {
  const headers: Record<string, string> =
    session.mode === 'supabase'
      ? { authorization: `Bearer ${session.accessToken ?? ''}` }
      : {
          authorization: 'Bearer dev',
          // The email is the stable dev identity (the user id is derived from it).
          'x-dev-user': session.user?.email || 'dev-user',
          'x-dev-email': session.user?.email ?? '',
        };
  if (withOrganization && session.organizationId)
    headers['x-organization-id'] = session.organizationId;
  return headers;
}
