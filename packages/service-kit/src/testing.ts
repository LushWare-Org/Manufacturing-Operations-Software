/**
 * Test helpers: per-service test databases on the docker-compose Postgres,
 * migrate-fresh, truncation, dev-auth headers and in-process HTTP calls.
 *
 * Tests drop and recreate schemas. Never point them at a shared or hosted
 * database (e.g. Supabase).
 */
import { randomUUID } from 'node:crypto';
import type { CloudEvent } from '@mom/contracts';
import type { ServiceApp } from './http/app';
import pg from 'pg';
import { dropServiceSchemas, migrate, type Migration } from './db/migrations';
import {
  CompositeAuth,
  DevIdentityProvider,
  TemplateAccessResolver,
  type AccessOptions,
  type AccessResolver,
  type AuthProvider,
  type Identity,
} from './identity/auth';
import { Principal } from './identity/principal';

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

/** Grants for a scripted test user: organization-wide and per-plant permission patterns. */
export interface TestGrant {
  permissions?: string[];
  sites?: Record<string, string[]>;
}

class ScriptedAccessResolver implements AccessResolver {
  private readonly fallback = new TemplateAccessResolver();

  constructor(private readonly grants: Record<string, TestGrant>) {}

  async resolve(identity: Identity, options: AccessOptions): Promise<Principal> {
    const grant = this.grants[identity.displayName];
    if (!grant) return this.fallback.resolve(identity, options);
    return new Principal({
      id: identity.id,
      kind: identity.kind,
      tenantId: identity.requestedTenantId,
      displayName: identity.displayName,
      email: identity.email,
      roles: [],
      permissions: grant.permissions ?? [],
      sitePermissions: grant.sites ?? {},
    });
  }
}

/**
 * Dev-header identities whose permissions come from `grants` (keyed by x-dev-user);
 * other users fall back to role templates (x-dev-roles). For plant-scope tests.
 */
export function testAuth(grants: Record<string, TestGrant>): AuthProvider {
  return new CompositeAuth(new DevIdentityProvider(), new ScriptedAccessResolver(grants));
}

/** A CloudEvent as a consumer receives it (for feeding projections in tests). */
export function stateEvent(
  type: string,
  tenantId: string,
  aggregateId: string,
  data: Record<string, unknown>,
  version = 1,
): CloudEvent {
  const id = randomUUID();
  return {
    specversion: '1.0',
    id,
    source: 'test',
    type,
    subject: aggregateId,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    siteid: null,
    correlationid: id,
    causationid: id,
    actor: { type: 'system', id: 'test' },
    aggregatetype: type.split('.')[2] ?? 'test',
    aggregateid: aggregateId,
    aggregateversion: version,
    sequence: version,
    data,
  };
}
