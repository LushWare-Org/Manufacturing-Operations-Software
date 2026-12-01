import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { Database, platformTables, verifySchema, type ServiceApp } from '@mom/service-kit';
import {
  auth,
  cmdHeaders,
  httpClient,
  migrateFresh,
  ownerQuery,
  serviceTestDbUrls,
  truncateAll,
  type HttpClient,
} from '@mom/service-kit/testing';
import { createOrganizationApp } from '../src/app';
import { ORGANIZATION_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { provisionTenant } from '../src/provisioning';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, organizationSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
const PLANT = { code: 'plant-01', name: 'Plant 1', time_zone: 'Asia/Colombo' };

let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenantA: string;
let tenantB: string;

beforeAll(async () => {
  await migrateFresh({
    ownerUrl: URLS.owner,
    service: SERVICE,
    rolePrefix: ROLE_PREFIX,
    schemas: SCHEMAS,
    migrations: MIGRATIONS,
  });
  db = new Database({ appUrl: URLS.app, systemUrl: URLS.system });
  const settings = organizationSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createOrganizationApp(settings, { db, logger: false });
  client = httpClient(app);
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

beforeEach(async () => {
  await truncateAll(URLS.owner, ['platform', ...SCHEMAS]);
  tenantA = (await provisionTenant(URLS.owner, { code: 'TENANT-A', name: 'Tenant A' })).tenant.id;
  tenantB = (await provisionTenant(URLS.owner, { code: 'TENANT-B', name: 'Tenant B' })).tenant.id;
});

describe('sites API', () => {
  it('creates, lists and deactivates a site with ETag/If-Match', async () => {
    const created = await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantA));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ code: 'PLANT-01', status: 'active', version: 1 });
    expect(created.headers.location).toBe(`/api/v1/sites/${created.body.id}`);
    expect(created.headers.etag).toBe('"1"');

    const list = await client.get('/api/v1/sites', auth(tenantA));
    expect(list.body.map((s: { code: string }) => s.code)).toEqual(['PLANT-01']);

    const url = `/api/v1/sites/${created.body.id}/deactivate`;
    expect((await client.post(url, { reason: 'audit' }, cmdHeaders(tenantA))).status).toBe(428);
    const stale = await client.post(url, {}, cmdHeaders(tenantA, { 'if-match': '"7"' }));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('VERSION_CONFLICT');

    const done = await client.post(
      url,
      { reason: 'audit' },
      cmdHeaders(tenantA, { 'if-match': '"1"' }),
    );
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      status: 'inactive',
      version: 2,
      allowed_actions: ['activate'],
    });
    expect((await client.get(`/api/v1/sites/${created.body.id}`, auth(tenantA))).headers.etag).toBe(
      '"2"',
    );

    const again = await client.post(url, undefined, cmdHeaders(tenantA, { 'if-match': '"2"' }));
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('INVALID_STATE_TRANSITION');
    expect(
      (await client.post(`/api/v1/sites/${created.body.id}/explode`, {}, cmdHeaders(tenantA)))
        .status,
    ).toBe(404);
  });

  it('publishes events and state snapshots to the outbox with the transition log', async () => {
    const created = await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantA));
    await client.post(
      `/api/v1/sites/${created.body.id}/deactivate`,
      {},
      cmdHeaders(tenantA, { 'if-match': '"1"' }),
    );
    const rows = await ownerQuery<{ kind: string; topic: string; aggregate_version: number }>(
      URLS.owner,
      'SELECT kind, topic, aggregate_version FROM platform.outbox_event WHERE aggregate_id = $1 ORDER BY seq',
      [created.body.id],
    );
    expect(rows.map((r) => [r.kind, r.topic, r.aggregate_version])).toEqual([
      ['event', 'mom.organization.site.events.v1', 1],
      ['state', 'mom.organization.site.state.v1', 1],
      ['event', 'mom.organization.site.events.v1', 2],
      ['state', 'mom.organization.site.state.v1', 2],
    ]);
    const transitions = await ownerQuery<{ action: string }>(
      URLS.owner,
      'SELECT action FROM platform.state_transition_log WHERE entity_id = $1 ORDER BY occurred_at, action',
      [created.body.id],
    );
    expect(transitions.map((t) => t.action).sort()).toEqual(['create', 'deactivate']);

    const feed = await client.get(
      '/api/v1/organization/events?type_prefix=mom.organization.site',
      auth(tenantA),
    );
    expect(feed.body.items.map((e: { type: string }) => e.type)).toEqual([
      'mom.organization.site.created.v1',
      'mom.organization.site.status_changed.v1',
    ]);
  });

  it('rejects an invalid time zone with problem details', async () => {
    const res = await client.post(
      '/api/v1/sites',
      { ...PLANT, time_zone: 'Mars/Base' },
      cmdHeaders(tenantA),
    );
    expect(res.status).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.body.violations).toEqual([
      {
        field: 'time_zone',
        message: "Unknown IANA time zone 'Mars/Base'",
        code: 'INVALID_TIME_ZONE',
      },
    ]);
  });

  it('rejects duplicate codes and unknown fields', async () => {
    expect((await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantA))).status).toBe(201);
    const dup = await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantA));
    expect([dup.status, dup.body.code]).toEqual([409, 'SITE_CODE_EXISTS']);
    const extra = await client.post(
      '/api/v1/sites',
      { ...PLANT, colour: 'red' },
      cmdHeaders(tenantA),
    );
    expect([extra.status, extra.body.code]).toEqual([422, 'VALIDATION_FAILED']);
  });

  it('keeps tenants isolated', async () => {
    await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantA));
    expect((await client.get('/api/v1/sites', auth(tenantB))).body).toEqual([]);
    // Same code is fine in another tenant.
    expect((await client.post('/api/v1/sites', PLANT, cmdHeaders(tenantB))).status).toBe(201);
  });

  it('requires authentication and permissions', async () => {
    const anonymous = await client.get('/api/v1/sites');
    expect([anonymous.status, anonymous.headers['www-authenticate']]).toEqual([401, 'Bearer']);
    const viewer = await client.post(
      '/api/v1/sites',
      PLANT,
      cmdHeaders(tenantA, {}, { roles: 'viewer' }),
    );
    expect([viewer.status, viewer.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    expect((await client.get('/health/ready')).status).toBe(200);
  });
});

