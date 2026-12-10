/**
 * production-service against a real PostgreSQL (docs/DEV_SECTIONS/B §4–5):
 * the full order lifecycle with the quantity model (output, scrap, rework, resolution,
 * reversal), snapshots with phantom expansion, completion rules, concurrency and
 * idempotency, plant and organization isolation (HTTP and RLS), permissions,
 * integrity enforced by the database itself, and the published planning schedule
 * projected beside production's own planned dates.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  MANUFACTURING_DEFINITION_EVENTS,
  ORGANIZATION_EVENTS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCTION_EVENTS,
  RESOURCES_EVENTS,
  WORKFLOW_EVENTS,
  WORKFLOW_TOPICS,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { Database, nameUuid, verifySchema, type ServiceApp } from '@mom/service-kit';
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
import { createProductionApp } from '../src/app';
import {
  PLANNING_CONSUMER,
  WORKFLOW_CONSUMER,
  bomRefHandler,
  buildConsumers,
  itemRefHandler,
  releaseOutcomeHandler,
  routingRefHandler,
  siteRefHandler,
  workCenterRefHandler,
  workstationRefHandler,
} from '../src/consumers';
import { PRODUCTION_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, productionSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};

interface World {
  plantA: string;
  plantB: string;
  items: Record<string, string>;
  wc: Record<string, string>;
  ws: Record<string, string>;
  bom: string;
  routing: string;
  ops: { op10: string; op20: string };
}
let w: World;

const h = (extra: Record<string, string> = {}, user?: string) =>
  cmdHeaders(tenant, extra, user ? { user } : {});
const ifMatch = (version: number, user?: string) => h({ 'if-match': `"${version}"` }, user);
const get = async (path: string, user?: string) =>
  (await client.get(`/api/v1${path}`, auth(tenant, user ? { user } : {}))).body;

async function feed(
  handler: (e: any, tx: any) => Promise<void>,
  type: string,
  id: string,
  data: object,
) {
  await db.tenantTx(tenant, (tx) =>
    handler(stateEvent(type, tenant, id, data as Record<string, unknown>), tx),
  );
}

async function buildWorld(): Promise<World> {
  const plantA = uuid7();
  const plantB = uuid7();
  for (const [id, code] of [
    [plantA, 'PA'],
    [plantB, 'PB'],
  ]) {
    await feed(siteRefHandler, ORGANIZATION_EVENTS.SITE_STATE, id!, {
      site_id: id,
      code,
      name: code,
      time_zone: 'UTC',
      status: 'active',
    });
  }
  const items: Record<string, string> = {};
  for (const [code, type, procurement] of [
    ['PUMP', 'finished', 'make'],
    ['CASING', 'semi_finished', 'make'],
    ['MOTOR', 'component', 'buy'],
    ['BOLT', 'raw', 'buy'],
    ['KIT', 'component', 'make'],
    ['WASHER', 'raw', 'buy'],
  ] as const) {
    items[code] = uuid7();
    await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, items[code], {
      item_id: items[code],
      code,
      name: code,
      item_type: type,
      base_uom: 'EA',
      tracking: 'none',
      procurement,
      status: 'active',
    });
  }
  const wc: Record<string, string> = {};
  for (const [code, site] of [
    ['MACH', plantA],
    ['ASSY', plantA],
    ['FAR', plantB],
  ] as const) {
    wc[code] = uuid7();
    await feed(workCenterRefHandler, RESOURCES_EVENTS.WORK_CENTER_STATE, wc[code], {
      work_center_id: wc[code],
      site_id: site,
      code,
      name: code,
      status: 'active',
    });
  }
  const ws: Record<string, string> = {};
  for (const [code, center] of [
    ['CNC-1', 'MACH'],
    ['CNC-2', 'MACH'],
    ['ASM-1', 'ASSY'],
  ] as const) {
    ws[code] = uuid7();
    await feed(workstationRefHandler, RESOURCES_EVENTS.WORKSTATION_STATE, ws[code], {
      workstation_id: ws[code],
      site_id: plantA,
      work_center_id: wc[center],
      production_line_id: null,
      code,
      name: code,
      workstation_type: 'machining',
      status: 'active',
      availability: 'available',
    });
  }
  const line = (n: number, item: string, quantity: string, scrap = '0') => ({
    id: uuid7(),
    line_no: n,
    component_item_id: items[item],
    quantity,
    uom: 'EA',
    scrap_percentage: scrap,
    is_optional: false,
    consume_at_operation: n === 10 ? '0010' : null,
    issue_method: 'backflush',
    alternatives: [],
  });
  const kitBom = uuid7();
  await feed(bomRefHandler, MANUFACTURING_DEFINITION_EVENTS.BOM_STATE, kitBom, {
    bom_id: kitBom,
    item_id: items.KIT,
    site_id: null,
    bom_number: 'BOM-KIT',
    revision: 1,
    name: 'Kit (phantom)',
    bom_type: 'phantom',
    base_quantity: '1',
    status: 'active',
    effective_from: null,
    effective_to: null,
    lines: [line(10, 'WASHER', '2')],
  });
  const bom = uuid7();
  await feed(bomRefHandler, MANUFACTURING_DEFINITION_EVENTS.BOM_STATE, bom, {
    bom_id: bom,
    item_id: items.PUMP,
    site_id: null,
    bom_number: 'BOM-PUMP',
    revision: 1,
    name: 'Pump',
    bom_type: 'production',
    base_quantity: '1',
    status: 'active',
    effective_from: null,
    effective_to: null,
    lines: [
      line(10, 'CASING', '1'),
      line(20, 'MOTOR', '1'),
      line(30, 'BOLT', '4', '5'),
      line(40, 'KIT', '1'),
    ],
  });
  const routing = uuid7();
  const ops = { op10: uuid7(), op20: uuid7() };
  const op = (
    id: string,
    code: string,
    seq: number,
    center: string,
    station: string,
    setup: string,
    run: string,
  ) => ({
    id,
    operation_code: code,
    sequence: seq,
    name: code,
    description: null,
    instructions: `Do ${code}`,
    work_center_id: wc[center],
    workstation_id: ws[station],
    setup_minutes: setup,
    run_minutes_per_unit: run,
    is_mandatory: true,
    document_id: null,
  });
  await feed(routingRefHandler, MANUFACTURING_DEFINITION_EVENTS.ROUTING_STATE, routing, {
    routing_id: routing,
    item_id: items.PUMP,
    site_id: null,
    routing_number: 'RT-PUMP',
    revision: 1,
    name: 'Pump',
    sequencing: 'sequential',
    status: 'active',
    effective_from: null,
    effective_to: null,
    operations: [
      op(ops.op10, '0010', 10, 'MACH', 'CNC-1', '30', '2'),
      op(ops.op20, '0020', 20, 'ASSY', 'ASM-1', '0', '5'),
    ],
    dependencies: [{ predecessor_id: ops.op10, successor_id: ops.op20 }],
  });
  return { plantA, plantB, items, wc, ws, bom, routing, ops };
}

/** Drizzle wraps driver errors: match the message or its cause. */
const deniedBy = (re: RegExp) => (e: any) =>
  re.test(String(e?.message)) || re.test(String(e?.cause?.message));

async function act(path: string, version: number, body: object = {}, user?: string) {
  return client.post(`/api/v1${path}`, body, ifMatch(version, user));
}

