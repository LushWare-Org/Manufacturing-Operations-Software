/**
 * planning-service against a real PostgreSQL (plan §11.2): schema model, projections fed through
 * the consumers, calendars, production plans with approval, evaluation, a scheduling run, version
 * approval and publication with resource reservations, the Gantt chart, a machine downtime raising
 * an exception and a revision that reschedules around it, priority overrides, delay detection by
 * the maintenance job, plant isolation and the dashboard. Time is a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  INVENTORY_EVENTS,
  MACHINE_EVENTS,
  MAINTENANCE_EVENTS,
  PROCUREMENT_SUPPLY_CHANGED_EVENT,
  WORKFORCE_PLANNING_PROFILE_EVENT,
  MANUFACTURING_DEFINITION_EVENTS,
  ORGANIZATION_EVENTS,
  PLANNING_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCTION_EVENTS,
  RESOURCES_EVENTS,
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
import { createPlanningApp } from '../src/app';
import { runPlanningMaintenance } from '../src/application/maintenance';
import {
  availabilityHandler,
  bomRefHandler,
  itemRefHandler,
  machineRefHandler,
  machineStatusHandler,
  operationHandler,
  orderStateHandler,
  planningProfileHandler,
  routingRefHandler,
  siteRefHandler,
  supplyHandler,
  workCenterRefHandler,
  workOrderHandler,
  workstationStateHandler,
  workflowOutcomeHandler,
} from '../src/consumers';
import { PLANNING_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, planningSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
/** Monday 2026-12-07 05:00 UTC; the plant works Mon–Fri 06:00–22:00 UTC. */
const START = new Date('2026-12-07T05:00:00Z');
const clock = new FixedClock(START);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};

interface World {
  plantA: string;
  plantB: string;
  wc: string;
  m1: string;
  m2: string;
  product: string;
  steel: string;
  routing: string;
  bom: string;
  orders: string[];
}
let w: World;

const h = (user = 'alice', extra: Record<string, string> = {}) =>
  cmdHeaders(tenant, extra, { user });
const url = (path: string) => `/api/v1/planning${path}`;
const get = (path: string, user = 'alice') => client.get(url(path), auth(tenant, { user }));
const post = (path: string, body: object, user = 'alice') => client.post(url(path), body, h(user));
const act = (path: string, version: number, body: object = {}, user = 'alice') =>
  client.post(url(path), body, h(user, { 'if-match': `"${version}"` }));
const ok = <T = any>(res: { status: number; body: T }, status = 200): T => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const fail = (res: { status: number; body: any }, code: string) => {
  expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.code, JSON.stringify(res.body)).toBe(code);
};

async function feed(
  handler: EventHandler,
  type: string,
  id: string,
  data: object,
  options: { version?: number; siteId?: string | null } = {},
) {
  const event: CloudEvent = {
    ...stateEvent(type, tenant, id, data as Record<string, unknown>, options.version ?? 1),
    time: clock.now().toISOString(),
    siteid: options.siteId ?? null,
  };
  await db.tenantTx(tenant, (tx) => handler(event, tx));
}

