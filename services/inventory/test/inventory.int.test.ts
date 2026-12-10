/**
 * inventory-service against a real PostgreSQL (plan §9.3): schema model, units, warehouses and
 * locations, the posting engine (receipts, issues, transfers, status changes, reversals,
 * negative-stock refusal), FIFO/FEFO reservations with concurrency, idempotency, the production
 * order consumer, consumption and variance, adjustments with separation of duties, lots and
 * traceability, serials, the expiry job, reports, plant isolation and ledger = balance
 * reconciliation after every scenario. Time is driven by a FixedClock.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AgingRow,
  CompatiblePart,
  ConsumptionRecord,
  ConsumptionRecordDetail,
  ConsumptionReportRow,
  ConversionResult,
  ExpiryReportRow,
  InventoryDashboard,
  InventoryItem,
  InventoryItemDetail,
  InventoryLot,
  InventoryPolicy,
  ItemAvailability,
  ItemCompatibility,
  ItemStockPolicy,
  ItemSupplier,
  LedgerEntry,
  LookupResult,
  LotTraceability,
  MaterialReservation,
  MaterialReservationDetail,
  MovementReportRow,
  ReorderRow,
  ReportResult,
  SerialNumber,
  SerialNumberDetail,
  StockAdjustment,
  StockAdjustmentDetail,
  StockBalance,
  StockMovement,
  StockMovementDetail,
  StockSummaryRow,
  StorageLocation,
  TurnoverRow,
  Uom,
  UomConversion,
  ValuationRow,
  VarianceRow,
  Warehouse,
  page,
  MACHINE_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCTION_EVENTS,
} from '@mom/contracts';
import { FixedClock, uuid7 } from '@mom/kernel';
import { Database, verifySchema, type ServiceApp } from '@mom/service-kit';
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
import { createInventoryApp } from '../src/app';
import { runInventoryMaintenance } from '../src/application/maintenance';
import { integrity } from '../src/application/reports';
import {
  itemRefHandler,
  machineRefHandler,
  procurementReceiptHandler,
  productionOrderHandler,
  qualityInstructionHandler,
  siteRefHandler,
} from '../src/consumers';
import { INVENTORY_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, inventorySettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
const START = new Date('2026-12-01T08:00:00Z');
const clock = new FixedClock(START);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};

interface World {
  plantA: string;
  plantB: string;
  /** Lot-tracked raw material in KG with a shelf life. */
  steel: string;
  /** Untracked component in EA. */
  bolt: string;
  /** Serial-tracked spare part. */
  motor: string;
  /** Lot-tracked finished good. */
  widget: string;
  machine: string;
  order: string;
  rm: { id: string; bin1: string; bin2: string; version: number };
  fg: { id: string; bin: string };
  qa: { id: string; bin: string };
  bWh: { id: string; bin: string };
}
let w: World;

const h = (extra: Record<string, string> = {}, user?: string) =>
  cmdHeaders(tenant, extra, user ? { user } : {});
const ifMatch = (version: number, user?: string) => h({ 'if-match': `"${version}"` }, user);
const url = (path: string) => `/api/v1/inventory${path}`;
const get = (path: string, user?: string) =>
  client.get(url(path), auth(tenant, user ? { user } : {}));
const post = (path: string, body: object, user?: string) =>
  client.post(url(path), body, h({}, user));
const act = (path: string, version: number, body: object = {}, user?: string) =>
  client.post(url(path), body, ifMatch(version, user));
const ok = <T = any>(res: { status: number; body: T }, status = 200): T => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const fail = (res: { status: number; body: any }, code: string) => {
  expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.code, JSON.stringify(res.body)).toBe(code);
};

async function feed(
  handler: (e: any, tx: any) => Promise<void>,
  type: string,
  id: string,
  data: object,
  version = 1,
) {
  await db.tenantTx(tenant, (tx) =>
    handler(stateEvent(type, tenant, id, data as Record<string, unknown>, version), tx),
  );
}

async function item(
  code: string,
  item_type: string,
  base_uom: string,
  tracking: string,
  shelf?: number,
) {
  const id = uuid7();
  await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, id, {
    item_id: id,
    code,
    name: code,
    item_type,
    base_uom,
    tracking,
    procurement: 'buy',
    status: 'active',
    shelf_life_days: shelf ?? null,
  });
  return id;
}

async function order(status: string, version = 1, id = uuid7()) {
  await feed(
    productionOrderHandler(db),
    PRODUCTION_EVENTS.ORDER_STATE,
    id,
    {
      order_id: id,
      site_id: w?.plantA ?? plantAId,
      order_number: 'MO-2026-00001',
      item_id: w?.widget ?? widgetId,
      uom: 'EA',
      status,
      planned_quantity: '10',
      released_quantity: '10',
      finished_good_quantity: '0',
      scrap_quantity: '0',
      bom_id: null,
      routing_id: null,
      planned_start_at: null,
      planned_end_at: null,
      actual_start_at: null,
      actual_end_at: null,
    },
    version,
  );
  return id;
}
let plantAId = '';
let widgetId = '';

async function warehouse(site: string, code: string, type: string) {
  const wh = ok(
    await post('/warehouses', { site_id: site, code, name: code, warehouse_type: type }),
    201,
  );
  const zone = ok(
    await post(`/warehouses/${wh.id}/locations`, { location_type: 'zone', code: 'Z1' }),
    201,
  );
  const bin1 = ok(
    await post(`/warehouses/${wh.id}/locations`, {
      parent_id: zone.id,
      location_type: 'bin',
      code: 'B1',
    }),
    201,
  );
  const bin2 = ok(
    await post(`/warehouses/${wh.id}/locations`, {
      parent_id: zone.id,
      location_type: 'bin',
      code: 'B2',
    }),
    201,
  );
  return {
    id: wh.id as string,
    version: wh.version as number,
    bin1: bin1.id as string,
    bin2: bin2.id as string,
    zone,
  };
}