/** Create → confirm → plan → release a pump order in plant A. */
async function releasedOrder(quantity = '100') {
  const created = await client.post(
    '/api/v1/production-orders',
    {
      site_id: w.plantA,
      item_id: w.items.PUMP,
      planned_quantity: quantity,
      planned_start_at: new Date().toISOString(),
      planned_end_at: new Date(Date.now() + 86_400_000).toISOString(),
    },
    h(),
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  let order = created.body;
  for (const action of ['confirm', 'plan', 'release']) {
    const res = await act(`/production-orders/${order.id}/${action}`, order.version);
    expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
    order = res.body;
  }
  const workOrders = await get(`/production-orders/${order.id}/work-orders`);
  const byCode = Object.fromEntries(workOrders.map((x: any) => [x.operation_code, x]));
  return { order, wo10: byCode['0010'], wo20: byCode['0020'] };
}

async function record(woId: string, body: object, user?: string) {
  return client.post(`/api/v1/work-orders/${woId}/records`, body, h({}, user));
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
  const settings = productionSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createProductionApp(settings, {
    db,
    logger: !!process.env.PROD_LOG,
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
  w = await buildWorld();
});

describe('production order lifecycle', () => {
  it('runs the pump order end to end with scrap, rework, reversal and a short close', async () => {
    // -- create, confirm (snapshot), plan, release ---------------------------------------------
    const created = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantA, item_id: w.items.PUMP, planned_quantity: '100' },
      h(),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      status: 'draft',
      bom: { number: 'BOM-PUMP', revision: 1 },
      routing: { number: 'RT-PUMP', revision: 1 },
      allowed_actions: ['cancel', 'confirm', 'reject'],
    });
    expect(created.body.order_number).toMatch(/^MO-\d{4}-00001$/);

    let order = (await act(`/production-orders/${created.body.id}/confirm`, created.body.version))
      .body;
    expect(order).toMatchObject({ status: 'confirmed' });
    expect(order.snapshot_at).not.toBeNull();
    const materials = await get(`/production-orders/${order.id}/materials`);
    expect(
      materials.map((m: any) => [m.item.code, m.required_quantity, m.phantom_path, m.procurement]),
    ).toEqual([
      ['CASING', '100', [], 'make'],
      ['MOTOR', '100', [], 'buy'],
      ['BOLT', '420', [], 'buy'],
      ['WASHER', '200', ['KIT'], 'buy'],
    ]);
    expect(materials[0].consume_at_operation_code).toBe('0010');
    expect(materials[0].consume_at_operation_id).not.toBeNull();
    const operations = await get(`/production-orders/${order.id}/operations`);
    expect(
      operations.map((o: any) => [o.operation_code, o.planned_duration_minutes, o.status]),
    ).toEqual([
      ['0010', '230', 'pending'],
      ['0020', '500', 'pending'],
    ]);

    const noDates = await act(`/production-orders/${order.id}/plan`, order.version);
    expect([noDates.status, noDates.body.code]).toEqual([422, 'PLANNED_DATES_REQUIRED']);
    order = (
      await client.patch(
        `/api/v1/production-orders/${order.id}`,
        {
          planned_start_at: new Date().toISOString(),
          planned_end_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
        ifMatch(order.version),
      )
    ).body;
    order = (await act(`/production-orders/${order.id}/plan`, order.version)).body;
    expect(order.status).toBe('planned');
    order = (await act(`/production-orders/${order.id}/release`, order.version)).body;
    expect(order).toMatchObject({ status: 'released', released_quantity: '100' });

    const wos = await get(`/production-orders/${order.id}/work-orders`);
    const wo10 = wos.find((x: any) => x.operation_code === '0010');
    let wo20 = wos.find((x: any) => x.operation_code === '0020');
    expect(wo10).toMatchObject({
      status: 'ready',
      available_quantity: '100',
      workstation: { code: 'CNC-1' },
    });
    expect(wo20).toMatchObject({ status: 'ready', available_quantity: '0' });

    // Nothing has reached 0020 yet: it cannot start (no downstream before upstream).
    const early = await act(`/work-orders/${wo20.id}/start`, wo20.version);
    expect([early.status, early.body.code]).toEqual([409, 'NO_INPUT_AVAILABLE']);

    // -- operation 0010: output with scrap and rework ------------------------------------------
    const started = await act(`/work-orders/${wo10.id}/start`, wo10.version);
    expect(started.body.status).toBe('in_progress');
    expect((await get(`/production-orders/${order.id}`)).status).toBe('in_progress');

    const noReason = await record(wo10.id, { good_quantity: 1, scrap_quantity: 1 });
    expect(noReason.status).toBe(422);
    const first = await record(wo10.id, {
      good_quantity: 40,
      scrap_quantity: 5,
      rework_quantity: 10,
      scrap_reason: 'Porosity',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.work_order).toMatchObject({
      processed_quantity: '55',
      available_quantity: '45',
      operation_rework_quantity: '10',
    });

    const tooMuch = await record(wo10.id, { good_quantity: 46 });
    expect([tooMuch.status, tooMuch.body.code]).toEqual([422, 'QUANTITY_EXCEEDS_AVAILABLE']);

    // The prompt's example: 40 good + 5 scrap + 10 rework of 100 → 45 not yet processed.
    let progress = await get(`/production-orders/${order.id}/progress`);
    expect(progress).toMatchObject({
      finished_good_quantity: '0',
      scrap_quantity: '5',
      rework_pending_quantity: '10',
      not_started_quantity: '45',
      in_process_quantity: '50',
      operation_progress_pct: '0',
    });

    const overResolve = await record(wo10.id, {
      record_type: 'rework_resolution',
      good_quantity: 11,
    });
    expect([overResolve.status, overResolve.body.code]).toEqual([422, 'REWORK_EXCEEDS_PENDING']);
    const resolved = await record(wo10.id, {
      record_type: 'rework_resolution',
      good_quantity: 8,
      scrap_quantity: 2,
      scrap_reason: 'Not repairable',
    });
    expect(resolved.status).toBe(201);
    expect(resolved.body.record).toMatchObject({
      record_type: 'rework_resolution',
      rework_quantity: '-10',
    });

    // -- operation 0020 gets the 48 good units --------------------------------------------------
    wo20 = await get(`/work-orders/${wo20.id}`);
    expect(wo20.available_quantity).toBe('48');
    wo20 = (await act(`/work-orders/${wo20.id}/start`, wo20.version)).body;
    const out20 = await record(wo20.id, { good_quantity: 30 });
    expect(out20.status).toBe(201);
    expect((await get(`/production-orders/${order.id}`)).finished_good_quantity).toBe('30');

    // Reversing 0010's first output would undo units 0020 already processed.
    const conflicting = await client.post(
      `/api/v1/production-records/${first.body.record.id}/reverse`,
      { reason: 'Wrong count' },
      h(),
    );
    expect([conflicting.status, conflicting.body.code]).toEqual([
      422,
      'REVERSAL_CONFLICTS_DOWNSTREAM',
    ]);

    // Reversing 0020's record is consistent; a second reversal is refused.
    const reversed = await client.post(
      `/api/v1/production-records/${out20.body.record.id}/reverse`,
      { reason: 'Typo' },
      h(),
    );
    expect(reversed.status, JSON.stringify(reversed.body)).toBe(201);
    expect(reversed.body.record).toMatchObject({
      record_type: 'reversal',
      good_quantity: '-30',
      reverses_record_id: out20.body.record.id,
    });
    expect((await get(`/production-orders/${order.id}`)).finished_good_quantity).toBe('0');
    const again = await client.post(
      `/api/v1/production-records/${out20.body.record.id}/reverse`,
      { reason: 'x' },
      h(),
    );
    expect([again.status, again.body.code]).toEqual([409, 'RECORD_ALREADY_REVERSED']);

    // -- finish both operations -----------------------------------------------------------------
    expect((await record(wo20.id, { good_quantity: 48 })).status).toBe(201);
    expect((await record(wo10.id, { good_quantity: 45 })).status).toBe(201);
    const wo10now = await get(`/work-orders/${wo10.id}`);
    const done10 = await act(`/work-orders/${wo10.id}/complete`, wo10now.version);
    expect(done10.status, JSON.stringify(done10.body)).toBe(200);
    expect(done10.body.operation_status).toBe('completed'); // auto: queue empty, no rework
    const wo20now = await get(`/work-orders/${wo20.id}`);
    expect(wo20now.available_quantity).toBe('45');
    expect(
      (await record(wo20.id, { good_quantity: 44, scrap_quantity: 1, scrap_reason: 'Leak test' }))
        .status,
    ).toBe(201);
    const wo20final = await get(`/work-orders/${wo20.id}`);
    expect(
      (await act(`/work-orders/${wo20.id}/complete`, wo20final.version)).body.operation_status,
    ).toBe('completed');

    progress = await get(`/production-orders/${order.id}/progress`);
    expect(progress).toMatchObject({
      finished_good_quantity: '92',
      scrap_quantity: '8',
      rework_pending_quantity: '0',
      in_process_quantity: '0',
      not_started_quantity: '0',
      quantity_progress_pct: '92',
      operation_progress_pct: '100',
    });

    // -- complete (short: reason required) and close ------------------------------------------
    order = await get(`/production-orders/${order.id}`);
    const short = await act(`/production-orders/${order.id}/complete`, order.version);
    expect([short.status, short.body.code]).toEqual([422, 'REASON_REQUIRED']);
    order = (
      await act(`/production-orders/${order.id}/complete`, order.version, { reason: '8 scrapped' })
    ).body;
    expect(order).toMatchObject({ status: 'completed', finished_good_quantity: '92' });
    order = (await act(`/production-orders/${order.id}/close`, order.version)).body;
    expect(order.status).toBe('closed');

    // Ledger: 7 records, one reversal pair; history of order, operations and work orders.
    const records = await get(`/production-orders/${order.id}/records`);
    expect(records).toHaveLength(7);
    expect(records.find((r: any) => r.id === out20.body.record.id).reversed_by_record_id).toBe(
      reversed.body.record.id,
    );
    const history = await get(`/production-orders/${order.id}/history`);
    const orderActions = history
      .filter((t: any) => t.entity_id === order.id)
      .map((t: any) => t.action);
    expect(orderActions).toEqual([
      'create',
      'confirm',
      'plan',
      'release',
      'start',
      'complete',
      'close',
    ]);

    const events = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT DISTINCT type FROM platform.outbox_event`,
    );
    const types = events.map((e) => e.type);
    for (const type of [
      'mom.production.production_order.released.v1',
      'mom.production.production_order.completed.v1',
      'mom.production.production_order.state.v1',
      'mom.production.production_record.recorded.v1',
      'mom.production.production_record.reversed.v1',
      'mom.production.operation.completed.v1',
      'mom.production.work_order.started.v1',
      'mom.production.work_order.state.v1',
    ]) {
      expect(types).toContain(type);
    }
    const [released] = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event WHERE type = 'mom.production.production_order.released.v1'`,
    );
    expect(released!.data.materials).toHaveLength(4);
  });

  it('holds, unreleases, reopens, cancels and rejects with their guards', async () => {
    const { order, wo10 } = await releasedOrder();
    const held = await act(`/production-orders/${order.id}/hold`, order.version, {
      reason: 'Material check',
    });
    expect(held.body).toMatchObject({ status: 'on_hold', held_from_status: 'released' });
    const blocked = await act(`/work-orders/${wo10.id}/start`, wo10.version);
    expect([blocked.status, blocked.body.code]).toEqual([409, 'ORDER_ON_HOLD']);
    const resumed = (await act(`/production-orders/${order.id}/resume`, held.body.version)).body;
    expect(resumed.status).toBe('released');

    const back = (await act(`/production-orders/${order.id}/unrelease`, resumed.version)).body;
    expect(back.status).toBe('planned');
    expect((await get(`/work-orders/${wo10.id}`)).status).toBe('pending');
    const noReason = await act(`/production-orders/${order.id}/cancel`, back.version);
    expect([noReason.status, noReason.body.code]).toEqual([422, 'REASON_REQUIRED']);
    const cancelled = (
      await act(`/production-orders/${order.id}/cancel`, back.version, {
        reason: 'Customer cancelled',
      })
    ).body;
    expect(cancelled.status).toBe('cancelled');
    expect((await get(`/work-orders/${wo10.id}`)).status).toBe('cancelled');

    // Reopen removes the snapshot; reject needs a reason.
    const fresh = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantA, item_id: w.items.PUMP, planned_quantity: 5 },
      h(),
    );
    const confirmed = (await act(`/production-orders/${fresh.body.id}/confirm`, fresh.body.version))
      .body;
    expect(await get(`/production-orders/${fresh.body.id}/materials`)).toHaveLength(4);
    const reopened = (await act(`/production-orders/${fresh.body.id}/reopen`, confirmed.version))
      .body;
    expect(reopened).toMatchObject({ status: 'draft', snapshot_at: null });
    expect(await get(`/production-orders/${fresh.body.id}/materials`)).toHaveLength(0);
    const edited = await client.patch(
      `/api/v1/production-orders/${fresh.body.id}`,
      { planned_quantity: 7 },
      ifMatch(reopened.version),
    );
    expect(edited.body.planned_quantity).toBe('7');
    const rejected = await act(`/production-orders/${fresh.body.id}/reject`, edited.body.version, {
      reason: 'Duplicate',
    });
    expect(rejected.body.status).toBe('rejected');

    // A started order cannot be unreleased or cancelled.
    const { order: o2, wo10: w2 } = await releasedOrder('10');
    await act(`/work-orders/${w2.id}/start`, w2.version);
    await record(w2.id, { good_quantity: 1 });
    const o2now = await get(`/production-orders/${o2.id}`);
    expect(
      (await act(`/production-orders/${o2.id}/cancel`, o2now.version, { reason: 'x' })).body.code,
    ).toBe('INVALID_STATE_TRANSITION');
  });

  it('splits work across workstations and refuses over-allocation', async () => {
    const { order, wo10 } = await releasedOrder();
    const shrink = await client.patch(
      `/api/v1/work-orders/${wo10.id}`,
      { planned_quantity: 60 },
      ifMatch(wo10.version),
    );
    expect(shrink.status, JSON.stringify(shrink.body)).toBe(200);
    const split = await client.post(
      '/api/v1/work-orders',
      { operation_id: wo10.operation_id, planned_quantity: 40, workstation_id: w.ws['CNC-2'] },
      h(),
    );
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    expect(split.body).toMatchObject({ status: 'ready', workstation: { code: 'CNC-2' } });
    const over = await client.post(
      '/api/v1/work-orders',
      { operation_id: wo10.operation_id, planned_quantity: 1 },
      h(),
    );
    expect([over.status, over.body.code]).toEqual([422, 'WORK_ORDER_QUANTITY_EXCEEDED']);
    const wrongStation = await client.patch(
      `/api/v1/work-orders/${split.body.id}`,
      { workstation_id: w.ws['ASM-1'] },
      ifMatch(split.body.version),
    );
    expect([wrongStation.status, wrongStation.body.code]).toEqual([
      422,
      'WORKSTATION_WRONG_WORK_CENTER',
    ]);

    // Both stations draw on one queue: records are traced per workstation.
    const a = (await act(`/work-orders/${wo10.id}/start`, shrink.body.version)).body;
    const b = (await act(`/work-orders/${split.body.id}/start`, split.body.version)).body;
    await record(a.id, { good_quantity: 60 });
    await record(b.id, { good_quantity: 35 });
    const byStation = await get(`/wip?group_by=workstation&order_id=${order.id}`);
    expect(byStation.find((r: any) => r.code === 'CNC-2')).toMatchObject({
      running_work_orders: 1,
      assigned_open_quantity: '5',
    });
    const records = await get(`/production-records?order_id=${order.id}`);
    expect(records.items.map((r: any) => r.workstation.code).sort()).toEqual(['CNC-1', 'CNC-2']);
    const byOp = await get(`/production-orders/${order.id}/wip`);
    expect(byOp.find((r: any) => r.code === '0020')).toMatchObject({
      awaiting_quantity: '95',
      in_process_quantity: '95',
    });
    const dashboard = await get('/production/dashboard');
    expect(dashboard.active_orders).toBe(1);
    expect(dashboard.wip_by_work_center.find((r: any) => r.code === 'ASSY').awaiting_quantity).toBe(
      '95',
    );
  });
});

