/**
 * Platform core against a real PostgreSQL: memberships drive access, RLS
 * enforces tenant isolation and plant scope in the database itself, and the
 * escalation rules hold over HTTP.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import {
  Database,
  nameUuid,
  platformTables,
  verifySchema,
  type ServiceApp,
} from '@mom/service-kit';
import {
  auth,
  cmdHeaders,
  httpClient,
  migrateFresh,
  ownerQuery,
  serviceTestDbUrls,
  stateEvent,
  type HttpClient,
} from '@mom/service-kit/testing';
import { randomUUID } from 'node:crypto';
import { workflowNotificationHandler } from '../src/consumers';
import { createOrganizationApp } from '../src/app';
import { InMemoryStorage } from '../src/infrastructure/storage';
import { ORGANIZATION_TABLES } from '../src/infrastructure/tables';
import { SYSTEM_ROLES } from '../src/domain/rbac';
import { MIGRATIONS } from '../src/migrations';
import { provisionTenant, setOrganizationStatus } from '../src/provisioning';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, organizationSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
const PLANT = { code: 'plant-01', name: 'Plant 1', time_zone: 'Asia/Colombo' };

let app: ServiceApp;
let db: Database;
let client: HttpClient;
const storage = new InMemoryStorage();
let orgA: string;
let orgB: string;

/** Dev identities: the name becomes a stable UUID, the email is <name>@dev.local. */
const user = (name: string) => ({ user: name, email: `${name}@dev.local` });
const as = (name: string, org: string | null) => auth(org, user(name));
const cmd = (name: string, org: string | null, extra: Record<string, string> = {}) =>
  cmdHeaders(org, extra, user(name));

