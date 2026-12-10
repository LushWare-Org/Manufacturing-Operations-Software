/**
 * cost-performance-service against a real PostgreSQL (plan §11.2): schema model, projections and
 * facts fed through the consumers, rate approval with separation of duties, an order costed from
 * material, labor and machine time, the downtime registry fed by machine status, machine-day OEE
 * against the calendar or the published schedule, an approved cost adjustment recalculated by the
 * maintenance job, allocation, periods, data quality, plant isolation, the finance integration events
 * and the insight detectors. Time is a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  FINANCE_EVENTS,
  INVENTORY_EVENTS,
  MACHINE_EVENTS,
  ORGANIZATION_EVENTS,
  PLANNING_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCTION_EVENTS,
  RESOURCES_EVENTS,
  WORKFORCE_EVENTS,
  type CloudEvent,
} from '@mom/contracts';
import { FixedClock, uuid7 } from '@mom/kernel';
import { Database, verifySchema, type EventHandler, type ServiceApp } from '@mom/service-kit';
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
import { createCostPerformanceApp } from '../src/app';
import { runCostPerformanceMaintenance } from '../src/application/maintenance';
import { OutboxSink, systemEnv, type Env } from '../src/application/events';
import {
  onFinanceCostAdjustment,
  onFinanceExchangeRate,
  onFinanceOverhead,
  onFinancePeriodClosed,
  onFinanceStandardCost,
} from '../src/application/finance';
import { onSchedulePublished, onScheduleReleased } from '../src/application/schedules';
import {
  employeeRefHandler,
  itemRefHandler,
  machineRefHandler,
  onMachineStatus,
  onOrderState,
  onProductionRecord,
  onStockMovement,
  onTaskCompleted,
  onWorkOrderState,
  siteRefHandler,
  workCenterRefHandler,
  workstationRefHandler,
} from '../src/consumers';
import { COST_PERFORMANCE_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { costPerformanceSettings, DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
/** Monday 2026-12-07 16:00 UTC: the shift (06:00–14:00 UTC) is over. */
const START = new Date('2026-12-07T16:00:00Z');
const DAY = '2026-12-07';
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
  ws: string;
  m1: string;
  product: string;
  steel: string;
  employee: string;
  order: string;
  workOrder: string;
}
let w: World;

const h = (user = 'alice', extra: Record<string, string> = {}) =>
  cmdHeaders(tenant, extra, { user });
const url = (path: string) => `/api/v1/cost-performance${path}`;
const get = (path: string, user = 'alice') => client.get(url(path), auth(tenant, { user }));
const post = (path: string, body: object, user = 'alice') => client.post(url(path), body, h(user));
const put = (path: string, body: object, user = 'alice') => client.put(url(path), body, h(user));
const act = (path: string, version: number, body: object = {}, user = 'alice') =>
  client.post(url(path), body, h(user, { 'if-match': `"${version}"` }));
const ok = <T = any>(res: { status: number; body: T }, status?: number): T => {
  if (status) expect(res.status, JSON.stringify(res.body)).toBe(status);
  else expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
};
const fail = (res: { status: number; body: any }, code: string) => {
  expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.code, JSON.stringify(res.body)).toBe(code);
};
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00Z`);

async function feed(
  handler: EventHandler,
  type: string,
  id: string,
  data: object,
  options: { version?: number; siteId?: string | null; time?: Date } = {},
) {
  const event: CloudEvent = {
    ...stateEvent(type, tenant, id, data as Record<string, unknown>, options.version ?? 1),
    time: (options.time ?? clock.now()).toISOString(),
    siteid: options.siteId ?? null,
  };
  await db.tenantTx(tenant, (tx) => handler(event, tx));
}

/** Feeds an application-level consumer function (the shape buildConsumers wraps). */
const handle =
  (fn: (env: Env, event: CloudEvent) => Promise<unknown>): EventHandler =>
  async (event, tx) => {
    const outbox = new OutboxSink();
    await fn(systemEnv(tx, event.tenantid, clock.now(), outbox.sink), event);
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      clock.now(),
    );
  };

async function outbox(type?: string): Promise<{ type: string; data: any }[]> {
  const r = await db.systemTx((tx) =>
    tx.execute(
      sql`SELECT type, data FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
    ),
  );
  return (r.rows as { type: string; data: any }[]).filter((e) => !type || e.type.includes(type));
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

