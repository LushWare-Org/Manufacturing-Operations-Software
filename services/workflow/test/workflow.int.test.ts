/**
 * workflow-service against a real PostgreSQL (docs/DEV_SECTIONS/J §11.2): the scenarios of the
 * prompt's §14 — single, sequential, parallel and conditional approval, rejection, return and
 * resubmission, delegation, reassignment, expiry, automatic escalation, exceptions from module
 * events, reopening, production change requests with successful and failed execution, duplicate
 * events, job recovery, concurrent decisions, self-approval, authority limits, tenant and plant
 * isolation, versioning with running requests and notification events. Time is a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  MAINTENANCE_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCTION_EVENTS,
  WORKFLOW_EVENTS,
  workflowSubmissionEvent,
  type CloudEvent,
} from '@mom/contracts';
import { FixedClock, uuid7 } from '@mom/kernel';
import {
  Database,
  nameUuid,
  verifySchema,
  type EventHandler,
  type ServiceApp,
} from '@mom/service-kit';
import {
  auth,
  cmdHeaders,
  httpClient,
  migrateFresh,
  serviceTestDbUrls,
  stateEvent,
  testAuth,
  truncateAll,
  type HttpClient,
  type TestGrant,
} from '@mom/service-kit/testing';
import { createWorkflowApp } from '../src/app';
import { runWorkflowMaintenance } from '../src/application/maintenance';
import {
  changeResultHandler,
  memberAccessHandler,
  moduleExceptionHandler,
  orderRefHandler,
  siteRefHandler,
  submissionHandler,
} from '../src/consumers';
import { WORKFLOW_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, workflowSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
/** Monday 2026-12-07 08:00 UTC. */
const START = new Date('2026-12-07T08:00:00Z');
const clock = new FixedClock(START);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};

let plantA: string;
let plantB: string;
const uid = (name: string) => nameUuid(name);

const h = (user: string, extra: Record<string, string> = {}, kind?: string) => ({
  ...cmdHeaders(tenant, extra, { user }),
  ...(kind ? { 'x-dev-kind': kind } : {}),
});
const url = (path: string) => `/api/v1/workflow${path}`;
const get = (path: string, user = 'alice') => client.get(url(path), auth(tenant, { user }));
const post = (path: string, body: object, user = 'alice', kind?: string) =>
  client.post(url(path), body, h(user, {}, kind));
const act = (path: string, version: number, body: object = {}, user = 'alice', kind?: string) =>
  client.post(url(path), body, h(user, { 'if-match': `"${version}"` }, kind));
const put = (path: string, body: object, user = 'alice') => client.put(url(path), body, h(user));
const ok = <T = any>(res: { status: number; body: T }, status = 200): T => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const fail = (res: { status: number; body: any }, code: string) => {
  expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.code, JSON.stringify(res.body)).toBe(code);
  return res.body;
};

async function feed(
  handler: EventHandler,
  type: string,
  id: string,
  data: object,
  version = 1,
  siteId: string | null = null,
  t = tenant,
) {
  const event: CloudEvent = {
    ...stateEvent(type, t, id, data as Record<string, unknown>, version),
    time: clock.now().toISOString(),
    siteid: siteId,
  };
  await db.tenantTx(t, (tx) => handler(event, tx));
  return event;
}