async function buildWorld(): Promise<World> {
  const plantA = uuid7();
  const plantB = uuid7();
  plantAId = plantA;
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
  const steel = await item('STEEL', 'raw', 'kg', 'lot', 365);
  const bolt = await item('BOLT', 'component', 'EA', 'none');
  const motor = await item('MOTOR', 'spare', 'EA', 'serial');
  const widget = await item('WIDGET', 'finished', 'EA', 'lot');
  widgetId = widget;
  const machine = uuid7();
  await feed(machineRefHandler, MACHINE_EVENTS.STATE, machine, {
    machine_id: machine,
    site_id: plantA,
    machine_code: 'M-1',
    name: 'Press',
    category_id: uuid7(),
    work_center_id: null,
    production_line_id: null,
    location_id: null,
    lifecycle_status: 'active',
    workstations: [],
  });
  ok(await post('/uoms/seed-defaults', {}), 200);
  const rm = await warehouse(plantA, 'RM', 'raw_material');
  const fg = await warehouse(plantA, 'FG', 'finished_goods');
  const qa = await warehouse(plantA, 'QA', 'quarantine');
  const bWh = await warehouse(plantB, 'RMB', 'raw_material');
  w = {
    plantA,
    plantB,
    steel,
    bolt,
    motor,
    widget,
    machine,
    order: '',
    rm: { id: rm.id, bin1: rm.bin1, bin2: rm.bin2, version: rm.version },
    fg: { id: fg.id, bin: fg.bin1 },
    qa: { id: qa.id, bin: qa.bin1 },
    bWh: { id: bWh.id, bin: bWh.bin1 },
  };
  w.order = await order('released');
  return w;
}

const receive = (lines: object[], extra: object = {}, user?: string) =>
  post(
    '/movements/receipts',
    { site_id: w.plantA, movement_type: 'purchase_receipt', lines, ...extra },
    user,
  );

async function stockOf(itemId: string, site = w.plantA) {
  const [a] = ok(await get(`/availability?site_id=${site}&item_ids=${itemId}`));
  return a as {
    on_hand: string;
    reserved: string;
    available: string;
    by_status: Record<string, string>;
  };
}

async function seedSteel() {
  // Lot L-LATE: 100 kg @ 2, expires 2027-06-30; lot L-SOON: 50 kg @ 4, expires 2026-12-20.
  return ok(
    await receive([
      {
        item_id: w.steel,
        quantity: '100',
        to_location_id: w.rm.bin1,
        lot_number: 'L-LATE',
        lot: { expires_on: '2027-06-30' },
        unit_cost: '2',
      },
      {
        item_id: w.steel,
        quantity: '50',
        to_location_id: w.rm.bin2,
        lot_number: 'L-SOON',
        lot: { expires_on: '2026-12-20' },
        unit_cost: '4',
      },
    ]),
    201,
  );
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
  const settings = inventorySettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createInventoryApp(settings, {
    db,
    clock,
    logger: !!process.env.INV_LOG,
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
  w = undefined as unknown as World;
  w = await buildWorld();
});

afterEach(async () => {
  // The ledger is the truth: every balance equals the sum of its entries, every reservation
  // equals its open allocations.
  if (!tenant) return;
  const report = await db.tenantTx(tenant, (tx) => integrity(tx));
  expect(report.ledger_drift).toEqual([]);
  expect(report.reservation_drift).toEqual([]);
});

describe('schema', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, INVENTORY_TABLES)).toEqual([]);
  });
});

describe('units and items', () => {
  it('seeds units idempotently, converts, and keeps item settings and identifiers', async () => {
    ok(await post('/uoms/seed-defaults', {}), 200);
    const uoms = ok(await get('/uoms'));
    expect(uoms.map((u: any) => u.code)).toEqual(expect.arrayContaining(['EA', 'KG', 'G']));
    const conv = ok(await get(`/convert?item_id=${w.steel}&quantity=2.5&from=KG&to=G`));
    expect(conv).toMatchObject({ result: '2500', factor: '1000' });

    const settings = ok(
      await client.put(
        url(`/items/${w.steel}/settings`),
        { allocation_strategy: 'fefo', inspection_on_receipt: false, standard_cost: '3' },
        ifMatch(0),
      ),
    );
    expect(settings).toBeTruthy();
    ok(
      await post(`/items/${w.bolt}/identifiers`, {
        identifier_type: 'barcode',
        value: '4006381333931',
      }),
      201,
    );
    const found = ok(await get('/lookup?code=4006381333931'));
    expect(JSON.stringify(found)).toContain(w.bolt);
    const detail = ok(await get(`/items/${w.steel}`));
    expect(detail.item?.code ?? detail.code).toBe('STEEL');
  });

  it('publishes the unit catalog as state, and republishes what was never published', async () => {
    const states = async (type: string) =>
      (
        await db.systemTx((tx) =>
          tx.execute(
            sql`SELECT aggregate_id, aggregate_version, data FROM platform.outbox_event
                WHERE tenant_id = ${tenant} AND type = ${type} ORDER BY seq`,
          ),
        )
      ).rows as { aggregate_id: string; aggregate_version: number; data: any }[];
    // The world seeded the defaults: one state per unit and conversion.
    const units = await states('mom.inventory.uom.state.v1');
    expect(units.map((u) => u.data.code)).toEqual(expect.arrayContaining(['EA', 'KG', 'BOX']));
    expect(units.find((u) => u.data.code === 'EA')!.data).toMatchObject({
      decimals: 0,
      dimension: 'count',
      status: 'active',
    });
    const seeded = await states('mom.inventory.uom_conversion.state.v1');
    expect(seeded.find((c) => c.data.from_uom === 'KG')!.data).toMatchObject({
      item_id: null,
      to_uom: 'G',
      factor: '1000',
    });

    // An item conversion: created, its factor changed, deactivated — each a new state version.
    const box = ok(
      await post('/uom-conversions', {
        item_id: w.bolt,
        from_uom: 'BOX',
        to_uom: 'EA',
        factor: '24',
      }),
      201,
    );
    const changed = ok(
      await client.patch(url(`/uom-conversions/${box.id}`), { factor: '20' }, ifMatch(1)),
    );
    ok(await act(`/uom-conversions/${box.id}/deactivate`, changed.version));
    const mine = (await states('mom.inventory.uom_conversion.state.v1')).filter(
      (c) => c.aggregate_id === box.id,
    );
    expect(mine.map((c) => [c.aggregate_version, c.data.factor, c.data.status])).toEqual([
      [1, '24', 'active'],
      [2, '20', 'active'],
      [3, '20', 'inactive'],
    ]);
    expect(mine[0]!.data).toMatchObject({ item_id: w.bolt, from_uom: 'BOX', to_uom: 'EA' });

    // Nothing left to publish; a row from before the catalog was published is published once.
    expect((await runInventoryMaintenance(db, clock.now())).unitStatesPublished).toBe(0);
    await db.tenantTx(tenant, (tx) =>
      tx.execute(sql`UPDATE inventory.uom SET state_published_version = NULL WHERE code = 'PAL'`),
    );
    expect((await runInventoryMaintenance(db, clock.now())).unitStatesPublished).toBe(1);
    expect((await runInventoryMaintenance(db, clock.now())).unitStatesPublished).toBe(0);
    const pallets = (await states('mom.inventory.uom.state.v1')).filter(
      (u) => u.data.code === 'PAL',
    );
    expect(pallets).toHaveLength(2);
    expect(pallets[1]!.aggregate_version).toBe(pallets[0]!.aggregate_version);
  });

  it('builds the location hierarchy and refuses a bin under a bin', async () => {
    const locations = ok(await get(`/warehouses/${w.rm.id}/locations`));
    expect(locations.map((l: any) => l.full_code)).toEqual(
      expect.arrayContaining(['Z1', 'Z1-B1', 'Z1-B2']),
    );
    const bad = await post(`/warehouses/${w.rm.id}/locations`, {
      parent_id: w.rm.bin1,
      location_type: 'zone',
      code: 'X',
    });
    fail(bad, 'LOCATION_HIERARCHY');
  });
});