async function status(
  machine: string,
  site: string,
  hhmm: string,
  to: string,
  from: string | null = null,
) {
  await feed(
    handle(onMachineStatus),
    MACHINE_EVENTS.STATUS_CHANGED,
    machine,
    {
      machine_id: machine,
      from,
      to,
      source_type: 'manual',
      reason_code_id: null,
      reason: null,
      workstation_ids: [],
    },
    { siteId: site, time: at(hhmm) },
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
  const ws = uuid7();
  await feed(workstationRefHandler, RESOURCES_EVENTS.WORKSTATION_STATE, ws, {
    workstation_id: ws,
    site_id: plantA,
    work_center_id: wc,
    production_line_id: null,
    code: 'WS1',
    name: 'Mill station 1',
    workstation_type: 'machining',
    status: 'active',
    availability: 'available',
  });
  const m1 = uuid7();
  await feed(machineRefHandler, MACHINE_EVENTS.STATE, m1, {
    machine_id: m1,
    site_id: plantA,
    machine_code: 'M1',
    name: 'Mill 1',
    category_id: uuid7(),
    work_center_id: wc,
    production_line_id: null,
    location_id: null,
    lifecycle_status: 'active',
    workstations: [{ workstation_id: ws, assignment_type: 'primary' }],
  });
  const product = await item('BRACKET', 'finished');
  const steel = await item('STEEL', 'raw');
  const employee = uuid7();
  await feed(employeeRefHandler, WORKFORCE_EVENTS.EMPLOYEE_STATE, employee, {
    employee_id: employee,
    employee_number: 'E-1',
    display_name: 'Olga Operator',
    employment_status: 'active',
    primary_site_id: plantA,
    site_ids: [plantA],
    category_kind: 'operator',
    job_title_id: null,
    department_id: null,
    user_id: null,
  });
  const order = uuid7();
  await feed(
    handle(onOrderState),
    PRODUCTION_EVENTS.ORDER_STATE,
    order,
    {
      order_id: order,
      site_id: plantA,
      order_number: 'PO-1',
      item_id: product,
      uom: 'EA',
      status: 'in_progress',
      planned_quantity: '100',
      released_quantity: '100',
      finished_good_quantity: '95',
      scrap_quantity: '5',
      bom_id: null,
      routing_id: null,
      planned_start_at: at('06:00').toISOString(),
      planned_end_at: at('14:00').toISOString(),
      actual_start_at: at('06:00').toISOString(),
      actual_end_at: null,
    },
    { siteId: plantA },
  );
  const workOrder = uuid7();
  const operation = uuid7();
  await feed(
    handle(onWorkOrderState),
    PRODUCTION_EVENTS.WORK_ORDER_STATE,
    workOrder,
    {
      work_order_id: workOrder,
      site_id: plantA,
      order_id: order,
      order_number: 'PO-1',
      operation_id: operation,
      work_order_number: 'WO-1',
      work_center_id: wc,
      workstation_id: ws,
      status: 'completed',
      planned_quantity: '100',
      planned_start_at: null,
      planned_end_at: null,
      actual_start_at: at('06:00').toISOString(),
      actual_end_at: at('14:00').toISOString(),
    },
    { siteId: plantA },
  );
  // machine: running 06–10, breakdown 10–11, running 11–14, idle after the shift
  await status(m1, plantA, '06:00', 'running');
  await status(m1, plantA, '10:00', 'unplanned_downtime', 'running');
  await status(m1, plantA, '11:00', 'running', 'unplanned_downtime');
  await status(m1, plantA, '14:00', 'idle', 'running');
  // material: 200 steel issued to the order, ledger value 1 000
  const movement = uuid7();
  await feed(
    handle(onStockMovement),
    INVENTORY_EVENTS.STOCK_ISSUED,
    movement,
    {
      movement_id: movement,
      movement_number: 'MV-1',
      movement_type: 'production_issue',
      site_id: plantA,
      is_reversal: false,
      production_order_id: order,
      machine_id: null,
      occurred_at: at('06:10').toISOString(),
      posted_at: at('06:10').toISOString(),
      lines: [],
      entries: [
        {
          item_id: steel,
          location_id: uuid7(),
          lot_id: null,
          stock_status: 'available',
          quantity: '-200',
          unit_cost: '5',
          value: '-1000',
          balance_after: '0',
        },
      ],
    },
    { siteId: plantA },
  );
  // output: 95 good, 5 scrap at the workstation
  const record = uuid7();
  await feed(
    handle(onProductionRecord),
    PRODUCTION_EVENTS.RECORD_RECORDED,
    record,
    {
      record_id: record,
      record_type: 'output',
      order_id: order,
      operation_id: operation,
      work_order_id: workOrder,
      workstation_id: ws,
      good_quantity: '95',
      scrap_quantity: '5',
      rework_quantity: '0',
      scrap_reason: null,
      occurred_at: at('13:30').toISOString(),
      reverses_record_id: null,
      operation_code: '10',
      item_id: product,
    },
    { siteId: plantA },
  );
  // labor: 8 hours of the operator on the work order
  const assignment = uuid7();
  await feed(
    handle(onTaskCompleted),
    WORKFORCE_EVENTS.TASK_COMPLETED,
    assignment,
    {
      assignment_id: assignment,
      employee_id: employee,
      task_source: 'production',
      work_order_id: workOrder,
      at: at('14:00').toISOString(),
      worked_minutes: 480,
    },
    { siteId: plantA },
  );
  return { plantA, plantB, wc, ws, m1, product, steel, employee, order, workOrder };
}

/** Creates a rate (alice), submits it and has bob approve it; alice may not approve her own. */
async function activeRate(
  kind: 'labor-rates' | 'machine-rates' | 'standard-costs',
  body: object,
  sod = false,
) {
  const draft = ok(await post(`/${kind}`, body), 201);
  expect(draft.status).toBe('draft');
  const submitted = ok(await act(`/${kind}/${draft.id}/submit`, draft.version));
  expect(submitted.status).toBe('pending_approval');
  if (sod) fail(await act(`/${kind}/${draft.id}/approve`, submitted.version), 'SOD_VIOLATION');
  const active = ok(await act(`/${kind}/${draft.id}/approve`, submitted.version, {}, 'bob'));
  expect(active.status).toBe('active');
  return active;
}

async function rates() {
  await activeRate(
    'labor-rates',
    { site_id: w.plantA, scope: 'site', regular_hourly: '20', effective_from: '2026-12-01' },
    true,
  );
  await activeRate('machine-rates', {
    site_id: w.plantA,
    scope: 'machine',
    scope_id: w.m1,
    method: 'hourly',
    operating_hourly: '50',
    energy_included: true,
    effective_from: '2026-12-01',
  });
  await activeRate('standard-costs', {
    site_id: w.plantA,
    item_id: w.product,
    material_per_unit: '10',
    labor_per_unit: '1.5',
    machine_per_unit: '3',
    effective_from: '2026-12-01',
  });
}

const calculate = async () =>
  ok(await post('/production-costs/calculate', { order_ids: [w.order], reason: 'test' }));

beforeAll(async () => {
  await migrateFresh({
    ownerUrl: URLS.owner,
    service: SERVICE,
    rolePrefix: ROLE_PREFIX,
    schemas: SCHEMAS,
    migrations: MIGRATIONS,
  });
  db = new Database({ appUrl: URLS.app, systemUrl: URLS.system });
  const settings = costPerformanceSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createCostPerformanceApp(settings, {
    db,
    clock,
    logger: !!process.env.CP_LOG,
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

describe('schema and configuration', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, COST_PERFORMANCE_TABLES)).toEqual([]);
  });

  it('serves the default policy, classification and KPI catalog', async () => {
    const policy = ok(await get('/policy'));
    expect(policy.base_currency).toBe('USD');
    const classes = ok(await get('/status-classifications'));
    expect(Array.isArray(classes)).toBe(true);
    const kpis = ok(await get('/kpi-definitions'));
    expect(kpis.map((k: any) => k.code)).toContain('oee');
    fail(await get(`/calendars/${w.plantA}`), 'CALENDAR_NOT_FOUND');
  });
});

