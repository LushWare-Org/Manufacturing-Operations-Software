/**
 * production-service against a real PostgreSQL (docs/DEV_SECTIONS/B §4–5):
 * the full order lifecycle with the quantity model (output, scrap, rework, resolution,
 * reversal), snapshots with phantom expansion, completion rules, concurrency and
 * idempotency, plant and organization isolation (HTTP and RLS), permissions, and
 * integrity enforced by the database itself.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  MANUFACTURING_DEFINITION_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  RESOURCES_EVENTS,
} from '@mom/contracts';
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
import { createProductionApp } from '../src/app';
import {
  bomRefHandler,
  itemRefHandler,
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
  app = await createProductionApp(settings, { db, logger: false, auth: testAuth(GRANTS) });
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