describe('concurrency and idempotency', () => {
  it('serialises concurrent recordings: the available quantity is never exceeded', async () => {
    const { wo10 } = await releasedOrder();
    await act(`/work-orders/${wo10.id}/start`, wo10.version);
    const results = await Promise.all([
      record(wo10.id, { good_quantity: 60 }),
      record(wo10.id, { good_quantity: 60 }),
      record(wo10.id, { good_quantity: 60 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422, 422]);
    expect(
      results
        .filter((r) => r.status === 422)
        .every((r) => r.body.code === 'QUANTITY_EXCEEDS_AVAILABLE'),
    ).toBe(true);
    expect((await get(`/work-orders/${wo10.id}`)).processed_quantity).toBe('60');
  });

  it('replays a double-submitted recording instead of counting it twice', async () => {
    const { wo10 } = await releasedOrder();
    await act(`/work-orders/${wo10.id}/start`, wo10.version);
    const headers = h();
    const [one, two] = await Promise.all([
      client.post(`/api/v1/work-orders/${wo10.id}/records`, { good_quantity: 10 }, headers),
      client.post(`/api/v1/work-orders/${wo10.id}/records`, { good_quantity: 10 }, headers),
    ]);
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(one.body.record.id).toBe(two.body.record.id);
    expect((await get(`/work-orders/${wo10.id}`)).processed_quantity).toBe('10');
  });

  it('lets only one of two concurrent releases through', async () => {
    const created = await client.post(
      '/api/v1/production-orders',
      {
        site_id: w.plantA,
        item_id: w.items.PUMP,
        planned_quantity: 3,
        planned_start_at: new Date().toISOString(),
        planned_end_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      h(),
    );
    const confirmed = (
      await act(`/production-orders/${created.body.id}/confirm`, created.body.version)
    ).body;
    const planned = (await act(`/production-orders/${created.body.id}/plan`, confirmed.version))
      .body;
    const results = await Promise.all([
      act(`/production-orders/${planned.id}/release`, planned.version),
      act(`/production-orders/${planned.id}/release`, planned.version),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe('plants, organizations and permissions', () => {
  it('limits a plant-scoped operator to its plant and its permissions', async () => {
    const { order, wo10 } = await releasedOrder();
    const other = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantB, item_id: w.items.PUMP, planned_quantity: 1 },
      h(),
    );
    expect(other.status).toBe(201);
    // Plant B cannot use plant A's work centers.
    const wrongPlant = await act(`/production-orders/${other.body.id}/confirm`, other.body.version);
    expect([wrongPlant.status, wrongPlant.body.code]).toEqual([422, 'WRONG_PLANT']);

    GRANTS.operator_a = {
      sites: {
        [w.plantA]: [
          'production.order.read',
          'production.work_order.read',
          'production.work_order.execute',
        ],
      },
    };
    const list = await get('/production-orders', 'operator_a');
    expect(list.items, JSON.stringify(list)).toBeDefined();
    expect(list.items.map((o: any) => o.id)).toEqual([order.id]);
    expect(
      (
        await client.get(
          `/api/v1/production-orders/${other.body.id}`,
          auth(tenant, { user: 'operator_a' }),
        )
      ).status,
    ).toBe(404);

    const start = await act(`/work-orders/${wo10.id}/start`, wo10.version, {}, 'operator_a');
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    expect((await record(wo10.id, { good_quantity: 5 }, 'operator_a')).status).toBe(201);
    // Completing and correcting need other permissions.
    const complete = await act(
      `/work-orders/${wo10.id}/complete`,
      start.body.version + 1,
      {},
      'operator_a',
    );
    expect(complete.status).toBe(403);
    const records = await get(`/production-orders/${order.id}/records`);
    const reverse = await client.post(
      `/api/v1/production-records/${records[0].id}/reverse`,
      { reason: 'x' },
      h({}, 'operator_a'),
    );
    expect(reverse.status).toBe(403);
    const create = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantA, item_id: w.items.PUMP, planned_quantity: 1 },
      h({}, 'operator_a'),
    );
    expect(create.status).toBe(403);
  });

  it('enforces organization and plant scope in the database (RLS)', async () => {
    await releasedOrder();
    await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantB, item_id: w.items.PUMP, planned_quantity: 1 },
      h(),
    );
    const count = (scope: string, t = tenant) =>
      db.tenantTx(t, async (tx) => {
        await tx.execute(sql`SELECT set_config('app.site_ids', ${scope}, true)`);
        const r = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM production.production_order`,
        );
        return r.rows[0]!.n;
      });
    expect(await count('*')).toBe(2);
    expect(await count(`{${w.plantA}}`)).toBe(1);
    expect(await count('')).toBe(0);
    expect(await count('*', uuid7())).toBe(0);
  });
});

describe('database integrity', () => {
  it('keeps the ledger append-only, snapshots immutable and counters consistent', async () => {
    const { order, wo10 } = await releasedOrder();
    await act(`/work-orders/${wo10.id}/start`, wo10.version);
    const rec = await record(wo10.id, { good_quantity: 5 });

    // The app role has no UPDATE/DELETE on records.
    await expect(
      db.tenantTx(tenant, (tx) =>
        tx.execute(sql`UPDATE production.production_record SET good_quantity = 50`),
      ),
    ).rejects.toSatisfy(deniedBy(/permission denied/));
    await expect(
      db.tenantTx(tenant, (tx) => tx.execute(sql`DELETE FROM production.production_record`)),
    ).rejects.toSatisfy(deniedBy(/permission denied/));
    // Snapshots cannot change after confirm, even for the owner.
    await expect(
      ownerQuery(
        URLS.owner,
        `DELETE FROM production.production_order_material WHERE order_id = $1`,
        [order.id],
      ),
    ).rejects.toThrow(/SNAPSHOT_IMMUTABLE/);
    await expect(
      ownerQuery(
        URLS.owner,
        `UPDATE production.production_order_operation SET run_minutes_per_unit = 1 WHERE order_id = $1`,
        [order.id],
      ),
    ).rejects.toThrow(/SNAPSHOT_IMMUTABLE/);
    await expect(
      ownerQuery(
        URLS.owner,
        `UPDATE production.production_order SET planned_quantity = 1 WHERE id = $1`,
        [order.id],
      ),
    ).rejects.toThrow(/ORDER_NOT_EDITABLE/);
    // Counter identities.
    await expect(
      ownerQuery(
        URLS.owner,
        `UPDATE production.production_order_operation SET good_quantity = 500, processed_quantity = 500 WHERE order_id = $1 AND operation_code = '0010'`,
        [order.id],
      ),
    ).rejects.toThrow(/ck_production_order_operation_available/);
    await expect(
      ownerQuery(
        URLS.owner,
        `INSERT INTO production.production_record (id, tenant_id, site_id, record_type, order_id, operation_id, work_order_id,
           good_quantity, scrap_quantity, rework_quantity, occurred_at, recorded_at, recorded_by)
         SELECT $1, tenant_id, site_id, 'output', order_id, operation_id, work_order_id, -1, 0, 0, now(), now(), recorded_by
           FROM production.production_record WHERE id = $2`,
        [uuid7(), rec.body.record.id],
      ),
    ).rejects.toThrow(/ck_production_record_signs/);
  });

  it('migrations match the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, PRODUCTION_TABLES)).toEqual([]);
  });
});

describe('published schedule from planning (I §11 M12)', () => {
  const T = (hhmm: string) => `2026-12-14T${hhmm}:00.000Z`;
  let seq = 0;

  /** A schedule.published event as planning emits it, published at `publishedAt`. */
  function published(
    schedule: { id: string; number: string; version: number },
    publishedAt: string,
    ops: { order: any; code: string; start: string; end: string; station?: string }[],
  ) {
    const event = stateEvent(PLANNING_EVENTS.SCHEDULE_PUBLISHED, tenant, schedule.id, {
      schedule_id: schedule.id,
      schedule_number: schedule.number,
      version_id: uuid7(),
      version_no: schedule.version,
      previous_version_id: null,
      revision_id: null,
      site_id: w.plantA,
      plan_id: null,
      operations: ops.map((o) => ({
        scheduled_operation_id: uuid7(),
        production_order_id: o.order.id,
        order_number: o.order.order_number,
        operation_code: o.code,
        sequence: Number(o.code),
        work_center_id: null,
        resource_type: o.station ? 'workstation' : null,
        resource_id: o.station ? w.ws[o.station]! : null,
        start_at: T(o.start),
        end_at: T(o.end),
        quantity: '10',
      })),
    });
    return { ...event, time: publishedAt };
  }

  /** Deliver through the real consumer (topic and type routing, inbox de-duplication). */
  async function deliver(event: object) {
    const consumer = buildConsumers(db, {
      dlqPublisher: { publish: async () => {} },
      maxAttempts: 1,
      log: { warn() {}, error() {}, info() {} },
    }).find((c) => c.name === PLANNING_CONSUMER)!;
    seq += 1;
    return consumer.handle({
      topic: PLANNING_TOPICS.SCHEDULE_EVENTS,
      key: null,
      value: JSON.stringify(event),
      headers: [],
      partition: 0,
      offset: String(seq),
    });
  }

  const slots = async (orderId: string) =>
    Object.fromEntries(
      (await get(`/production-orders/${orderId}/operations`)).map((op: any) => [
        op.operation_code,
        op.schedule && [op.schedule.start_at, op.schedule.end_at, op.schedule.resource_id],
      ]),
    );

  const released = (scheduleId: string, number: string, at: string) => ({
    ...stateEvent(PLANNING_EVENTS.SCHEDULE_RELEASED, tenant, scheduleId, {
      schedule_id: scheduleId,
      schedule_number: number,
      site_id: w.plantA,
      status: 'archived',
      reason: null,
      published_version_id: null,
    }),
    time: at,
  });

  const workOrders = async (orderId: string) =>
    Object.fromEntries(
      (await get(`/production-orders/${orderId}/work-orders`)).map((x: any) => [
        x.operation_code,
        [x.planned_start_at, x.planned_end_at, x.planned_dates_source],
      ]),
    );

  /**
   * Browser fixture (apps/web/e2e/fixtures/production.json): opt-in, run with
   * CAPTURE_BROWSER_FIXTURES=<output file>. An order after a published schedule reached it.
   */
  it.runIf(Boolean(process.env.CAPTURE_BROWSER_FIXTURES))(
    'captures the browser fixture',
    async () => {
      const fs = await import('node:fs');
      const { order: a } = await releasedOrder('10');
      await deliver(
        published(
          { id: uuid7(), number: 'SCH-2026-00001', version: 1 },
          '2026-12-10T10:00:00.000Z',
          [
            { order: a, code: '0010', start: '08:00', end: '09:00', station: 'CNC-1' },
            { order: a, code: '0020', start: '09:00', end: '10:00', station: 'ASM-1' },
          ],
        ),
      );
      const base = `/production-orders/${a.id}`;
      const fixture = {
        plantA: w.plantA,
        order: await get(base),
        progress: await get(`${base}/progress`),
        operations: await get(`${base}/operations`),
        workOrders: await get(`${base}/work-orders`),
      };
      fs.writeFileSync(
        process.env.CAPTURE_BROWSER_FIXTURES!,
        `${JSON.stringify(fixture, null, 2)}\n`,
      );
    },
  );

  it('moves work orders with the schedule unless a user set their dates, and releases', async () => {
    const { order: a, wo20 } = await releasedOrder('10');
    // A user sets the dates of 0020 by hand: they stay the user's.
    const own = await client.patch(
      `/api/v1/work-orders/${wo20.id}`,
      { planned_end_at: T('23:00') },
      ifMatch(wo20.version),
    );
    expect([own.status, own.body.planned_dates_source]).toEqual([200, 'user']);
    const before = await workOrders(a.id);
    expect(before['0010']![2]).toBe('order');
    const wo10Id = (await get(`/production-orders/${a.id}/work-orders`)).find(
      (x: any) => x.operation_code === '0010',
    ).id;

    const s1 = { id: uuid7(), number: 'SCH-2026-00010', version: 1 };
    await deliver(
      published(s1, '2026-12-10T10:00:00.000Z', [
        { order: a, code: '0010', start: '08:00', end: '09:00', station: 'CNC-1' },
        { order: a, code: '0020', start: '09:00', end: '10:00', station: 'ASM-1' },
      ]),
    );
    expect(await workOrders(a.id)).toEqual({
      '0010': [T('08:00'), T('09:00'), 'schedule'],
      '0020': before['0020'],
    });
    // The move went through the domain: an update event and a state snapshot for workforce.
    const moved = await ownerQuery<{ type: string; data: any }>(
      URLS.owner,
      `SELECT type, data FROM platform.outbox_event WHERE tenant_id = $1 AND aggregate_id = $2
         AND type IN ('mom.production.work_order.updated.v1', 'mom.production.work_order.state.v1')
       ORDER BY recorded_at`,
      [tenant, wo10Id],
    );
    expect(moved.map((m) => m.type)).toContain('mom.production.work_order.updated.v1');
    expect(moved.at(-1)).toMatchObject({
      type: 'mom.production.work_order.state.v1',
      data: { planned_start_at: T('08:00'), planned_end_at: T('09:00') },
    });

    // A new work order for 0010 takes the operation's slot.
    const ops = await get(`/production-orders/${a.id}/operations`);
    const op10 = ops.find((o: any) => o.operation_code === '0010');
    const wo10 = (await get(`/production-orders/${a.id}/work-orders`)).find(
      (x: any) => x.operation_code === '0010',
    );
    const shrink = await client.patch(
      `/api/v1/work-orders/${wo10.id}`,
      { planned_quantity: 6 },
      ifMatch(wo10.version),
    );
    expect(shrink.status, JSON.stringify(shrink.body)).toBe(200);
    // Changing only the quantity keeps the dates following the schedule.
    expect(shrink.body.planned_dates_source).toBe('schedule');
    const split = await client.post(
      '/api/v1/work-orders',
      { operation_id: op10.id, planned_quantity: 4 },
      h(),
    );
    expect(split.body).toMatchObject({
      planned_start_at: T('08:00'),
      planned_end_at: T('09:00'),
      planned_dates_source: 'schedule',
    });

    // Released (archived): the order loses the schedule, work orders go back to the order's dates.
    expect(await deliver(released(s1.id, s1.number, '2026-12-10T12:00:00.000Z'))).toBe('processed');
    expect((await get(`/production-orders/${a.id}`)).schedule).toBeNull();
    expect(await slots(a.id)).toEqual({ '0010': null, '0020': null });
    const after = (await get(`/production-orders/${a.id}/work-orders`)).filter(
      (x: any) => x.operation_code === '0010',
    );
    expect(
      after.map((x: any) => [x.planned_start_at, x.planned_end_at, x.planned_dates_source]),
    ).toEqual([
      [a.planned_start_at, a.planned_end_at, 'order'],
      [a.planned_start_at, a.planned_end_at, 'order'],
    ]);
    expect((await workOrders(a.id))['0020']).toEqual(before['0020']);
  });

  it('hands user-dated work orders back to planning, before they start', async () => {
    const { order: a, wo10, wo20 } = await releasedOrder('10');
    const own = await client.patch(
      `/api/v1/work-orders/${wo20.id}`,
      { planned_start_at: '2026-12-20T06:00:00.000Z', planned_end_at: '2026-12-20T07:00:00.000Z' },
      ifMatch(wo20.version),
    );
    expect(own.body.planned_dates_source).toBe('user');
    // No schedule yet: following planning means the order's dates.
    const back = await client.post(
      `/api/v1/work-orders/${wo20.id}/follow-planning`,
      {},
      ifMatch(own.body.version),
    );
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toMatchObject({
      planned_start_at: a.planned_start_at,
      planned_end_at: a.planned_end_at,
      planned_dates_source: 'order',
    });
    // A stale version is refused.
    const stale = await client.post(
      `/api/v1/work-orders/${wo20.id}/follow-planning`,
      {},
      ifMatch(own.body.version),
    );
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);

    // Dated by hand again, then a schedule arrives: it stays the user's until handed back.
    const again = await client.patch(
      `/api/v1/work-orders/${wo20.id}`,
      { planned_start_at: '2026-12-20T06:00:00.000Z', planned_end_at: '2026-12-20T07:00:00.000Z' },
      ifMatch(back.body.version),
    );
    await deliver(
      published({ id: uuid7(), number: 'SCH-2026-00030', version: 1 }, '2026-12-10T10:00:00.000Z', [
        { order: a, code: '0010', start: '08:00', end: '09:00', station: 'CNC-1' },
        { order: a, code: '0020', start: '09:00', end: '10:00', station: 'ASM-1' },
      ]),
    );
    expect((await workOrders(a.id))['0020']).toEqual([
      '2026-12-20T06:00:00.000Z',
      '2026-12-20T07:00:00.000Z',
      'user',
    ]);
    const current = (await get(`/production-orders/${a.id}/work-orders`)).find(
      (x: any) => x.id === wo20.id,
    );
    expect(current.version).toBe(again.body.version);
    const followed = await client.post(
      `/api/v1/work-orders/${wo20.id}/follow-planning`,
      {},
      ifMatch(current.version),
    );
    expect(followed.body).toMatchObject({
      planned_start_at: T('09:00'),
      planned_end_at: T('10:00'),
      planned_dates_source: 'schedule',
    });
    const event = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event WHERE tenant_id = $1 AND aggregate_id = $2
         AND type = 'mom.production.work_order.updated.v1' ORDER BY recorded_at DESC LIMIT 1`,
      [tenant, wo20.id],
    );
    expect(event[0]!.data).toMatchObject({ planned_dates_source: 'schedule' });

    // A started work order keeps its dates.
    const fresh = (await get(`/production-orders/${a.id}/work-orders`)).find(
      (x: any) => x.id === wo10.id,
    );
    const started = await client.post(
      `/api/v1/work-orders/${wo10.id}/start`,
      {},
      ifMatch(fresh.version),
    );
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    const refused = await client.post(
      `/api/v1/work-orders/${wo10.id}/follow-planning`,
      {},
      ifMatch(started.body.version),
    );
    expect([refused.status, refused.body.code]).toEqual([409, 'WORK_ORDER_STARTED']);
  });

  it('flags orders and operations behind the published schedule', async () => {
    const { order: a, wo10 } = await releasedOrder('10');
    await act(`/work-orders/${wo10.id}/start`, wo10.version);
    const past = (hh: string) => `2020-01-06T${hh}:00:00.000Z`;
    const event = published(
      { id: uuid7(), number: 'SCH-OLD', version: 1 },
      '2026-12-10T10:00:00.000Z',
      [],
    );
    event.data.operations = ['0010', '0020'].map((code, i) => ({
      scheduled_operation_id: uuid7(),
      production_order_id: a.id,
      order_number: a.order_number,
      operation_code: code,
      sequence: Number(code),
      work_center_id: null,
      resource_type: null,
      resource_id: null,
      start_at: past(String(8 + i).padStart(2, '0')),
      end_at: past(String(9 + i).padStart(2, '0')),
      quantity: '10',
    }));
    await deliver(event);
    expect((await get(`/production-orders/${a.id}`)).is_behind_schedule).toBe(true);
    const ops = await get(`/production-orders/${a.id}/operations`);
    expect(ops.map((o: any) => [o.operation_code, o.is_behind_schedule])).toEqual([
      ['0010', true],
      ['0020', true],
    ]);
    // A started work order keeps its dates; the pending one follows the (past) slot and is late.
    const wos = await get(`/production-orders/${a.id}/work-orders`);
    expect(wos.find((x: any) => x.operation_code === '0010').planned_dates_source).toBe('order');
    expect(wos.find((x: any) => x.operation_code === '0020')).toMatchObject({
      planned_dates_source: 'schedule',
      is_delayed: true,
    });
  });

  it('keeps production planned dates and follows the latest published version', async () => {
    const { order: a, wo10 } = await releasedOrder('10');
    const { order: b } = await releasedOrder('10');
    const s1 = { id: uuid7(), number: 'SCH-2026-00001', version: 1 };

    const v1 = published(s1, '2026-12-10T10:00:00.000Z', [
      { order: a, code: '0010', start: '08:00', end: '09:00', station: 'CNC-1' },
      { order: a, code: '0020', start: '09:00', end: '10:00', station: 'ASM-1' },
      { order: b, code: '0010', start: '09:00', end: '10:00', station: 'CNC-2' },
      { order: b, code: '0020', start: '10:00', end: '11:00', station: 'ASM-1' },
    ]);
    expect(await deliver(v1)).toBe('processed');
    expect(await deliver(v1)).toBe('duplicate');

    const aNow = await get(`/production-orders/${a.id}`);
    expect(aNow.schedule).toEqual({
      schedule_id: s1.id,
      schedule_number: 'SCH-2026-00001',
      version_id: v1.data.version_id,
      version_no: 1,
      start_at: T('08:00'),
      end_at: T('10:00'),
      published_at: '2026-12-10T10:00:00.000Z',
    });
    // Production's own dates and the order's version are untouched.
    expect([aNow.planned_start_at, aNow.planned_end_at, aNow.version]).toEqual([
      a.planned_start_at,
      a.planned_end_at,
      a.version,
    ]);
    expect(await slots(a.id)).toEqual({
      '0010': [T('08:00'), T('09:00'), w.ws['CNC-1']],
      '0020': [T('09:00'), T('10:00'), w.ws['ASM-1']],
    });
    const ops = await get(`/production-orders/${a.id}/operations`);
    expect(ops[0].schedule).toMatchObject({ resource_type: 'workstation', quantity: '10' });

    // An order edit with the version read before the projection still succeeds.
    const edit = await client.patch(
      `/api/v1/production-orders/${a.id}`,
      { priority: 2 },
      ifMatch(a.version),
    );
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    // ...and saving the order does not wipe the projection.
    expect(edit.body.schedule).toMatchObject({ version_no: 1, start_at: T('08:00') });

    // A late event (published before v1) changes nothing.
    const late = published({ ...s1, version: 1 }, '2026-12-10T09:00:00.000Z', [
      { order: a, code: '0010', start: '13:00', end: '14:00' },
    ]);
    expect(await deliver(late)).toBe('processed');
    expect((await get(`/production-orders/${a.id}`)).schedule.start_at).toBe(T('08:00'));

    // Operation 0010 of A starts; v2 moves 0020 and leaves out B and A's 0010. (The work order
    // followed the schedule, so its version moved on.)
    const wo10now = await get(`/work-orders/${wo10.id}`);
    expect(wo10now.planned_dates_source).toBe('schedule');
    expect((await act(`/work-orders/${wo10.id}/start`, wo10now.version)).status).toBe(200);
    await record(wo10.id, { good_quantity: 1 });
    const v2 = published({ ...s1, version: 2 }, '2026-12-10T11:00:00.000Z', [
      { order: a, code: '0020', start: '11:00', end: '12:00', station: 'ASM-1' },
    ]);
    expect(await deliver(v2)).toBe('processed');
    const aV2 = await get(`/production-orders/${a.id}`);
    expect(aV2.schedule).toMatchObject({ version_no: 2, start_at: T('11:00'), end_at: T('12:00') });
    // The started operation keeps the slot it runs in.
    expect(await slots(a.id)).toEqual({
      '0010': [T('08:00'), T('09:00'), w.ws['CNC-1']],
      '0020': [T('11:00'), T('12:00'), w.ws['ASM-1']],
    });
    expect((await get(`/production-orders/${b.id}`)).schedule).toBeNull();
    expect(await slots(b.id)).toEqual({ '0010': null, '0020': null });

    // B moves to another schedule; a later-numbered but earlier-published S1 version loses.
    const s2 = { id: uuid7(), number: 'SCH-2026-00002', version: 1 };
    await deliver(
      published(s2, '2026-12-10T12:00:00.000Z', [
        { order: b, code: '0010', start: '14:00', end: '15:00', station: 'CNC-2' },
      ]),
    );
    await deliver(
      published({ ...s1, version: 3 }, '2026-12-10T11:30:00.000Z', [
        { order: a, code: '0020', start: '11:00', end: '12:00', station: 'ASM-1' },
        { order: b, code: '0010', start: '16:00', end: '17:00', station: 'CNC-1' },
      ]),
    );
    expect((await get(`/production-orders/${b.id}`)).schedule).toMatchObject({
      schedule_number: 'SCH-2026-00002',
      start_at: T('14:00'),
    });
    // S1 v3 still applies to A, which S1 holds.
    expect((await get(`/production-orders/${a.id}`)).schedule).toMatchObject({ version_no: 3 });

    // Orders production does not know (yet) are skipped without failing the event.
    expect(
      await deliver(
        published({ id: uuid7(), number: 'SCH-X', version: 1 }, '2026-12-10T13:00:00.000Z', [
          {
            order: { id: uuid7(), order_number: 'MO-X' },
            code: '0010',
            start: '08:00',
            end: '09:00',
          },
        ]),
      ),
    ).toBe('processed');
  });
});

describe('approved change requests from workflow (J §8.2)', () => {
  let seq = 0;
  const request = (order: any, category: string, proposed: object, attempt = 1) =>
    stateEvent(WORKFLOW_EVENTS.CHANGE_EXECUTION_REQUESTED, tenant, uuid7(), {
      change_request_id: uuid7(),
      change_number: 'CHG-2026-00001',
      approval_request_id: uuid7(),
      site_id: w.plantA,
      production_order_id: order.id,
      order_number: order.order_number,
      change_category: category,
      proposed_values: proposed,
      reason: 'Customer amendment',
      requested_by: uuid7(),
      attempt,
    });

  /** Deliver through the real consumer (routing and inbox de-duplication). */
  async function deliver(event: object) {
    const consumer = buildConsumers(db, {
      dlqPublisher: { publish: async () => {} },
      maxAttempts: 1,
      log: { warn() {}, error() {}, info() {} },
    }).find((c) => c.name === WORKFLOW_CONSUMER)!;
    seq += 1;
    return consumer.handle({
      topic: WORKFLOW_TOPICS.CHANGE_EVENTS,
      key: null,
      value: JSON.stringify(event),
      headers: [],
      partition: 0,
      offset: String(seq),
    });
  }

  const results = async () =>
    (
      await ownerQuery<{ type: string; data: any }>(
        URLS.owner,
        `SELECT type, data FROM platform.outbox_event WHERE tenant_id = $1 AND type IN ($2, $3) ORDER BY seq`,
        [
          tenant,
          PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
          PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED,
        ],
      )
    ).map((r) => ({ type: r.type, ...r.data }));

  it('applies a priority and date change to a released order and reports it once', async () => {
    const { order } = await releasedOrder();
    const event = request(order, 'schedule', { planned_end_at: '2026-12-31T16:00:00.000Z' });
    await deliver(event);
    await deliver(event); // redelivery: the inbox drops it
    const after = await get(`/production-orders/${order.id}`);
    expect(after.planned_end_at).toBe('2026-12-31T16:00:00.000Z');
    expect(after.version).toBeGreaterThan(order.version);
    const out = await results();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
      order_id: order.id,
      attempt: 1,
      error_code: null,
    });
    expect(Object.keys(out[0].applied)).toContain('planned_end_at');

    await deliver(request(order, 'priority', { priority: 2 }));
    expect((await get(`/production-orders/${order.id}`)).priority).toBe(2);
  });

  it('refuses a quantity change on a released order under its own rules', async () => {
    const { order } = await releasedOrder();
    await deliver(request(order, 'quantity', { planned_quantity: '150' }));
    const after = await get(`/production-orders/${order.id}`);
    expect(after.planned_quantity).toBe(order.planned_quantity);
    expect(after.version).toBe(order.version);
    const [out] = await results();
    expect(out).toMatchObject({
      type: PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED,
      error_code: 'ORDER_NOT_EDITABLE',
      applied: null,
    });
  });

  it('changes the quantity of a draft order and cancels an order', async () => {
    const created = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantA, item_id: w.items.PUMP, planned_quantity: '100' },
      h(),
    );
    expect(created.status).toBe(201);
    await deliver(request(created.body, 'quantity', { planned_quantity: '150' }));
    expect(Number((await get(`/production-orders/${created.body.id}`)).planned_quantity)).toBe(150);
    await deliver(request(created.body, 'cancellation', {}));
    expect((await get(`/production-orders/${created.body.id}`)).status).toBe('cancelled');
    expect((await results()).map((r) => r.type)).toEqual([
      PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
      PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
    ]);
  });

  it('moves a work order to another workstation of its work center', async () => {
    const { order, wo10 } = await releasedOrder();
    await deliver(
      request(order, 'machine', {
        assignments: [{ work_order_id: wo10.id, workstation_id: w.ws['ASM-1'] }],
      }),
    );
    await deliver(
      request(order, 'machine', {
        assignments: [{ work_order_id: wo10.id, workstation_id: w.ws['CNC-2'] }],
      }),
    );
    const out = await results();
    expect(out[0]).toMatchObject({
      type: PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED,
      error_code: 'WORKSTATION_WRONG_WORK_CENTER',
    });
    expect(out[1]).toMatchObject({ type: PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED });
    expect(Object.keys(out[1].applied)).toEqual([
      `work_orders.${wo10.work_order_number}.workstation_id`,
    ]);
    const after = (await get(`/production-orders/${order.id}/work-orders`)).find(
      (x: any) => x.id === wo10.id,
    );
    expect(after.workstation?.id).toBe(w.ws['CNC-2']);
  });

  it('switches the BOM of a draft order, not of a released one', async () => {
    // Released on revision 1; revision 2 arrives afterwards and becomes the default.
    const { order } = await releasedOrder();
    expect((await get(`/production-orders/${order.id}`)).bom?.id).toBe(w.bom);
    const bom2 = uuid7();
    await feed(bomRefHandler, MANUFACTURING_DEFINITION_EVENTS.BOM_STATE, bom2, {
      bom_id: bom2,
      item_id: w.items.PUMP,
      site_id: null,
      bom_number: 'BOM-PUMP',
      revision: 2,
      name: 'Pump rev 2',
      bom_type: 'production',
      base_quantity: '1',
      status: 'active',
      effective_from: null,
      effective_to: null,
      lines: [
        {
          id: uuid7(),
          line_no: 10,
          component_item_id: w.items.MOTOR,
          quantity: '1',
          uom: 'EA',
          scrap_percentage: '0',
          is_optional: false,
          consume_at_operation: null,
          issue_method: 'backflush',
          alternatives: [],
        },
      ],
    });
    const created = await client.post(
      '/api/v1/production-orders',
      { site_id: w.plantA, item_id: w.items.PUMP, planned_quantity: '10' },
      h(),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.bom?.id).toBe(bom2);
    await deliver(request(created.body, 'bom', { bom_id: w.bom }));
    expect((await get(`/production-orders/${created.body.id}`)).bom?.id).toBe(w.bom);

    // The BOM of a released order is frozen in its snapshot.
    await deliver(request(order, 'bom', { bom_id: bom2 }));
    const out = await results();
    expect(out.map((r) => r.type)).toEqual([
      PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
      PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED,
    ]);
    expect((await get(`/production-orders/${order.id}`)).bom?.id).toBe(w.bom);
  });

  it('reports an order of another plant as a failure without touching it', async () => {
    const { order } = await releasedOrder();
    const event = request(order, 'priority', { priority: 5 });
    (event.data as any).site_id = w.plantB;
    await deliver(event);
    expect((await get(`/production-orders/${order.id}`)).priority).toBe(order.priority);
    expect((await results())[0]).toMatchObject({ error_code: 'SITE_MISMATCH' });
  });
});