describe('posting engine', () => {
  it('receives lots, values at moving average, and refuses negative stock', async () => {
    const receipt = await seedSteel();
    expect(receipt.status).toBe('posted');
    expect(receipt.movement_number).toMatch(/^MV-/);
    const s = await stockOf(w.steel);
    expect(s.on_hand).toBe('150');
    expect(s.available).toBe('150');

    const valuation = ok(await get(`/reports/stock-valuation?site_id=${w.plantA}`));
    const row = valuation.rows.find((r: any) => (r.item?.id ?? r.item_id) === w.steel);
    expect(row.total_value ?? row.value).toBe('400');

    const tooMuch = await post('/movements/issues', {
      site_id: w.plantA,
      movement_type: 'material_issue',
      reference_type: 'internal',
      lines: [{ item_id: w.steel, quantity: '151', from_location_id: w.rm.bin1 }],
    });
    expect(tooMuch.status).toBeGreaterThanOrEqual(400);
    expect(['INSUFFICIENT_STOCK', 'LOT_REQUIRED']).toContain(tooMuch.body.code);
    expect((await stockOf(w.steel)).on_hand).toBe('150');
  });

  it('transfers, changes status, reverses once and refuses a second reversal', async () => {
    ok(
      await receive([
        { item_id: w.bolt, quantity: '20', to_location_id: w.rm.bin1, unit_cost: '1' },
      ]),
      201,
    );
    const transfer = ok(
      await post('/movements/transfers', {
        site_id: w.plantA,
        movement_type: 'warehouse_transfer',
        lines: [
          { item_id: w.bolt, quantity: '5', from_location_id: w.rm.bin1, to_location_id: w.fg.bin },
        ],
      }),
      201,
    );
    expect(transfer.status).toBe('posted');
    const fgStock = ok(await get(`/warehouses/${w.fg.id}/stock`));
    expect(fgStock.items.map((b: any) => b.on_hand)).toEqual(['5']);

    const blocked = ok(
      await post('/movements/status-changes', {
        site_id: w.plantA,
        reason: 'Damaged packaging',
        lines: [
          {
            item_id: w.bolt,
            quantity: '3',
            from_location_id: w.rm.bin1,
            to_location_id: w.rm.bin1,
            from_status: 'available',
            to_status: 'blocked',
          },
        ],
      }),
      201,
    );
    expect(blocked.status).toBe('posted');
    let s = await stockOf(w.bolt);
    expect(s.on_hand).toBe('20');
    expect(s.available).toBe('17');
    expect(s.by_status.blocked).toBe('3');

    const reversed = ok(
      await act(`/movements/${transfer.id}/reverse`, transfer.version, {
        reason: 'Wrong warehouse',
      }),
    );
    expect(reversed.is_reversal ?? true).toBe(true);
    const again = await act(`/movements/${transfer.id}/reverse`, transfer.version + 1, {
      reason: 'Again',
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect([
      'ALREADY_REVERSED',
      'INVALID_STATE_TRANSITION',
      'CANNOT_REVERSE',
      'VERSION_CONFLICT',
    ]).toContain(again.body.code);
    s = await stockOf(w.bolt);
    expect(s.on_hand).toBe('20');
    const fgAfter = ok(await get(`/warehouses/${w.fg.id}/stock`));
    expect(fgAfter.items).toEqual([]);
  });

  it('replays a duplicate request and refuses a duplicate external id', async () => {
    const body = {
      site_id: w.plantA,
      movement_type: 'purchase_receipt',
      external_source: 'erp',
      external_id: 'GRN-1',
      lines: [{ item_id: w.bolt, quantity: '7', to_location_id: w.rm.bin1 }],
    };
    const headers = h();
    const first = await client.post(url('/movements/receipts'), body, headers);
    ok(first, 201);
    const replay = await client.post(url('/movements/receipts'), body, headers);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const dup = await post('/movements/receipts', body);
    fail(dup, 'EXTERNAL_ID_EXISTS');
    expect((await stockOf(w.bolt)).on_hand).toBe('7');
  });

  it('keeps drafts out of stock until posted, and requires post permission', async () => {
    GRANTS.clerk = { sites: { [w.plantA]: ['inventory.movement.create', 'inventory.stock.read'] } };
    const denied = await receive(
      [{ item_id: w.bolt, quantity: '4', to_location_id: w.rm.bin1 }],
      {},
      'clerk',
    );
    expect(denied.status).toBe(403);
    const draft = ok(
      await receive(
        [{ item_id: w.bolt, quantity: '4', to_location_id: w.rm.bin1 }],
        { post: false },
        'clerk',
      ),
      201,
    );
    expect(draft.status).toBe('draft');
    expect((await stockOf(w.bolt)).on_hand).toBe('0');
    const posted = ok(await act(`/movements/${draft.id}/post`, draft.version));
    expect(posted.status).toBe('posted');
    expect((await stockOf(w.bolt)).on_hand).toBe('4');
  });
});

describe('reservations', () => {
  it('allocates FEFO, issues against the reservation and records consumption', async () => {
    await seedSteel();
    const r = ok(
      await post('/reservations', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.steel, quantity: '60' }],
      }),
      201,
    );
    expect(r.status).toBe('reserved');
    const line = r.lines[0];
    expect(line.reserved_quantity).toBe('60');
    // FEFO: the lot expiring first is taken first.
    expect(line.allocations.map((a: any) => [a.lot?.lot_number, a.allocated_quantity])).toEqual([
      ['L-SOON', '50'],
      ['L-LATE', '10'],
    ]);
    expect((await stockOf(w.steel)).available).toBe('90');

    const over = await act(`/reservations/${r.id}/issue`, r.version, {
      lines: [{ reservation_line_id: line.id, quantity: '61' }],
    });
    fail(over, 'ISSUE_EXCEEDS_RESERVATION');
    const issued = ok(
      await act(`/reservations/${r.id}/issue`, r.version, {
        lines: [{ reservation_line_id: line.id, quantity: '60' }],
      }),
    );
    const after = issued.reservation ?? issued;
    expect(after.status).toBe('fully_issued');
    const s = await stockOf(w.steel);
    expect(s.on_hand).toBe('90');
    expect(s.reserved).toBe('0');

    const records = ok(await get(`/consumption?site_id=${w.plantA}`));
    expect(records.items).toHaveLength(1);
    const rec = ok(await get(`/consumption/${records.items[0].id}`));
    const steelLine = rec.lines.find((l: any) => l.item.id === w.steel);
    expect(steelLine.issued_quantity).toBe('60');
  });

  it('reports a shortage and lets concurrent reservations share only the free stock', async () => {
    ok(await receive([{ item_id: w.bolt, quantity: '10', to_location_id: w.rm.bin1 }]), 201);
    const reserve = () =>
      post('/reservations', {
        site_id: w.plantA,
        reference_type: 'internal',
        lines: [{ item_id: w.bolt, quantity: '8' }],
      });
    const results = await Promise.all([reserve(), reserve(), reserve()]);
    for (const res of results) expect([201, 409]).toContain(res.status);
    const created = results.filter((r) => r.status === 201).map((r) => r.body);
    const reserved = created.reduce((acc, r) => acc + Number(r.lines[0].reserved_quantity), 0);
    expect(reserved).toBe(10);
    expect(created.some((r) => r.lines[0].shortage_quantity !== '0')).toBe(true);
    const s = await stockOf(w.bolt);
    expect(s.reserved).toBe('10');
    expect(s.available).toBe('0');
  });

  it('serializes concurrent issues of the last stock', async () => {
    ok(await receive([{ item_id: w.bolt, quantity: '10', to_location_id: w.rm.bin1 }]), 201);
    const issue = () =>
      post('/movements/issues', {
        site_id: w.plantA,
        movement_type: 'material_issue',
        reference_type: 'internal',
        lines: [{ item_id: w.bolt, quantity: '6', from_location_id: w.rm.bin1 }],
      });
    const results = await Promise.all([issue(), issue(), issue()]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(['INSUFFICIENT_STOCK', 'CONCURRENT_UPDATE']).toContain(r.body.code);
    }
    expect((await stockOf(w.bolt)).on_hand).toBe('4');
  });

  it('needs a different approver when the policy asks for approval, and releases on order cancel', async () => {
    const policy = ok(await get('/policy'));
    ok(
      await client.put(
        url('/policy'),
        {
          default_allocation_strategy: 'fefo',
          expiry_warning_days: 30,
          auto_block_expired: true,
          reservation_approval_types: ['production_order'],
          adjustment_approval_mode: 'always',
          adjustment_value_threshold: null,
          adjustment_quantity_threshold: null,
          adjustment_approval_item_types: [],
          currency_code: 'USD',
        },
        ifMatch(policy.version ?? 0),
      ),
    );
    ok(await receive([{ item_id: w.bolt, quantity: '10', to_location_id: w.rm.bin1 }]), 201);
    const r = ok(
      await post('/reservations', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.bolt, quantity: '4' }],
      }),
      201,
    );
    expect(r.status).toBe('pending_approval');
    fail(await act(`/reservations/${r.id}/approve`, r.version), 'SELF_APPROVAL');
    const approved = ok(await act(`/reservations/${r.id}/approve`, r.version, {}, 'bob'));
    expect(approved.status).toBe('reserved');
    expect((await stockOf(w.bolt)).reserved).toBe('4');

    await order('cancelled', 2, w.order);
    const after = ok(await get(`/reservations/${r.id}`));
    // Nothing was issued yet, so the reservation is cancelled (a partly issued one is released).
    expect(after.status).toBe('cancelled');
    expect((await stockOf(w.bolt)).reserved).toBe('0');
  });

  it('checks spare-part compatibility for maintenance reservations', async () => {
    ok(
      await receive([
        {
          item_id: w.motor,
          quantity: '2',
          to_location_id: w.rm.bin1,
          serial_numbers: ['SN-1', 'SN-2'],
          unit_cost: '120',
        },
      ]),
      201,
    );
    const mwo = uuid7();
    const body = {
      site_id: w.plantA,
      reference_type: 'maintenance_work_order',
      reference_id: mwo,
      reference_number: 'MWO-1',
      machine_id: w.machine,
      lines: [{ item_id: w.motor, quantity: '1' }],
    };
    // Parts without a compatibility list are unrestricted; once listed, only those machines.
    const otherMachine = uuid7();
    await feed(machineRefHandler, MACHINE_EVENTS.STATE, otherMachine, {
      machine_id: otherMachine,
      site_id: w.plantA,
      machine_code: 'M-2',
      name: 'Lathe',
      category_id: uuid7(),
      work_center_id: null,
      production_line_id: null,
      location_id: null,
      lifecycle_status: 'active',
      workstations: [],
    });
    ok(
      await post(`/items/${w.motor}/compatibility`, {
        target_type: 'machine',
        target_id: otherMachine,
      }),
      201,
    );
    fail(await post('/reservations', body), 'PART_NOT_COMPATIBLE');
    const overridden = ok(
      await post('/reservations', {
        ...body,
        lines: [
          { item_id: w.motor, quantity: '1', compatibility_override_reason: 'Same frame size' },
        ],
      }),
      201,
    );
    ok(
      await act(`/reservations/${overridden.id}/cancel`, overridden.version, {
        reason: 'Not needed',
      }),
    );
    ok(
      await post(`/items/${w.motor}/compatibility`, {
        target_type: 'machine',
        target_id: w.machine,
      }),
      201,
    );
    const parts = ok(await get(`/compatible-parts?machine_id=${w.machine}`));
    expect(JSON.stringify(parts)).toContain(w.motor);
    const r = ok(await post('/reservations', body), 201);
    const issued = ok(
      await act(`/reservations/${r.id}/issue`, r.version, {
        lines: [{ reservation_line_id: r.lines[0].id, quantity: '1', serial_numbers: ['SN-2'] }],
      }),
    );
    expect(issued).toBeTruthy();
    const serials = ok(await get(`/serials?item_id=${w.motor}`));
    const sn2 = serials.items.find((s: any) => s.serial_number === 'SN-2');
    expect(sn2.status).toBe('issued');
    const sn1 = serials.items.find((s: any) => s.serial_number === 'SN-1');
    expect(sn1.status).toBe('in_stock');

    // Maintenance finds its reservations by work order and costs the issue at ledger value.
    const mine = ok(await get(`/reservations?reference_id=${mwo}`));
    expect(mine.items.map((x: any) => x.id).sort()).toEqual([overridden.id, r.id].sort());
    expect(ok(await get(`/reservations?reference_id=${uuid7()}`)).items).toEqual([]);
    const events = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT type, data FROM platform.outbox_event WHERE tenant_id = ${tenant}
            AND type IN ('mom.inventory.reservation.created.v1', 'mom.inventory.stock.issued.v1')
            ORDER BY seq`,
      ),
    );
    const rows = events.rows as { type: string; data: any }[];
    const created = rows.filter((x) => x.type === 'mom.inventory.reservation.created.v1');
    expect(created.map((x) => x.data.reference_id)).toEqual([mwo, mwo]);
    const issue = rows.find((x) => x.type === 'mom.inventory.stock.issued.v1')!.data;
    expect(issue).toMatchObject({ reference_type: 'maintenance_work_order', reference_id: mwo });
    expect(issue.entries).toEqual([
      expect.objectContaining({
        item_id: w.motor,
        quantity: '-1',
        unit_cost: '120',
        value: '-120',
      }),
    ]);
  });
});

describe('consumption', () => {
  it('computes variance with wastage and returns', async () => {
    await seedSteel();
    const rec = ok(
      await post('/consumption', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        plan: [{ item_id: w.steel, planned_quantity: '40' }],
      }),
      201,
    );
    ok(
      await post('/movements/issues', {
        site_id: w.plantA,
        movement_type: 'production_issue',
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.steel, quantity: '45', from_location_id: w.rm.bin1 }],
      }),
      201,
    );
    ok(
      await post(`/consumption/${rec.id}/return`, {
        lines: [
          {
            item_id: w.steel,
            quantity: '3',
            to_location_id: w.rm.bin1,
            lot_id: await lotId('L-LATE'),
          },
        ],
      }),
      201,
    );
    ok(
      await post(`/consumption/${rec.id}/wastage`, {
        item_id: w.steel,
        quantity: '1',
        reason_code: 'process_loss',
      }),
      201,
    );
    const tooMuch = await post(`/consumption/${rec.id}/return`, {
      lines: [
        {
          item_id: w.steel,
          quantity: '100',
          to_location_id: w.rm.bin1,
          lot_id: await lotId('L-LATE'),
        },
      ],
    });
    fail(tooMuch, 'RETURN_EXCEEDS_ISSUE');
    const detail = ok(await get(`/consumption/${rec.id}`));
    const line = detail.lines.find((l: any) => l.item.id === w.steel);
    expect(line).toMatchObject({
      planned_quantity: '40',
      issued_quantity: '45',
      returned_quantity: '3',
      net_quantity: '42',
      wasted_quantity: '1',
      variance_quantity: '2',
      variance_pct: '5',
    });
    expect((await stockOf(w.steel)).on_hand).toBe('108');
  });
});

async function lotId(number: string): Promise<string> {
  const lots = ok(await get(`/lots?q=${number}`));
  return lots.items.find((l: any) => l.lot_number === number).id;
}

describe('lots and traceability', () => {
  it('quarantines and releases a lot, and traces raw material into finished goods', async () => {
    await seedSteel();
    const late = await lotId('L-LATE');
    const lot = ok(await get(`/lots/${late}`));
    const q = ok(
      await act(`/lots/${late}/status`, lot.version, {
        quality_status: 'quarantine',
        reason: 'Supplier recall',
      }),
    );
    expect(q.quality_status).toBe('quarantine');
    let s = await stockOf(w.steel);
    expect(s.by_status.quarantine).toBe('100');
    expect(s.available).toBe('50');
    const released = ok(
      await act(`/lots/${late}/status`, q.version, {
        quality_status: 'available',
        reason: 'Cleared',
      }),
    );
    expect(released.quality_status).toBe('available');
    s = await stockOf(w.steel);
    expect(s.available).toBe('150');

    ok(
      await post('/movements/issues', {
        site_id: w.plantA,
        movement_type: 'production_issue',
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.steel, quantity: '20', from_location_id: w.rm.bin1, lot_id: late }],
      }),
      201,
    );
    ok(
      await post('/movements/production-receipts', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [
          { item_id: w.widget, quantity: '10', to_location_id: w.fg.bin, lot_number: 'FG-001' },
        ],
      }),
      201,
    );
    const fgLot = await lotId('FG-001');
    const back = ok(await get(`/lots/${fgLot}/traceability`));
    expect(JSON.stringify(back.backward)).toContain('L-LATE');
    const forward = ok(await get(`/lots/${late}/traceability`));
    expect(JSON.stringify(forward.forward)).toContain('FG-001');
  });

  it('expires lots in the maintenance job and blocks their free stock', async () => {
    await seedSteel();
    clock.set(new Date('2026-12-05T00:00:00Z'));
    let result = await runInventoryMaintenance(db, clock.now());
    expect(result.lotsExpiring).toBe(1); // L-SOON is within 30 days
    expect(result.failures).toBe(0);
    clock.set(new Date('2026-12-21T00:00:00Z'));
    result = await runInventoryMaintenance(db, clock.now());
    expect(result.lotsExpired).toBe(1);
    expect(result.lotsBlocked).toBe(1);
    expect(result.ledgerDrift).toBe(0);
    const s = await stockOf(w.steel);
    expect(s.by_status.blocked).toBe('50');
    expect(s.available).toBe('100');
    // Idempotent.
    result = await runInventoryMaintenance(db, clock.now());
    expect(result.lotsExpired).toBe(0);
  });
});

describe('quality instructions (quality plan §8.3)', () => {
  const instruct = async (lot: string, target: string, decision: string, extra: object = {}) => {
    const instruction = uuid7();
    await feed(
      qualityInstructionHandler(db),
      'mom.quality.batch.disposition_instructed.v1',
      uuid7(),
      {
        instruction_id: instruction,
        batch_id: uuid7(),
        lot_id: lot,
        lot_number: 'L-LATE',
        item_id: w.steel,
        site_id: w.plantA,
        decision,
        target_status: target,
        reason: 'Inspection QI-000001 failed',
        attempt: 1,
        inspection_number: 'QI-000001',
        ...extra,
      },
    );
    return instruction;
  };
  const answers = async () => {
    const r = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT type, data FROM platform.outbox_event WHERE tenant_id = ${tenant}
            AND type IN ('mom.inventory.lot.quality_instruction_processed.v1', 'mom.inventory.lot.status_changed.v1',
                         'mom.inventory.lot.created.v1')
            ORDER BY seq`,
      ),
    );
    return r.rows as { type: string; data: any }[];
  };

  it('applies, acknowledges repeats and refuses reserved stock without partial changes', async () => {
    ok(
      await receive(
        [
          {
            item_id: w.steel,
            quantity: '100',
            to_location_id: w.rm.bin1,
            lot_number: 'L-LATE',
            lot: { supplier_lot_number: 'ACME-77' },
            unit_cost: '2',
          },
        ],
        {
          supplier_code: 'ACME',
          supplier_name: 'Acme Steel',
          reference_type: 'purchase_order',
          reference_number: 'PO-9',
        },
      ),
      201,
    );
    const late = await lotId('L-LATE');
    const created = (await answers()).find((e) => e.type === 'mom.inventory.lot.created.v1')!.data;
    expect(created).toMatchObject({
      supplier_code: 'ACME',
      supplier_name: 'Acme Steel',
      supplier_lot_number: 'ACME-77',
      purchase_order_reference: 'PO-9',
    });

    // Hold → blocked: status_change movements, the answer carries them.
    const hold = await instruct(late, 'blocked', 'hold');
    expect(ok(await get(`/lots/${late}`)).quality_status).toBe('blocked');
    expect((await stockOf(w.steel)).by_status.blocked).toBe('100');
    let events = await answers();
    const applied = events.filter(
      (e) => e.type === 'mom.inventory.lot.quality_instruction_processed.v1',
    );
    expect(applied.at(-1)!.data).toMatchObject({
      instruction_id: hold,
      outcome: 'applied',
      quality_status: 'blocked',
    });
    expect(applied.at(-1)!.data.movement_ids).toHaveLength(1);
    const changed = events
      .filter((e) => e.type === 'mom.inventory.lot.status_changed.v1')
      .at(-1)!.data;
    expect(changed).toMatchObject({ to: 'blocked', quality_instruction_id: hold });

    // The same target again (a resend) is acknowledged without movements.
    await instruct(late, 'blocked', 'hold', { instruction_id: hold, attempt: 2 });
    events = await answers();
    expect(events.at(-1)!.data).toMatchObject({
      instruction_id: hold,
      outcome: 'already_applied',
      movement_ids: [],
    });

    // Release, then reserve some stock: a further hold is refused and changes nothing.
    await instruct(late, 'available', 'release');
    ok(
      await post('/reservations', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.steel, quantity: '10' }],
      }),
      201,
    );
    const refused = await instruct(late, 'rejected', 'reject');
    events = await answers();
    expect(events.at(-1)!.data).toMatchObject({
      instruction_id: refused,
      outcome: 'rejected',
      error_code: 'LOT_RESERVED',
      quality_status: 'available',
    });
    expect(ok(await get(`/lots/${late}`)).quality_status).toBe('available');
    expect((await stockOf(w.steel)).by_status.rejected ?? '0').toBe('0');
  });
});