describe('production order cost', () => {
  it('costs material, labor and machine time from the source facts', async () => {
    await rates();
    const result = await calculate();
    expect(result.runs).toHaveLength(1);
    const detail = ok(await get(`/production-costs/orders/${w.order}`));
    expect(Number(detail.actual.material)).toBe(1000);
    expect(Number(detail.actual.labor)).toBe(160); // 8 h × 20
    expect(Number(detail.actual.machine)).toBe(350); // 7 running hours × 50
    expect(Number(detail.actual.total)).toBe(1510);
    expect(detail.standard).not.toBeNull();
    expect(detail.lines.filter((l: any) => l.component === 'machine')[0].quantity).toMatch(/^7/);
    expect(detail.labor_masked).toBe(false);
    expect((await outbox('production_cost.calculated')).length).toBe(1);
    // the same inputs again: no new result
    await calculate();
    const history = ok(await get(`/production-costs/orders/${w.order}/history`));
    expect(history.filter((x: any) => x.is_current)).toHaveLength(1);
    const list = ok(await get(`/production-costs?site_id=${w.plantA}`));
    expect(list.items.map((o: any) => o.order_number)).toEqual(['PO-1']);
    const csv = await app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: 'GET',
        url: url(`/production-costs/export?site_id=${w.plantA}`),
        headers: auth(tenant, { user: 'alice' }),
      });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\r\n')[1]).toMatch(/^PO-1,BRACKET,/);
  });

  it('never prices missing rates as zero', async () => {
    await calculate();
    const detail = ok(await get(`/production-costs/orders/${w.order}`));
    expect(Number(detail.actual.material)).toBe(1000);
    expect(detail.completeness).not.toBe('complete');
    const codes = detail.issues.map((i: any) => i.code);
    expect(codes).toEqual(expect.arrayContaining(['MISSING_LABOR_RATE', 'MISSING_MACHINE_RATE']));
    const issues = ok(await get(`/data-quality-issues?site_id=${w.plantA}&status=open`));
    expect(issues.items.length).toBeGreaterThan(0);
  });

  it('applies an approved adjustment through the recalculation queue', async () => {
    await rates();
    await calculate();
    const draft = ok(
      await post('/cost-adjustments', {
        order_id: w.order,
        component: 'material',
        amount: '50',
        reason: 'Late scrap invoice',
      }),
      201,
    );
    const submitted = ok(await act(`/cost-adjustments/${draft.id}/submit`, draft.version));
    fail(await act(`/cost-adjustments/${draft.id}/approve`, submitted.version), 'SOD_VIOLATION');
    const approved = ok(
      await act(`/cost-adjustments/${draft.id}/approve`, submitted.version, {}, 'bob'),
    );
    expect(approved.status).toBe('approved');
    const result = await runCostPerformanceMaintenance(db, new Date(Date.now() + 3_600_000));
    expect(result.failures).toBe(0);
    const detail = ok(await get(`/production-costs/orders/${w.order}`));
    expect(Number(detail.actual.total)).toBe(1560);
    expect(detail.adjustments).toHaveLength(1);
  });

  it('allocates a cost pool by output and refuses without a basis', async () => {
    await rates();
    await calculate();
    const pool = ok(
      await post('/cost-pools', {
        site_id: w.plantA,
        pool_type: 'overhead',
        description: 'December rent',
        period_start: '2026-12-01',
        period_end: '2026-12-31',
        amount: '200',
      }),
      201,
    );
    const rule = ok(
      await post('/allocation-rules', {
        site_id: w.plantA,
        code: 'RENT',
        name: 'Rent by output',
        pool_type: 'overhead',
        driver: 'good_quantity',
      }),
      201,
    );
    const run = ok(await post('/allocation-runs', { pool_id: pool.id, rule_id: rule.id }));
    const runId = run.run?.id ?? run.id;
    const detail = ok(await get(`/allocation-runs/${runId}`));
    expect(detail.results).toHaveLength(1);
    expect(Number(detail.results[0].amount)).toBe(200);
    // the order picks the allocation up when it is recalculated (an overhead line in its unit)
    await drain();
    await calculate();
    const order = ok(await get(`/production-costs/orders/${w.order}`));
    expect(Number(order.actual.overhead)).toBe(200);
    expect(Number(order.actual.total)).toBe(1710);
    const overhead = order.lines.find((l: any) => l.component === 'overhead');
    expect(overhead).toMatchObject({ uom: 'EA', notes: 'allocated by good quantity' });
  });

  it('masks employee compensation and isolates plants', async () => {
    await rates();
    await calculate();
    GRANTS.carl = {
      sites: {
        [w.plantA]: [
          'cost_performance.cost.read',
          'cost_performance.cost_breakdown.read',
          'cost_performance.labor_cost.read',
        ],
      },
    };
    const masked = ok(await get(`/production-costs/orders/${w.order}`, 'carl'));
    expect(masked.labor_masked).toBe(true);
    expect(masked.lines.filter((l: any) => l.component === 'labor' && l.employee)).toHaveLength(0);
    GRANTS.eve = { sites: { [w.plantB]: ['cost_performance.cost.read'] } };
    const other = ok(await get('/production-costs', 'eve'));
    expect(other.items).toHaveLength(0);
  });
});

