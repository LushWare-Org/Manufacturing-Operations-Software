/**
 * Typed HTTP client for the MOM services (same-origin /api/v1, routed by the
 * gateway / Vite proxy). Responses are validated with the shared contracts, and
 * errors are RFC 9457 problem documents surfaced as `ApiError`.
 */
import type { z } from 'zod';
import { Problem, type ProblemViolation } from '@mom/contracts';
import { authHeaders, getSession } from './session';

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
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  /** Response schema (validated). */
  schema: z.ZodType<T>;
  /** Commands get a fresh Idempotency-Key per user action. */
  command?: boolean;
  /** Expected resource version for If-Match. */
  version?: number;
  /** Idempotency key to reuse on retry of the same action. */
  idempotencyKey?: string;
  fetchImpl?: typeof fetch;
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export async function api<T>(path: string, options: RequestOptions<T>): Promise<T> {
  const session = getSession();
  if (!session.tenantId) {
    throw new ApiError({
      type: 'about:blank',
      title: 'Connect to a tenant first (Settings)',
      status: 401,
      code: 'NO_SESSION',
    });
  }
  const headers: Record<string, string> = { accept: 'application/json', ...authHeaders(session) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.command) headers['idempotency-key'] = options.idempotencyKey ?? newIdempotencyKey();
  if (options.version !== undefined) headers['if-match'] = `"${options.version}"`;

  const response = await (options.fetchImpl ?? fetch)(path, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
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

/** Human-readable one-liner for notifications. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'VERSION_CONFLICT')
      return 'Someone else changed this record. Reload and try again.';
    if (error.code === 'PERMISSION_DENIED') return 'You do not have permission for this action.';
    if (error.violations.length === 1) return error.violations[0]!.message;
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong';
}
