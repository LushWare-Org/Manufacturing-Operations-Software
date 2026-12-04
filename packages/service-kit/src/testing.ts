/**
 * Test helpers: per-service test databases on the docker-compose Postgres,
 * migrate-fresh, truncation, dev-auth headers and in-process HTTP calls.
 *
 * Tests drop and recreate schemas. Never point them at a shared or hosted
 * database (e.g. Supabase).
 */
import { randomUUID } from 'node:crypto';
import type { ServiceApp } from './http/app';
import pg from 'pg';
import { dropServiceSchemas, migrate, type Migration } from './db/migrations';

export const TEST_DB_HOST = process.env.MOM_TEST_DB_HOST ?? 'localhost:5433';
export const TEST_KAFKA = process.env.MOM_TEST_KAFKA ?? 'localhost:19092';

export interface TestDbUrls {
  app: string;
  system: string;
  owner: string;
}

export function serviceTestDbUrls(database: string, rolePrefix: string): TestDbUrls {
  const db = `${database}_test`;
  return {
    app: `postgres://${rolePrefix}_app:${rolePrefix}_app@${TEST_DB_HOST}/${db}`,
    system: `postgres://${rolePrefix}_system:${rolePrefix}_system@${TEST_DB_HOST}/${db}`,
    owner: `postgres://postgres:postgres@${TEST_DB_HOST}/${db}`,
  };
}

export async function postgresAvailable(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Drop the service's schemas and migrate from scratch. */
export async function migrateFresh(options: {
  ownerUrl: string;
  service: string;
  rolePrefix: string;
  schemas: string[];
  platformSchema?: string;
  migrations: Migration[];
}): Promise<void> {
  const platform = options.platformSchema ?? 'platform';
  await dropServiceSchemas({
    ownerUrl: options.ownerUrl,
    service: options.service,
    schemas: [platform, ...options.schemas],
  });
  await migrate({ ...options, platformSchema: platform });
}

export async function truncateAll(ownerUrl: string, schemas: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string }>(
      `SELECT schemaname || '.' || tablename AS name FROM pg_tables WHERE schemaname = ANY($1)`,
      [schemas],
    );
    if (rows.length) await client.query(`TRUNCATE ${rows.map((r) => r.name).join(', ')}`);
  } finally {
    await client.end();
  }
}

export async function ownerQuery<T extends pg.QueryResultRow = Record<string, unknown>>(
  ownerUrl: string,
  statement: string,
  values?: unknown[],
): Promise<T[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    return (await client.query<T>(statement, values)).rows;
  } finally {
    await client.end();
  }
}

export function auth(
  tenantId: string | null,
  options: { user?: string; roles?: string; kind?: string; email?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: 'Bearer dev',
    'x-dev-user': options.user ?? 'alice',
    'x-dev-roles': options.roles ?? 'tenant_admin',
  };
  if (tenantId) headers['x-organization-id'] = tenantId;
  if (options.email) headers['x-dev-email'] = options.email;
  if (options.kind) headers['x-dev-kind'] = options.kind;
  return headers;
}

/** Auth headers plus a fresh Idempotency-Key. */
export function cmdHeaders(
  tenantId: string | null,
  extra: Record<string, string> = {},
  options: { user?: string; roles?: string; email?: string } = {},
): Record<string, string> {
  return { ...auth(tenantId, options), 'idempotency-key': randomUUID(), ...extra };
}

export interface TestResponse<T = any> {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: T;
}

/** Minimal in-process HTTP client over Fastify's `inject` (no network). */
export function httpClient(app: ServiceApp) {
  const fastify = app.getHttpAdapter().getInstance();
  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    options: { headers?: Record<string, string>; body?: unknown } = {},
  ): Promise<TestResponse> => {
    const response = await fastify.inject({
      method,
      url,
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      payload: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = response.body;
    return {
      status: response.statusCode,
      headers: response.headers,
      body: text ? JSON.parse(text) : undefined,
    };
  };
  return {
    get: (url: string, headers?: Record<string, string>) => call('GET', url, { headers }),
    post: (url: string, body: unknown, headers?: Record<string, string>) =>
      call('POST', url, { body, headers }),
    patch: (url: string, body: unknown, headers?: Record<string, string>) =>
      call('PATCH', url, { body, headers }),
    put: (url: string, body: unknown, headers?: Record<string, string>) =>
      call('PUT', url, { body, headers }),
    delete: (url: string, headers?: Record<string, string>) => call('DELETE', url, { headers }),
  };
}
export type HttpClient = ReturnType<typeof httpClient>;

/** Poll `check` until it returns a truthy value or the timeout expires. */
export async function eventually<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