async function createOrg(owner: string, code: string): Promise<string> {
  const res = await client.post('/api/v1/organizations', { code, name: code }, cmd(owner, null));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function roleId(org: string, code: string): Promise<string> {
  const roles = await client.get('/api/v1/roles', as('alice', org));
  return roles.body.find((r: { code: string }) => r.code === code).id;
}

/** Invite `name` into org A with a role (optionally for one plant) and accept. */
async function join(name: string, role: string, siteId: string | null = null): Promise<string> {
  const invited = await client.post(
    '/api/v1/invitations',
    { email: `${name}@dev.local`, role_id: await roleId(orgA, role), site_id: siteId },
    cmd('alice', orgA),
  );
  expect(invited.status).toBe(201);
  const accepted = await client.post(
    `/api/v1/me/invitations/${invited.body.id}/accept`,
    undefined,
    cmd(name, null),
  );
  expect(accepted.status).toBe(200);
  return accepted.body.member_id as string;
}

async function memberOf(name: string, org = orgA) {
  const list = await client.get('/api/v1/members', as('alice', org));
  return list.body.find((m: { email: string }) => m.email === `${name}@dev.local`);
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
  const settings = organizationSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createOrganizationApp(settings, { db, logger: false, storage });
  client = httpClient(app);
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

beforeEach(async () => {
  // Everything except the permission catalog, which the migration seeds.
  const tables = await ownerQuery<{ name: string }>(
    URLS.owner,
    `SELECT schemaname || '.' || tablename AS name FROM pg_tables
      WHERE schemaname = ANY($1) AND (schemaname, tablename) <> ('organization', 'permission')`,
    [['platform', ...SCHEMAS]],
  );
  await ownerQuery(URLS.owner, `TRUNCATE ${tables.map((t) => t.name).join(', ')}`);
  orgA = await createOrg('alice', 'ORG-A');
  orgB = await createOrg('bob', 'ORG-B');
});

describe('organizations and access', () => {
  it('makes the creator the owner and resolves access from the membership', async () => {
    const mine = await client.get('/api/v1/me/organizations', as('alice', null));
    expect(mine.body).toMatchObject([{ id: orgA, code: 'ORG-A', membership_status: 'active' }]);
    const access = await client.get('/api/v1/me/access', as('alice', orgA));
    expect(access.body).toMatchObject({
      organization_id: orgA,
      roles: ['owner'],
      permissions: ['*'],
    });
    const org = await client.get(`/api/v1/organizations/${orgA}`, as('alice', orgA));
    expect(org.body).toMatchObject({ code: 'ORG-A', status: 'active', time_zone: 'UTC' });
    const me = await client.get('/api/v1/me', as('alice', null));
    expect(me.body).toMatchObject({ id: nameUuid('alice'), email: 'alice@dev.local' });
  });

  it('is idempotent per Idempotency-Key and rejects a taken code', async () => {
    const headers = cmd('carol', null);
    const first = await client.post('/api/v1/organizations', { code: 'C1', name: 'C' }, headers);
    const again = await client.post('/api/v1/organizations', { code: 'C1', name: 'C' }, headers);
    expect([first.status, again.status, again.headers['idempotent-replayed']]).toEqual([
      201,
      201,
      'true',
    ]);
    expect(again.body.id).toBe(first.body.id);
    const taken = await client.post(
      '/api/v1/organizations',
      { code: 'ORG-A', name: 'X' },
      cmd('carol', null),
    );
    expect([taken.status, taken.body.code]).toEqual([409, 'ORGANIZATION_CODE_EXISTS']);
  });

  it('denies non-members, missing organization and suspended organizations', async () => {
    const outsider = await client.get('/api/v1/sites', as('bob', orgA));
    expect([outsider.status, outsider.body.code]).toEqual([403, 'NOT_A_MEMBER']);
    const none = await client.get('/api/v1/sites', as('alice', null));
    expect([none.status, none.body.code]).toEqual([401, 'ORGANIZATION_REQUIRED']);
    const anonymous = await client.get('/api/v1/sites');
    expect(anonymous.status).toBe(401);
    // A path id other than the active organization does not leak anything.
    expect((await client.get(`/api/v1/organizations/${orgB}`, as('alice', orgA))).status).toBe(404);

    await setOrganizationStatus(URLS.owner, { code: 'ORG-A', action: 'suspend', reason: 'test' });
    const suspended = await client.get('/api/v1/sites', as('alice', orgA));
    expect([suspended.status, suspended.body.code]).toEqual([403, 'ORGANIZATION_SUSPENDED']);
  });

  it('updates the organization profile with If-Match and records field changes', async () => {
    const res = await client.patch(
      `/api/v1/organizations/${orgA}`,
      { legal_name: 'Org A (Pvt) Ltd', default_currency: 'LKR' },
      cmd('alice', orgA, { 'if-match': '"1"' }),
    );
    expect([res.status, res.body.legal_name, res.body.version]).toEqual([
      200,
      'Org A (Pvt) Ltd',
      2,
    ]);
    const audit = await client.get(
      `/api/v1/organization/audit?resource_type=Tenant&resource_id=${orgA}`,
      as('alice', orgA),
    );
    const update = audit.body.items.find((a: { command_type: string }) =>
      a.command_type.includes('UpdateOrganization'),
    );
    expect(update.changes).toMatchObject({ default_currency: { from: 'USD', to: 'LKR' } });
  });

  it('operator provisioning creates system roles and an owner', async () => {
    const owner = { userId: nameUuid('erin'), email: 'erin@dev.local' };
    const first = await provisionTenant(URLS.owner, { code: 'acme', name: 'Acme', owner });
    const again = await provisionTenant(URLS.owner, { code: 'ACME', name: 'Acme' });
    expect([first.created, again.created]).toEqual([true, false]);
    const access = await client.get('/api/v1/me/access', as('erin', first.tenant.id));
    expect(access.body.roles).toEqual(['owner']);
    const roles = await ownerQuery<{ n: string }>(
      URLS.owner,
      'SELECT count(*) AS n FROM organization.role WHERE tenant_id = $1 AND is_system',
      [first.tenant.id],
    );
    expect(Number(roles[0]!.n)).toBe(SYSTEM_ROLES.length);
  });
});

describe('plants', () => {
  it('creates, updates, lists and deactivates a plant with ETag/If-Match', async () => {
    const created = await client.post('/api/v1/sites', PLANT, cmd('alice', orgA));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      code: 'PLANT-01',
      status: 'active',
      site_type: 'plant',
      version: 1,
    });
    expect(created.headers.location).toBe(`/api/v1/sites/${created.body.id}`);

    const patched = await client.patch(
      `/api/v1/sites/${created.body.id}`,
      { name: 'Plant One', address: { city: 'Colombo', country_code: 'LK' } },
      cmd('alice', orgA, { 'if-match': '"1"' }),
    );
    expect(patched.body).toMatchObject({
      name: 'Plant One',
      version: 2,
      address: { city: 'Colombo' },
    });

    const url = `/api/v1/sites/${created.body.id}/deactivate`;
    expect((await client.post(url, {}, cmd('alice', orgA))).status).toBe(428);
    const stale = await client.post(url, {}, cmd('alice', orgA, { 'if-match': '"1"' }));
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    const done = await client.post(
      url,
      { reason: 'audit' },
      cmd('alice', orgA, { 'if-match': '"2"' }),
    );
    expect(done.body).toMatchObject({
      status: 'inactive',
      version: 3,
      allowed_actions: ['activate'],
    });
    expect(
      (await client.post(`/api/v1/sites/${created.body.id}/explode`, {}, cmd('alice', orgA)))
        .status,
    ).toBe(404);
  });

  it('publishes events and state snapshots to the outbox', async () => {
    const created = await client.post('/api/v1/sites', PLANT, cmd('alice', orgA));
    await client.post(
      `/api/v1/sites/${created.body.id}/deactivate`,
      {},
      cmd('alice', orgA, { 'if-match': '"1"' }),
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
  });

  it('validates input and keeps organizations isolated', async () => {
    const tz = await client.post(
      '/api/v1/sites',
      { ...PLANT, time_zone: 'Mars/Base' },
      cmd('alice', orgA),
    );
    expect([tz.status, tz.body.violations[0].code]).toEqual([422, 'INVALID_TIME_ZONE']);
    expect((await client.post('/api/v1/sites', PLANT, cmd('alice', orgA))).status).toBe(201);
    const dup = await client.post('/api/v1/sites', PLANT, cmd('alice', orgA));
    expect([dup.status, dup.body.code]).toEqual([409, 'SITE_CODE_EXISTS']);
    const extra = await client.post(
      '/api/v1/sites',
      { ...PLANT, colour: 'red' },
      cmd('alice', orgA),
    );
    expect(extra.status).toBe(422);
    expect((await client.get('/api/v1/sites', as('bob', orgB))).body).toEqual([]);
    expect((await client.post('/api/v1/sites', PLANT, cmd('bob', orgB))).status).toBe(201);
  });
});

describe('departments', () => {
  it('builds a hierarchy and refuses cycles', async () => {
    const root = await client.post(
      '/api/v1/departments',
      { code: 'ENG', name: 'Engineering' },
      cmd('alice', orgA),
    );
    const child = await client.post(
      '/api/v1/departments',
      { code: 'ENG-QA', name: 'Quality', parent_id: root.body.id },
      cmd('alice', orgA),
    );
    expect(child.status).toBe(201);
    const cycle = await client.patch(
      `/api/v1/departments/${root.body.id}`,
      { parent_id: child.body.id },
      cmd('alice', orgA, { 'if-match': '"1"' }),
    );
    expect([cycle.status, cycle.body.code]).toEqual([422, 'INVALID_HIERARCHY']);
    const busy = await client.post(
      `/api/v1/departments/${root.body.id}/deactivate`,
      {},
      cmd('alice', orgA, { 'if-match': '"1"' }),
    );
    expect([busy.status, busy.body.code]).toEqual([409, 'DEPARTMENT_HAS_ACTIVE_CHILDREN']);
  });
});

describe('invitations and plant-scoped roles', () => {
  it('binds an invitation to the invited email and scopes access to one plant', async () => {
    const p1 = (await client.post('/api/v1/sites', PLANT, cmd('alice', orgA))).body.id as string;
    const p2 = (await client.post('/api/v1/sites', { ...PLANT, code: 'P2' }, cmd('alice', orgA)))
      .body.id;

    const invite = await client.post(
      '/api/v1/invitations',
      { email: 'Carol@dev.local', role_id: await roleId(orgA, 'supervisor'), site_id: p1 },
      cmd('alice', orgA),
    );
    expect(invite.status).toBe(201);
    const again = await client.post(
      '/api/v1/invitations',
      { email: 'carol@dev.local', role_id: await roleId(orgA, 'supervisor') },
      cmd('alice', orgA),
    );
    expect(again.body.code).toBe('INVITATION_PENDING');

    // Someone else cannot see or answer it, even knowing the id.
    expect((await client.get('/api/v1/me/invitations', as('dave', null))).body).toEqual([]);
    const stolen = await client.post(
      `/api/v1/me/invitations/${invite.body.id}/accept`,
      undefined,
      cmd('dave', null),
    );
    expect(stolen.status).toBe(404);
    const spoofed = await client.post(
      `/api/v1/me/invitations/${invite.body.id}/accept`,
      undefined,
      cmdHeaders(null, {}, { user: 'dave', email: 'dave@dev.local' }),
    );
    expect(spoofed.status).toBe(404);

    const mine = await client.get('/api/v1/me/invitations', as('carol', null));
    expect(mine.body).toMatchObject([
      { id: invite.body.id, organization_name: 'ORG-A', role_name: 'Supervisor' },
    ]);
    const accepted = await client.post(
      `/api/v1/me/invitations/${invite.body.id}/accept`,
      undefined,
      cmd('carol', null),
    );
    expect(accepted.body).toMatchObject({ status: 'accepted', organization_id: orgA });

    const access = await client.get('/api/v1/me/access', as('carol', orgA));
    expect(access.body.permissions).toEqual([]);
    expect(access.body.site_permissions[p1]).toContain('organization.site.read');
    const sites = await client.get('/api/v1/sites', as('carol', orgA));
    expect(sites.body.map((s: { id: string }) => s.id)).toEqual([p1]);
    expect((await client.get(`/api/v1/sites/${p2}`, as('carol', orgA))).status).toBe(403);
    expect(
      (await client.post('/api/v1/sites', { ...PLANT, code: 'P3' }, cmd('carol', orgA))).status,
    ).toBe(403);

    const bell = await client.get('/api/v1/me/notifications', as('alice', null));
    expect(bell.body.unread_count).toBe(1);
    expect(bell.body.items[0].notification_type).toBe('invitation.accepted');
  });
});

describe('privilege escalation', () => {
  it('stops admins from touching owners, themselves, or granting what they lack', async () => {
    const daveId = await join('dave', 'admin');
    const alice = await memberOf('alice');
    const ownerRole = await roleId(orgA, 'owner');

    const self = await client.put(
      `/api/v1/members/${daveId}/roles`,
      { assignments: [{ role_id: ownerRole }] },
      cmd('dave', orgA, { 'if-match': '"1"' }),
    );
    expect([self.status, self.body.code]).toEqual([403, 'SELF_MODIFICATION']);

    const demote = await client.put(
      `/api/v1/members/${alice.id}/roles`,
      { assignments: [] },
      cmd('dave', orgA, { 'if-match': `"${alice.version}"` }),
    );
    expect([demote.status, demote.body.code]).toEqual([403, 'ESCALATION_DENIED']);
    const suspend = await client.post(
      `/api/v1/members/${alice.id}/suspend`,
      {},
      cmd('dave', orgA, { 'if-match': `"${alice.version}"` }),
    );
    expect([suspend.status, suspend.body.code]).toEqual([403, 'ESCALATION_DENIED']);

    const ownerInvite = await client.post(
      '/api/v1/invitations',
      { email: 'mallory@dev.local', role_id: ownerRole },
      cmd('dave', orgA),
    );
    expect([ownerInvite.status, ownerInvite.body.code]).toEqual([403, 'ESCALATION_DENIED']);

    const system = await client.put(
      `/api/v1/roles/${await roleId(orgA, 'employee')}/permissions`,
      { permissions: ['organization.role.manage'] },
      cmd('dave', orgA, { 'if-match': '"1"' }),
    );
    expect([system.status, system.body.code]).toEqual([403, 'SYSTEM_ROLE_READ_ONLY']);
  });

  it('lets a supervisor do nothing administrative and keeps the last owner', async () => {
    const carolId = await join('carol', 'supervisor');
    const custom = await client.post(
      '/api/v1/roles',
      { code: 'planner', name: 'Planner', permissions: ['organization.site.read'] },
      cmd('carol', orgA),
    );
    expect(custom.status).toBe(403);
    const invite = await client.post(
      '/api/v1/invitations',
      { email: 'x@dev.local', role_id: await roleId(orgA, 'employee') },
      cmd('carol', orgA),
    );
    expect(invite.status).toBe(403);

    // Alice hands ownership to Carol, Carol removes Alice's owner role: allowed
    // (one owner remains). Alice can then no longer act on Carol.
    const carol = await memberOf('carol');
    const promote = await client.put(
      `/api/v1/members/${carolId}/roles`,
      { assignments: [{ role_id: await roleId(orgA, 'owner') }] },
      cmd('alice', orgA, { 'if-match': `"${carol.version}"` }),
    );
    expect(promote.status).toBe(200);
    const alice = await memberOf('alice');
    const handover = await client.put(
      `/api/v1/members/${alice.id}/roles`,
      { assignments: [{ role_id: await roleId(orgA, 'admin') }] },
      cmd('carol', orgA, { 'if-match': `"${alice.version}"` }),
    );
    expect(handover.status).toBe(200);
    const carolNow = await memberOf('carol');
    const back = await client.post(
      `/api/v1/members/${carolId}/remove`,
      {},
      cmd('alice', orgA, { 'if-match': `"${carolNow.version}"` }),
    );
    expect([back.status, back.body.code]).toEqual([403, 'ESCALATION_DENIED']);
  });

  it('removed members lose access immediately', async () => {
    const carolId = await join('carol', 'employee');
    expect((await client.get('/api/v1/sites', as('carol', orgA))).status).toBe(200);
    const carol = await memberOf('carol');
    const removed = await client.post(
      `/api/v1/members/${carolId}/remove`,
      { reason: 'left' },
      cmd('alice', orgA, { 'if-match': `"${carol.version}"` }),
    );
    expect(removed.status).toBe(200);
    const after = await client.get('/api/v1/sites', as('carol', orgA));
    expect([after.status, after.body.code]).toEqual([403, 'NOT_A_MEMBER']);
  });
});

describe('row-level security (database level)', () => {
  const scope = (name: string, tenantId: string) => ({
    tenantId,
    userId: nameUuid(name),
    email: `${name}@dev.local`,
  });

  it('hides other organizations even when the app asks for them', async () => {
    await client.post('/api/v1/sites', PLANT, cmd('alice', orgA));
    // Bob claims organization A: no membership → no rows.
    const asBob = await db.tenantTx(scope('bob', orgA), (tx) =>
      tx.execute(sql`SELECT id FROM organization.site`),
    );
    expect(asBob.rows).toEqual([]);
    const tenants = await db.tenantTx(scope('bob', orgB), (tx) =>
      tx.execute(sql`SELECT id FROM organization.tenant`),
    );
    expect(tenants.rows.map((r) => r.id)).toEqual([orgB]);
    const members = await db.tenantTx(scope('bob', orgB), (tx) =>
      tx.execute(sql`SELECT tenant_id FROM organization.member`),
    );
    expect(new Set(members.rows.map((r) => r.tenant_id))).toEqual(new Set([orgB]));
  });

  it('refuses writes that bypass the rules', async () => {
    const adminRole = (
      await ownerQuery<{ id: string }>(
        URLS.owner,
        "SELECT id FROM organization.role WHERE tenant_id = $1 AND code = 'admin'",
        [orgA],
      )
    )[0]!.id;
    const bobMember = (
      await ownerQuery<{ id: string }>(
        URLS.owner,
        'SELECT id FROM organization.member WHERE tenant_id = $1',
        [orgB],
      )
    )[0]!.id;
    // Bob grants himself a role in organization A directly.
    await expect(
      db.tenantTx(scope('bob', orgA), (tx) =>
        tx.execute(sql`INSERT INTO organization.member_role (id, tenant_id, member_id, role_id, assigned_at)
                       VALUES (gen_random_uuid(), ${orgA}, ${bobMember}, ${adminRole}, now())`),
      ),
    ).rejects.toMatchObject({ cause: { code: expect.stringMatching(/42501|23503/) } });
    // Nobody edits the audit trail.
    await expect(
      db.tenantTx(scope('alice', orgA), (tx) =>
        tx.execute(sql`UPDATE platform.audit_record SET status = 'x'`),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(
      db.tenantTx(scope('alice', orgA), (tx) => tx.execute(sql`DELETE FROM platform.audit_record`)),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
    // The API role cannot create organizations outside the command path.
    await expect(
      db.tenantTx(scope('alice', orgA), (tx) =>
        tx.execute(sql`INSERT INTO organization.tenant (id, tenant_id, code, name, status, version, created_at, updated_at)
                       VALUES (${orgA}, ${orgA}, 'X', 'X', 'active', 1, now(), now())`),
      ),
    ).rejects.toMatchObject({ cause: { code: expect.stringMatching(/42501|23505/) } });
  });
});

describe('documents', () => {
  const file = { name: 'Drawing A.pdf', mime_type: 'application/pdf', size_bytes: 1234 };

  it('uploads in two steps, downloads through the API and keeps plant scope', async () => {
    const p1 = (await client.post('/api/v1/sites', PLANT, cmd('alice', orgA))).body.id as string;
    const p2 = (await client.post('/api/v1/sites', { ...PLANT, code: 'P2' }, cmd('alice', orgA)))
      .body.id;
    const created = await client.post(
      '/api/v1/documents',
      { title: 'Drawing A', document_type: 'drawing', site_id: p2, file },
      cmd('alice', orgA),
    );
    expect(created.status).toBe(201);
    const { document, version_id: versionId, upload } = created.body;
    expect(upload.path).toMatch(new RegExp(`^${orgA}/documents/${document.id}/v1/`));
    expect(document.status).toBe('pending');

    const complete = `/api/v1/documents/${document.id}/versions/${versionId}/complete`;
    const early = await client.post(complete, undefined, cmd('alice', orgA));
    expect([early.status, early.body.code]).toEqual([422, 'UPLOAD_NOT_FOUND']);
    storage.put('mom-documents', upload.path, { size: 1234, mimeType: 'application/pdf' });
    const done = await client.post(complete, undefined, cmd('alice', orgA));
    expect(done.body).toMatchObject({
      status: 'active',
      current_version: { version_no: 1, status: 'uploaded' },
    });

    const link = await client.get(`/api/v1/documents/${document.id}/download`, as('alice', orgA));
    expect(link.body.url).toContain(upload.path);

    // Carol works at plant 1 only: plant 2's document does not exist for her.
    await join('carol', 'supervisor', p1);
    expect((await client.get('/api/v1/documents', as('carol', orgA))).body.items).toEqual([]);
    expect(
      (await client.get(`/api/v1/documents/${document.id}/download`, as('carol', orgA))).status,
    ).toBe(404);
    // Bob, another organization, neither.
    expect((await client.get(`/api/v1/documents/${document.id}`, as('bob', orgB))).status).toBe(
      404,
    );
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

describe('workflow integration', () => {
  it('publishes a member access feed with the role assignments', async () => {
    const memberId = await join('carol', 'supervisor');
    const events = await ownerQuery<{ type: string; data: any }>(
      URLS.owner,
      `SELECT type, data FROM platform.outbox_event WHERE aggregate_id = $1 ORDER BY seq`,
      [memberId],
    );
    const feed = events.filter((e) => e.type === 'mom.organization.member.access_changed.v1');
    expect(feed.length).toBeGreaterThanOrEqual(1);
    expect(feed.at(-1)!.data).toMatchObject({
      member_id: memberId,
      user_id: nameUuid('carol'),
      status: 'active',
      assignments: [expect.objectContaining({ role_code: 'supervisor', site_id: null })],
    });
  });

  it('delivers workflow notification requests to members only', async () => {
    const notify = (tenant: string, recipient: string) =>
      db.tenantTx(tenant, (tx) =>
        workflowNotificationHandler(
          stateEvent('mom.workflow.notification.requested.v1', tenant, randomUUID(), {
            notification_id: randomUUID(),
            recipient_user_id: recipient,
            notification_type: 'workflow.task.assigned',
            title: 'REQ-2026-00001 needs your approval',
            body: 'Bearings',
            resource_type: 'workflow_approval_task',
            resource_id: randomUUID(),
          }),
          tx,
        ),
      );
    await notify(orgA, nameUuid('alice'));
    await notify(orgA, nameUuid('mallory')); // not a member: ignored
    const bell = await client.get('/api/v1/me/notifications', as('alice', null));
    expect(
      bell.body.items.map((n: { notification_type: string }) => n.notification_type),
    ).toContain('workflow.task.assigned');
    const stray = await ownerQuery<{ n: string }>(
      URLS.owner,
      `SELECT count(*)::text AS n FROM organization.notification WHERE recipient_user_id = $1`,
      [nameUuid('mallory')],
    );
    expect(stray[0]!.n).toBe('0');
  });
});
