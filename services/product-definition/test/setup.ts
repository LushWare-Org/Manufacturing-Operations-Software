/** Shared integration-test wiring for product-definition-service. */
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { uuid7 } from '@mom/kernel';
import { Database, type ServiceApp } from '@mom/service-kit';
import {
  cmdHeaders,
  httpClient,
  migrateFresh,
  serviceTestDbUrls,
  testAuth,
  truncateAll,
  type HttpClient,
  type TestGrant,
} from '@mom/service-kit/testing';
import { createProductDefinitionApp } from '../src/app';
import { MIGRATIONS } from '../src/migrations';
import {
  DATABASE,
  ROLE_PREFIX,
  SCHEMAS,
  SERVICE,
  productDefinitionSettings,
} from '../src/settings';

export const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);

export const BRACKET = {
  code: 'BRK-100',
  name: 'Steel bracket, powder coated',
  item_type: 'finished',
  base_uom: 'EA',
};

/** Scripted users (by x-dev-user); anyone else gets the default template access. */
export const GRANTS: Record<string, TestGrant> = {};

export interface Ctx {
  db: Database;
  app: ServiceApp;
  client: HttpClient;
  tenantA: string;
  tenantB: string;
}

/** Migrate fresh once per file; truncate and pick new tenants before each test. */
export function useService(): Ctx {
  const ctx = {} as Ctx;
  beforeAll(async () => {
    await migrateFresh({
      ownerUrl: URLS.owner,
      service: SERVICE,
      rolePrefix: ROLE_PREFIX,
      schemas: SCHEMAS,
      migrations: MIGRATIONS,
    });
    ctx.db = new Database({ appUrl: URLS.app, systemUrl: URLS.system });
    const settings = productDefinitionSettings({
      databaseUrl: URLS.app,
      databaseSystemUrl: URLS.system,
      databaseOwnerUrl: URLS.owner,
    });
    ctx.app = await createProductDefinitionApp(settings, {
      db: ctx.db,
      logger: false,
      auth: testAuth(GRANTS),
    });
    ctx.client = httpClient(ctx.app);
  });
  afterAll(async () => {
    await ctx.app?.close();
    await ctx.db?.close();
  });
  beforeEach(async () => {
    await truncateAll(URLS.owner, ['platform', ...SCHEMAS]);
    // Tenants are owned by organization-service; here any UUID works (RLS keys on it).
    ctx.tenantA = uuid7();
    ctx.tenantB = uuid7();
  });
  return ctx;
}

export async function createItem(ctx: Ctx, tenant: string, body: object = BRACKET) {
  const res = await ctx.client.post('/api/v1/items', body, cmdHeaders(tenant));
  if (res.status !== 201)
    throw new Error(`create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; version: number; code: string };
}