describe('release approval (J §13.1)', () => {
  /** A confirmed, planned pump order in plant A. */
  async function plannedOrder() {
    const created = await client.post(
      '/api/v1/production-orders',
      {
        site_id: w.plantA,
        item_id: w.items.PUMP,
        planned_quantity: '10',
        planned_start_at: new Date().toISOString(),
        planned_end_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
      h(),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    let order = created.body;
    for (const action of ['confirm', 'plan']) {
      const res = await act(`/production-orders/${order.id}/${action}`, order.version);
      expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
      order = res.body;
    }
    return order;
  }
  const setPolicy = async (body: object) => {
    const res = await client.put('/api/v1/production/policy', body, h());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const outbox = async (type: string) =>
    (
      await ownerQuery<{ data: any }>(
        URLS.owner,
        `SELECT data FROM platform.outbox_event WHERE tenant_id = $1 AND type = $2 ORDER BY seq`,
        [tenant, type],
      )
    ).map((r) => r.data);

  it('holds the release for a four-eyes approval in production', async () => {
    expect((await setPolicy({ release_requires_approval: true })).approval_engine).toBe('module');
    const order = await plannedOrder();
    const res = await act(`/production-orders/${order.id}/release`, order.version);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('planned');
    const { release_request: rr } = await get(`/production-orders/${order.id}/release-request`);
    expect(rr).toMatchObject({ status: 'awaiting_approval', engine: 'module' });
    expect(await outbox(PRODUCTION_EVENTS.ORDER_RELEASE_REQUESTED)).toHaveLength(1);

    // A second release while one is pending is refused; the requester cannot approve.
    const again = await act(`/production-orders/${order.id}/release`, res.body.version);
    expect(again.body.code).toBe('RELEASE_PENDING');
    const self = await client.post(
      `/api/v1/production-orders/${order.id}/release-request/approve`,
      {},
      h(),
    );
    expect(self.body.code).toBe('SELF_APPROVAL');
    const noReason = await client.post(
      `/api/v1/production-orders/${order.id}/release-request/reject`,
      {},
      h({}, 'bob'),
    );
    expect(noReason.body.code).toBe('REASON_REQUIRED');

    const approved = await client.post(
      `/api/v1/production-orders/${order.id}/release-request/approve`,
      { comments: 'Materials staged' },
      h({}, 'bob'),
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body).toMatchObject({ status: 'released', decided_by: nameUuid('bob') });
    expect((await get(`/production-orders/${order.id}`)).status).toBe('released');
    const workOrders = await get(`/production-orders/${order.id}/work-orders`);
    expect(workOrders.length).toBeGreaterThan(0);
  });

  it('hands the release to Workflow & Approval and releases on its approval', async () => {
    await setPolicy({ release_requires_approval: true, approval_engine: 'workflow' });
    const order = await plannedOrder();
    const res = await act(`/production-orders/${order.id}/release`, order.version);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { release_request: rr } = await get(`/production-orders/${order.id}/release-request`);
    expect(rr).toMatchObject({
      status: 'awaiting_approval',
      engine: 'workflow',
      can_decide: false,
    });
    const [submitted] = await outbox('mom.production.workflow_request.submitted.v1');
    expect(submitted).toMatchObject({
      source_module: 'production',
      source_request_key: rr.id,
      category: 'production',
      request_type: 'order_release',
    });
    const local = await client.post(
      `/api/v1/production-orders/${order.id}/release-request/approve`,
      {},
      h({}, 'bob'),
    );
    expect(local.body.code).toBe('APPROVAL_IN_WORKFLOW');

    const outcome = (result: string, reason: string | null = null) => ({
      request_id: uuid7(),
      request_number: 'WF-000001',
      source_module: 'production',
      source_type: 'production_order',
      source_id: order.id,
      source_request_key: rr.id,
      outcome: result,
      reason,
      decided_by: nameUuid('bob'),
      decided_at: new Date().toISOString(),
    });
    const handler = releaseOutcomeHandler(db);
    const approvedType = 'mom.workflow.approval_request.approved.v1';
    await feed(handler, approvedType, rr.id, outcome('approved'));
    expect((await get(`/production-orders/${order.id}`)).status).toBe('released');
    expect(
      (await get(`/production-orders/${order.id}/release-request`)).release_request,
    ).toMatchObject({
      status: 'released',
      decided_by: nameUuid('bob'),
    });
    await feed(handler, approvedType, rr.id, outcome('approved'));
    expect(
      (await outbox('mom.production.workflow_request.executed.v1')).map((d) => d.status),
    ).toEqual(['executed']);

    // A rejection closes the request and leaves the order planned.
    const other = await plannedOrder();
    await act(`/production-orders/${other.id}/release`, other.version);
    const pending = (await get(`/production-orders/${other.id}/release-request`)).release_request;
    await feed(handler, 'mom.workflow.approval_request.rejected.v1', pending.id, {
      ...outcome('rejected', 'Line is down'),
      source_id: other.id,
      source_request_key: pending.id,
    });
    expect((await get(`/production-orders/${other.id}`)).status).toBe('planned');
    expect(
      (await get(`/production-orders/${other.id}/release-request`)).release_request,
    ).toMatchObject({
      status: 'rejected',
      outcome_reason: 'Line is down',
    });
  });
});