describe('tenants', () => {
  it('provisioning is idempotent and published', async () => {
    const first = await provisionTenant(URLS.owner, { code: 'acme', name: 'Acme Fabrication' });
    const again = await provisionTenant(URLS.owner, { code: 'ACME', name: 'Acme Fabrication' });
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.tenant.id).toBe(first.tenant.id);
    const rows = await ownerQuery<{ kind: string; topic: string }>(
      URLS.owner,
      'SELECT kind, topic FROM platform.outbox_event WHERE tenant_id = $1 ORDER BY seq',
      [first.tenant.id],
    );
    expect(rows.map((r) => [r.kind, r.topic])).toEqual([
      ['event', 'mom.organization.tenant.events.v1'],
      ['state', 'mom.organization.tenant.state.v1'],
    ]);
  });

  it('the API role cannot create tenants', async () => {
    await expect(
      db.tenantTx(tenantA, (tx) =>
        tx.execute(
          sql`INSERT INTO organization.tenant (id, tenant_id, code, name, status, version, created_at)
              VALUES (${tenantA}, ${tenantA}, 'X', 'X', 'active', 1, now())`,
        ),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
});

describe('schema', () => {
  it('migrations match the Drizzle model', async () => {
    const p = platformTables();
    const tables = [
      ...ORGANIZATION_TABLES,
      p.outboxEvent,
      p.inboxEvent,
      p.auditRecord,
      p.stateTransitionLog,
      p.idempotencyRecord,
    ];
    expect(await verifySchema(URLS.owner, tables)).toEqual([]);
  });
});