describe('machine performance and downtime', () => {
  it('registers downtime from machine status and refuses overlapping manual reports', async () => {
    const list = ok(await get(`/downtime-events?machine_id=${w.m1}`));
    expect(list.items).toHaveLength(1);
    const incident = list.items[0];
    expect(incident.source).toBe('resources');
    expect(incident.category).toBe('equipment_breakdown');
    expect(incident.ended_at).toBe(at('11:00').toISOString());
    fail(
      await post('/downtime-events', {
        site_id: w.plantA,
        machine_id: w.m1,
        started_at: at('10:15').toISOString(),
        ended_at: at('10:45').toISOString(),
        category: 'equipment_breakdown',
      }),
      'DOWNTIME_OVERLAP',
    );
    const one = ok(await get(`/downtime-events/${incident.id}`));
    const verified = ok(
      await act(`/downtime-events/${incident.id}/verify`, one.version, {}, 'bob'),
    );
    expect(verified.status).toBe('verified');
  });

  it('computes OEE for the machine-day against the shift calendar', async () => {
    ok(
      await put(`/calendars/${w.plantA}`, {
        name: 'Day shift',
        shifts: [1, 2, 3, 4, 5].map((d) => ({
          weekday: d,
          name: 'Day',
          start: '06:00',
          end: '14:00',
        })),
      }),
    );
    ok(
      await post('/ideal-cycle-times', {
        site_id: w.plantA,
        machine_id: w.m1,
        seconds_per_unit: '216',
        effective_from: '2026-12-01',
      }),
      201,
    );
    ok(await post('/machine-performance/calculate', { site_id: w.plantA, from: DAY, to: DAY }));
    const m = ok(await get(`/machine-performance/${w.m1}?from=${DAY}&to=${DAY}`));
    const day = m.periods.find((p: any) => p.bucket === 'day');
    expect(Number(day.planned_production_s ?? day.scheduled_s)).toBe(8 * 3600);
    expect(Number(day.operating_s)).toBe(7 * 3600);
    expect(Number(day.availability)).toBeCloseTo(7 / 8, 4);
    expect(Number(day.performance)).toBeCloseTo(6 / 7, 4);
    expect(Number(day.quality)).toBeCloseTo(0.95, 4);
    expect(Number(day.oee)).toBeCloseTo((7 / 8) * (6 / 7) * 0.95, 3);
    const oee = ok(await get(`/oee?site_id=${w.plantA}&from=${DAY}&to=${DAY}`));
    expect(Number(oee.oee)).toBeCloseTo((7 / 8) * (6 / 7) * 0.95, 3);
    const losses = ok(await get(`/oee/loss-analysis?site_id=${w.plantA}&from=${DAY}&to=${DAY}`));
    expect(losses.length).toBeGreaterThan(0);
  });
});

describe('periods', () => {
  it('closes and reopens a cost period (reopen needs a reason)', async () => {
    const p = ok(await post('/periods', { site_id: w.plantA, period: '2026-12' }), 201);
    const closed = ok(await act(`/periods/${p.id}/close`, p.version));
    expect(closed.status).toBe('closed');
    expect((await act(`/periods/${p.id}/reopen`, closed.version)).status).toBeGreaterThanOrEqual(
      400,
    );
    const reopened = ok(
      await act(`/periods/${p.id}/reopen`, closed.version, { reason: 'Late invoice' }),
    );
    expect(reopened.status).toBe('open');
  });
});

describe('dashboard', () => {
  it('summarizes costs and performance for the plant', async () => {
    await rates();
    await calculate();
    const d = ok(await get(`/dashboard?site_id=${w.plantA}&from=${DAY}&to=${DAY}`));
    expect(d).toBeTruthy();
    const kpis = ok(await get(`/kpis?site_id=${w.plantA}&from=${DAY}&to=${DAY}`));
    expect(Array.isArray(kpis)).toBe(true);
  });
});

/** Runs the maintenance job (recalculation queue) once everything queued is due. */
const drain = async () => {
  const r = await runCostPerformanceMaintenance(db, new Date(Date.now() + 3_600_000));
  const left = await db.systemTx((tx) =>
    tx.execute(
      sql`SELECT last_error FROM cost_performance.recalculation_request WHERE last_error IS NOT NULL`,
    ),
  );
  expect(left.rows, 'recalculations that failed').toEqual([]);
  expect(r.failures).toBe(0);
  expect(r.retried).toBe(0);
  return r;
};

