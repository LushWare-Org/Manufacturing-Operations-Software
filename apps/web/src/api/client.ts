/**
 * Typed HTTP client for the MOM services (same-origin /api/v1, routed by the
 * gateway / Vite proxy). Responses are validated with the shared contracts, and
 * errors are RFC 9457 problem documents surfaced as `ApiError`.
 */
import type { z } from 'zod';
import { Problem, type ProblemViolation } from '@mom/contracts';
import { authHeaders, ensureFreshToken, getSession } from './session';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly violations: ProblemViolation[];
  readonly details: Record<string, unknown>;

  constructor(problem: Problem) {
    super(problem.title);
    this.name = 'ApiError';
    this.status = problem.status;
    this.code = problem.code;
    this.violations = problem.violations ?? [];
    this.details = problem.details ?? {};
  }
}

export interface RequestOptions<T> {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  /** Response schema (validated). */
  schema: z.ZodType<T>;
  /** Commands get a fresh Idempotency-Key per user action. */
  command?: boolean;
  /** Expected resource version for If-Match. */
  version?: number;
  /** Idempotency key to reuse on retry of the same action. */
  idempotencyKey?: string;
  /**
   * 'organization' (default) sends the active organization and refuses to call
   * without one; 'user' is for the signed-in user's own resources (/me, creating
   * an organization).
   */
  scope?: 'organization' | 'user';
  fetchImpl?: typeof fetch;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

const localProblem = (status: number, code: string, title: string) =>
  new ApiError({ type: 'about:blank', title, status, code });

export async function api<T>(path: string, options: RequestOptions<T>): Promise<T> {
  const scope = options.scope ?? 'organization';
  await ensureFreshToken();
  let session = getSession();
  if (!session.user) throw localProblem(401, 'NO_SESSION', 'Sign in first');
  if (scope === 'organization' && !session.organizationId) {
    throw localProblem(400, 'NO_ORGANIZATION', 'Choose an organization first');
  }

  // The same key on the retry below: the server replays instead of running twice.
  const key = options.idempotencyKey ?? newIdempotencyKey();
  const send = () => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...authHeaders(session, scope === 'organization'),
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.command) headers['idempotency-key'] = key;
    if (options.version !== undefined) headers['if-match'] = `"${options.version}"`;
    return (options.fetchImpl ?? fetch)(path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  };

  let response = await send();
  if (response.status === 401 && session.mode === 'supabase') {
    await ensureFreshToken(true);
    session = getSession();
    if (session.user) response = await send();
  }
  const text = await response.text();
  const json: unknown = text ? safeJson(text) : undefined;
  if (!response.ok) {
    const problem = Problem.safeParse(json);
    throw new ApiError(
      problem.success
        ? problem.data
        : {
            type: 'about:blank',
            title: response.statusText || 'Request failed',
            status: response.status,
            code: response.status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR',
          },
    );
  }
  return options.schema.parse(json);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const MESSAGES: Record<string, string> = {
  VERSION_CONFLICT: 'Someone else changed this record. Reload and try again.',
  PERMISSION_DENIED: 'You do not have permission for this action.',
  ESCALATION_DENIED: 'You cannot grant or change access beyond your own.',
  SELF_MODIFICATION: 'You cannot change your own access.',
  LAST_OWNER: 'The organization must keep at least one owner.',
  NOT_A_MEMBER: 'You are not a member of this organization.',
  MEMBERSHIP_SUSPENDED: 'Your membership in this organization is suspended.',
  ORGANIZATION_SUSPENDED: 'This organization is suspended.',
  STORAGE_NOT_CONFIGURED: 'File storage is not configured on the server.',
};

/** Human-readable one-liner for notifications. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (MESSAGES[error.code]) return MESSAGES[error.code]!;
    if (error.violations.length === 1) return error.violations[0]!.message;
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong';
}