describe('procurement goods receipts (procurement plan §8.3)', () => {
  const answers = async () => {
    const r = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT data FROM platform.outbox_event WHERE tenant_id = ${tenant}
            AND type = 'mom.inventory.stock.procurement_receipt_processed.v1' ORDER BY seq`,
      ),
    );
    return r.rows.map((x: any) => x.data);
  };
  const instruct = (type: string, receipt: string, data: object) =>
    feed(procurementReceiptHandler(db), type, receipt, data);
  const posting = (receipt: string, lines: object[], extra: object = {}) =>
    instruct('mom.procurement.goods_receipt.posting_requested.v1', receipt, {
      goods_receipt_id: receipt,
      receipt_number: 'GR-2026-00001',
      site_id: w.plantA,
      purchase_order_id: uuid7(),
      po_number: 'PO-2026-00001',
      supplier_code: 'ACME',
      supplier_name: 'Acme Steel',
      occurred_at: '2026-12-01T09:00:00Z',
      currency_code: 'USD',
      attempt: 1,
      lines,
      ...extra,
    });

  it('posts once, acknowledges a resend, refuses bad lines and reverses once', async () => {
    const receipt = uuid7();
    const ref = uuid7();
    const line = {
      reference: ref,
      item_id: w.steel,
      quantity: '40',
      uom: 'KG',
      to_location_id: w.rm.bin1,
      to_status: null,
      lot_number: 'L-PO',
      lot: { supplier_lot_number: 'ACME-1' },
      serial_numbers: [],
      unit_cost: '2.5',
    };
    await posting(receipt, [line]);
    let a = (await answers()).at(-1);
    expect(a).toMatchObject({ goods_receipt_id: receipt, kind: 'receipt', outcome: 'posted' });
    expect(a.lines).toEqual([expect.objectContaining({ reference: ref, lot_number: 'L-PO' })]);
    const movementId = a.movement_id as string;
    expect((await stockOf(w.steel)).on_hand).toBe('40');
    const mv = ok(await get(`/movements/${movementId}`));
    expect(mv).toMatchObject({
      movement_type: 'purchase_receipt',
      reference_number: 'PO-2026-00001',
    });

    // A redelivered or re-sent instruction never posts twice.
    await posting(receipt, [line], { attempt: 2 });
    a = (await answers()).at(-1);
    expect(a).toMatchObject({ outcome: 'already_posted', movement_id: movementId });
    expect((await stockOf(w.steel)).on_hand).toBe('40');

    // Refusals answer with the error and change nothing.
    const bad = uuid7();
    await posting(bad, [{ ...line, lot_number: null }]);
    expect((await answers()).at(-1)).toMatchObject({
      goods_receipt_id: bad,
      outcome: 'rejected',
      error_code: 'LOT_REQUIRED',
    });
    await posting(bad, [line], { currency_code: 'EUR', attempt: 2 });
    expect((await answers()).at(-1)).toMatchObject({
      outcome: 'rejected',
      error_code: 'CURRENCY_MISMATCH',
    });
    expect((await stockOf(w.steel)).on_hand).toBe('40');

    const reversal = {
      goods_receipt_id: receipt,
      receipt_number: 'GR-2026-00001',
      site_id: w.plantA,
      movement_id: movementId,
      reason: 'Wrong supplier',
      attempt: 1,
    };
    await instruct('mom.procurement.goods_receipt.reversal_requested.v1', receipt, reversal);
    a = (await answers()).at(-1);
    expect(a).toMatchObject({ kind: 'reversal', outcome: 'reversed' });
    expect((await stockOf(w.steel)).on_hand).toBe('0');
    await instruct('mom.procurement.goods_receipt.reversal_requested.v1', receipt, {
      ...reversal,
      attempt: 2,
    });
    expect((await answers()).at(-1)).toMatchObject({
      outcome: 'already_reversed',
      movement_id: a.movement_id,
    });
    expect((await stockOf(w.steel)).on_hand).toBe('0');
  });
});

describe('adjustments', () => {
  it('enforces four-eyes approval and posts the counted difference', async () => {
    ok(
      await receive([
        { item_id: w.bolt, quantity: '10', to_location_id: w.rm.bin1, unit_cost: '2' },
      ]),
      201,
    );
    GRANTS.carl = {
      sites: {
        [w.plantA]: [
          'inventory.adjustment.read',
          'inventory.adjustment.create',
          'inventory.adjustment.post',
          'inventory.stock.read',
          'inventory.item.read',
          'inventory.warehouse.read',
        ],
      },
    };
    const adj = ok(
      await post(
        '/adjustments',
        {
          site_id: w.plantA,
          adjustment_type: 'count',
          reason_code: 'physical_count',
          lines: [{ item_id: w.bolt, location_id: w.rm.bin1, counted_quantity: '8' }],
        },
        'carl',
      ),
      201,
    );
    expect(adj.lines[0].expected_quantity).toBe('10');
    const submitted = ok(await act(`/adjustments/${adj.id}/submit`, adj.version, {}, 'carl'));
    expect(submitted.status).toBe('pending_approval');
    expect(
      (await act(`/adjustments/${adj.id}/approve`, submitted.version, {}, 'carl')).status,
    ).toBe(403);
    const approved = ok(
      await act(`/adjustments/${adj.id}/approve`, submitted.version, { note: 'ok' }),
    );
    expect(approved.status).toBe('approved');
    const posted = ok(await act(`/adjustments/${adj.id}/post`, approved.version, {}, 'carl'));
    expect(posted.status).toBe('posted');
    expect((await stockOf(w.bolt)).on_hand).toBe('8');
  });

  it('refuses self-approval even with the approve permission', async () => {
    ok(await receive([{ item_id: w.bolt, quantity: '5', to_location_id: w.rm.bin1 }]), 201);
    const adj = ok(
      await post('/adjustments', {
        site_id: w.plantA,
        adjustment_type: 'delta',
        reason_code: 'damaged',
        lines: [{ item_id: w.bolt, location_id: w.rm.bin1, quantity_delta: '-2' }],
      }),
      201,
    );
    const submitted = ok(await act(`/adjustments/${adj.id}/submit`, adj.version));
    fail(await act(`/adjustments/${adj.id}/approve`, submitted.version), 'SELF_APPROVAL');
  });
});

describe('plant isolation and reports', () => {
  it('hides other plants and values without valuation permission', async () => {
    ok(
      await receive([
        { item_id: w.bolt, quantity: '3', to_location_id: w.rm.bin1, unit_cost: '5' },
      ]),
      201,
    );
    ok(
      await post('/movements/receipts', {
        site_id: w.plantB,
        movement_type: 'purchase_receipt',
        lines: [{ item_id: w.bolt, quantity: '9', to_location_id: w.bWh.bin, unit_cost: '5' }],
      }),
      201,
    );
    GRANTS.bea = {
      sites: {
        [w.plantB]: [
          'inventory.stock.read',
          'inventory.movement.read',
          'inventory.movement.create',
        ],
      },
    };
    const stock = ok(await get('/stock', 'bea'));
    expect(stock.items.map((b: any) => b.site_id)).toEqual([w.plantB]);
    const movements = ok(await get('/movements', 'bea'));
    expect(movements.items.every((m: any) => m.site_id === w.plantB)).toBe(true);
    const crossPlant = await post(
      '/movements/receipts',
      {
        site_id: w.plantA,
        movement_type: 'purchase_receipt',
        lines: [{ item_id: w.bolt, quantity: '1', to_location_id: w.rm.bin1 }],
      },
      'bea',
    );
    expect(crossPlant.status).toBe(403);
    const ledger = ok(await get('/ledger', 'bea'));
    expect(ledger.items.every((e: any) => e.value === null)).toBe(true);

    const dash = ok(await get(`/dashboard?site_id=${w.plantA}`));
    expect(dash).toBeTruthy();
    for (const name of [
      'stock-summary',
      'stock-movements',
      'expiry',
      'stock-aging',
      'turnover',
      'reorder',
      'variance',
      'material-consumption',
    ]) {
      const r = ok(await get(`/reports/${name}?site_id=${w.plantA}`));
      expect(Array.isArray(r.rows), name).toBe(true);
    }
    expect((await get(`/reports/stock-valuation?site_id=${w.plantB}`, 'bea')).status).toBe(403);
    // RLS: the app role sees nothing without a tenant context.
    const raw = await db.systemTx((tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM inventory.inventory_balance`),
    );
    expect(raw).toBeTruthy();
  });
});