describe('schedule-based planned time', () => {
  async function publish(version: number, ops: [string, string][]) {
    const scheduleId = '01a25800-0000-7000-8000-00000000c0de';
    await feed(
      handle(onSchedulePublished),
      PLANNING_EVENTS.SCHEDULE_PUBLISHED,
      scheduleId,
      {
        schedule_id: scheduleId,
        schedule_number: 'SCH-1',
        version_id: uuid7(),
        version_no: version,
        previous_version_id: null,
        revision_id: null,
        site_id: w.plantA,
        plan_id: null,
        operations: ops.map(([start, end], i) => ({
          scheduled_operation_id: uuid7(),
          production_order_id: w.order,
          order_number: 'PO-1',
          operation_code: '10',
          sequence: i,
          work_center_id: w.wc,
          resource_type: i === 0 ? 'machine' : 'workstation',
          resource_id: i === 0 ? w.m1 : w.ws,
          start_at: at(start).toISOString(),
          end_at: at(end).toISOString(),
          quantity: '100',
          crew: [],
        })),
      },
      { siteId: w.plantA },
    );
    return scheduleId;
  }

  it('takes planned time from the published schedule and falls back when it is released', async () => {
    ok(await put('/policy', { planned_time_basis: 'schedule' }, 'alice'));
    expect(ok(await get('/policy')).planned_time_basis).toBe('schedule');
    // scheduled 06–09 on the machine and 08–12 on its workstation: 06–12 = 6 h
    const scheduleId = await publish(1, [
      ['06:00', '09:00'],
      ['08:00', '12:00'],
    ]);
    ok(await post('/machine-performance/calculate', { site_id: w.plantA, from: DAY, to: DAY }));
    let m = ok(await get(`/machine-performance/${w.m1}?from=${DAY}&to=${DAY}`));
    let d = m.periods.find((p: any) => p.bucket === 'day');
    expect(Number(d.scheduled_s)).toBe(6 * 3600);
    // running 06–10 and 11–12 inside the schedule, the breakdown 10–11 is the loss
    expect(Number(d.operating_s)).toBe(5 * 3600);
    expect(Number(d.availability)).toBeCloseTo(5 / 6, 4);
    const oee = ok(await get(`/oee?site_id=${w.plantA}&from=${DAY}&to=${DAY}`));
    expect(oee.methodology.planned_time_basis).toBe('schedule');
    expect(oee.methodology.formulas.scheduled_time).toMatch(/published schedule/);

    // an older version delivered late changes nothing; a newer one replaces the operations
    await publish(0, [['00:00', '23:00']]);
    await publish(2, [['06:00', '10:00']]);
    await drain();
    m = ok(await get(`/machine-performance/${w.m1}?from=${DAY}&to=${DAY}`));
    d = m.periods.find((p: any) => p.bucket === 'day');
    expect(Number(d.scheduled_s)).toBe(4 * 3600);

    // released: the day is no longer covered, the status basis is used and said so
    await feed(
      handle(onScheduleReleased),
      PLANNING_EVENTS.SCHEDULE_RELEASED,
      scheduleId,
      {
        schedule_id: scheduleId,
        schedule_number: 'SCH-1',
        site_id: w.plantA,
        status: 'cancelled',
        reason: 'Replanned',
        published_version_id: null,
      },
      { siteId: w.plantA },
    );
    await drain();
    m = ok(await get(`/machine-performance/${w.m1}?from=${DAY}&to=${DAY}`));
    d = m.periods.find((p: any) => p.bucket === 'day');
    expect(Number(d.scheduled_s)).not.toBe(4 * 3600);
    const issues = ok(await get(`/data-quality-issues?site_id=${w.plantA}&status=open`));
    expect(issues.items.map((i: any) => i.code)).toContain('NO_SCHEDULE');
    // the machine-day's run records the basis it fell back to, and lists the issue as its own
    const fallbackRun = ok(await get(`/calculation-runs/${d.run_id}`));
    expect(fallbackRun.inputs.planned_time_basis).toBe('status');
    expect(fallbackRun.inputs.schedules).toEqual([]);
    const runIssues = ok(await get(`/data-quality-issues?run_id=${d.run_id}`));
    expect(runIssues.items.map((i: any) => i.code)).toContain('NO_SCHEDULE');
    expect(runIssues.items.every((i: any) => i.run_id === d.run_id)).toBe(true);
    // a late publish of the released schedule does not revive it
    await publish(3, [['06:00', '10:00']]);
    await drain();
    m = ok(await get(`/machine-performance/${w.m1}?from=${DAY}&to=${DAY}`));
    d = m.periods.find((p: any) => p.bucket === 'day');
    expect(Number(d.scheduled_s)).not.toBe(4 * 3600);
  });
});

