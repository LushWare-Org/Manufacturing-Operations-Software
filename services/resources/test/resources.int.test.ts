/**
 * resources-service against a real PostgreSQL: production lines, work centers and
 * workstations; same-plant composite keys; plant scope enforced through HTTP and by
 * RLS; status/availability history; drift check.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { ORGANIZATION_EVENTS } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { Database, verifySchema, type ServiceApp } from '@mom/service-kit';
import {
  auth,
  cmdHeaders,
  httpClient,
  migrateFresh,
  ownerQuery,
  serviceTestDbUrls,
  stateEvent,
  testAuth,
  truncateAll,
  type HttpClient,
  type TestGrant,
} from '@mom/service-kit/testing';
import { createResourcesApp } from '../src/app';
import { siteRefHandler } from '../src/consumers';
import { RESOURCES_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, resourcesSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
let other: string;
let plantA: string;
let plantB: string;

const READ_ALL = ['resources.work_center.read', 'resources.workstation.read'];
/** Scripted users; planner_a is re-granted for the new plant A before each test. */
const GRANTS: Record<string, TestGrant> = {};

async function addSite(tenantId: string, code: string, status = 'active'): Promise<string> {
  const id = uuid7();
  await db.tenantTx(tenantId, (tx) =>
    siteRefHandler(
      stateEvent(ORGANIZATION_EVENTS.SITE_STATE, tenantId, id, {
        site_id: id,
        code,
        name: code,
        time_zone: 'UTC',
        status,
      }),
      tx,
    ),
  );
  return id;
}

async function workCenter(siteId: string, code: string, t = tenant): Promise<any> {
  const res = await client.post(
    '/api/v1/work-centers',
    { site_id: siteId, code, name: `WC ${code}` },
    cmdHeaders(t),
  );
  expect(res.status).toBe(201);
  return res.body;
}