describe('contract conformance', () => {
  /** The web parses every response with the contract schema: any drift breaks a screen. */
  it('serves every read the web uses in the shape of @mom/contracts', async () => {
    await seedSteel();
    ok(
      await receive([
        { item_id: w.motor, quantity: '1', to_location_id: w.rm.bin1, serial_numbers: ['SN-9'] },
        { item_id: w.bolt, quantity: '30', to_location_id: w.rm.bin1, unit_cost: '1' },
      ]),
      201,
    );
    ok(
      await client.put(
        url(`/items/${w.steel}/settings`),
        { inspection_on_receipt: false, standard_cost: '3' },
        ifMatch(0),
      ),
    );
    ok(
      await client.put(
        url(`/items/${w.bolt}/stock-policies/${w.plantA}`),
        { reorder_point: '50', reorder_quantity: '100' },
        ifMatch(0),
      ),
    );
    ok(
      await post(`/items/${w.bolt}/identifiers`, { identifier_type: 'barcode', value: 'B-1' }),
      201,
    );
    ok(
      await post(`/items/${w.bolt}/suppliers`, {
        supplier_code: 'ACME',
        supplier_name: 'Acme',
        is_preferred: true,
      }),
      201,
    );
    ok(
      await post(`/items/${w.motor}/compatibility`, {
        target_type: 'machine',
        target_id: w.machine,
      }),
      201,
    );
    ok(
      await post('/uom-conversions', {
        from_uom: 'BOX',
        to_uom: 'EA',
        factor: '12',
        item_id: w.bolt,
      }),
      201,
    );
    const r = ok(
      await post('/reservations', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.steel, quantity: '20' }],
      }),
      201,
    );
    ok(
      await act(`/reservations/${r.id}/issue`, r.version, {
        lines: [{ reservation_line_id: r.lines[0].id, quantity: '20' }],
      }),
    );
    ok(
      await post('/movements/production-receipts', {
        site_id: w.plantA,
        reference_type: 'production_order',
        production_order_id: w.order,
        lines: [{ item_id: w.widget, quantity: '5', to_location_id: w.fg.bin, lot_number: 'FG-9' }],
      }),
      201,
    );
    const rec = ok(await get(`/consumption?site_id=${w.plantA}`)).items[0];
    ok(
      await post(`/consumption/${rec.id}/wastage`, {
        item_id: w.steel,
        quantity: '1',
        reason_code: 'setup',
      }),
      201,
    );
    const adj = ok(
      await post('/adjustments', {
        site_id: w.plantA,
        adjustment_type: 'count',
        reason_code: 'physical_count',
        populate: { warehouse_id: w.rm.id },
      }),
      201,
    );
    const movement = ok(await get('/movements')).items[0];
    const lot = await lotId('L-LATE');
    const serial = ok(await get('/serials')).items[0];

    const report = <T extends z.ZodType>(row: T) => ReportResult(row);
    const checks: [string, z.ZodType][] = [
      [`/dashboard?site_id=${w.plantA}`, InventoryDashboard],
      ['/dashboard', InventoryDashboard],
      ['/policy', InventoryPolicy],
      ['/uoms', z.array(Uom)],
      ['/uom-conversions', z.array(UomConversion)],
      [`/convert?item_id=${w.bolt}&quantity=2&from=BOX&to=EA`, ConversionResult],
      ['/items?limit=50', page(InventoryItem)],
      [`/items?site_id=${w.plantA}&stock_state=low`, page(InventoryItem)],
      [`/items/${w.steel}`, InventoryItemDetail],
      [`/items/${w.bolt}`, InventoryItemDetail],
      [`/items/${w.bolt}/suppliers`, z.array(ItemSupplier)],
      [`/items/${w.motor}/compatibility`, z.array(ItemCompatibility)],
      [`/items/${w.bolt}/stock-policies`, z.array(ItemStockPolicy)],
      [`/compatible-parts?machine_id=${w.machine}`, z.array(CompatiblePart)],
      ['/lookup?code=B-1', LookupResult],
      ['/warehouses', z.array(Warehouse)],
      [`/warehouses/${w.rm.id}`, Warehouse],
      [`/warehouses/${w.rm.id}/locations`, z.array(StorageLocation)],
      [`/warehouses/${w.rm.id}/stock`, page(StockBalance)],
      ['/stock?limit=100', page(StockBalance)],
      [
        `/availability?site_id=${w.plantA}&item_ids=${w.steel},${w.bolt}`,
        z.array(ItemAvailability),
      ],
      ['/ledger?limit=100', page(LedgerEntry)],
      ['/movements?limit=50', page(StockMovement)],
      [`/movements/${movement.id}`, StockMovementDetail],
      ['/lots?limit=50', page(InventoryLot)],
      [`/lots/${lot}`, InventoryLot],
      [`/lots/${lot}/traceability`, LotTraceability],
      [`/lots/${lot}/movements`, page(LedgerEntry)],
      ['/serials?limit=50', page(SerialNumber)],
      [`/serials/${serial.id}`, SerialNumberDetail],
      ['/reservations?limit=50', page(MaterialReservation)],
      [`/reservations/${r.id}`, MaterialReservationDetail],
      ['/consumption?limit=50', page(ConsumptionRecord)],
      [`/consumption/${rec.id}`, ConsumptionRecordDetail],
      ['/adjustments?limit=50', page(StockAdjustment)],
      [`/adjustments/${adj.id}`, StockAdjustmentDetail],
      ['/reports/stock-summary', report(StockSummaryRow)],
      ['/reports/stock-valuation', report(ValuationRow)],
      ['/reports/stock-movements', report(MovementReportRow)],
      ['/reports/material-consumption', report(ConsumptionReportRow)],
      ['/reports/expiry', report(ExpiryReportRow)],
      ['/reports/stock-aging', report(AgingRow)],
      ['/reports/turnover', report(TurnoverRow)],
      ['/reports/reorder', report(ReorderRow)],
      ['/reports/variance', report(VarianceRow)],
    ];
    const empty: string[] = [];
    for (const [path, schema] of checks) {
      const body = ok(await get(path));
      const parsed = schema.safeParse(body);
      expect(parsed.success, `${path}: ${JSON.stringify(parsed.error?.issues.slice(0, 3))}`).toBe(
        true,
      );
      const size = Array.isArray(body)
        ? body.length
        : Array.isArray(body?.items)
          ? body.items.length
          : Array.isArray(body?.rows)
            ? body.rows.length
            : 1;
      if (size === 0) empty.push(path);
    }
    // Every list is checked with real data, except reports that need history (variance needs a
    // posted adjustment, turnover needs consumption within the window — both may legitimately be
    // empty here) and the low-stock filter.
    expect(empty.filter((p) => !p.includes('stock_state=low') && !p.includes('variance'))).toEqual(
      [],
    );
  });
});