describe('finance integration (§8.4)', () => {
  const financeEvent = (
    fn: (env: Env, event: CloudEvent) => Promise<unknown>,
    type: string,
    data: object,
  ) => feed(handle(fn), type, uuid7(), data, { siteId: null });
  const list = (body: any) => (Array.isArray(body) ? body : body.items);

  it('takes exchange rates, standard costs, adjustments, overhead and period closings from finance', async () => {
    await rates();
    await calculate();
    const before = ok(await get(`/production-costs/orders/${w.order}`));

    // exchange rate: one per pair and day, redelivery updates
    for (const rate of ['1.1', '1.2']) {
      await financeEvent(onFinanceExchangeRate, FINANCE_EVENTS.EXCHANGE_RATE_UPDATED, {
        rate_id: 'FX-2026-12-01',
        from_currency: 'EUR',
        to_currency: 'USD',
        rate,
        effective_date: '2026-12-01',
      });
    }
    const fx = ok(await get('/exchange-rates')).filter((r: any) => r.from_currency === 'EUR');
    expect(fx).toHaveLength(1);
    expect(fx[0].rate).toBe('1.2');
    expect(fx[0].source).toBe('finance:FX-2026-12-01');

    // standard cost: the manual one ends the day before, finance's is active and finance-owned
    const standard = {
      standard_cost_id: 'STD-BRACKET-2026-12',
      site_id: w.plantA,
      item_id: w.product,
      currency: 'USD',
      material_per_unit: '12',
      labor_per_unit: '1.5',
      machine_per_unit: '3',
      effective_from: '2026-12-05',
    };
    await financeEvent(onFinanceStandardCost, FINANCE_EVENTS.STANDARD_COST_UPDATED, standard);
    await financeEvent(onFinanceStandardCost, FINANCE_EVENTS.STANDARD_COST_UPDATED, standard);
    const standards = list(ok(await get(`/standard-costs?site_id=${w.plantA}`)));
    const fin = standards.filter((s: any) => s.source === 'finance');
    expect(fin).toHaveLength(1);
    expect(fin[0].status).toBe('active');
    expect(fin[0].allowed_actions).toEqual([]);
    const manual = standards.find((s: any) => s.source === 'manual');
    expect(manual.effective_to).toBe('2026-12-04');
    fail(await act(`/standard-costs/${fin[0].id}/retire`, fin[0].version), 'FINANCE_OWNED');
    expect((await outbox('cost_rate.activated')).length).toBeGreaterThanOrEqual(4);

    // posted adjustment: approved on arrival, idempotent on the posting id
    const posting = {
      posting_id: 'JE-77',
      order_id: w.order,
      component: 'material',
      amount: '25',
      currency: 'USD',
      reason: 'Freight invoice',
    };
    await financeEvent(onFinanceCostAdjustment, FINANCE_EVENTS.COST_ADJUSTMENT_POSTED, posting);
    await financeEvent(onFinanceCostAdjustment, FINANCE_EVENTS.COST_ADJUSTMENT_POSTED, posting);
    const adjustments = ok(await get(`/cost-adjustments?order_id=${w.order}`)).items;
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0]).toMatchObject({
      status: 'approved',
      source: 'finance',
      allowed_actions: [],
    });
    fail(
      await act(`/cost-adjustments/${adjustments[0].id}/reverse`, adjustments[0].version, {
        reason: 'x',
      }),
      'FINANCE_OWNED',
    );
    await drain();
    const after = ok(await get(`/production-costs/orders/${w.order}`));
    expect(Number(after.actual.total)).toBe(1535);
    // the standard follows finance's per-unit values (16.5 instead of 14.5)
    expect(Number(after.standard.total) / Number(before.standard.total)).toBeCloseTo(
      16.5 / 14.5,
      6,
    );

    // overhead: an open pool, a corrected posting replaces its amount
    const overhead = {
      posting_id: 'OH-2026-12',
      site_id: w.plantA,
      pool_type: 'facility',
      description: 'December facility costs',
      period_start: '2026-12-01',
      period_end: '2026-12-31',
      amount: '900',
      currency: 'USD',
    };
    await financeEvent(onFinanceOverhead, FINANCE_EVENTS.OVERHEAD_POSTED, overhead);
    await financeEvent(onFinanceOverhead, FINANCE_EVENTS.OVERHEAD_POSTED, {
      ...overhead,
      amount: '950',
    });
    const pools = ok(await get(`/cost-pools?site_id=${w.plantA}`)).filter(
      (p: any) => p.source === 'finance',
    );
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({
      amount: '950',
      status: 'open',
      source_reference: 'OH-2026-12',
    });

    // period closed by finance (created on the fly)
    await financeEvent(onFinancePeriodClosed, FINANCE_EVENTS.PERIOD_CLOSED, {
      site_id: w.plantA,
      period: '2026-11',
      reason: 'Month-end',
    });
    const periods = ok(await get(`/periods?site_id=${w.plantA}`));
    expect(periods.find((p: any) => p.period === '2026-11').status).toBe('closed');
    expect((await outbox('cost_period.closed')).length).toBe(1);
  });

  it('refuses a posting for an order it does not know yet (retried, never dropped)', async () => {
    await expect(
      financeEvent(onFinanceCostAdjustment, FINANCE_EVENTS.COST_ADJUSTMENT_POSTED, {
        posting_id: 'JE-78',
        order_id: uuid7(),
        component: 'material',
        amount: '5',
        currency: 'USD',
        reason: 'Freight',
      }),
    ).rejects.toThrow(/not synchronized/);
  });
});

/** An earlier order of the product: 100 good for 1 000 of material, on `onDay`. */
async function earlierOrder(n: number, onDay: string) {
  const order = uuid7();
  const t = (hhmm: string) => new Date(`${onDay}T${hhmm}:00Z`);
  await feed(
    handle(onOrderState),
    PRODUCTION_EVENTS.ORDER_STATE,
    order,
    {
      order_id: order,
      site_id: w.plantA,
      order_number: `PO-H${n}`,
      item_id: w.product,
      uom: 'EA',
      status: 'completed',
      planned_quantity: '100',
      released_quantity: '100',
      finished_good_quantity: '100',
      scrap_quantity: '0',
      bom_id: null,
      routing_id: null,
      planned_start_at: t('06:00').toISOString(),
      planned_end_at: t('08:00').toISOString(),
      actual_start_at: t('06:00').toISOString(),
      actual_end_at: t('08:00').toISOString(),
    },
    { siteId: w.plantA, time: t('06:00') },
  );
  const movement = uuid7();
  await feed(
    handle(onStockMovement),
    INVENTORY_EVENTS.STOCK_ISSUED,
    movement,
    {
      movement_id: movement,
      movement_number: `MV-H${n}`,
      movement_type: 'production_issue',
      site_id: w.plantA,
      is_reversal: false,
      production_order_id: order,
      machine_id: null,
      occurred_at: t('06:30').toISOString(),
      posted_at: t('06:30').toISOString(),
      lines: [],
      entries: [
        {
          item_id: w.steel,
          location_id: uuid7(),
          lot_id: null,
          stock_status: 'available',
          quantity: '-200',
          unit_cost: '5',
          value: String(-(1000 + n * 10)),
          balance_after: '0',
        },
      ],
    },
    { siteId: w.plantA, time: t('06:30') },
  );
  const rec = uuid7();
  await feed(
    handle(onProductionRecord),
    PRODUCTION_EVENTS.RECORD_RECORDED,
    rec,
    {
      record_id: rec,
      record_type: 'output',
      order_id: order,
      operation_id: uuid7(),
      work_order_id: uuid7(),
      workstation_id: null,
      good_quantity: '100',
      scrap_quantity: '0',
      rework_quantity: '0',
      scrap_reason: null,
      occurred_at: t('07:30').toISOString(),
      reverses_record_id: null,
      operation_code: '10',
      item_id: w.product,
    },
    { siteId: w.plantA, time: t('07:30') },
  );
  return order;
}