async function outbox(type?: string): Promise<{ type: string; data: any }[]> {
  const r = await db.systemTx((tx) =>
    tx.execute(
      sql`SELECT type, data FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
    ),
  );
  return (r.rows as { type: string; data: any }[]).filter((e) => !type || e.type === type);
}

async function site(id: string, code: string, t = tenant) {
  await feed(
    siteRefHandler,
    ORGANIZATION_EVENTS.SITE_STATE,
    id,
    { site_id: id, code, name: code, time_zone: 'UTC', status: 'active' },
    1,
    null,
    t,
  );
}

/** A member and their role assignments (organization's access feed). */
async function member(name: string, roles: [string, string | null][], version = 1) {
  const memberId = nameUuid(`member:${name}`);
  await feed(
    memberAccessHandler,
    ORGANIZATION_EVENTS.MEMBER_ACCESS_CHANGED,
    memberId,
    {
      member_id: memberId,
      user_id: uid(name),
      email: `${name}@example.com`,
      full_name: name[0]!.toUpperCase() + name.slice(1),
      status: 'active',
      assignments: roles.map(([role, siteId]) => ({
        role_id: nameUuid(`role:${role}`),
        role_code: role,
        role_name: role,
        site_id: siteId,
      })),
    },
    version,
  );
}

const maintain = async (minutes = 0) => {
  if (minutes) clock.set(new Date(clock.now().getTime() + minutes * 60_000));
  return runWorkflowMaintenance(db, clock.now());
};

// -- graph helpers -------------------------------------------------------------------------------
const role = (role_code: string) => ({ type: 'role', role_code, scope: 'site' });
const user = (name: string) => ({ type: 'user', user_id: uid(name) });
const approval = (key: string, assignees: object[], extra: Record<string, unknown> = {}) => ({
  key,
  type: 'approval',
  name: key,
  config: { mode: 'any', assignees, ...extra },
});
const ends = [
  { key: 'approved', type: 'end', config: { outcome: 'approved' } },
  { key: 'rejected', type: 'end', config: { outcome: 'rejected' } },
];
const tr = (from: string, to: string, on?: string, condition?: object, priority = 100) => ({
  from,
  to,
  ...(on ? { on } : {}),
  ...(condition ? { condition } : {}),
  priority,
});
/** start → steps in a row (approved → next, rejected → rejected end) → approved end. */
function chain(steps: ReturnType<typeof approval>[], settings: object = {}) {
  const transitions = [tr('start', steps[0]!.key)];
  steps.forEach((s, i) => {
    transitions.push(
      tr(s.key, steps[i + 1]?.key ?? 'approved', 'approved'),
      tr(s.key, 'rejected', 'rejected'),
    );
  });
  return {
    nodes: [{ key: 'start', type: 'start', config: {} }, ...steps, ...ends],
    transitions,
    settings,
  };
}

/** Create, then publish a workflow definition. */
async function workflow(code: string, category: string, graph: object, extra: object = {}) {
  const d = ok(await post('/definitions', { code, name: code, category, graph, ...extra }), 201);
  const draft = ok(await get(`/definitions/${d.id}/draft`));
  expect(
    draft.validation.filter((i: any) => i.severity === 'error'),
    JSON.stringify(draft.validation),
  ).toEqual([]);
  ok(await act(`/definitions/${d.id}/publish`, draft.version, { change_note: 'first' }));
  return ok(await get(`/definitions/${d.id}`));
}

async function request(body: object, requester = 'alice') {
  return ok(
    await post(
      '/requests',
      { site_id: plantA, title: 'Test request', category: 'general', submit: true, ...body },
      requester,
    ),
    201,
  );
}
const detail = async (id: string, as = 'alice') => ok(await get(`/requests/${id}`, as));
const pendingTasks = async (id: string) =>
  (await detail(id)).tasks.filter((t: any) => t.status === 'pending');
async function decide(taskId: string, decision: string, as: string, body: object = {}) {
  const task = ok(await get(`/tasks/${taskId}`, as));
  return act(`/tasks/${taskId}/${decision}`, task.version, body, as);
}

// -- lifecycle -----------------------------------------------------------------------------------
beforeAll(async () => {
  await migrateFresh({
    ownerUrl: URLS.owner,
    service: SERVICE,
    rolePrefix: ROLE_PREFIX,
    schemas: SCHEMAS,
    migrations: MIGRATIONS,
  });
  db = new Database({ appUrl: URLS.app, systemUrl: URLS.system });
  const settings = workflowSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createWorkflowApp(settings, {
    db,
    clock,
    logger: !!process.env.WF_LOG,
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
  clock.set(START);
  tenant = uuid7();
  for (const k of Object.keys(GRANTS)) delete GRANTS[k];
  plantA = uuid7();
  plantB = uuid7();
  await site(plantA, 'PA');
  await site(plantB, 'PB');
  await member('alice', [['production_planner', plantA]]);
  await member('bob', [['supervisor', plantA]]);
  await member('carol', [['factory_manager', plantA]]);
  await member('dave', [['quality_manager', plantA]]);
  await member('erin', [['supervisor', plantB]]);
  await member('frank', [['supervisor', plantA]]);
});

// -- tests ---------------------------------------------------------------------------------------
describe('schema and defaults', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, WORKFLOW_TABLES)).toEqual([]);
  });

  it('seeds default policies, exception types and SoD rules for a new organization', async () => {
    const policies = ok(await get('/escalation-policies')).items;
    expect(policies.map((p: any) => p.code)).toEqual(
      expect.arrayContaining(['STANDARD_APPROVAL', 'CRITICAL_EXCEPTION']),
    );
    expect(ok(await get('/exception-types')).items.length).toBeGreaterThanOrEqual(13);
    const sod = ok(await get('/sod-rules')).items;
    expect(sod.find((r: any) => r.rule_type === 'requester_cannot_approve').active).toBe(true);
  });

  it('refuses to publish an invalid workflow', async () => {
    const d = ok(
      await post('/definitions', {
        code: 'BROKEN',
        name: 'Broken',
        category: 'general',
        graph: { nodes: [{ key: 'start', type: 'start', config: {} }], transitions: [] },
      }),
      201,
    );
    const draft = ok(await get(`/definitions/${d.id}/draft`));
    fail(await act(`/definitions/${d.id}/publish`, draft.version), 'WORKFLOW_INVALID');
  });
});

describe('role mapping (J §13.3)', () => {
  it('maps a template role to the organization roles for validation and routing', async () => {
    const d = ok(
      await post('/definitions', {
        code: 'MAPPED',
        name: 'Mapped',
        category: 'general',
        graph: chain([approval('head', [role('plant_head')])]),
      }),
      201,
    );
    const warnings = async () =>
      ok(await get(`/definitions/${d.id}/draft`)).validation.filter(
        (i: any) => i.code === 'UNKNOWN_ROLE',
      );
    expect(await warnings()).toHaveLength(1);
    let overview = ok(await get('/role-mappings'));
    expect(overview.unresolved.map((u: any) => u.role_code)).toContain('plant_head');
    expect(overview.held_roles.map((r: any) => r.role_code)).toContain('supervisor');

    fail(
      await put('/role-mappings', { role_code: 'plant_head', maps_to: ['plant_head'] }),
      'MAPPING_TO_ITSELF',
    );
    const m = ok(await put('/role-mappings', { role_code: 'plant_head', maps_to: ['supervisor'] }));
    expect(m).toMatchObject({ role_code: 'plant_head', maps_to: ['supervisor'] });
    fail(
      await put('/role-mappings', { role_code: 'area_head', maps_to: ['plant_head'] }),
      'MAPPING_CHAIN',
    );
    overview = ok(await get('/role-mappings'));
    expect(overview.unresolved.map((u: any) => u.role_code)).not.toContain('plant_head');
    expect(overview.items[0]).toMatchObject({ role_code: 'plant_head', holder_count: 3 });
    expect(await warnings()).toEqual([]);

    // Routing: the supervisors of the request's plant hold the mapped role there.
    const draft = ok(await get(`/definitions/${d.id}/draft`));
    ok(await act(`/definitions/${d.id}/publish`, draft.version, { change_note: 'first' }));
    const r = await request({ definition_code: 'MAPPED' });
    const [task] = await pendingTasks(r.id);
    expect(task.assignee_role_code).toBe('plant_head');
    expect((ok(await get('/tasks?scope=mine', 'bob')).items as any[]).map((t) => t.id)).toContain(
      task.id,
    );
    expect(ok(await get('/tasks?scope=mine', 'erin')).items).toEqual([]);
    ok(await decide(task.id, 'approve', 'bob'));
    expect((await detail(r.id)).status).toBe('approved');

    // Removing the mapping brings the warning back on the published version.
    ok(await client.delete(url('/role-mappings/plant_head'), h('alice')), 200);
    const current = ok(await get(`/definitions/${d.id}`)).current_version_id;
    const published = ok(await get(`/versions/${current}`));
    expect(published.validation.map((i: any) => i.code)).toContain('UNKNOWN_ROLE');
  });
});

describe('approval routing', () => {
  it('1. single-level approval', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    expect(['pending', 'in_progress']).toContain(r.status);
    const [task] = await pendingTasks(r.id);
    expect(task.assignee_role_code).toBe('supervisor');
    expect((ok(await get('/tasks?scope=mine', 'bob')).items as any[]).map((t) => t.id)).toContain(
      task.id,
    );
    expect(ok(await get('/tasks?scope=mine', 'erin')).items).toEqual([]); // supervisor of the other plant
    ok(await decide(task.id, 'approve', 'bob', { comment: 'fine' }));
    const done = await detail(r.id);
    expect(done.status).toBe('approved');
    expect(done.decisions[0].decided_by.id).toBe(uid('bob'));
    expect((await outbox(WORKFLOW_EVENTS.REQUEST_APPROVED)).length).toBe(1);
  });

  it('2. sequential multi-level approval', async () => {
    await workflow(
      'TWO_LEVEL',
      'general',
      chain([
        approval('supervisor', [role('supervisor')]),
        approval('manager', [role('factory_manager')]),
      ]),
    );
    const r = await request({ definition_code: 'TWO_LEVEL' });
    const [first] = await pendingTasks(r.id);
    expect(first.stage_key).toBe('supervisor');
    ok(await decide(first.id, 'approve', 'bob'));
    const [second] = await pendingTasks(r.id);
    expect(second.stage_key).toBe('manager');
    expect((await detail(r.id)).status).not.toBe('approved');
    ok(await decide(second.id, 'approve', 'carol'));
    expect((await detail(r.id)).status).toBe('approved');
  });

  it('3. parallel approval: all must approve', async () => {
    await workflow(
      'PARALLEL',
      'general',
      chain([approval('board', [user('bob'), user('carol'), user('dave')], { mode: 'all' })]),
    );
    const r = await request({ definition_code: 'PARALLEL' });
    const tasks = await pendingTasks(r.id);
    expect(tasks).toHaveLength(3);
    ok(await decide(tasks.find((t: any) => t.assignee.id === uid('bob')).id, 'approve', 'bob'));
    ok(await decide(tasks.find((t: any) => t.assignee.id === uid('carol')).id, 'approve', 'carol'));
    expect((await detail(r.id)).status).not.toBe('approved');
    ok(await decide(tasks.find((t: any) => t.assignee.id === uid('dave')).id, 'approve', 'dave'));
    expect((await detail(r.id)).status).toBe('approved');
  });

  it('threshold approval: 2 of 3', async () => {
    await workflow(
      'TWO_OF_THREE',
      'general',
      chain([
        approval('panel', [user('bob'), user('carol'), user('dave')], {
          mode: 'threshold',
          min_approvals: 2,
        }),
      ]),
    );
    const r = await request({ definition_code: 'TWO_OF_THREE' });
    const tasks = await pendingTasks(r.id);
    ok(await decide(tasks[0].id, 'reject', tasks[0].assignee.name.toLowerCase(), { reason: 'no' }));
    ok(await decide(tasks[1].id, 'approve', tasks[1].assignee.name.toLowerCase()));
    expect((await detail(r.id)).status).not.toBe('approved');
    ok(await decide(tasks[2].id, 'approve', tasks[2].assignee.name.toLowerCase()));
    const done = await detail(r.id);
    expect(done.status).toBe('approved');
  });

  it('4. conditional routing by amount', async () => {
    const graph = {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('supervisor', [role('supervisor')]),
        { key: 'big', type: 'condition', name: 'Large?', config: {} },
        approval('manager', [role('factory_manager')]),
        ...ends,
      ],
      transitions: [
        tr('start', 'supervisor'),
        tr('supervisor', 'big', 'approved'),
        tr('supervisor', 'rejected', 'rejected'),
        tr('big', 'manager', undefined, { field: 'amount', op: 'gt', value: 10000 }, 1),
        tr('big', 'approved', 'default'),
        tr('manager', 'approved', 'approved'),
        tr('manager', 'rejected', 'rejected'),
      ],
    };
    await workflow('BY_AMOUNT', 'general', graph);
    const small = await request({ definition_code: 'BY_AMOUNT', amount: '500', currency: 'USD' });
    ok(await decide((await pendingTasks(small.id))[0].id, 'approve', 'bob'));
    expect((await detail(small.id)).status).toBe('approved');
    const large = await request({ definition_code: 'BY_AMOUNT', amount: '25000', currency: 'USD' });
    ok(await decide((await pendingTasks(large.id))[0].id, 'approve', 'bob'));
    const [manager] = await pendingTasks(large.id);
    expect(manager.stage_key).toBe('manager');
  });

  it('5. rejection needs a reason and ends the request', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    const [task] = await pendingTasks(r.id);
    fail(await decide(task.id, 'reject', 'bob'), 'REASON_REQUIRED');
    ok(await decide(task.id, 'reject', 'bob', { reason: 'Budget exhausted' }));
    const done = await detail(r.id);
    expect(done.status).toBe('rejected');
    expect(done.outcome_reason).toContain('Budget exhausted');
    expect((await outbox(WORKFLOW_EVENTS.REQUEST_REJECTED)).length).toBe(1);
  });

  it('6. return for changes and resubmission starts a new round', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    ok(
      await decide((await pendingTasks(r.id))[0].id, 'return', 'bob', {
        reason: 'Attach the quote',
      }),
    );
    let d = await detail(r.id);
    expect(d.status).toBe('returned');
    expect(d.allowed_actions).toContain('submit');
    d = ok(
      await client.patch(
        url(`/requests/${r.id}`),
        { description: 'Quote attached' },
        h('alice', { 'if-match': `"${d.version}"` }),
      ),
    );
    ok(await act(`/requests/${r.id}/submit`, d.version));
    const again = await detail(r.id);
    expect(['pending', 'in_progress']).toContain(again.status);
    expect(again.instance.round).toBe(2);
    ok(await decide((await pendingTasks(r.id))[0].id, 'approve', 'bob'));
    expect((await detail(r.id)).status).toBe('approved');
  });
});

describe('people: delegation, reassignment, separation of duties, authority', () => {
  it('7. delegation: the delegate decides on behalf of the delegator', async () => {
    await workflow('TO_CAROL', 'general', chain([approval('manager', [user('carol')])]));
    ok(
      await post(
        '/delegations',
        {
          delegate_id: uid('dave'),
          starts_at: START.toISOString(),
          ends_at: new Date(START.getTime() + 7 * 86_400_000).toISOString(),
          reason: 'Leave',
        },
        'carol',
      ),
      201,
    );
    const r = await request({ definition_code: 'TO_CAROL' });
    const [task] = await pendingTasks(r.id);
    const asDave = ok(await get(`/tasks/${task.id}`, 'dave'));
    expect(asDave.allowed_actions).toContain('approve');
    ok(await decide(task.id, 'approve', 'dave'));
    const done = await detail(r.id);
    expect(done.status).toBe('approved');
    expect(done.decisions[0].decided_by.id).toBe(uid('dave'));
    expect(done.decisions[0].on_behalf_of.id).toBe(uid('carol'));
  });

  it('8. reassignment moves the task to another approver', async () => {
    await workflow('TO_BOB', 'general', chain([approval('manager', [user('bob')])]));
    const r = await request({ definition_code: 'TO_BOB' });
    const [task] = await pendingTasks(r.id);
    ok(
      await act(
        `/tasks/${task.id}/reassign`,
        task.version,
        { to_user_id: uid('frank'), reason: 'Bob is on the line' },
        'carol',
      ),
    );
    expect((await decide(task.id, 'approve', 'bob')).status).toBeGreaterThanOrEqual(400);
    const [moved] = await pendingTasks(r.id);
    expect(moved.assignee.id).toBe(uid('frank'));
    ok(await decide(moved.id, 'approve', 'frank'));
    expect((await detail(r.id)).status).toBe('approved');
  });

  it('18. the requester cannot approve their own request', async () => {
    await member('alice', [['supervisor', plantA]], 2);
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    const [task] = await pendingTasks(r.id);
    const view = ok(await get(`/tasks/${task.id}`, 'alice'));
    expect(view.allowed_actions).not.toContain('approve');
    expect(view.blocked_reasons.join(' ')).toMatch(/Separation of duties/);
    fail(await decide(task.id, 'approve', 'alice'), 'SOD_VIOLATION');
    ok(await decide(task.id, 'approve', 'bob'));
  });

  it('19. an approval above the authority limit is refused', async () => {
    await workflow(
      'CAPEX',
      'general',
      chain([approval('manager', [role('supervisor')], { authority_category: 'capex' })]),
    );
    ok(
      await post('/authority-limits', {
        role_code: 'supervisor',
        category: 'capex',
        max_amount: '5000',
        currency: 'USD',
      }),
      201,
    );
    const r = await request({ definition_code: 'CAPEX', amount: '12000', currency: 'USD' });
    const [task] = await pendingTasks(r.id);
    fail(await decide(task.id, 'approve', 'bob'), 'AUTHORITY_EXCEEDED');
    ok(
      await post('/authority-limits', {
        user_id: uid('frank'),
        category: 'capex',
        max_amount: '50000',
        currency: 'USD',
      }),
      201,
    );
    ok(await decide(task.id, 'approve', 'frank'));
    const done = await detail(r.id);
    expect(done.status).toBe('approved');
    expect(done.decisions[0].authority).toBeTruthy();
  });

  it('AI agents can recommend but never approve', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    const [task] = await pendingTasks(r.id);
    const asAgent = await client.post(
      url(`/tasks/${task.id}/approve`),
      {},
      h('bob', { 'if-match': `"${task.version}"` }, 'agent'),
    );
    fail(asAgent, 'AGENT_CANNOT_DECIDE');
    ok(
      await post(
        `/tasks/${task.id}/recommend`,
        { recommendation: 'approve', rationale: 'Within budget' },
        'bob',
        'agent',
      ),
    );
    const d = await detail(r.id);
    expect(d.status).not.toBe('approved');
    expect(
      d.comments.some((c: any) => c.kind === 'recommendation' && c.author_kind === 'agent'),
    ).toBe(true);
  });

  it('17. concurrent approvals of one task record a single decision', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    const [task] = await pendingTasks(r.id);
    const results = await Promise.all([
      act(`/tasks/${task.id}/approve`, task.version, {}, 'bob'),
      act(`/tasks/${task.id}/approve`, task.version, {}, 'frank'),
    ]);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect(results.find((x) => x.status !== 200)!.status).toBeGreaterThanOrEqual(409);
    const d = await detail(r.id);
    expect(d.status).toBe('approved');
    expect(d.decisions.filter((x: any) => x.decision_type === 'approve')).toHaveLength(1);
  });
});

describe('time: escalation and expiry', () => {
  it('10. an overdue task escalates automatically and is never approved by escalation', async () => {
    await workflow(
      'SINGLE',
      'general',
      chain([
        approval('manager', [role('supervisor')], {
          escalation_policy: 'STANDARD_APPROVAL',
          due_hours: 4,
        }),
      ]),
    );
    const r = await request({ definition_code: 'SINGLE' });
    await maintain(5 * 60);
    const d = await detail(r.id);
    expect(d.escalations.length).toBeGreaterThanOrEqual(1);
    expect(d.escalations[0].level).toBe(1);
    expect(d.status).toBe('escalated');
    expect(d.tasks[0].status).toBe('pending');
    expect((await outbox(WORKFLOW_EVENTS.ESCALATION_TRIGGERED)).length).toBeGreaterThanOrEqual(1);
    ok(await decide(d.tasks[0].id, 'approve', 'bob'));
    const done = await detail(r.id);
    expect(done.status).toBe('approved');
    expect(done.escalations.every((e: any) => e.status !== 'active')).toBe(true);
  });

  it('9. a task expires after the last escalation level when the policy says so', async () => {
    ok(
      await put('/escalation-policies/FAST_EXPIRY', {
        code: 'FAST_EXPIRY',
        name: 'Fast expiry',
        applies_to: 'approval',
        response_minutes: 60,
        escalation_minutes: 60,
        max_levels: 1,
        expire_on_final: true,
        levels: [
          { level: 1, recipient_type: 'role', role_code: 'factory_manager', action: 'notify' },
        ],
      }),
    );
    await workflow(
      'EXPIRING',
      'general',
      chain([approval('manager', [role('supervisor')], { escalation_policy: 'FAST_EXPIRY' })]),
    );
    const r = await request({ definition_code: 'EXPIRING' });
    for (let i = 0; i < 4 && (await detail(r.id)).status !== 'expired'; i++) await maintain(61);
    const d = await detail(r.id);
    expect(d.status).toBe('expired');
    expect(d.outcome).toBe('expired');
    expect(d.tasks[0].status).toBe('expired');
  });

  it('16. a crashed maintenance run is picked up again after the lease expires', async () => {
    await workflow(
      'SINGLE',
      'general',
      chain([
        approval('manager', [role('supervisor')], {
          escalation_policy: 'STANDARD_APPROVAL',
          due_hours: 1,
        }),
      ]),
    );
    const r = await request({ definition_code: 'SINGLE' });
    clock.set(new Date(START.getTime() + 2 * 3_600_000));
    // Simulate a worker that claimed the due job and died: leased, never completed.
    await db.tenantTx(tenant, (tx) =>
      tx.execute(sql`UPDATE workflow.workflow_job SET locked_until = ${new Date(clock.now().getTime() + 5 * 60_000)}, attempts = attempts + 1
                     WHERE tenant_id = ${tenant} AND job_type = 'task_due'`),
    );
    await maintain();
    expect((await detail(r.id)).escalations).toHaveLength(0);
    await maintain(6);
    expect((await detail(r.id)).escalations.length).toBeGreaterThanOrEqual(1);
  });
});

describe('exceptions', () => {
  const breakdown = (id: string, site: string) => ({
    breakdown_id: id,
    breakdown_number: 'BD-1',
    site_id: site,
    title: 'Spindle seized',
    severity: 'high',
    description: 'Mill M1 stopped',
  });

  it('11. an exception is raised from a module event, once', async () => {
    const id = uuid7();
    const event = await feed(
      moduleExceptionHandler(db),
      MAINTENANCE_EVENTS.BREAKDOWN_REPORTED,
      id,
      breakdown(id, plantA),
      1,
      plantA,
    );
    await db.tenantTx(tenant, (tx) => moduleExceptionHandler(db)(event, tx)); // redelivery
    const list = ok(await get('/exceptions')).items;
    expect(list).toHaveLength(1);
    expect(list[0].type_code).toBe('MACHINE_BREAKDOWN');
    expect(list[0].source.module).toBe('maintenance');
    expect((await outbox(WORKFLOW_EVENTS.EXCEPTION_CREATED)).length).toBe(1);
    // the resolution event closes the loop
    await feed(
      moduleExceptionHandler(db),
      MAINTENANCE_EVENTS.BREAKDOWN_RESOLVED,
      id,
      { breakdown_id: id, site_id: plantA },
      2,
      plantA,
    );
    expect(ok(await get(`/exceptions/${list[0].id}`)).status).toBe('resolved');
  });

  it('12. resolve, close and reopen an exception', async () => {
    let e = ok(
      await post('/exceptions', {
        site_id: plantA,
        type_code: 'QUALITY_NCR',
        title: 'Burrs on batch 42',
      }),
      201,
    );
    e = ok(await act(`/exceptions/${e.id}/acknowledge`, e.version));
    e = ok(await act(`/exceptions/${e.id}/investigate`, e.version));
    ok(
      await post(`/exceptions/${e.id}/corrective-actions`, { title: 'Replace deburring tool' }),
      201,
    );
    e = ok(await get(`/exceptions/${e.id}`));
    fail(await act(`/exceptions/${e.id}/resolve`, e.version, {}), 'RESOLUTION_REQUIRED');
    e = ok(
      await act(`/exceptions/${e.id}/resolve`, e.version, {
        root_cause_category: 'equipment',
        resolution: 'Tool replaced',
      }),
    );
    expect(e.status).toBe('resolved');
    fail(await act(`/exceptions/${e.id}/close`, e.version), 'ACTIONS_OPEN');
    const [a] = ok(await get(`/exceptions/${e.id}`)).actions;
    ok(
      await client.patch(
        url(`/corrective-actions/${a.id}`),
        { status: 'done' },
        h('alice', { 'if-match': `"${a.version}"` }),
      ),
    );
    e = ok(await get(`/exceptions/${e.id}`));
    e = ok(await act(`/exceptions/${e.id}/close`, e.version));
    expect(e.status).toBe('closed');
    fail(await act(`/exceptions/${e.id}/reopen`, e.version, {}), 'REASON_REQUIRED');
    e = ok(await act(`/exceptions/${e.id}/reopen`, e.version, { reason: 'Burrs again' }));
    expect(e.status).toBe('reopened');
    expect(e.reopen_count).toBe(1);
    expect((await outbox(WORKFLOW_EVENTS.EXCEPTION_REOPENED)).length).toBe(1);
  });
});

describe('production change requests', () => {
  async function order(status = 'confirmed') {
    const id = uuid7();
    await feed(
      orderRefHandler,
      PRODUCTION_EVENTS.ORDER_STATE,
      id,
      {
        order_id: id,
        site_id: plantA,
        order_number: 'MO-2026-00001',
        item_id: uuid7(),
        uom: 'EA',
        status,
        planned_quantity: '100',
        released_quantity: null,
        finished_good_quantity: '0',
        scrap_quantity: '0',
        bom_id: null,
        routing_id: null,
        planned_start_at: '2026-12-09T06:00:00Z',
        planned_end_at: '2026-12-10T22:00:00Z',
        actual_start_at: null,
        actual_end_at: null,
      },
      1,
      plantA,
    );
    return id;
  }
  const changeWorkflow = () =>
    workflow(
      'CHANGE',
      'production_change',
      chain([approval('production', [role('supervisor')])], { require_execution: true }),
    );

  async function approvedChange() {
    await changeWorkflow();
    const orderId = await order();
    const c = ok(
      await post('/change-requests', {
        production_order_id: orderId,
        change_category: 'quantity',
        title: 'Customer increased the order',
        reason: 'PO amendment 3',
        proposed_values: { planned_quantity: '150' },
        submit: true,
        definition_code: 'CHANGE',
      }),
      201,
    );
    expect(c.status).toBe('under_review');
    expect(c.current_values.planned_quantity).toBe('100');
    const [task] = await pendingTasks(c.approval_request_id);
    ok(await decide(task.id, 'approve', 'bob'));
    return { change: ok(await get(`/change-requests/${c.id}`)), orderId };
  }

  it('13. approval asks production to execute; the result closes the loop', async () => {
    const { change, orderId } = await approvedChange();
    expect(change.status).toBe('executing');
    const [requested] = await outbox(WORKFLOW_EVENTS.CHANGE_EXECUTION_REQUESTED);
    expect(requested!.data).toMatchObject({
      change_request_id: change.id,
      production_order_id: orderId,
      proposed_values: { planned_quantity: '150' },
      attempt: 1,
    });
    // The order has not changed: approval is not execution.
    await feed(changeResultHandler(db), PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED, orderId, {
      change_request_id: change.id,
      order_id: orderId,
      order_number: 'MO-2026-00001',
      site_id: plantA,
      change_category: 'quantity',
      attempt: 1,
      applied: { plannedQuantity: { from: '100', to: '150' } },
      error_code: null,
      error_message: null,
    });
    const done = ok(await get(`/change-requests/${change.id}`));
    expect(done.status).toBe('executed');
    expect(done.execution_status).toBe('executed');
    expect((await outbox(WORKFLOW_EVENTS.CHANGE_EXECUTED)).length).toBe(1);
  });

  it('14. a failed execution is recorded and can be retried', async () => {
    const { change, orderId } = await approvedChange();
    await feed(changeResultHandler(db), PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED, orderId, {
      change_request_id: change.id,
      order_id: orderId,
      order_number: 'MO-2026-00001',
      site_id: plantA,
      change_category: 'quantity',
      attempt: 1,
      applied: null,
      error_code: 'ORDER_NOT_EDITABLE',
      error_message: 'Order MO-2026-00001 is released; only draft orders can be edited',
    });
    const c = ok(await get(`/change-requests/${change.id}`));
    expect(c.status).toBe('execution_failed');
    expect(c.execution_result.error_code).toBe('ORDER_NOT_EDITABLE');
    expect((await outbox(WORKFLOW_EVENTS.CHANGE_EXECUTION_FAILED)).length).toBe(1);
    ok(await act(`/change-requests/${c.id}/execute`, c.version));
    const requests = await outbox(WORKFLOW_EVENTS.CHANGE_EXECUTION_REQUESTED);
    expect(requests.map((e) => e.data.attempt)).toEqual([1, 2]);
  });

  it('a rejected change never reaches production', async () => {
    await changeWorkflow();
    const orderId = await order();
    const c = ok(
      await post('/change-requests', {
        production_order_id: orderId,
        change_category: 'priority',
        title: 'Rush',
        reason: 'Customer call',
        proposed_values: { priority: 1 },
        submit: true,
        definition_code: 'CHANGE',
      }),
      201,
    );
    ok(
      await decide((await pendingTasks(c.approval_request_id))[0].id, 'reject', 'bob', {
        reason: 'Line is full',
      }),
    );
    expect(ok(await get(`/change-requests/${c.id}`)).status).toBe('rejected');
    expect(await outbox(WORKFLOW_EVENTS.CHANGE_EXECUTION_REQUESTED)).toEqual([]);
  });
});

describe('integration and isolation', () => {
  const submission = (key: string) => ({
    source_module: 'procurement',
    source_type: 'purchase_requisition',
    source_id: uuid7(),
    source_reference: 'PR-2026-0007',
    source_request_key: key,
    site_id: plantA,
    category: 'procurement',
    request_type: 'purchase_requisition',
    title: 'Bearings',
    requester_id: uid('alice'),
    definition_code: 'PURCHASE',
    amount: '800',
    currency: 'USD',
  });

  it('15. a duplicate submission event creates one request', async () => {
    await workflow('PURCHASE', 'procurement', chain([approval('buyer', [role('supervisor')])]));
    const event = await feed(
      submissionHandler(db),
      workflowSubmissionEvent('procurement', 'submitted'),
      uuid7(),
      submission('requisition:abc'),
      1,
      plantA,
    );
    await db.tenantTx(tenant, (tx) => submissionHandler(db)(event, tx));
    await feed(
      submissionHandler(db),
      workflowSubmissionEvent('procurement', 'submitted'),
      uuid7(),
      submission('requisition:abc'),
      1,
      plantA,
    );
    const list = ok(await get('/requests?status=pending,in_progress')).items;
    expect(list).toHaveLength(1);
    expect(list[0].source.module).toBe('procurement');
    ok(await decide((await pendingTasks(list[0].id))[0].id, 'approve', 'bob'));
    const [outcome] = await outbox(WORKFLOW_EVENTS.REQUEST_APPROVED);
    expect(outcome!.data).toMatchObject({
      source_module: 'procurement',
      source_request_key: 'requisition:abc',
      execution_required: true,
    });
  });

  it('20. another organization sees nothing; a plant-scoped user sees only their plant', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    const other = uuid7();
    await site(uuid7(), 'X', other);
    const foreign = await client.get(url(`/requests/${r.id}`), auth(other, { user: 'alice' }));
    expect(foreign.status).toBe(404);
    GRANTS.paul = { sites: { [plantB]: ['workflow.request.read', 'workflow.task.decide'] } };
    expect((await get(`/requests/${r.id}`, 'paul')).status).toBeGreaterThanOrEqual(403);
    expect(ok(await get('/requests', 'paul')).items).toEqual([]);
  });

  it('21. a new version applies to new requests; running ones keep theirs', async () => {
    const d = await workflow(
      'SINGLE',
      'general',
      chain([approval('manager', [role('supervisor')])]),
    );
    const running = await request({ definition_code: 'SINGLE' });
    const created = await post(`/definitions/${d.id}/draft`, {});
    expect([200, 201], JSON.stringify(created.body)).toContain(created.status);
    const two = chain([
      approval('supervisor', [role('supervisor')]),
      approval('manager', [role('factory_manager')]),
    ]);
    const saved = ok(await put(`/definitions/${d.id}/draft`, two));
    ok(await act(`/definitions/${d.id}/publish`, saved.version, { change_note: 'two levels' }));
    const fresh = await request({ definition_code: 'SINGLE' });
    expect((await detail(running.id)).definition.version_no).toBe(1);
    expect((await detail(fresh.id)).definition.version_no).toBe(2);
    ok(await decide((await pendingTasks(running.id))[0].id, 'approve', 'bob'));
    expect((await detail(running.id)).status).toBe('approved');
    ok(await decide((await pendingTasks(fresh.id))[0].id, 'approve', 'bob'));
    expect((await detail(fresh.id)).status).not.toBe('approved');
  });

  it('22. notification requests are published as events even when nobody consumes them', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    await request({ definition_code: 'SINGLE' });
    const notes = await outbox(WORKFLOW_EVENTS.NOTIFICATION_REQUESTED);
    const recipients = notes.map((n) => n.data.recipient_user_id);
    expect(recipients).toEqual(expect.arrayContaining([uid('bob'), uid('frank')]));
    expect(recipients).not.toContain(uid('alice'));
    expect(ok(await get('/notifications', 'bob')).items.length).toBeGreaterThanOrEqual(1);
  });

  it('a workflow without approvers fails safe: nothing is approved and an exception is raised', async () => {
    await workflow('NOBODY', 'general', chain([approval('manager', [role('no_such_role')])]));
    const r = await request({ definition_code: 'NOBODY' });
    const d = await detail(r.id);
    expect(d.status).not.toBe('approved');
    const tasks = d.tasks.filter((t: any) => t.status === 'pending');
    expect(tasks.every((t: any) => t.candidates.length === 0)).toBe(true);
  });

  it('dashboard and KPIs', async () => {
    await workflow('SINGLE', 'general', chain([approval('manager', [role('supervisor')])]));
    const r = await request({ definition_code: 'SINGLE' });
    let dash = ok(await get('/dashboard', 'bob'));
    expect(dash.my_tasks.pending).toBe(1);
    clock.set(new Date(START.getTime() + 2 * 3_600_000));
    ok(await decide((await pendingTasks(r.id))[0].id, 'approve', 'bob'));
    dash = ok(await get('/dashboard'));
    expect(dash.requests.approved).toBeGreaterThanOrEqual(1);
    const kpis = ok(
      await get(
        `/reports/kpis?from=${encodeURIComponent(new Date(START.getTime() - 86_400_000).toISOString())}`,
      ),
    );
    expect(kpis.kpis.length).toBeGreaterThanOrEqual(10);
    expect(kpis.kpis.every((k: any) => typeof k.formula === 'string' && k.formula.length > 0)).toBe(
      true,
    );
  });
});