async function outbox(type?: string): Promise<{ type: string; data: any }[]> {
  const r = await db.systemTx((tx) =>
    tx.execute(
      sql`SELECT type, data FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
    ),
  );
  return (r.rows as { type: string; data: any }[]).filter((e) => !type || e.type === type);
}

async function item(code: string, type: string) {
  const id = uuid7();
  await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, id, {
    item_id: id,
    code,
    name: code,
    item_type: type,
    base_uom: 'EA',
    tracking: 'none',
    procurement: type === 'raw' ? 'buy' : 'make',
    status: 'active',
  });
  return id;
}

async function machine(site: string, wc: string, code: string) {
  const id = uuid7();
  await feed(machineRefHandler, MACHINE_EVENTS.STATE, id, {
    machine_id: id,
    site_id: site,
    machine_code: code,
    name: code,
    category_id: uuid7(),
    work_center_id: wc,
    production_line_id: null,
    location_id: null,
    lifecycle_status: 'active',
    workstations: [],
  });
  return id;
}

async function order(
  site: string,
  number: string,
  product: string,
  routing: string,
  bom: string,
  qty: string,
  version = 1,
  status = 'confirmed',
) {
  const id = uuid7();
  await setOrder(id, site, number, product, routing, bom, qty, version, status);
  return id;
}

async function setOrder(
  id: string,
  site: string,
  number: string,
  product: string,
  routing: string,
  bom: string,
  qty: string,
  version: number,
  status: string,
  finished = '0',
) {
  await feed(
    orderStateHandler(db),
    PRODUCTION_EVENTS.ORDER_STATE,
    id,
    {
      order_id: id,
      site_id: site,
      order_number: number,
      item_id: product,
      uom: 'EA',
      status,
      planned_quantity: qty,
      released_quantity: null,
      finished_good_quantity: finished,
      scrap_quantity: '0',
      bom_id: bom,
      routing_id: routing,
      planned_start_at: null,
      planned_end_at: '2026-12-11T22:00:00Z',
      actual_start_at: null,
      actual_end_at: null,
    },
    { version, siteId: site },
  );
}

async function buildWorld(): Promise<World> {
  const plantA = uuid7();
  const plantB = uuid7();
  for (const [id, code] of [
    [plantA, 'PA'],
    [plantB, 'PB'],
  ] as const) {
    await feed(siteRefHandler, ORGANIZATION_EVENTS.SITE_STATE, id, {
      site_id: id,
      code,
      name: code,
      time_zone: 'UTC',
      status: 'active',
    });
  }
  const wc = uuid7();
  await feed(workCenterRefHandler, RESOURCES_EVENTS.WORK_CENTER_STATE, wc, {
    work_center_id: wc,
    site_id: plantA,
    code: 'MILL',
    name: 'Milling',
    status: 'active',
  });
  const m1 = await machine(plantA, wc, 'M1');
  const m2 = await machine(plantA, wc, 'M2');
  const product = await item('BRACKET', 'finished');
  const steel = await item('STEEL', 'raw');
  const routing = uuid7();
  const op10 = uuid7();
  const op20 = uuid7();
  await feed(routingRefHandler, MANUFACTURING_DEFINITION_EVENTS.ROUTING_STATE, routing, {
    routing_id: routing,
    item_id: product,
    site_id: plantA,
    routing_number: 'RT-1',
    revision: 1,
    name: 'Bracket',
    sequencing: 'sequential',
    status: 'active',
    effective_from: null,
    effective_to: null,
    operations: [
      {
        id: op10,
        operation_code: '10',
        sequence: 10,
        name: 'Cut',
        description: null,
        instructions: null,
        work_center_id: wc,
        workstation_id: null,
        setup_minutes: '30',
        run_minutes_per_unit: '3',
        is_mandatory: true,
        document_id: null,
      },
      {
        id: op20,
        operation_code: '20',
        sequence: 20,
        name: 'Drill',
        description: null,
        instructions: null,
        work_center_id: wc,
        workstation_id: null,
        setup_minutes: '15',
        run_minutes_per_unit: '2',
        is_mandatory: true,
        document_id: null,
      },
    ],
    dependencies: [{ predecessor_id: op10, successor_id: op20 }],
  });
  const bom = uuid7();
  await feed(bomRefHandler, MANUFACTURING_DEFINITION_EVENTS.BOM_STATE, bom, {
    bom_id: bom,
    item_id: product,
    site_id: plantA,
    bom_number: 'BOM-1',
    revision: 1,
    name: 'Bracket',
    bom_type: 'production',
    base_quantity: '1',
    status: 'active',
    effective_from: null,
    effective_to: null,
    lines: [
      {
        id: uuid7(),
        line_no: 10,
        component_item_id: steel,
        quantity: '2',
        uom: 'EA',
        scrap_percentage: '0',
        is_optional: false,
        consume_at_operation: null,
        issue_method: 'manual',
        alternatives: [],
      },
    ],
  });
  await feed(
    availabilityHandler,
    INVENTORY_EVENTS.STOCK_AVAILABILITY_CHANGED,
    steel,
    {
      site_id: plantA,
      item_id: steel,
      item_code: 'STEEL',
      base_uom: 'EA',
      on_hand: '150',
      reserved: '0',
      available: '150',
      restricted: '0',
    },
    { siteId: plantA },
  );
  const orders = [
    await order(plantA, 'PO-1', product, routing, bom, '40'),
    await order(plantA, 'PO-2', product, routing, bom, '50'),
  ];
  // Plant calendar: Mon–Fri 06:00–22:00 UTC, the default for the plant.
  ok(
    await post('/calendars', {
      site_id: plantA,
      code: 'STD',
      name: 'Two shifts',
      time_zone: 'UTC',
      is_default: true,
      shifts: [1, 2, 3, 4, 5].map((d) => ({
        day_of_week: d,
        start_time: '06:00',
        end_time: '22:00',
        break_minutes: 0,
      })),
    }),
    201,
  );
  return { plantA, plantB, wc, m1, m2, product, steel, routing, bom, orders };
}

/** Plan with both orders, submitted by alice and approved by bob. */
async function approvedPlan() {
  const plan = ok(
    await post('/production-plans', {
      site_id: w.plantA,
      name: 'Week 50',
      period_start: '2026-12-07',
      period_end: '2026-12-13',
      orders: w.orders.map((id) => ({ production_order_id: id, due_date: '2026-12-11' })),
    }),
    201,
  );
  expect(plan.status).toBe('draft');
  const submitted = ok(await act(`/production-plans/${plan.id}/submit`, plan.version));
  expect(submitted.status).toBe('submitted');
  const approved = ok(
    await act(`/production-plans/${plan.id}/approve`, submitted.version, {}, 'bob'),
  );
  expect(approved.status).toBe('approved');
  return approved;
}

/** Runs the scheduler for the plan and publishes the result (bob approves). */
async function publishedSchedule(planId: string) {
  const run = ok(await post('/scheduling-runs', { plan_id: planId }), 201);
  expect(run.status).toBe('completed');
  expect(run.unscheduled_count).toBe(0);
  let v = ok(await get(`/schedule-versions/${run.result_version_id}`));
  expect(v.status).toBe('draft');
  v = ok(await act(`/schedule-versions/${v.id}/submit`, v.version));
  expect(v.status).toBe('pending_approval');
  v = ok(await act(`/schedule-versions/${v.id}/approve`, v.version, {}, 'bob'));
  v = ok(await act(`/schedule-versions/${v.id}/publish`, v.version, {}, 'bob'));
  expect(v.status).toBe('published');
  return { run, version: v, scheduleId: run.schedule_id as string };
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
  const settings = planningSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createPlanningApp(settings, {
    db,
    clock,
    logger: !!process.env.PLAN_LOG,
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
  w = await buildWorld();
});

describe('schema, projections and configuration', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, PLANNING_TABLES)).toEqual([]);
  });

  it('lists resources, plannable orders and the calendar', async () => {
    const resources = ok(await get(`/resources?site_id=${w.plantA}`));
    expect(resources.map((r: any) => r.code)).toEqual(expect.arrayContaining(['M1', 'M2']));
    const plannable = ok(await get(`/orders/plannable?site_id=${w.plantA}`));
    expect(plannable.map((o: any) => o.order_number).sort()).toEqual(['PO-1', 'PO-2']);
    const calendars = ok(await get(`/calendars?site_id=${w.plantA}`));
    expect(calendars).toHaveLength(1);
    const policy = ok(await get('/policy'));
    expect(policy.require_version_approval).toBe(true);
  });
});

describe('production plans', () => {
  it('runs the approval workflow and evaluates capacity and materials', async () => {
    const plan = await approvedPlan();
    // Drafts may overlap, but an order is committed to one submitted plan only.
    const dup = ok(
      await post('/production-plans', {
        site_id: w.plantA,
        name: 'Duplicate',
        period_start: '2026-12-07',
        period_end: '2026-12-13',
        orders: [{ production_order_id: w.orders[0] }],
      }),
      201,
    );
    fail(await act(`/production-plans/${dup.id}/submit`, dup.version), 'ORDER_ALREADY_PLANNED');
    const evaluation = ok(await post(`/production-plans/${plan.id}/evaluate`, {}), 201);
    expect(evaluation.summary.orders).toBe(2);
    expect(evaluation.summary.operations).toBe(4);
    // 90 brackets × 2 steel = 180 required, 150 available → short
    const steel = evaluation.materials.find((m: any) => m.item.code === 'STEEL');
    expect(steel.required_quantity).toBe('180');
    expect(steel.shortage_quantity).toBe('30');
    const latest = ok(await get(`/production-plans/${plan.id}/evaluations/latest`));
    expect(latest.id).toBe(evaluation.id);
  });
});

describe('scheduling', () => {
  it('schedules, publishes with reservations and shows the Gantt chart', async () => {
    const plan = await approvedPlan();
    const { run, version, scheduleId } = await publishedSchedule(plan.id);
    expect(run.scheduled_count).toBe(4);
    const detail = ok(await get(`/schedule-versions/${version.id}`));
    const ops = detail.operations as any[];
    for (const o of ops) {
      expect(Date.parse(o.start_at)).toBeGreaterThanOrEqual(Date.parse('2026-12-07T06:00:00Z'));
      expect(o.resource.code).toMatch(/^M[12]$/);
    }
    // precedence per order
    for (const id of w.orders) {
      const mine = ops
        .filter((o) => o.production_order_id === id)
        .sort((a, b) => a.sequence - b.sequence);
      expect(Date.parse(mine[1].start_at)).toBeGreaterThanOrEqual(Date.parse(mine[0].end_at));
    }
    const reservations = ok(
      await get(`/resource-availability/reservations?schedule_id=${scheduleId}&status=active`),
    );
    expect(reservations.length).toBe(4);
    const gantt = ok(await get(`/schedules/${scheduleId}/gantt?view=machine`));
    expect(gantt.rows.length).toBeGreaterThan(0);
    const published = await outbox('mom.planning.schedule.published.v1');
    expect(published).toHaveLength(1);
    // The approver must hold the permission; a published version cannot be published again.
    fail(
      await act(`/schedule-versions/${version.id}/publish`, version.version, {}, 'bob'),
      'INVALID_STATE_TRANSITION',
    );
  });

  it('archives a published schedule: reservations released, one released event', async () => {
    const plan = await approvedPlan();
    const { scheduleId, version } = await publishedSchedule(plan.id);
    let schedule = ok(await get(`/schedules/${scheduleId}`));
    // A published schedule is archived, not cancelled (cancel is for drafts).
    fail(
      await act(`/schedules/${scheduleId}/cancel`, schedule.version, { reason: 'x' }, 'bob'),
      'INVALID_STATE_TRANSITION',
    );
    schedule = ok(await act(`/schedules/${scheduleId}/archive`, schedule.version, {}, 'bob'));
    expect(schedule.status).toBe('archived');
    expect(
      ok(await get(`/resource-availability/reservations?schedule_id=${scheduleId}&status=active`)),
    ).toHaveLength(0);
    const released = await outbox(PLANNING_EVENTS.SCHEDULE_RELEASED);
    expect(released).toHaveLength(1);
    expect(released[0]!.data).toEqual({
      schedule_id: scheduleId,
      schedule_number: schedule.schedule_number,
      site_id: w.plantA,
      status: 'archived',
      reason: null,
      published_version_id: version.id,
    });
  });

  it('raises a downtime exception and reschedules it with a revision', async () => {
    const plan = await approvedPlan();
    const { scheduleId, version } = await publishedSchedule(plan.id);
    const detail = ok(await get(`/schedule-versions/${version.id}`));
    const onM1 = (detail.operations as any[]).filter((o) => o.resource?.id === w.m1);
    expect(onM1.length).toBeGreaterThan(0);
    clock.set(new Date('2026-12-07T06:30:00Z'));
    await feed(
      machineStatusHandler(db),
      MACHINE_EVENTS.DOWNTIME_STARTED,
      w.m1,
      {
        machine_id: w.m1,
        machine_code: 'M1',
        status: 'faulted',
        reason: 'Spindle',
        affected_reservations: [],
      },
      { siteId: w.plantA },
    );
    const exceptions = ok(await get(`/exceptions?site_id=${w.plantA}&status=open`));
    const ex = exceptions.items.find((e: any) => e.exception_type === 'machine_downtime');
    expect(ex).toBeTruthy();
    expect((await outbox('mom.planning.schedule.at_risk.v1')).length).toBeGreaterThan(0);

    const revision = ok(
      await post(
        `/schedules/${scheduleId}/revisions`,
        {
          revision_type: 'machine_breakdown',
          reason: 'M1 spindle failure',
          exception_ids: [ex.id],
          blocked_resources: [
            { resource_id: w.m1, start_at: '2026-12-07T06:30:00Z', end_at: '2026-12-08T22:00:00Z' },
          ],
        },
        'alice',
      ),
      201,
    );
    const proposed = ok(await get(`/schedule-versions/${revision.proposed_version_id}`));
    for (const o of proposed.operations as any[]) {
      if (o.resource?.id === w.m1 && o.status === 'scheduled') {
        expect(
          Date.parse(o.start_at) >= Date.parse('2026-12-08T22:00:00Z') ||
            Date.parse(o.end_at) <= Date.parse('2026-12-07T06:30:00Z'),
        ).toBe(true);
      }
    }
    // Breakdown revisions need no approval: submit → approved → publish.
    let r = ok(await act(`/schedule-revisions/${revision.id}/submit`, revision.version));
    expect(r.status).toBe('approved');
    r = ok(await act(`/schedule-revisions/${revision.id}/publish`, r.version));
    expect(r.status).toBe('published');
    const schedule = ok(await get(`/schedules/${scheduleId}`));
    expect(schedule.published_version_id).toBe(revision.proposed_version_id);
    const after = ok(await get(`/exceptions/${ex.id}`));
    expect(after.status).toBe('resolved');
  });

  it('flags operations that did not start, and clears the flag when they do', async () => {
    const plan = await approvedPlan();
    const { version } = await publishedSchedule(plan.id);
    const first = (ok(await get(`/schedule-versions/${version.id}`)).operations as any[]).sort(
      (a, b) => Date.parse(a.start_at) - Date.parse(b.start_at),
    )[0];
    clock.set(new Date(Date.parse(first.start_at) + 2 * 3_600_000));
    let result = await runPlanningMaintenance(db, clock.now());
    expect(result.failures).toBe(0);
    expect(result.delaysRaised).toBeGreaterThan(0);
    expect((await outbox('mom.planning.schedule.delayed.v1')).length).toBe(1);
    // A second pass raises nothing new.
    result = await runPlanningMaintenance(db, clock.now());
    expect(result.delaysRaised).toBe(0);
    // Production starts the late operations: the delay clears.
    for (const o of ok(await get(`/schedule-versions/${version.id}`)).operations as any[]) {
      if (Date.parse(o.start_at) < clock.now().getTime()) {
        await feed(
          operationHandler,
          PRODUCTION_EVENTS.OPERATION_STARTED,
          uuid7(),
          {
            operation_id: uuid7(),
            order_id: o.production_order_id,
            operation_code: o.operation_code,
          },
          { siteId: w.plantA },
        );
      }
    }
    result = await runPlanningMaintenance(db, clock.now());
    expect(result.delaysResolved).toBeGreaterThan(0);
  });

  it('raises an exception when a scheduled order is cancelled', async () => {
    const plan = await approvedPlan();
    await publishedSchedule(plan.id);
    await setOrder(
      w.orders[0]!,
      w.plantA,
      'PO-1',
      w.product,
      w.routing,
      uuid7(),
      '40',
      2,
      'cancelled',
    );
    const list = ok(await get(`/exceptions?site_id=${w.plantA}&type=order_cancelled`));
    expect(list.items).toHaveLength(1);
  });
});

describe('priorities', () => {
  it('overrides with a reason and keeps the history', async () => {
    const id = w.orders[1]!;
    fail(
      await post(`/production-orders/${id}/priority`, { priority_level: 'critical', reason: '' }),
      'VALIDATION_FAILED',
    );
    const p = ok(
      await post(`/production-orders/${id}/priority`, {
        priority_level: 'critical',
        reason: 'Customer escalation',
      }),
    );
    expect(p.priority_level).toBe('critical');
    expect(p.manual_override).toBe(true);
    const history = ok(await get(`/production-orders/${id}/priority-history`));
    expect(history.length).toBeGreaterThan(0);
    const list = ok(await get(`/production-priorities?site_id=${w.plantA}`));
    expect(list[0].production_order.id).toBe(id);
  });
});

describe('security and reports', () => {
  it('keeps plants apart', async () => {
    await approvedPlan();
    GRANTS.eve = { sites: { [w.plantB]: ['planning.*'] } };
    const list = ok(await get(`/production-plans`, 'eve'));
    expect(list.items).toEqual([]);
    const res = await post(
      '/production-plans',
      { site_id: w.plantA, name: 'Not mine', period_start: '2026-12-07', period_end: '2026-12-13' },
      'eve',
    );
    expect(res.status).toBe(403);
  });

  it('serves the dashboard and KPIs', async () => {
    const plan = await approvedPlan();
    await publishedSchedule(plan.id);
    const d = ok(await get(`/dashboard?site_id=${w.plantA}`));
    expect(d.published_schedules).toBe(1);
    expect(d.scheduled_orders).toBe(2);
    expect(d.machine_utilization_pct).not.toBeNull();
    const k = ok(await get(`/reports/kpis?site_id=${w.plantA}`));
    expect(k.kpis.map((x: any) => x.key)).toContain('schedule_adherence');
  });
});

// -- scenarios of plan §11.2 not covered above ----------------------------------------------------
const put = (path: string, body: object, version: number, user = 'alice') =>
  client.put(url(path), body, h(user, { 'if-match': `"${version}"` }));
const T = (iso: string) => Date.parse(iso);
const overlap = (
  a: { start_at: string; end_at: string },
  b: { start_at: string; end_at: string },
) => T(a.start_at) < T(b.end_at) && T(b.start_at) < T(a.end_at);

/** A plan of the given orders, submitted by alice and approved by bob. */
async function planWith(orderIds: string[], name: string) {
  const plan = ok(
    await post('/production-plans', {
      site_id: w.plantA,
      name,
      period_start: '2026-12-07',
      period_end: '2026-12-13',
      orders: orderIds.map((id) => ({ production_order_id: id, due_date: '2026-12-11' })),
    }),
    201,
  );
  const submitted = ok(await act(`/production-plans/${plan.id}/submit`, plan.version));
  return ok(await act(`/production-plans/${plan.id}/approve`, submitted.version, {}, 'bob'));
}

const runFor = async (body: object) => ok(await post('/scheduling-runs', body), 201);
const versionOf = async (id: string) => ok(await get(`/schedule-versions/${id}`));
const runOrders = (orderIds: string[], strategy: object = {}) =>
  runFor({ site_id: w.plantA, production_order_ids: orderIds, strategy });

/** Submits (alice) and approves (bob) a draft version; returns it ready to publish. */
async function approveVersion(id: string) {
  let v = await versionOf(id);
  v = ok(await act(`/schedule-versions/${id}/submit`, v.version));
  return ok(await act(`/schedule-versions/${id}/approve`, v.version, {}, 'bob'));
}

/** Only M1 can be scheduled (M2 gets a non-schedulable capacity profile). */
async function onlyM1() {
  ok(
    await post('/capacity-profiles', {
      site_id: w.plantA,
      resource_type: 'machine',
      resource_id: w.m2,
      is_schedulable: false,
    }),
    201,
  );
}

async function profile(
  employeeId: string,
  skills: { code: string; level: number }[],
  roster: { start: string; end: string }[],
) {
  await feed(planningProfileHandler(db), WORKFORCE_PLANNING_PROFILE_EVENT, employeeId, {
    employee_id: employeeId,
    employment_status: 'active',
    primary_site_id: w.plantA,
    site_ids: [w.plantA],
    window_from: '2026-12-07T00:00:00Z',
    window_to: '2026-12-21T00:00:00Z',
    skills: skills.map((s) => ({
      skill_id: uuid7(),
      skill_code: s.code,
      level: s.level,
      valid_until: null,
    })),
    certifications: [],
    roster: roster.map((r) => ({
      site_id: w.plantA,
      shift_code: 'S1',
      starts_at: r.start,
      ends_at: r.end,
    })),
    unavailability: [],
    generated_at: clock.now().toISOString(),
  });
}

async function routingWith(
  code: string,
  ops: { code: string; seq: number; run: string; workstation?: string; wc?: string }[],
) {
  const id = uuid7();
  await feed(routingRefHandler, MANUFACTURING_DEFINITION_EVENTS.ROUTING_STATE, id, {
    routing_id: id,
    item_id: w.product,
    site_id: w.plantA,
    routing_number: code,
    revision: 1,
    name: code,
    sequencing: 'sequential',
    status: 'active',
    effective_from: null,
    effective_to: null,
    operations: ops.map((o) => ({
      id: uuid7(),
      operation_code: o.code,
      sequence: o.seq,
      name: `Op ${o.code}`,
      description: null,
      instructions: null,
      work_center_id: o.wc ?? w.wc,
      workstation_id: o.workstation ?? null,
      setup_minutes: '0',
      run_minutes_per_unit: o.run,
      is_mandatory: true,
      document_id: null,
    })),
    dependencies: [],
  });
  return id;
}

describe('bookings that become impossible (I §12.2)', () => {
  const openOf = async (type: string) =>
    ok(await get(`/exceptions?site_id=${w.plantA}&type=${type}`)).items.filter((e: any) =>
      ['open', 'acknowledged'].includes(e.status),
    );

  it('raises workstation_unavailable while a used workstation is out, once, and resolves it', async () => {
    // A work center without machines: its workstations execute the operations.
    const bench = uuid7();
    await feed(workCenterRefHandler, RESOURCES_EVENTS.WORK_CENTER_STATE, bench, {
      work_center_id: bench,
      site_id: w.plantA,
      code: 'ASSY',
      name: 'Assembly',
      status: 'active',
    });
    const ws = uuid7();
    const state = (availability: string, status = 'active') =>
      feed(workstationStateHandler(db), RESOURCES_EVENTS.WORKSTATION_STATE, ws, {
        workstation_id: ws,
        site_id: w.plantA,
        work_center_id: bench,
        production_line_id: null,
        code: 'BENCH-1',
        name: 'Bench 1',
        workstation_type: 'assembly',
        status,
        availability,
      });
    await state('available');
    const routing = await routingWith('RT-WS', [
      { code: '10', seq: 10, run: '2', workstation: ws, wc: bench },
    ]);
    const po = await order(w.plantA, 'PO-WS', w.product, routing, w.bom, '10');
    const run = await runOrders([po]);
    expect(run.unscheduled_count).toBe(0);
    const v = await approveVersion(run.result_version_id);
    ok(await act(`/schedule-versions/${v.id}/publish`, v.version, {}, 'bob'));
    const [op] = (await versionOf(v.id)).operations as any[];
    expect([op.resource_type, op.resource.id]).toEqual(['workstation', ws]);

    clock.set(new Date('2026-12-07T05:30:00Z'));
    await state('maintenance');
    let open = await openOf('workstation_unavailable');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      resource_type: 'workstation',
      resource: { id: ws, code: 'BENCH-1' },
      message: 'Workstation BENCH-1 is maintenance',
    });
    expect(open[0].affected_operation_ids).toEqual([op.id]);
    // Still out (another change of the same workstation): no second exception.
    await state('unavailable');
    expect(await openOf('workstation_unavailable')).toHaveLength(1);
    await state('available');
    expect(await openOf('workstation_unavailable')).toHaveLength(0);
    // An unused workstation going out raises nothing.
    const other = uuid7();
    await feed(workstationStateHandler(db), RESOURCES_EVENTS.WORKSTATION_STATE, other, {
      workstation_id: other,
      site_id: w.plantA,
      work_center_id: bench,
      production_line_id: null,
      code: 'BENCH-2',
      name: 'Bench 2',
      workstation_type: 'assembly',
      status: 'inactive',
      availability: 'available',
    });
    open = await openOf('workstation_unavailable');
    expect(open).toHaveLength(0);
  });

  it('raises workforce_shortage when booked crew will be away, and resolves it when withdrawn', async () => {
    ok(
      await post('/labor-requirements', {
        site_id: w.plantA,
        work_center_id: w.wc,
        skill_code: 'CNC',
        min_level: 2,
      }),
      201,
    );
    const operator = uuid7();
    const roster = [{ start: '2026-12-08T06:00:00Z', end: '2026-12-08T22:00:00Z' }];
    await profile(operator, [{ code: 'CNC', level: 3 }], roster);
    const run = await runOrders([w.orders[0]!], { labor_mode: 'hard' });
    const v = await approveVersion(run.result_version_id);
    ok(await act(`/schedule-versions/${v.id}/publish`, v.version, {}, 'bob'));
    const booked = ((await versionOf(v.id)).operations as any[]).map((o) => o.id).sort();

    const away = (unavailability: object[], at: string) => {
      clock.set(new Date(at));
      return feed(planningProfileHandler(db), WORKFORCE_PLANNING_PROFILE_EVENT, operator, {
        employee_id: operator,
        employment_status: 'active',
        primary_site_id: w.plantA,
        site_ids: [w.plantA],
        window_from: '2026-12-07T00:00:00Z',
        window_to: '2026-12-21T00:00:00Z',
        skills: [{ skill_id: uuid7(), skill_code: 'CNC', level: 3, valid_until: null }],
        certifications: [],
        roster: roster.map((r) => ({
          site_id: w.plantA,
          shift_code: 'S1',
          starts_at: r.start,
          ends_at: r.end,
        })),
        unavailability,
        generated_at: at,
      });
    };
    const sick = {
      type: 'absence',
      start_at: '2026-12-08T00:00:00Z',
      end_at: '2026-12-09T00:00:00Z',
    };
    await away([sick], '2026-12-07T06:00:00.000Z');
    const [ex] = await openOf('workforce_shortage');
    expect(ex).toMatchObject({
      resource_type: 'employee',
      resource: { id: operator },
      severity: 'high',
    });
    expect(ex.message).toMatch(/is unavailable \(absence\) while booked on scheduled operations/);
    expect([...ex.affected_operation_ids].sort()).toEqual(booked);
    // Redelivered, or an absence on a day without bookings: still one exception.
    await away(
      [sick, { type: 'leave', start_at: '2026-12-15T00:00:00Z', end_at: '2026-12-16T00:00:00Z' }],
      '2026-12-07T07:00:00.000Z',
    );
    expect(await openOf('workforce_shortage')).toHaveLength(1);
    // An older profile changes nothing; the absence withdrawn resolves it.
    await away([], '2026-12-07T06:30:00.000Z');
    expect(await openOf('workforce_shortage')).toHaveLength(1);
    await away([], '2026-12-07T08:00:00.000Z');
    expect(await openOf('workforce_shortage')).toHaveLength(0);
    const resolved = ok(await get(`/exceptions/${ex.id}`));
    expect(resolved).toMatchObject({ status: 'resolved', resolution: 'The absence was withdrawn' });
  });
});

describe('capacity and constraints (§11.2 scenarios 2, 3, 4, 6, 9, 10)', () => {
  it('queues competing orders on the one machine without overlaps (2, 8, 9)', async () => {
    await onlyM1();
    const run = await runOrders(w.orders);
    expect(run.unscheduled_count).toBe(0);
    const ops = ((await versionOf(run.result_version_id)).operations as any[]).sort(
      (a, b) => T(a.start_at) - T(b.start_at),
    );
    expect(ops).toHaveLength(4);
    for (const o of ops) expect(o.resource.id).toBe(w.m1);
    for (let i = 1; i < ops.length; i += 1) {
      expect(T(ops[i].start_at)).toBeGreaterThanOrEqual(T(ops[i - 1].end_at));
    }
    for (const id of w.orders) {
      const [op10, op20] = ops
        .filter((o) => o.production_order_id === id)
        .sort((a, b) => a.sequence - b.sequence);
      expect(T(op20.start_at)).toBeGreaterThanOrEqual(T(op10.end_at));
    }
    // The bottleneck shows up in the run summary.
    expect(run.summary.bottleneck_resource_id).toBe(w.m1);
  });

  it('runs parallel operations of one order at the same time on two machines (10)', async () => {
    const routing = await routingWith('RT-P', [
      { code: '10', seq: 10, run: '1' },
      { code: '20A', seq: 20, run: '6' },
      { code: '20B', seq: 20, run: '6' },
    ]);
    const id = await order(w.plantA, 'PO-P', w.product, routing, w.bom, '20');
    const run = await runOrders([id]);
    expect(run.unscheduled_count).toBe(0);
    const ops = (await versionOf(run.result_version_id)).operations as any[];
    const by = (code: string) => ops.find((o) => o.operation_code === code);
    const [op10, a, b] = [by('10'), by('20A'), by('20B')];
    expect(T(a.start_at)).toBeGreaterThanOrEqual(T(op10.end_at));
    expect(T(b.start_at)).toBeGreaterThanOrEqual(T(op10.end_at));
    expect(a.resource.id).not.toBe(b.resource.id);
    expect(overlap(a, b)).toBe(true);
  });

  it('waits for qualified labour in hard mode and only warns in warn mode (3)', async () => {
    ok(
      await post('/labor-requirements', {
        site_id: w.plantA,
        work_center_id: w.wc,
        skill_code: 'CNC',
        min_level: 2,
      }),
      201,
    );
    const operator = uuid7();
    // The only qualified operator works on Tuesday.
    await profile(
      operator,
      [{ code: 'CNC', level: 3 }],
      [{ start: '2026-12-08T06:00:00Z', end: '2026-12-08T22:00:00Z' }],
    );
    await profile(
      uuid7(),
      [{ code: 'CNC', level: 1 }],
      [{ start: '2026-12-07T06:00:00Z', end: '2026-12-11T22:00:00Z' }],
    );
    const hard = await runOrders([w.orders[0]!], { labor_mode: 'hard' });
    expect(hard.unscheduled_count).toBe(0);
    for (const o of (await versionOf(hard.result_version_id)).operations as any[]) {
      expect(T(o.start_at)).toBeGreaterThanOrEqual(T('2026-12-08T06:00:00Z'));
      expect(T(o.end_at)).toBeLessThanOrEqual(T('2026-12-08T22:00:00Z'));
      expect(o.labor.map((l: any) => l.employee_id)).toEqual([operator]);
    }
    // Published, the crew travels with each operation, so workforce can show the bookings.
    let hv = await versionOf(hard.result_version_id);
    hv = ok(await act(`/schedule-versions/${hv.id}/submit`, hv.version));
    hv = ok(await act(`/schedule-versions/${hv.id}/approve`, hv.version, {}, 'bob'));
    hv = ok(await act(`/schedule-versions/${hv.id}/publish`, hv.version, {}, 'bob'));
    expect(hv.status).toBe('published');
    const [pub] = await outbox(PLANNING_EVENTS.SCHEDULE_PUBLISHED);
    expect(pub!.data.operations.length).toBeGreaterThan(0);
    for (const o of pub!.data.operations) {
      expect(o.crew).toEqual([
        expect.objectContaining({ employee_id: operator, skill_code: 'CNC' }),
      ]);
      expect(T(o.crew[0].start_at)).toBeGreaterThanOrEqual(T(o.start_at));
      expect(T(o.crew[0].end_at)).toBeLessThanOrEqual(T(o.end_at));
    }
    const warn = await runOrders([w.orders[0]!], { labor_mode: 'warn' });
    const v = await versionOf(warn.result_version_id);
    const first = (v.operations as any[]).sort((a, b) => T(a.start_at) - T(b.start_at))[0];
    expect(T(first.start_at)).toBeLessThan(T('2026-12-08T06:00:00Z'));
    expect(first.constraint_flags).toContain('LABOR_SHORTAGE');
    expect(v.soft_conflicts).toBeGreaterThan(0);
    expect(v.hard_conflicts).toBe(0);
  });

  it('holds back short orders in hard material mode until supply arrives, and asks procurement (4)', async () => {
    // 150 steel for 40 + 50 brackets × 2: one order cannot be covered.
    const hard = await runOrders(w.orders, { material_mode: 'hard' });
    expect(hard.unscheduled_count).toBe(2);
    const detail = ok(await get(`/scheduling-runs/${hard.id}`));
    const unscheduled = detail.diagnostics.unscheduled as any[];
    expect(new Set(unscheduled.map((u) => u.reason_code))).toEqual(
      new Set(['MATERIAL_UNAVAILABLE']),
    );
    const shortOrder = unscheduled[0].production_order_id as string;
    expect(new Set(unscheduled.map((u) => u.production_order_id)).size).toBe(1);

    const warn = await runOrders(w.orders, { material_mode: 'warn' });
    expect(warn.unscheduled_count).toBe(0);
    const flagged = ((await versionOf(warn.result_version_id)).operations as any[]).filter(
      (o) => o.production_order_id === shortOrder,
    );
    expect(flagged.every((o) => o.constraint_flags.includes('MATERIAL_SHORT'))).toBe(true);

    // Procurement confirms 100 steel for Wednesday: the order now waits for it.
    const po = uuid7();
    await feed(supplyHandler, PROCUREMENT_SUPPLY_CHANGED_EVENT, po, {
      purchase_order_id: po,
      po_number: 'PUR-1',
      site_id: w.plantA,
      status: 'confirmed',
      supplier_code: 'ACME',
      supplier_name: 'Acme',
      lines: [
        {
          po_line_id: uuid7(),
          item_id: w.steel,
          uom: 'EA',
          outstanding_quantity: '100',
          expected_date: '2026-12-09',
        },
      ],
      generated_at: clock.now().toISOString(),
    });
    const later = await runOrders(w.orders, { material_mode: 'hard' });
    expect(later.unscheduled_count).toBe(0);
    for (const o of (await versionOf(later.result_version_id)).operations as any[]) {
      if (o.production_order_id === shortOrder) {
        expect(T(o.start_at)).toBeGreaterThanOrEqual(T('2026-12-09T00:00:00Z'));
      }
    }

    // The material check is a read: 200, nothing stored.
    const check = ok(
      await post('/material-planning/check', { site_id: w.plantA, production_order_ids: w.orders }),
    );
    expect(check.readiness).toHaveLength(2);

    // A planner asks procurement for the rest: one request event for procurement.
    ok(
      await post('/material-planning/procurement-requests', {
        site_id: w.plantA,
        item_id: w.steel,
        quantity: '30',
        need_date: '2026-12-09',
        production_order_ids: [shortOrder],
      }),
      201,
    );
    const requested = await outbox('mom.planning.material.procurement_requested.v1');
    expect(requested).toHaveLength(1);
    expect(requested[0]!.data).toMatchObject({
      item_id: w.steel,
      quantity: '30',
      production_order_ids: [shortOrder],
    });
  });

  it('raises a maintenance conflict, reschedules around the window and resolves it (6)', async () => {
    const plan = await approvedPlan();
    const { scheduleId, version } = await publishedSchedule(plan.id);
    const onM1 = ((await versionOf(version.id)).operations as any[])
      .filter((o) => o.resource?.id === w.m1)
      .sort((a, b) => T(a.start_at) - T(b.start_at));
    const target = onM1[0];
    const wo = uuid7();
    const workOrder = (status: string) => ({
      work_order_id: wo,
      wo_number: 'WO-1',
      site_id: w.plantA,
      machine_id: w.m1,
      title: 'Spindle service',
      status,
      category: 'preventive',
      planned_start_at: target.start_at,
      planned_end_at: target.end_at,
    });
    await feed(
      workOrderHandler(db),
      MAINTENANCE_EVENTS.WORK_ORDER_CREATED,
      wo,
      workOrder('scheduled'),
      { siteId: w.plantA },
    );
    const list = ok(await get(`/exceptions?site_id=${w.plantA}&type=maintenance_conflict`));
    expect(list.items).toHaveLength(1);
    expect(list.items[0].affected_operation_ids).toContain(target.id);

    // A full revision keeps M1 free during the maintenance window.
    const revision = ok(
      await post(`/schedules/${scheduleId}/revisions`, {
        revision_type: 'maintenance',
        scope: 'full',
        reason: 'Spindle service',
      }),
      201,
    );
    const proposed = await versionOf(revision.proposed_version_id);
    for (const o of proposed.operations as any[]) {
      if (o.resource?.id === w.m1) expect(overlap(o, target)).toBe(false);
    }
    expect(revision.impact.changed_operations).toBeGreaterThan(0);

    clock.set(new Date(START.getTime() + 60_000));
    await feed(
      workOrderHandler(db),
      MAINTENANCE_EVENTS.WORK_ORDER_COMPLETED,
      wo,
      workOrder('completed'),
      { siteId: w.plantA, version: 2 },
    );
    const after = ok(await get(`/exceptions/${list.items[0].id}`));
    expect(after.status).toBe('resolved');
  });
});

describe('changes after publication (§11.2 scenarios 7, 11, 12)', () => {
  it('simulates a priority change, then inserts an urgent order through an approved revision (7)', async () => {
    const plan = await approvedPlan();
    const { scheduleId, version } = await publishedSchedule(plan.id);
    const impact = ok(
      await post('/priority-impact-analysis', {
        schedule_id: scheduleId,
        changes: [{ production_order_id: w.orders[1], priority_level: 'critical' }],
      }),
    );
    expect(impact.base_version_id).toBe(version.id);
    expect(impact.comparison.orders.map((o: any) => o.order_number).sort()).toEqual([
      'PO-1',
      'PO-2',
    ]);
    // Simulation only: nothing changed.
    let schedule = ok(await get(`/schedules/${scheduleId}`));
    expect(schedule.versions).toHaveLength(1);

    const urgent = await order(w.plantA, 'PO-3', w.product, w.routing, w.bom, '10');
    ok(
      await post(`/production-orders/${urgent}/priority`, {
        priority_level: 'critical',
        reason: 'Customer line down',
      }),
    );
    const revision = ok(
      await post(`/schedules/${scheduleId}/revisions`, {
        revision_type: 'urgent_order',
        scope: 'full',
        reason: 'Rush order PO-3',
        add_order_ids: [urgent],
      }),
      201,
    );
    expect(revision.requires_approval).toBe(true);
    const proposed = await versionOf(revision.proposed_version_id);
    const rush = (proposed.operations as any[]).filter((o) => o.production_order_id === urgent);
    expect(rush).toHaveLength(2);
    expect(rush.every((o) => o.status === 'scheduled')).toBe(true);
    // Critical goes first: the rush order's first operation starts at the shift start.
    expect(Math.min(...rush.map((o) => T(o.start_at)))).toBe(T('2026-12-07T06:00:00Z'));

    let r = ok(await act(`/schedule-revisions/${revision.id}/submit`, revision.version));
    expect(r.status).toBe('pending_approval');
    r = ok(await act(`/schedule-revisions/${revision.id}/approve`, r.version, {}, 'bob'));
    r = ok(await act(`/schedule-revisions/${revision.id}/publish`, r.version, {}, 'bob'));
    expect(r.status).toBe('published');
    schedule = ok(await get(`/schedules/${scheduleId}`));
    expect(schedule.published_version_id).toBe(revision.proposed_version_id);
    const old = await versionOf(version.id);
    expect(old.status).toBe('superseded');
    // Changes against the base version are listed (12).
    const detail = ok(await get(`/schedule-revisions/${revision.id}`));
    expect(detail.changes.some((c: any) => c.change_type === 'added')).toBe(true);
    const reservations = ok(
      await get(`/resource-availability/reservations?schedule_id=${scheduleId}&status=active`),
    );
    expect(reservations).toHaveLength(6);
  });

  it('plans only the remaining quantity and work of a partly completed order (11)', async () => {
    // 25 of 40 already made, operation 10 done.
    await setOrder(
      w.orders[0]!,
      w.plantA,
      'PO-1',
      w.product,
      w.routing,
      w.bom,
      '40',
      2,
      'in_progress',
      '25',
    );
    await feed(
      operationHandler,
      PRODUCTION_EVENTS.OPERATION_COMPLETED,
      uuid7(),
      { operation_id: uuid7(), order_id: w.orders[0], operation_code: '10', good_quantity: '40' },
      { siteId: w.plantA },
    );
    const run = await runOrders([w.orders[0]!]);
    const ops = (await versionOf(run.result_version_id)).operations as any[];
    expect(ops.map((o) => o.operation_code)).toEqual(['20']);
    expect(ops[0].quantity).toBe('15');
    expect(Number(ops[0].run_minutes)).toBe(30);
    // A plan made now takes the remaining 15 by default; its run must not subtract the 25 again.
    const plan = await planWith([w.orders[0]!], 'Remainder');
    const detail = ok(await get(`/production-plans/${plan.id}`));
    expect(detail.orders[0].planned_quantity).toBe('15');
    const planned = await runFor({ plan_id: plan.id });
    const planOps = (await versionOf(planned.result_version_id)).operations as any[];
    expect(planOps.map((o) => [o.operation_code, o.quantity])).toEqual([['20', '15']]);
    const evaluation = ok(await post(`/production-plans/${plan.id}/evaluate`, {}), 201);
    const steel = evaluation.materials.find((m: any) => m.item.code === 'STEEL');
    expect(steel.required_quantity).toBe('30');
  });

  it('keeps started operations where they are when revising (11, 12)', async () => {
    const plan = await approvedPlan();
    const { scheduleId, version } = await publishedSchedule(plan.id);
    const first = ((await versionOf(version.id)).operations as any[]).sort(
      (a, b) => T(a.start_at) - T(b.start_at),
    )[0];
    clock.set(new Date(T(first.start_at) + 10 * 60_000));
    await feed(
      operationHandler,
      PRODUCTION_EVENTS.OPERATION_STARTED,
      uuid7(),
      {
        operation_id: uuid7(),
        order_id: first.production_order_id,
        operation_code: first.operation_code,
      },
      { siteId: w.plantA },
    );
    const revision = ok(
      await post(`/schedules/${scheduleId}/revisions`, {
        revision_type: 'machine_breakdown',
        scope: 'full',
        reason: 'Block the started machine for the rest of the day',
        blocked_resources: [
          {
            resource_id: first.resource.id,
            start_at: new Date(clock.now().getTime() + 60_000).toISOString(),
            end_at: '2026-12-07T22:00:00Z',
          },
        ],
      }),
      201,
    );
    const proposed = (await versionOf(revision.proposed_version_id)).operations as any[];
    const same = proposed.find((o) => o.op_key === first.op_key);
    expect(same.start_at).toBe(first.start_at);
    expect(same.resource.id).toBe(first.resource.id);
    expect(same.is_pinned).toBe(true);
  });
});

describe('concurrency, redelivery and separation of duties (§11.2 scenarios 13, 14)', () => {
  it('lets only one of two overlapping schedules publish (13)', async () => {
    await onlyM1();
    const a = await runFor({ plan_id: (await planWith([w.orders[0]!], 'A')).id });
    const b = await runFor({ plan_id: (await planWith([w.orders[1]!], 'B')).id });
    expect(a.schedule_id).not.toBe(b.schedule_id);
    const va = await approveVersion(a.result_version_id);
    const vb = await approveVersion(b.result_version_id);
    // Both were scheduled against an empty M1, so they overlap.
    const opsA = (await versionOf(va.id)).operations as any[];
    const opsB = (await versionOf(vb.id)).operations as any[];
    expect(opsA.some((x) => opsB.some((y) => overlap(x, y)))).toBe(true);

    const results = await Promise.all([
      act(`/schedule-versions/${va.id}/publish`, va.version, {}, 'bob'),
      act(`/schedule-versions/${vb.id}/publish`, vb.version, {}, 'bob'),
    ]);
    const won = results.filter((r) => r.status === 200);
    const lost = results.filter((r) => r.status !== 200);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.status).toBe(409);
    expect(['RESERVATION_CONFLICT', 'HARD_CONFLICTS']).toContain(lost[0]!.body.code);

    const reservations = ok(
      await get(`/resource-availability/reservations?site_id=${w.plantA}&status=active`),
    ) as any[];
    for (let i = 0; i < reservations.length; i += 1) {
      for (let j = i + 1; j < reservations.length; j += 1) {
        const [x, y] = [reservations[i], reservations[j]];
        if (x.resource.id === y.resource.id) expect(overlap(x, y)).toBe(false);
      }
    }
    expect(await outbox('mom.planning.schedule.published.v1')).toHaveLength(1);
    // The loser is told why when it tries again, and can be re-run around the winner.
    const loser = won[0]!.body.id === va.id ? vb : va;
    const again = await versionOf(loser.id);
    fail(
      await act(`/schedule-versions/${loser.id}/publish`, again.version, {}, 'bob'),
      'HARD_CONFLICTS',
    );
  });

  it('ignores redelivered and out-of-order events (14)', async () => {
    const plan = await approvedPlan();
    await publishedSchedule(plan.id);
    // The same downtime delivered twice raises one exception.
    clock.set(new Date('2026-12-07T06:30:00Z'));
    const downtime = {
      machine_id: w.m1,
      machine_code: 'M1',
      status: 'faulted',
      reason: 'Spindle',
      affected_reservations: [],
    };
    for (let i = 0; i < 2; i += 1) {
      await feed(machineStatusHandler(db), MACHINE_EVENTS.DOWNTIME_STARTED, w.m1, downtime, {
        siteId: w.plantA,
      });
    }
    const downtimes = ok(await get(`/exceptions?site_id=${w.plantA}&type=machine_downtime`));
    expect(downtimes.items).toHaveLength(1);
    // Cancellation (version 2) redelivered, then a stale version 1: still one exception, still cancelled.
    for (const [version, status] of [
      [2, 'cancelled'],
      [2, 'cancelled'],
      [1, 'confirmed'],
    ] as const) {
      await setOrder(
        w.orders[0]!,
        w.plantA,
        'PO-1',
        w.product,
        w.routing,
        w.bom,
        '40',
        version,
        status,
      );
    }
    const cancelled = ok(await get(`/exceptions?site_id=${w.plantA}&type=order_cancelled`));
    expect(cancelled.items).toHaveLength(1);
    const plannable = ok(
      await get(`/orders/plannable?site_id=${w.plantA}&include_planned=true`),
    ) as any[];
    expect(plannable.map((o) => o.order_number)).not.toContain('PO-1');
    // The same operation event twice: one progress row, the actual start unchanged.
    const opEvent = { operation_id: uuid7(), order_id: w.orders[1], operation_code: '10' };
    await feed(operationHandler, PRODUCTION_EVENTS.OPERATION_STARTED, uuid7(), opEvent, {
      siteId: w.plantA,
    });
    clock.set(new Date('2026-12-07T07:00:00Z'));
    await feed(operationHandler, PRODUCTION_EVENTS.OPERATION_STARTED, uuid7(), opEvent, {
      siteId: w.plantA,
    });
    const progress = await db.tenantTx(tenant, (tx) =>
      tx.execute(
        sql`SELECT actual_start_at FROM planning.operation_progress WHERE order_id = ${w.orders[1]}`,
      ),
    );
    expect(progress.rows).toHaveLength(1);
    expect(new Date(progress.rows[0]!.actual_start_at as string).toISOString()).toBe(
      '2026-12-07T06:30:00.000Z',
    );
  });

  it('enforces separation of duties when the policy asks for it', async () => {
    const policy = ok(await get('/policy'));
    ok(await put('/policy', { sod_submitter_cannot_approve: true }, policy.version));
    const plan = ok(
      await post('/production-plans', {
        site_id: w.plantA,
        name: 'SoD',
        period_start: '2026-12-07',
        period_end: '2026-12-13',
        orders: [{ production_order_id: w.orders[0] }],
      }),
      201,
    );
    const submitted = ok(await act(`/production-plans/${plan.id}/submit`, plan.version));
    fail(await act(`/production-plans/${plan.id}/approve`, submitted.version), 'SOD_VIOLATION');
    ok(await act(`/production-plans/${plan.id}/approve`, submitted.version, {}, 'bob'));

    const run = await runFor({ plan_id: plan.id });
    let v = await versionOf(run.result_version_id);
    v = ok(await act(`/schedule-versions/${v.id}/submit`, v.version));
    fail(await act(`/schedule-versions/${v.id}/approve`, v.version), 'SOD_VIOLATION');
  });

  it('hands plan approval to Workflow & Approval when the policy says so', async () => {
    const policy = ok(await get('/policy'));
    ok(await put('/policy', { approval_engine: 'workflow' }, policy.version));
    const submitPlan = async (name: string, orderId: string) => {
      const plan = ok(
        await post('/production-plans', {
          site_id: w.plantA,
          name,
          period_start: '2026-12-07',
          period_end: '2026-12-13',
          orders: [{ production_order_id: orderId }],
        }),
        201,
      );
      const submitted = ok(await act(`/production-plans/${plan.id}/submit`, plan.version));
      expect(submitted.status).toBe('submitted');
      expect(submitted.allowed_actions).not.toContain('approve');
      fail(
        await act(`/production-plans/${plan.id}/approve`, submitted.version, {}, 'bob'),
        'APPROVAL_IN_WORKFLOW',
      );
      const event = (await outbox('mom.planning.workflow_request.submitted.v1')).find(
        (e) => e.data.source_id === plan.id,
      );
      expect(event?.data).toMatchObject({ source_module: 'planning', category: 'planning' });
      return { plan, key: event!.data.source_request_key as string };
    };
    const outcome = (
      planId: string,
      key: string,
      result: string,
      reason: string | null = null,
    ) => ({
      request_id: uuid7(),
      request_number: 'WF-000001',
      source_module: 'planning',
      source_type: 'production_plan',
      source_id: planId,
      source_request_key: key,
      outcome: result,
      reason,
      decided_by: nameUuid('bob'),
      decided_at: clock.now().toISOString(),
    });

    const first = await submitPlan('WF approve', w.orders[0]!);
    const approved = 'mom.workflow.approval_request.approved.v1';
    await feed(
      workflowOutcomeHandler(db),
      approved,
      first.plan.id,
      outcome(first.plan.id, first.key, 'approved'),
    );
    expect(ok(await get(`/production-plans/${first.plan.id}`)).status).toBe('approved');
    await feed(
      workflowOutcomeHandler(db),
      approved,
      first.plan.id,
      outcome(first.plan.id, first.key, 'approved'),
    );
    expect(
      (await outbox('mom.planning.workflow_request.executed.v1')).map((e) => e.data.status),
    ).toEqual(['executed']);

    // Returned: the plan goes back to draft and the engine's request is withdrawn.
    const second = await submitPlan('WF return', w.orders[1]!);
    await feed(
      workflowOutcomeHandler(db),
      'mom.workflow.approval_request.returned.v1',
      second.plan.id,
      outcome(second.plan.id, second.key, 'returned', 'Split the week'),
    );
    expect(ok(await get(`/production-plans/${second.plan.id}`)).status).toBe('draft');
    const withdrawn = await outbox('mom.planning.workflow_request.withdrawn.v1');
    expect(withdrawn.map((e) => e.data.source_request_key)).toEqual([second.key]);
  });
});

/**
 * Browser fixtures (apps/web/e2e): opt-in, run with CAPTURE_BROWSER_FIXTURES=<output file>.
 * Builds a planning world with every kind of record the screens show, then records the real
 * response of each URL template in apps/web/e2e/fixtures/planning-urls.json (ids written as
 * `{name}`), so the browser tests replay exactly what the service returns.
 */
describe.runIf(Boolean(process.env.CAPTURE_BROWSER_FIXTURES))('browser fixtures', () => {
  it('captures the draft schedule behind the Gantt tests', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const out = path.join(path.dirname(process.env.CAPTURE_BROWSER_FIXTURES!), 'planning.json');
    const plan = await approvedPlan();
    const run = ok(await post('/scheduling-runs', { plan_id: plan.id }), 201);
    const versionId = run.result_version_id as string;
    const fixture = {
      plantA: w.plantA,
      machines: { m1: w.m1, m2: w.m2 },
      schedule: ok(await get(`/schedules/${run.schedule_id}`)),
      version: ok(await get(`/schedule-versions/${versionId}`)),
      gantt: ok(
        await get(`/schedules/${run.schedule_id}/gantt?version_id=${versionId}&view=machine`),
      ),
    };
    expect(fixture.version.status).toBe('draft');
    fs.writeFileSync(
      out,
      `${JSON.stringify(fixture, null, 2)}
`,
    );
  });

  it('captures the planning world', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const out = process.env.CAPTURE_BROWSER_FIXTURES!;
    const templates: string[] = JSON.parse(
      fs.readFileSync(path.join(path.dirname(out), 'planning-urls.json'), 'utf8'),
    );
    const plan = await approvedPlan();
    const { run, version, scheduleId } = await publishedSchedule(plan.id);
    const draftPlan = ok(
      await post('/production-plans', {
        site_id: w.plantA,
        name: 'Week 51',
        period_start: '2026-12-14',
        period_end: '2026-12-20',
        orders: [{ production_order_id: w.orders[0], due_date: '2026-12-18' }],
      }),
      201,
    );
    clock.set(new Date('2026-12-07T06:30:00Z'));
    await feed(
      machineStatusHandler(db),
      MACHINE_EVENTS.DOWNTIME_STARTED,
      w.m1,
      {
        machine_id: w.m1,
        machine_code: 'M1',
        status: 'faulted',
        reason: 'Spindle',
        affected_reservations: [],
      },
      { siteId: w.plantA },
    );
    const exception = ok(await get(`/exceptions?site_id=${w.plantA}&status=open`)).items.find(
      (e: any) => e.exception_type === 'machine_downtime',
    );
    const revision = ok(
      await post(`/schedules/${scheduleId}/revisions`, {
        revision_type: 'machine_breakdown',
        reason: 'M1 spindle failure',
        exception_ids: [exception.id],
        blocked_resources: [
          { resource_id: w.m1, start_at: '2026-12-07T06:30:00Z', end_at: '2026-12-08T22:00:00Z' },
        ],
      }),
      201,
    );
    const capacity = ok(
      await post('/capacity-plans', {
        site_id: w.plantA,
        name: 'Week 50 load',
        source_type: 'schedule_version',
        schedule_version_id: version.id,
        window_start: '2026-12-07',
        window_end: '2026-12-13',
      }),
      201,
    );
    ok(await act(`/capacity-plans/${capacity.id}/calculate`, capacity.version));
    const ids: Record<string, string> = {
      siteId: w.plantA,
      planId: plan.id,
      draftPlanId: draftPlan.id,
      runId: run.id,
      scheduleId,
      versionId: version.id,
      revisionId: revision.id,
      proposedVersionId: revision.proposed_version_id,
      exceptionId: exception.id,
      capacityPlanId: capacity.id,
      m1: w.m1,
      m2: w.m2,
      orderA: w.orders[0]!,
      orderB: w.orders[1]!,
      productId: w.product,
      steelId: w.steel,
    };
    const responses: Record<string, { status: number; body: unknown }> = {};
    for (const template of templates) {
      const concrete = template.replace(/\{(\w+)\}/g, (_, k: string) => ids[k] ?? `{${k}}`);
      const res = await get(concrete);
      responses[template] = { status: res.status, body: res.body };
    }
    // The two what-if checks (POST, nothing stored), keyed `POST <path>`.
    // A window on one of the published schedule's reservations: busy.
    const booked = ok(
      await get(`/resource-availability/reservations?site_id=${w.plantA}&status=active`),
    )[0];
    const busy = await post('/resource-availability/check', {
      site_id: w.plantA,
      resource_type: booked.resource_type,
      resource_id: booked.resource.id,
      start_at: booked.start_at,
      end_at: booked.end_at,
    });
    expect(busy.status).toBe(200);
    expect(busy.body.available).toBe(false);
    responses['POST /resource-availability/check'] = { status: busy.status, body: busy.body };
    const material = await post('/material-planning/check', {
      site_id: w.plantA,
      production_order_ids: [w.orders[0], w.orders[1]],
    });
    expect(material.status).toBe(200);
    responses['POST /material-planning/check'] = { status: material.status, body: material.body };
    fs.writeFileSync(out, `${JSON.stringify({ ids, responses }, null, 2)}\n`);
  });
});