describe('insights', () => {
  it('flags an order far above its item history, with evidence, and lets people decide', async () => {
    await rates();
    const history: string[] = [];
    for (let n = 1; n <= 6; n += 1)
      history.push(await earlierOrder(n, `2026-11-${String(n + 10).padStart(2, '0')}`));
    ok(
      await post('/production-costs/calculate', {
        order_ids: [...history, w.order],
        reason: 'test',
      }),
    );
    const detected = ok(await post('/insights/detect', { site_id: w.plantA, on: DAY }));
    expect(detected.detected).toBeGreaterThanOrEqual(1);
    expect(detected.by_kind.unit_cost_outlier).toBe(1);
    // detecting again refreshes, never duplicates
    const again = ok(await post('/insights/detect', { site_id: w.plantA, on: DAY }));
    expect(again.detected).toBe(0);
    const page = ok(await get(`/insights?site_id=${w.plantA}&kind=unit_cost_outlier`));
    expect(page.items).toHaveLength(1);
    const insight = page.items[0];
    expect(insight).toMatchObject({
      kind: 'unit_cost_outlier',
      source: 'detector',
      subject_type: 'production_order',
      subject_id: w.order,
      subject_label: 'PO-1',
      status: 'open',
      metric: 'cost_per_unit',
      allowed_actions: ['acknowledge', 'dismiss', 'resolve'],
    });
    expect(Number(insight.score)).toBeGreaterThan(3.5);
    expect(insight.evidence.map((e: any) => e.label)).toContain('Median of earlier orders');
    expect(insight.suggested_action.href).toBe(`/cost-performance/production-costs/${w.order}`);
    expect((await outbox('insight.detected')).length).toBeGreaterThanOrEqual(1);

    // people decide; dismissing needs a reason; agents may submit but not decide
    const one = ok(await get(`/insights/${insight.id}`));
    fail(await act(`/insights/${insight.id}/dismiss`, one.version), 'REASON_REQUIRED');
    const acked = ok(await act(`/insights/${insight.id}/acknowledge`, one.version));
    expect(acked.status).toBe('acknowledged');
    const agent = {
      ...auth(tenant, { user: 'pricing-agent', kind: 'agent' }),
      'idempotency-key': uuid7(),
    };
    const submitted = ok(
      await client.post(
        url('/insights'),
        {
          site_id: w.plantA,
          subject_type: 'item',
          subject_id: w.steel,
          title: 'Steel supplier raised list prices',
          rationale: 'The supplier price list effective 2027-01-01 is 8 % higher.',
          evidence: [{ label: 'Price list', value: 'PL-2027' }],
          confidence: '0.7',
        },
        agent,
      ),
      201,
    );
    expect(submitted).toMatchObject({ kind: 'agent_observation', source: 'agent', status: 'open' });
    const refused = await client.post(
      url(`/insights/${submitted.id}/acknowledge`),
      {},
      {
        ...agent,
        'idempotency-key': uuid7(),
        'if-match': `"${submitted.version}"`,
      },
    );
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('AGENT_CANNOT_APPROVE');

    // a reader without cost rights does not see cost insights
    GRANTS.pete = { sites: { [w.plantA]: ['cost_performance.performance.read'] } };
    const perf = ok(await get(`/insights?site_id=${w.plantA}`, 'pete'));
    expect(perf.items.filter((i: any) => i.kind === 'unit_cost_outlier')).toHaveLength(0);
  });

  it('runs the detectors once per plant-day from the maintenance job', async () => {
    const r = await drain();
    expect(r.insights).toBe(0);
    const evaluated = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT count(*)::int AS n FROM cost_performance.insight_detection WHERE tenant_id = ${tenant}`,
      ),
    );
    expect((evaluated.rows[0] as { n: number }).n).toBe(2);
  });
});

/**
 * Browser fixture (apps/web/e2e/fixtures/cost-performance-world.json), opt-in: run with
 * CAPTURE_BROWSER_FIXTURES=<any file in that folder>. A plant with costed orders (one far above its
 * item's history), rates and standards, a calendar, an OEE day with a breakdown, allocation, a
 * pending and a finance-posted adjustment, periods, a finance exchange rate and insights; then the
 * response of every GET the cost & performance screens make (templates in cost-performance-urls.json).
 */
describe.runIf(Boolean(process.env.CAPTURE_BROWSER_FIXTURES))(
  'cost & performance screens world',
  () => {
    it('captures the screens world', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const dir = path.dirname(process.env.CAPTURE_BROWSER_FIXTURES!);
      const templates: string[] = JSON.parse(
        fs.readFileSync(path.join(dir, 'cost-performance-urls.json'), 'utf8'),
      );
      await rates();
      ok(
        await put(`/calendars/${w.plantA}`, {
          name: 'Day shift',
          shifts: [1, 2, 3, 4, 5].map((d) => ({
            weekday: d,
            name: 'Day',
            start: '06:00',
            end: '14:00',
          })),
        }),
      );
      ok(
        await post('/ideal-cycle-times', {
          site_id: w.plantA,
          machine_id: w.m1,
          seconds_per_unit: '216',
          effective_from: '2026-12-01',
        }),
        201,
      );
      const history: string[] = [];
      for (let n = 1; n <= 6; n += 1) {
        history.push(await earlierOrder(n, `2026-11-${String(n + 10).padStart(2, '0')}`));
      }
      ok(
        await post('/production-costs/calculate', {
          order_ids: [...history, w.order],
          reason: 'fixture',
        }),
      );
      ok(await post('/machine-performance/calculate', { site_id: w.plantA, from: DAY, to: DAY }));
      // allocation
      const pool = ok(
        await post('/cost-pools', {
          site_id: w.plantA,
          pool_type: 'overhead',
          description: 'December rent',
          period_start: '2026-12-01',
          period_end: '2026-12-31',
          amount: '200',
        }),
        201,
      );
      const rule = ok(
        await post('/allocation-rules', {
          site_id: w.plantA,
          code: 'RENT',
          name: 'Rent by output',
          pool_type: 'overhead',
          driver: 'good_quantity',
        }),
        201,
      );
      const run = ok(await post('/allocation-runs', { pool_id: pool.id, rule_id: rule.id }));
      // adjustments: one waiting for approval, one posted by finance
      const draft = ok(
        await post('/cost-adjustments', {
          order_id: w.order,
          component: 'material',
          amount: '50',
          reason: 'Late scrap invoice',
        }),
        201,
      );
      ok(await act(`/cost-adjustments/${draft.id}/submit`, draft.version));
      const finance = (
        fn: (env: Env, event: CloudEvent) => Promise<unknown>,
        type: string,
        data: object,
      ) => feed(handle(fn), type, uuid7(), data, { siteId: null });
      await finance(onFinanceCostAdjustment, FINANCE_EVENTS.COST_ADJUSTMENT_POSTED, {
        posting_id: 'JE-77',
        order_id: w.order,
        component: 'material',
        amount: '25',
        currency: 'USD',
        reason: 'Freight invoice',
      });
      await finance(onFinanceOverhead, FINANCE_EVENTS.OVERHEAD_POSTED, {
        posting_id: 'OH-2026-12',
        site_id: w.plantA,
        pool_type: 'facility',
        description: 'December facility costs (finance)',
        period_start: '2026-12-01',
        period_end: '2026-12-31',
        amount: '900',
        currency: 'USD',
      });
      await finance(onFinanceExchangeRate, FINANCE_EVENTS.EXCHANGE_RATE_UPDATED, {
        rate_id: 'FX-2026-12-01',
        from_currency: 'EUR',
        to_currency: 'USD',
        rate: '1.08',
        effective_date: '2026-12-01',
      });
      await finance(onFinancePeriodClosed, FINANCE_EVENTS.PERIOD_CLOSED, {
        site_id: w.plantA,
        period: '2026-11',
        reason: 'Month-end',
      });
      ok(await post('/periods', { site_id: w.plantA, period: '2026-12' }), 201);
      await drain();
      // insights: the detectors on the day, and an agent's observation
      ok(await post('/insights/detect', { site_id: w.plantA, on: DAY }));
      ok(
        await client.post(
          url('/insights'),
          {
            site_id: w.plantA,
            subject_type: 'item',
            subject_id: w.steel,
            severity: 'info',
            title: 'Steel supplier announced higher list prices',
            rationale:
              'The supplier price list effective 2027-01-01 is 8 % higher than the current one.',
            evidence: [{ label: 'Price list', value: 'PL-2027' }],
            confidence: '0.7',
          },
          { ...auth(tenant, { user: 'pricing-agent', kind: 'agent' }), 'idempotency-key': uuid7() },
        ),
        201,
      );

      const ids: Record<string, string> = {
        siteId: w.plantA,
        orderId: w.order,
        machineId: w.m1,
        productId: w.product,
        steelId: w.steel,
        poolId: pool.id,
        ruleId: rule.id,
        allocationRunId: run.run?.id ?? run.id,
      };
      // the runs behind the order and the machine-day, opened from their screens
      const orderCost = await get(`/production-costs/orders/${w.order}`);
      ids.orderRunId = (orderCost.body as { run: { id: string } }).run.id;
      const machineDays = await get(
        `/machine-performance/${w.m1}?site_id=${w.plantA}&from=${DAY}&to=${DAY}&bucket=day`,
      );
      ids.machineRunId = (machineDays.body as { periods: { run_id: string }[] }).periods[0]!.run_id;
      const runList = await get(`/calculation-runs?site_id=${w.plantA}`);
      ids.firstRunId = (runList.body as { items: { id: string }[] }).items[0]!.id;
      const responses: Record<string, { status: number; body: unknown }> = {};
      for (const template of templates) {
        const concrete = template.replace(/\{(\w+)\}/g, (_, k: string) => ids[k] ?? `{${k}}`);
        const res = await get(concrete);
        expect(res.status, `${template}: ${JSON.stringify(res.body)}`).toBe(200);
        responses[template] = { status: res.status, body: res.body };
      }
      fs.writeFileSync(
        path.join(dir, 'cost-performance-world.json'),
        `${JSON.stringify({ ids, responses }, null, 2)}\n`,
      );
    });
  },
);
