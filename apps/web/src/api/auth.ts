/**
 * Supabase Auth (GoTrue) over REST, with the PUBLIC anon key only. The
 * service-role key never reaches the browser: everything privileged happens in
 * organization-service. Without VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY the
 * app offers dev sign-in instead (local development against dev-auth services).
 */
const URL_ = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';
const ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? '';

export const supabaseConfigured = Boolean(URL_ && ANON_KEY);

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  user: { id: string; email: string; name: string };
}

export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

interface GoTrueSession {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: GoTrueUser;
}
interface GoTrueUser {
  id: string;
  email?: string;
  user_metadata?: { full_name?: string };
}

async function call<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<T> {
  if (!supabaseConfigured) throw new AuthError('Supabase Auth is not configured', 0);
  const response = await fetch(`${URL_}/auth/v1${path}`, {
    method: init.method ?? 'POST',
    headers: {
      apikey: ANON_KEY,
      'content-type': 'application/json',
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    const message =
      (json.error_description as string) ?? (json.msg as string) ?? (json.message as string);
    throw new AuthError(message || 'Authentication failed', response.status);
  }
  return json as T;
}

const toTokens = (s: GoTrueSession): AuthTokens => ({
  accessToken: s.access_token,
  refreshToken: s.refresh_token,
  expiresAt: Date.now() + s.expires_in * 1000,
  user: toUser(s.user),
});

const toUser = (u: GoTrueUser) => ({
  id: u.id,
  email: u.email ?? '',
  name: u.user_metadata?.full_name ?? '',
});

export const supabaseAuth = {
  async signIn(email: string, password: string): Promise<AuthTokens> {
    return toTokens(
      await call<GoTrueSession>('/token?grant_type=password', { body: { email, password } }),
    );
  },

  /** Returns tokens when email confirmation is off; null when a confirmation email was sent. */
  async signUp(email: string, password: string, fullName: string): Promise<AuthTokens | null> {
    const redirect = encodeURIComponent(`${window.location.origin}/organizations`);
    const result = await call<Partial<GoTrueSession> & GoTrueUser>(
      `/signup?redirect_to=${redirect}`,
      {
        body: { email, password, data: { full_name: fullName } },
      },
    );
    return result.access_token ? toTokens(result as GoTrueSession) : null;
  },

  async refresh(refreshToken: string): Promise<AuthTokens> {
    return toTokens(
      await call<GoTrueSession>('/token?grant_type=refresh_token', {
        body: { refresh_token: refreshToken },
      }),
    );
  },

  async sendPasswordReset(email: string): Promise<void> {
    const redirect = encodeURIComponent(`${window.location.origin}/reset-password`);
    await call(`/recover?redirect_to=${redirect}`, { body: { email } });
  },

  async updatePassword(accessToken: string, password: string): Promise<void> {
    await call('/user', { method: 'PUT', token: accessToken, body: { password } });
  },

  async signOut(accessToken: string): Promise<void> {
    await call('/logout', { token: accessToken }).catch(() => undefined);
  },

  /**
   * Email links (invite, recovery, confirmation) land with the session in the
   * URL fragment. Read it once, then remove it from the address bar.
   */
  async consumeUrlSession(): Promise<{ tokens: AuthTokens; type: string } | null> {
    if (!supabaseConfigured || !window.location.hash.includes('access_token=')) return null;
    const params = new URLSearchParams(window.location.hash.slice(1));
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    const accessToken = params.get('access_token');
    const refreshToken = params.get('refresh_token');
    if (!accessToken || !refreshToken) return null;
    const user = await call<GoTrueUser>('/user', { method: 'GET', token: accessToken });
    return {
      type: params.get('type') ?? 'signin',
      tokens: {
        accessToken,
        refreshToken,
        expiresAt: Date.now() + Number(params.get('expires_in') ?? 3600) * 1000,
        user: toUser(user),
      },
    };
  },
};