beforeAll(async () => {
  await migrateFresh({
    ownerUrl: URLS.owner,
    service: SERVICE,
    rolePrefix: ROLE_PREFIX,
    schemas: SCHEMAS,
    migrations: MIGRATIONS,
  });
  db = new Database({ appUrl: URLS.app, systemUrl: URLS.system });
  const settings = resourcesSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createResourcesApp(settings, {
    db,
    logger: false,
    auth: testAuth(GRANTS),
  });
  client = httpClient(app);
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

beforeEach(async () => {
  await truncateAll(URLS.owner, ['platform', ...SCHEMAS]);
  tenant = uuid7();
  other = uuid7();
  plantA = await addSite(tenant, 'PA');
  plantB = await addSite(tenant, 'PB');
  // Plant A only: may read and manage workstations there, nothing in plant B.
  GRANTS.planner_a = { sites: { [plantA]: [...READ_ALL, 'resources.workstation.manage'] } };
});

describe('work centers and workstations', () => {
  it('creates a hierarchy, validates plants and records history', async () => {
    const wc = await workCenter(plantA, 'cnc');
    expect(wc).toMatchObject({
      code: 'CNC',
      status: 'active',
      capacity_units: 1,
      efficiency_pct: '100',
    });

    const line = await client.post(
      '/api/v1/production-lines',
      { site_id: plantA, code: 'L1', name: 'Line 1' },
      cmdHeaders(tenant),
    );
    expect(line.status).toBe(201);

    const ws = await client.post(
      '/api/v1/workstations',
      {
        site_id: plantA,
        work_center_id: wc.id,
        production_line_id: line.body.id,
        code: 'cnc-01',
        name: 'CNC 1',
        workstation_type: 'machining',
      },
      cmdHeaders(tenant),
    );
    expect(ws.status).toBe(201);
    expect(ws.body).toMatchObject({ code: 'CNC-01', availability: 'available', status: 'active' });

    // A workstation of plant B cannot sit on plant A's work center.
    const wrong = await client.post(
      '/api/v1/workstations',
      { site_id: plantB, work_center_id: wc.id, code: 'X', name: 'X' },
      cmdHeaders(tenant),
    );
    expect(wrong.status).toBe(422);
    expect(wrong.body.violations[0].code).toBe('WRONG_PLANT');

    // Duplicate code.
    const dup = await client.post(
      '/api/v1/work-centers',
      { site_id: plantA, code: 'CNC', name: 'again' },
      cmdHeaders(tenant),
    );
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('CODE_EXISTS');

    // Availability with a reason, then history.
    const maint = await client.post(
      `/api/v1/workstations/${ws.body.id}/availability`,
      { availability: 'maintenance', reason: 'Spindle service' },
      cmdHeaders(tenant, { 'if-match': `"${ws.body.version}"` }),
    );
    expect(maint.status).toBe(200);
    expect(maint.body).toMatchObject({
      availability: 'maintenance',
      availability_reason: 'Spindle service',
    });
    const history = await client.get(`/api/v1/workstations/${ws.body.id}/history`, auth(tenant));
    expect(history.body.map((h: any) => h.action)).toEqual(['create', 'set_availability']);
    expect(history.body[1]).toMatchObject({ from_state: 'available', to_state: 'maintenance' });

    // A work center with active workstations cannot be deactivated.
    const deactivate = await client.post(
      `/api/v1/work-centers/${wc.id}/deactivate`,
      { reason: 'x' },
      cmdHeaders(tenant, { 'if-match': `"${wc.version}"` }),
    );
    expect(deactivate.status).toBe(409);
    expect(deactivate.body.code).toBe('WORK_CENTER_IN_USE');

    // State snapshots are published for the reference projections of other services.
    const outbox = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT type FROM platform.outbox_event WHERE kind = 'state' ORDER BY seq`,
    );
    expect(outbox.map((o) => o.type)).toContain('mom.resources.workstation.state.v1');
    expect(outbox.map((o) => o.type)).toContain('mom.resources.work_center.state.v1');
  });

  it('refuses unknown or inactive plants', async () => {
    const inactive = await addSite(tenant, 'PX', 'inactive');
    const res = await client.post(
      '/api/v1/work-centers',
      { site_id: inactive, code: 'A', name: 'A' },
      cmdHeaders(tenant),
    );
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('SITE_INACTIVE');
    const unknown = await client.post(
      '/api/v1/work-centers',
      { site_id: uuid7(), code: 'B', name: 'B' },
      cmdHeaders(tenant),
    );
    expect(unknown.status).toBe(404);
  });

  it('retires a workstation for good', async () => {
    const wc = await workCenter(plantA, 'ASM');
    const ws = await client.post(
      '/api/v1/workstations',
      { site_id: plantA, work_center_id: wc.id, code: 'ASM-1', name: 'Bench 1' },
      cmdHeaders(tenant),
    );
    const retired = await client.post(
      `/api/v1/workstations/${ws.body.id}/retire`,
      { reason: 'Replaced' },
      cmdHeaders(tenant, { 'if-match': `"${ws.body.version}"` }),
    );
    expect(retired.body).toMatchObject({
      status: 'retired',
      availability: 'unavailable',
      allowed_actions: [],
    });
    const edit = await client.patch(
      `/api/v1/workstations/${ws.body.id}`,
      { name: 'x' },
      cmdHeaders(tenant, { 'if-match': `"${retired.body.version}"` }),
    );
    expect(edit.status).toBe(409);
  });

  it('edits lines, work centers and workstations (the edit screens)', async () => {
    const ifMatch = (v: number) => cmdHeaders(tenant, { 'if-match': `"${v}"` });
    const line = await client.post(
      '/api/v1/production-lines',
      { site_id: plantA, code: 'L1', name: 'Line 1' },
      cmdHeaders(tenant),
    );
    const renamed = await client.patch(
      `/api/v1/production-lines/${line.body.id}`,
      { name: 'Pump line', description: 'Final assembly' },
      ifMatch(line.body.version),
    );
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Pump line', description: 'Final assembly' });
    expect(renamed.body.version).toBe(line.body.version + 1);
    // A stale version is refused.
    const stale = await client.patch(
      `/api/v1/production-lines/${line.body.id}`,
      { name: 'x' },
      ifMatch(line.body.version),
    );
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    const off = await client.post(
      `/api/v1/production-lines/${line.body.id}/deactivate`,
      { reason: 'Rebuild' },
      ifMatch(renamed.body.version),
    );
    expect(off.body).toMatchObject({ status: 'inactive', allowed_actions: ['activate'] });
    const lines = await client.get(`/api/v1/production-lines?site_id=${plantA}`, auth(tenant));
    expect(lines.body.items).toHaveLength(1);

    const wc = await workCenter(plantA, 'MACH');
    const wc2 = await workCenter(plantA, 'WELD');
    const edited = await client.patch(
      `/api/v1/work-centers/${wc.id}`,
      {
        name: 'Machining',
        description: 'Lathes and mills',
        work_center_type: 'machining',
        capacity_units: 3,
        efficiency_pct: '85.5',
      },
      ifMatch(wc.version),
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({
      name: 'Machining',
      work_center_type: 'machining',
      capacity_units: 3,
      efficiency_pct: '85.5',
    });

    const line2 = await client.post(
      '/api/v1/production-lines',
      { site_id: plantA, code: 'L2', name: 'Line 2' },
      cmdHeaders(tenant),
    );
    const ws = await client.post(
      '/api/v1/workstations',
      {
        site_id: plantA,
        work_center_id: wc.id,
        production_line_id: line2.body.id,
        code: 'W1',
        name: 'Station 1',
      },
      cmdHeaders(tenant),
    );
    const moved = await client.patch(
      `/api/v1/workstations/${ws.body.id}`,
      {
        name: 'Welder 1',
        workstation_type: 'welding',
        capacity_units: 2,
        work_center_id: wc2.id,
        production_line_id: null,
      },
      ifMatch(ws.body.version),
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body).toMatchObject({
      name: 'Welder 1',
      workstation_type: 'welding',
      capacity_units: 2,
      work_center_id: wc2.id,
      production_line_id: null,
    });

    // A work center of another plant cannot be chosen.
    const wcB = await workCenter(plantB, 'BWC');
    const wrong = await client.patch(
      `/api/v1/workstations/${ws.body.id}`,
      { work_center_id: wcB.id },
      ifMatch(moved.body.version),
    );
    expect(wrong.status).toBe(422);
  });
});

describe('plant scope', () => {
  it('limits a plant-scoped user to its plant over HTTP', async () => {
    const wcA = await workCenter(plantA, 'A1');
    const wcB = await workCenter(plantB, 'B1');
    const headers = auth(tenant, { user: 'planner_a' });

    const list = await client.get('/api/v1/work-centers', headers);
    expect(list.status).toBe(200);
    expect(list.body.items.map((w: any) => w.code)).toEqual(['A1']);
    expect((await client.get(`/api/v1/work-centers/${wcB.id}`, headers)).status).toBe(404);

    const inA = await client.post(
      '/api/v1/workstations',
      { site_id: plantA, work_center_id: wcA.id, code: 'WA', name: 'WA' },
      cmdHeaders(tenant, {}, { user: 'planner_a' }),
    );
    expect(inA.status).toBe(201);
    const inB = await client.post(
      '/api/v1/workstations',
      { site_id: plantB, work_center_id: wcB.id, code: 'WB', name: 'WB' },
      cmdHeaders(tenant, {}, { user: 'planner_a' }),
    );
    expect(inB.status).toBe(403);
    // Work centers need work_center.manage, which planner_a lacks even in plant A.
    const wc = await client.post(
      '/api/v1/work-centers',
      { site_id: plantA, code: 'NOPE', name: 'x' },
      cmdHeaders(tenant, {}, { user: 'planner_a' }),
    );
    expect(wc.status).toBe(403);
  });

  it('enforces tenant and plant scope in the database (RLS)', async () => {
    await workCenter(plantA, 'A1');
    await workCenter(plantB, 'B1');
    const codes = (siteIds: string) =>
      db.tenantTx(tenant, async (tx) => {
        await tx.execute(sql`SELECT set_config('app.site_ids', ${siteIds}, true)`);
        const rows = await tx.execute<{ code: string }>(
          sql`SELECT code FROM resources.work_center ORDER BY code`,
        );
        return rows.rows.map((r) => r.code);
      });
    expect(await codes('*')).toEqual(['A1', 'B1']);
    expect(await codes(`{${plantA}}`)).toEqual(['A1']);
    expect(await codes('{}')).toEqual([]);
    expect(await codes('')).toEqual([]); // unset fails closed

    // Another organization sees nothing, even with every plant in scope.
    const foreign = await db.tenantTx(other, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM resources.work_center`),
    );
    expect(foreign.rows[0]).toEqual({ n: 0 });

    // Writing a row for a plant outside the scope is refused by the policy.
    await expect(
      db.tenantTx({ tenantId: tenant, siteIds: [plantA] }, (tx) =>
        tx.execute(sql`UPDATE resources.work_center SET name = 'hacked' WHERE code = 'B1'`),
      ),
    ).resolves.toMatchObject({ rowCount: 0 });
  });
});

describe('schema', () => {
  it('migrations match the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, RESOURCES_TABLES)).toEqual([]);
  });
});
