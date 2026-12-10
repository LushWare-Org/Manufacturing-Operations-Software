/**
 * procurement-service against a real PostgreSQL (plan §12.2): schema model, configuration, the
 * supplier lifecycle with approval, requisitions with separation of duties, RFQ → quotations →
 * comparison → award → PO, PO approval / issue / confirmation, deliveries, goods receipts with
 * over-receipt control and discrepancies, the inventory posting handshake (instruction, answer,
 * idempotent redelivery, rejection, retry job), reversal, demand signals from inventory events,
 * quality outcomes, reports, the document timeline and plant isolation. Time is a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  INVENTORY_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  QUALITY_EVENTS,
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
import { createProcurementApp } from '../src/app';
import { runProcurementMaintenance } from '../src/application/maintenance';
import {
  belowReorderHandler,
  inspectionHandler,
  itemRefHandler,
  planningRequestHandler,
  receiptProcessedHandler,
  siteRefHandler,
  uomConversionRefHandler,
  workflowOutcomeHandler,
} from '../src/consumers';
import { PROCUREMENT_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, procurementSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
const START = new Date('2026-12-01T08:00:00Z');
const clock = new FixedClock(START);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};
const uid = (name: string) => nameUuid(name);

interface World {
  plantA: string;
  plantB: string;
  bolt: string;
  steel: string;
  binA: string;
}
let w: World;

/** alice = requester / buyer, bob = approver; both tenant admins unless GRANTS say otherwise. */
const h = (user = 'alice', extra: Record<string, string> = {}) =>
  cmdHeaders(tenant, extra, { user });
const url = (path: string) => `/api/v1/procurement${path}`;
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

async function item(code: string, tracking: string) {
  const id = uuid7();
  await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, id, {
    item_id: id,
    code,
    name: code,
    item_type: 'raw',
    base_uom: 'EA',
    tracking,
    procurement: 'buy',
    status: 'active',
    shelf_life_days: null,
  });
  return id;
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
  ok(await post('/config/seed', {}));
  return {
    plantA,
    plantB,
    bolt: await item('BOLT', 'none'),
    steel: await item('STEEL', 'lot'),
    binA: uuid7(),
  };
}

/** Approves whatever approval is pending for `subjectId` as `user`. */
async function approve(subjectId: string, user = 'bob') {
  const list = ok(await get('/approvals?status=pending', user));
  const a = list.items.find((x: any) => x.subject_id === subjectId);
  expect(a, `pending approval for ${subjectId}`).toBeTruthy();
  return ok(await act(`/approvals/${a.id}/approve`, a.version, { comments: 'ok' }, user));
}

/** A supplier taken through evaluation, qualification and approval. */
async function approvedSupplier(code: string) {
  const s = ok(
    await post('/suppliers', {
      code,
      legal_name: `${code} Ltd`,
      currency_code: 'USD',
      risk_level: 'low',
    }),
    201,
  );
  ok(await act(`/suppliers/${s.id}/start-evaluation`, s.version));
  ok(
    await post(`/suppliers/${s.id}/qualifications`, {
      qualification_type: 'initial',
      result: 'qualified',
      score: 90,
    }),
    201,
  );
  let d = ok(await get(`/suppliers/${s.id}`));
  d = ok(await act(`/suppliers/${s.id}/submit`, d.version));
  expect(d.status).toBe('pending_approval');
  await approve(s.id);
  d = ok(await get(`/suppliers/${s.id}`));
  expect(d.status).toBe('approved');
  return d;
}

/** Approved requisition for 100 BOLT at plant A. */
async function approvedRequisition(quantity = '100') {
  const r = ok(
    await post('/requisitions', {
      site_id: w.plantA,
      title: 'Bolts for line 1',
      lines: [{ item_id: w.bolt, quantity, uom: 'EA', estimated_unit_price: '2' }],
      submit: true,
    }),
    201,
  );
  expect(r.status).toBe('pending_approval');
  await approve(r.id);
  const d = ok(await get(`/requisitions/${r.id}`));
  expect(d.status).toBe('approved');
  return d;
}

/** Issued PO for `quantity` BOLT at `price` from `supplier`, sourced from a requisition. */
async function issuedPo(supplierId: string, quantity = '100', price = '2') {
  const req = await approvedRequisition(quantity);
  const created = ok(
    await post('/purchase-orders/from-requisitions', {
      site_id: w.plantA,
      supplier_id: supplierId,
      lines: [{ requisition_line_id: req.lines[0].id, unit_price: price }],
      expected_delivery_date: '2026-12-10',
    }),
    201,
  );
  const poId = created.id as string;
  let po = ok(await get(`/purchase-orders/${poId}`));
  po = ok(await act(`/purchase-orders/${poId}/submit`, po.version));
  if (po.status === 'pending_approval') {
    await approve(poId);
    po = ok(await get(`/purchase-orders/${poId}`));
  }
  expect(po.status).toBe('approved');
  po = ok(await act(`/purchase-orders/${poId}/issue`, po.version));
  expect(po.status).toBe('issued');
  return po;
}

/** Inventory's answer to the newest posting instruction of `receiptId`. */
async function answer(receiptId: string, outcome: string, extra: object = {}) {
  const instruction = (await outbox('mom.procurement.goods_receipt.posting_requested.v1'))
    .filter((e) => e.data.goods_receipt_id === receiptId)
    .at(-1)!;
  await feed(
    receiptProcessedHandler(db),
    INVENTORY_EVENTS.STOCK_PROCUREMENT_RECEIPT_PROCESSED,
    receiptId,
    {
      goods_receipt_id: receiptId,
      kind: 'receipt',
      outcome,
      movement_id: outcome.endsWith('posted') ? uuid7() : null,
      movement_number: outcome.endsWith('posted') ? 'MV-000001' : null,
      lines: instruction.data.lines.map((l: any) => ({
        reference: l.reference,
        lot_id: null,
        lot_number: l.lot_number,
        to_status: 'available',
      })),
      ...extra,
    },
    { siteId: w.plantA },
  );
  return instruction;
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
  const settings = procurementSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createProcurementApp(settings, {
    db,
    clock,
    logger: !!process.env.PROC_LOG,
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
    expect(await verifySchema(URLS.owner, PROCUREMENT_TABLES)).toEqual([]);
  });

  it('seeds configuration idempotently and validates the policy', async () => {
    ok(await post('/config/seed', {}));
    const cats = ok(await get('/categories'));
    expect(cats.map((c: any) => c.code)).toEqual(expect.arrayContaining(['RAW', 'MRO', 'SERV']));
    const terms = ok(await get('/terms?type=payment'));
    expect(terms.map((t: any) => t.code)).toEqual(expect.arrayContaining(['NET30']));
    const policy = ok(await get('/policy'));
    expect(policy.base_currency).toBe('USD');
    const put = ok(
      await client.put(
        url('/policy'),
        { over_delivery_tolerance_percent: '5' },
        h('alice', { 'if-match': `"${policy.version}"` }),
      ),
    );
    expect(put.over_delivery_tolerance_percent).toBe('5');
    fail(
      await client.put(
        url('/policy'),
        { comparison_weights: { price: 0 } },
        h('alice', { 'if-match': `"${put.version}"` }),
      ),
      'WEIGHTS_REQUIRED',
    );
  });
});

describe('suppliers', () => {
  it('runs the lifecycle with qualification and approval', async () => {
    const s = ok(await post('/suppliers', { code: 'ACME', legal_name: 'Acme Ltd' }), 201);
    expect(s.status).toBe('prospect');
    const ev = ok(await act(`/suppliers/${s.id}/start-evaluation`, s.version));
    // Submitting without a qualification is refused.
    fail(await act(`/suppliers/${s.id}/submit`, ev.version), 'QUALIFICATION_REQUIRED');
    const supplier = await approvedSupplier('BETA');
    // The approver cannot be the person who submitted (alice): bob approved it.
    const d = ok(
      await act(`/suppliers/${supplier.id}/hold`, supplier.version, { reason: 'Audit finding' }),
    );
    expect(d.status).toBe('on_hold');
    fail(await post('/suppliers', { code: 'BETA', legal_name: 'Duplicate' }), 'SUPPLIER_EXISTS');
    const state = await outbox('mom.procurement.supplier.state.v1');
    expect(state.at(-1)?.data).toMatchObject({ code: 'BETA', status: 'on_hold' });
  });
});

describe('requisitions and approvals', () => {
  it('enforces separation of duties and approves through the inbox', async () => {
    const r = ok(
      await post('/requisitions', {
        site_id: w.plantA,
        title: 'Steel',
        lines: [{ item_id: w.steel, quantity: '50', estimated_unit_price: '10' }],
        submit: true,
      }),
      201,
    );
    expect(r.status).toBe('pending_approval');
    const mine = ok(await get('/approvals?status=pending'));
    const a = mine.items.find((x: any) => x.subject_id === r.id);
    fail(await act(`/approvals/${a.id}/approve`, a.version, {}), 'SEGREGATION_OF_DUTIES');
    ok(await act(`/approvals/${a.id}/reject`, a.version, { comments: 'Use stock' }, 'bob'));
    const rejected = ok(await get(`/requisitions/${r.id}`));
    expect(rejected.status).toBe('rejected');
    expect((await outbox('mom.procurement.requisition.rejected.v1')).length).toBe(1);
  });

  it('routes approvals through Workflow & Approval when the policy says so', async () => {
    const policy = ok(await get('/policy'));
    ok(
      await client.put(
        url('/policy'),
        { approval_engine: 'workflow' },
        h('alice', { 'if-match': `"${policy.version}"` }),
      ),
    );
    const submit = () =>
      post('/requisitions', {
        site_id: w.plantA,
        title: 'Steel via workflow',
        lines: [{ item_id: w.steel, quantity: '50', estimated_unit_price: '10' }],
        submit: true,
      });
    const r = ok(await submit(), 201);
    expect(r.status).toBe('pending_approval');
    const a = ok(await get('/approvals?status=pending', 'bob')).items.find(
      (x: any) => x.subject_id === r.id,
    );
    expect(a.engine).toBe('workflow');
    const submitted = await outbox('mom.procurement.workflow_request.submitted.v1');
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.data).toMatchObject({
      source_module: 'procurement',
      source_request_key: a.id,
      category: 'procurement',
      request_type: 'requisition',
    });
    fail(await act(`/approvals/${a.id}/approve`, a.version, {}, 'bob'), 'APPROVAL_IN_WORKFLOW');

    const outcome = (key: string, result: string) => ({
      request_id: uuid7(),
      request_number: 'WF-000001',
      source_module: 'procurement',
      source_type: 'requisition',
      source_id: r.id,
      source_request_key: key,
      outcome: result,
      reason: null,
      decided_by: uid('bob'),
      decided_at: clock.now().toISOString(),
    });
    const approvedType = 'mom.workflow.approval_request.approved.v1';
    await feed(workflowOutcomeHandler(db), approvedType, a.id, outcome(a.id, 'approved'), {
      siteId: w.plantA,
    });
    expect(ok(await get(`/requisitions/${r.id}`)).status).toBe('approved');
    const executed = await outbox('mom.procurement.workflow_request.executed.v1');
    expect(executed.map((e) => e.data.status)).toEqual(['executed']);
    // A redelivered outcome changes nothing.
    await feed(workflowOutcomeHandler(db), approvedType, a.id, outcome(a.id, 'approved'), {
      siteId: w.plantA,
    });
    expect(await outbox('mom.procurement.workflow_request.executed.v1')).toHaveLength(1);

    // A rejection from the engine rejects the second requisition.
    const r2 = ok(await submit(), 201);
    const a2 = ok(await get('/approvals?status=pending', 'bob')).items.find(
      (x: any) => x.subject_id === r2.id,
    );
    await feed(
      workflowOutcomeHandler(db),
      'mom.workflow.approval_request.rejected.v1',
      a2.id,
      { ...outcome(a2.id, 'rejected'), reason: 'Use stock' },
      { siteId: w.plantA },
    );
    const rejected = ok(await get(`/requisitions/${r2.id}`));
    expect(rejected.status).toBe('rejected');
  });

  it('refuses an emergency requisition without justification', async () => {
    fail(
      await post('/requisitions', {
        site_id: w.plantA,
        title: 'Urgent',
        requisition_type: 'emergency',
        lines: [{ item_id: w.bolt, quantity: '1' }],
        submit: true,
      }),
      'EMERGENCY_JUSTIFICATION_REQUIRED',
    );
  });
});

describe('sourcing', () => {
  it('compares quotations, awards with approval and creates the PO from the award', async () => {
    const s1 = await approvedSupplier('S1');
    const s2 = await approvedSupplier('S2');
    const req = await approvedRequisition();
    const rfq = ok(
      await post('/rfqs', {
        site_id: w.plantA,
        title: 'Bolts',
        requisition_id: req.id,
        supplier_ids: [s1.id, s2.id],
        response_due_at: '2026-12-05T17:00:00Z',
      }),
      201,
    );
    expect(rfq.lines.length).toBe(1);
    const sent = ok(await act(`/rfqs/${rfq.id}/send`, rfq.version));
    expect(sent.status).toBe('sent');
    const line = sent.lines[0].id;
    ok(
      await post(`/rfqs/${rfq.id}/quotations`, {
        supplier_id: s1.id,
        currency_code: 'USD',
        valid_until: '2027-01-31',
        lead_time_days: 10,
        lines: [{ rfq_line_id: line, unit_price: '2.10' }],
      }),
      201,
    );
    const q2 = ok(
      await post(`/rfqs/${rfq.id}/quotations`, {
        supplier_id: s2.id,
        currency_code: 'USD',
        valid_until: '2027-01-31',
        lead_time_days: 5,
        lines: [{ rfq_line_id: line, unit_price: '1.90' }],
      }),
      201,
    );
    const cmp = ok(await get(`/rfqs/${rfq.id}/comparison`));
    expect(cmp.lowest_cost_quotation_id).toBe(q2.id);
    const decision = ok(
      await post(`/rfqs/${rfq.id}/select`, {
        quotation_id: q2.id,
        selection_basis: 'lowest_price',
      }),
      201,
    );
    expect(decision.status).toBe('pending_approval');
    await approve(decision.id);
    const approved = ok(await get(`/sourcing-decisions/${decision.id}`));
    expect(approved.status).toBe('approved');
    expect((await outbox('mom.procurement.rfq.awarded.v1')).length).toBe(1);
    const po = ok(
      await post('/purchase-orders/from-award', { sourcing_decision_id: decision.id }),
      201,
    );
    const poId = po.id;
    const detail = ok(await get(`/purchase-orders/${poId}`));
    expect(detail.supplier.id).toBe(s2.id);
    expect(detail.lines[0].unit_price).toBe('1.90');
    // The requisition is now fully ordered.
    expect(ok(await get(`/requisitions/${req.id}`)).status).toBe('fully_ordered');
  });
});

describe('purchase orders, receiving and the inventory handshake', () => {
  it('receives, posts through inventory, rolls up the PO and reverses', async () => {
    const s = await approvedSupplier('ACME');
    const po = await issuedPo(s.id, '100', '2');
    const confirmed = ok(
      await act(`/purchase-orders/${po.id}/confirmations`, po.version, {
        kind: 'confirmation',
        lines: [
          { po_line_id: po.lines[0].id, confirmed_quantity: '100', confirmed_date: '2026-12-09' },
        ],
      }),
    );
    expect(confirmed.status).toBe('confirmed');
    const dl = ok(
      await post(`/purchase-orders/${po.id}/deliveries`, {
        carrier: 'DHL',
        expected_arrival_date: '2026-12-09',
        lines: [{ po_line_id: po.lines[0].id, quantity: '60' }],
      }),
      201,
    );
    ok(
      await post(`/deliveries/${dl.id}/milestones`, {
        event_type: 'shipped',
        external_event_id: 'trk-1',
      }),
      201,
    );
    ok(
      await post(`/deliveries/${dl.id}/milestones`, {
        event_type: 'shipped',
        external_event_id: 'trk-1',
      }),
      201,
    );
    expect(ok(await get(`/deliveries/${dl.id}`)).status).toBe('shipped');

    // 60 on the note, 58 arrived, 3 damaged.
    const gr = ok(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        delivery_id: dl.id,
        delivery_note_number: 'DN-1',
        lines: [
          {
            po_line_id: po.lines[0].id,
            delivery_note_quantity: '60',
            received_quantity: '58',
            rejected_quantity: '3',
            damaged_quantity: '3',
            rejection_reason: 'Crushed box',
            location_id: w.binA,
          },
        ],
      }),
      201,
    );
    expect(gr.lines[0].accepted_quantity).toBe('55');
    expect(gr.lines[0].missing_quantity).toBe('2');
    const v = ok(await act(`/goods-receipts/${gr.id}/validate`, gr.version));
    expect(v.status).toBe('validated');
    expect(v.discrepancies.map((d: any) => d.discrepancy_type).sort()).toEqual([
      'damaged',
      'missing',
    ]);

    const posting = ok(await act(`/goods-receipts/${gr.id}/post`, v.version));
    expect(posting.status).toBe('posting');
    // Stock is untouched until inventory answers: the PO has nothing received yet.
    expect(ok(await get(`/purchase-orders/${po.id}`)).lines[0].accepted_quantity).toBe('0');
    const instruction = await answer(gr.id, 'posted');
    expect(instruction.data).toMatchObject({ currency_code: 'USD', site_id: w.plantA });
    expect(instruction.data.lines).toEqual([
      expect.objectContaining({ quantity: '55', unit_cost: '2', to_location_id: w.binA }),
    ]);
    // A redelivered answer changes nothing.
    await answer(gr.id, 'already_posted');
    const posted = ok(await get(`/goods-receipts/${gr.id}`));
    expect(posted.status).toBe('posted');
    expect(posted.inventory_movement_number).toBe('MV-000001');
    let pd = ok(await get(`/purchase-orders/${po.id}`));
    expect(pd.status).toBe('partially_received');
    expect(pd.lines[0]).toMatchObject({
      accepted_quantity: '55',
      rejected_quantity: '3',
      received_quantity: '58',
    });

    // Over-receipt beyond the order needs the permission and a reason.
    // A receiving officer (no over_receive) is refused; a manager must give a reason.
    GRANTS.carol = {
      sites: {
        [w.plantA]: [
          'procurement.receipt.read',
          'procurement.receipt.create',
          'procurement.receipt.validate',
          'procurement.receipt.post',
          'procurement.po.read',
        ],
      },
    };
    const gr2 = ok(
      await post(
        '/goods-receipts',
        {
          purchase_order_id: po.id,
          lines: [{ po_line_id: po.lines[0].id, received_quantity: '50', location_id: w.binA }],
        },
        'carol',
      ),
      201,
    );
    fail(await act(`/goods-receipts/${gr2.id}/validate`, gr2.version, {}, 'carol'), 'OVER_RECEIPT');
    fail(
      await act(`/goods-receipts/${gr2.id}/validate`, gr2.version, {}),
      'OVER_RECEIPT_REASON_REQUIRED',
    );
    const v2 = ok(
      await act(`/goods-receipts/${gr2.id}/validate`, gr2.version, {
        over_receipt_reason: 'Supplier sent a full pallet',
      }),
    );
    ok(await act(`/goods-receipts/${gr2.id}/post`, v2.version));
    await answer(gr2.id, 'posted');
    pd = ok(await get(`/purchase-orders/${po.id}`));
    expect(pd.status).toBe('received');

    // Reversal: request, inventory answers, the PO goes back.
    const p2 = ok(await get(`/goods-receipts/${gr2.id}`));
    const rev = ok(
      await act(`/goods-receipts/${gr2.id}/reverse`, p2.version, { reason: 'Wrong PO' }),
    );
    expect(rev.status).toBe('reversal_pending');
    await feed(
      receiptProcessedHandler(db),
      INVENTORY_EVENTS.STOCK_PROCUREMENT_RECEIPT_PROCESSED,
      gr2.id,
      {
        goods_receipt_id: gr2.id,
        kind: 'reversal',
        outcome: 'reversed',
        movement_id: uuid7(),
        movement_number: 'MV-000003',
        lines: [],
      },
      { siteId: w.plantA },
    );
    expect(ok(await get(`/goods-receipts/${gr2.id}`)).status).toBe('reversed');
    pd = ok(await get(`/purchase-orders/${po.id}`));
    expect(pd.status).toBe('partially_received');
    expect(pd.lines[0].accepted_quantity).toBe('55');

    // Timeline from the receipt reaches the requisition and the inventory movements.
    const tl = ok(await get(`/timeline?type=goods_receipt&id=${gr.id}`));
    expect(tl.documents.map((d: any) => d.type)).toEqual(
      expect.arrayContaining(['requisition', 'purchase_order', 'delivery', 'goods_receipt']),
    );
    expect(tl.inventory_movements.map((m: any) => m.movement_number)).toEqual(
      expect.arrayContaining(['MV-000001', 'MV-000003']),
    );
    expect(tl.entries.length).toBeGreaterThan(5);
  });

  it('shows rejected postings as exceptions, resends and gives up after the attempt limit', async () => {
    const s = await approvedSupplier('ACME');
    const po = await issuedPo(s.id, '10', '5');
    const gr = ok(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        lines: [{ po_line_id: po.lines[0].id, received_quantity: '10', location_id: w.binA }],
      }),
      201,
    );
    const v = ok(await act(`/goods-receipts/${gr.id}/validate`, gr.version));
    ok(await act(`/goods-receipts/${gr.id}/post`, v.version));
    await answer(gr.id, 'rejected', {
      error_code: 'LOCATION_NOT_FOUND',
      error_message: 'Bin not found',
    });
    const failed = ok(await get(`/goods-receipts/${gr.id}`));
    expect(failed).toMatchObject({
      status: 'posting_failed',
      posting_error_code: 'LOCATION_NOT_FOUND',
    });
    const exceptions = ok(await get('/goods-receipts?exceptions=true'));
    expect(exceptions.items.map((x: any) => x.id)).toContain(gr.id);
    ok(await act(`/goods-receipts/${gr.id}/resend`, failed.version));
    // No answer: the job re-sends after the retry interval, then fails with NO_RESPONSE.
    for (let i = 0; i < 6; i += 1) {
      clock.set(new Date(clock.now().getTime() + 11 * 60_000));
      await runProcurementMaintenance(db, clock.now());
    }
    const timedOut = ok(await get(`/goods-receipts/${gr.id}`));
    expect(timedOut).toMatchObject({ status: 'posting_failed', posting_error_code: 'NO_RESPONSE' });
    expect(
      (await outbox('mom.procurement.goods_receipt.posting_requested.v1')).length,
    ).toBeGreaterThan(2);
  });

  it('requires lots for lot-tracked items and refuses receiving against a draft PO', async () => {
    const s = await approvedSupplier('ACME');
    const draft = ok(
      await post('/purchase-orders', {
        site_id: w.plantA,
        supplier_id: s.id,
        lines: [{ item_id: w.steel, quantity: '5', unit_price: '3' }],
      }),
      201,
    );
    fail(
      await post('/goods-receipts', {
        purchase_order_id: draft.id,
        lines: [{ po_line_id: draft.lines[0].id, received_quantity: '5' }],
      }),
      'INVALID_STATE_TRANSITION',
    );
    let po = ok(await act(`/purchase-orders/${draft.id}/submit`, draft.version));
    if (po.status === 'pending_approval') {
      await approve(po.id);
      po = ok(await get(`/purchase-orders/${po.id}`));
    }
    po = ok(await act(`/purchase-orders/${po.id}/issue`, po.version));
    fail(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        lines: [{ po_line_id: po.lines[0].id, received_quantity: '5', location_id: w.binA }],
      }),
      'LOT_REQUIRED',
    );
    const gr = ok(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        lines: [
          {
            po_line_id: po.lines[0].id,
            received_quantity: '5',
            location_id: w.binA,
            lot_number: 'L-1',
            expires_on: '2027-06-30',
          },
        ],
      }),
      201,
    );
    const v = ok(await act(`/goods-receipts/${gr.id}/validate`, gr.version));
    ok(await act(`/goods-receipts/${gr.id}/post`, v.version));
    const instruction = (await outbox('mom.procurement.goods_receipt.posting_requested.v1')).at(
      -1,
    )!;
    expect(instruction.data.lines[0]).toMatchObject({
      lot_number: 'L-1',
      lot: { expires_on: '2027-06-30' },
    });
  });
});

describe('planning integration', () => {
  it('publishes open purchase-order supply when it changes', async () => {
    const supplier = await approvedSupplier('SUPA');
    const po = await issuedPo(supplier.id, '100');
    await runProcurementMaintenance(db, clock.now());
    const feed1 = await outbox('mom.procurement.purchase_order.supply_changed.v1');
    expect(feed1).toHaveLength(1);
    expect(feed1[0]!.data).toMatchObject({
      purchase_order_id: po.id,
      site_id: w.plantA,
      status: 'issued',
    });
    expect(feed1[0]!.data.lines).toEqual([
      expect.objectContaining({ item_id: w.bolt, outstanding_quantity: '100' }),
    ]);
    // Nothing changed: nothing published.
    const again = await runProcurementMaintenance(db, clock.now());
    expect(again.supplyPublished).toBe(0);
  });

  it('turns planning procurement requests into demand signals', async () => {
    const requestId = uuid7();
    const data = {
      request_id: requestId,
      request_number: 'MPR-000001',
      site_id: w.plantA,
      item_id: w.steel,
      item_code: 'STEEL',
      quantity: '30',
      uom: 'EA',
      need_date: '2026-12-09',
      plan_id: null,
      production_order_ids: [],
    };
    await feed(
      planningRequestHandler(db),
      'mom.planning.material.procurement_requested.v1',
      requestId,
      data,
      {
        siteId: w.plantA,
      },
    );
    // Redelivery is idempotent.
    await feed(
      planningRequestHandler(db),
      'mom.planning.material.procurement_requested.v1',
      requestId,
      data,
      {
        siteId: w.plantA,
      },
    );
    const signals = ok(await get('/demand-signals?status=open'));
    const mine = signals.items.filter((s: any) => s.reference_number === 'MPR-000001');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ source_type: 'production_shortage', quantity: '30' });
  });
});

describe('purchase units', () => {
  it('orders in a unit other than the base unit, converting for planning and inventory', async () => {
    await feed(uomConversionRefHandler, INVENTORY_EVENTS.UOM_CONVERSION_STATE, uuid7(), {
      conversion_id: uuid7(),
      item_id: w.bolt,
      from_uom: 'BOX',
      to_uom: 'EA',
      factor: '12',
      status: 'active',
    });
    fail(
      await post('/requisitions', {
        site_id: w.plantA,
        title: 'Pallets',
        lines: [{ item_id: w.bolt, quantity: '1', uom: 'PAL' }],
      }),
      'UOM_MISMATCH',
    );
    const r = ok(
      await post('/requisitions', {
        site_id: w.plantA,
        title: 'Bolts by the box',
        lines: [{ item_id: w.bolt, quantity: '10', uom: 'BOX', estimated_unit_price: '20' }],
        submit: true,
      }),
      201,
    );
    expect(r.lines[0]).toMatchObject({
      quantity: '10',
      uom: 'BOX',
      base_quantity: '120',
      base_uom: 'EA',
      conversion_factor: '12',
    });
    await approve(r.id);

    // The order line takes the requisition line's unit.
    const supplier = await approvedSupplier('BOXES');
    const created = ok(
      await post('/purchase-orders/from-requisitions', {
        site_id: w.plantA,
        supplier_id: supplier.id,
        lines: [{ requisition_line_id: r.lines[0].id, unit_price: '20' }],
        expected_delivery_date: '2026-12-10',
      }),
      201,
    );
    let po = ok(await get(`/purchase-orders/${created.id}`));
    expect(po.lines[0]).toMatchObject({
      quantity: '10',
      uom: 'BOX',
      base_quantity: '120',
      base_uom: 'EA',
      conversion_factor: '12',
    });
    po = ok(await act(`/purchase-orders/${po.id}/submit`, po.version));
    if (po.status === 'pending_approval') {
      await approve(po.id);
      po = ok(await get(`/purchase-orders/${po.id}`));
    }
    po = ok(await act(`/purchase-orders/${po.id}/issue`, po.version));

    // Planning nets in the base unit.
    await runProcurementMaintenance(db, clock.now());
    const supply = (await outbox('mom.procurement.purchase_order.supply_changed.v1')).filter(
      (e) => e.data.purchase_order_id === po.id,
    );
    expect(supply.at(-1)!.data.lines).toEqual([
      expect.objectContaining({ item_id: w.bolt, uom: 'EA', outstanding_quantity: '120' }),
    ]);

    // Receipts are posted in the order unit: inventory converts them.
    const gr = ok(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        lines: [{ po_line_id: po.lines[0].id, received_quantity: '2', location_id: w.binA }],
      }),
      201,
    );
    const v = ok(await act(`/goods-receipts/${gr.id}/validate`, gr.version));
    ok(await act(`/goods-receipts/${gr.id}/post`, v.version));
    const instruction = await answer(gr.id, 'posted');
    expect(instruction.data.lines[0]).toMatchObject({ quantity: '2', uom: 'BOX' });
    await runProcurementMaintenance(db, clock.now());
    const after = (await outbox('mom.procurement.purchase_order.supply_changed.v1')).filter(
      (e) => e.data.purchase_order_id === po.id,
    );
    expect(after.at(-1)!.data.lines).toEqual([
      expect.objectContaining({ uom: 'EA', outstanding_quantity: '96' }),
    ]);
  });
});

describe('demand signals and quality outcomes', () => {
  it('turns reorder alerts into one open signal per plant and item and converts it', async () => {
    const data = {
      site_id: w.plantA,
      item_id: w.bolt,
      item_code: 'BOLT',
      suggested_quantity: '200',
      uom: 'EA',
      available: '5',
      reorder_point: '50',
    };
    await feed(belowReorderHandler(db), INVENTORY_EVENTS.STOCK_BELOW_REORDER_LEVEL, w.bolt, data, {
      siteId: w.plantA,
    });
    clock.set(new Date(START.getTime() + 3_600_000));
    await feed(belowReorderHandler(db), INVENTORY_EVENTS.STOCK_BELOW_REORDER_LEVEL, w.bolt, data, {
      siteId: w.plantA,
    });
    const signals = ok(await get('/demand-signals?status=open'));
    expect(signals.items.length).toBe(1);
    const conv = ok(
      await post('/demand-signals/convert', { signal_ids: [signals.items[0].id] }),
      201,
    );
    const req = ok(await get(`/requisitions/${conv.requisition_id}`));
    expect(req).toMatchObject({ status: 'draft', source_type: 'inventory_reorder' });
    expect(req.lines[0].quantity).toBe('200');
  });

  it('records inspection outcomes against the supplier of the received lot', async () => {
    const s = await approvedSupplier('ACME');
    await feed(
      inspectionHandler(db),
      QUALITY_EVENTS.INSPECTION_COMPLETED,
      uuid7(),
      {
        inspection_id: uuid7(),
        inspection_number: 'INS-1',
        site_id: w.plantA,
        supplier_code: 'ACME',
        result: 'failed',
        item_id: w.bolt,
        lot_id: null,
      },
      { siteId: w.plantA },
    );
    const perf = ok(await get(`/suppliers/${s.id}/performance`));
    expect(perf).toMatchObject({ inspections: 1, inspections_passed: 0 });
  });
});

const patch = (path: string, version: number, body: object, user = 'alice') =>
  client.patch(url(path), body, h(user, { 'if-match': `"${version}"` }));

/** Approves the pending request of `subjectType` whose subject number starts with `prefix`. */
async function approveByNumber(subjectType: string, prefix: string, user = 'bob') {
  const list = ok(await get(`/approvals?status=pending&subject_type=${subjectType}`, user));
  const a = list.items.find((x: any) => x.subject_number.startsWith(prefix));
  if (!a) return null;
  return ok(await act(`/approvals/${a.id}/approve`, a.version, { comments: 'ok' }, user));
}

describe('requests sent by the detail screens', () => {
  it('edits and deactivates supplier records and shows the supplier history', async () => {
    const s = await approvedSupplier('G0');
    const contact = ok(
      await post(`/suppliers/${s.id}/contacts`, { name: 'Ann', email: 'ann@g0.test' }),
      201,
    );
    let d = ok(await get(`/suppliers/${s.id}`));
    const c = d.contacts.find((x: any) => x.name === 'Ann') ?? contact;
    ok(await patch(`/supplier-contacts/${c.id}`, c.version, { job_title: 'Sales', phone: null }));
    d = ok(await get(`/suppliers/${s.id}`));
    const edited = d.contacts.find((x: any) => x.id === c.id);
    expect(edited.job_title).toBe('Sales');
    ok(await patch(`/supplier-contacts/${c.id}`, edited.version, { status: 'inactive' }));
    d = ok(await get(`/suppliers/${s.id}`));
    expect(d.contacts.find((x: any) => x.id === c.id).status).toBe('inactive');

    const t = ok(await get(`/timeline?type=supplier&id=${s.id}`));
    expect(t.root.number).toBe('G0');
    expect(t.documents.map((x: any) => x.type)).toEqual(['supplier']);
    expect(t.entries.map((e: any) => e.to_state)).toContain('approved');
  });

  it('revises a quotation and awards lines to different suppliers', async () => {
    const s1 = await approvedSupplier('G1');
    const s2 = await approvedSupplier('G2');
    const rfq = ok(
      await post('/rfqs', {
        site_id: w.plantA,
        title: 'Split award',
        lines: [
          { item_id: w.bolt, quantity: '100', uom: 'EA' },
          { item_id: w.steel, quantity: '50', uom: 'KG' },
        ],
        supplier_ids: [s1.id, s2.id],
      }),
      201,
    );
    const sent = ok(await act(`/rfqs/${rfq.id}/send`, rfq.version));
    const [bolt, steel] = sent.lines.map((l: any) => l.id);
    const quote = (supplier: string, boltPrice: string, steelPrice: string) =>
      post(`/rfqs/${rfq.id}/quotations`, {
        supplier_id: supplier,
        currency_code: 'USD',
        lines: [
          { rfq_line_id: bolt, unit_price: boltPrice },
          { rfq_line_id: steel, unit_price: steelPrice },
        ],
      });
    const q1 = ok(await quote(s1.id, '2.00', '9.00'), 201);
    const q2 = ok(await quote(s2.id, '2.50', '7.00'), 201);

    // Revision: a new quotation replaces the old one, which no longer counts.
    const revised = ok(
      await act(`/quotations/${q1.id}/revise`, q1.version, {
        currency_code: 'USD',
        lines: [
          { rfq_line_id: bolt, unit_price: '1.80' },
          { rfq_line_id: steel, unit_price: '9.00' },
        ],
        reason: 'Volume discount offered by phone',
      }),
      201,
    );
    expect(revised.id).not.toBe(q1.id);
    expect(ok(await get(`/quotations/${q1.id}`)).status).toBe('superseded');

    // Bolts from S1, steel from S2, each line awarded once.
    fail(
      await post(`/rfqs/${rfq.id}/select`, {
        quotation_id: revised.id,
        lines: [{ rfq_line_id: bolt, quantity: '150' }],
        selection_basis: 'lowest_price',
        // S2 is cheaper over the whole quotation; S1 is cheaper for bolts.
        justification: 'Cheapest for bolts',
      }),
      'QUANTITY_EXCEEDS_QUOTE',
    );
    const d1 = ok(
      await post(`/rfqs/${rfq.id}/select`, {
        quotation_id: revised.id,
        lines: [{ rfq_line_id: bolt }],
        selection_basis: 'lowest_price',
        // S2 is cheaper over the whole quotation; S1 is cheaper for bolts.
        justification: 'Cheapest for bolts',
      }),
      201,
    );
    expect(d1.awards.length).toBe(1);
    fail(
      await post(`/rfqs/${rfq.id}/select`, {
        quotation_id: q2.id,
        lines: [{ rfq_line_id: bolt }],
        selection_basis: 'best_value',
        justification: 'Try again',
      }),
      'LINE_ALREADY_AWARDED',
    );
    const d2 = ok(
      await post(`/rfqs/${rfq.id}/select`, {
        quotation_id: q2.id,
        lines: [{ rfq_line_id: steel }],
        selection_basis: 'lowest_price',
      }),
      201,
    );
    expect(d2.awards[0].rfq_line_id).toBe(steel);
  });

  it('cancels part of an order and amends it with an added line and new charges', async () => {
    const s = await approvedSupplier('G3');
    let po = await issuedPo(s.id, '100', '2');
    const line = po.lines[0];
    fail(
      await act(`/purchase-orders/${po.id}/cancellation-requests`, po.version, {
        reason: 'Too much',
        lines: [{ po_line_id: line.id, quantity: '101' }],
      }),
      'QUANTITY_EXCEEDS_OUTSTANDING',
    );
    po = ok(
      await act(`/purchase-orders/${po.id}/cancellation-requests`, po.version, {
        reason: 'Demand dropped',
        lines: [{ po_line_id: line.id, quantity: '30' }],
      }),
    );
    await approveByNumber('po_cancellation', po.po_number);
    po = ok(await get(`/purchase-orders/${po.id}`));
    expect(Number(po.lines[0].cancelled_quantity)).toBe(30);
    expect(Number(po.lines[0].outstanding_quantity)).toBe(70);

    // A bad added line is refused when the amendment is requested, not when it is approved.
    const bad = await act(`/purchase-orders/${po.id}/amendments`, po.version, {
      reason: 'Add steel',
      add_lines: [{ item_id: w.steel, quantity: '5', uom: 'BOX', unit_price: '10' }],
    });
    fail(bad, 'UOM_MISMATCH');
    expect(bad.body.violations[0].field).toBe('add_lines[0].uom');
    po = ok(
      await act(`/purchase-orders/${po.id}/amendments`, po.version, {
        reason: 'Add steel and freight',
        add_lines: [{ item_id: w.steel, quantity: '5', unit_price: '10' }],
        charges: [{ charge_type: 'freight', description: 'Truck', amount: '15' }],
      }),
    );
    if (po.amendment_pending) {
      await approveByNumber('po_amendment', po.po_number);
      po = ok(await get(`/purchase-orders/${po.id}`));
    }
    expect(po.lines.length).toBe(2);
    expect(po.lines[1].item.id).toBe(w.steel);
    expect(po.charges.map((c: any) => [c.charge_type, Number(c.amount)])).toEqual([
      ['freight', 15],
    ]);
  });
});

describe('reports and isolation', () => {
  it('serves the dashboard and every report', async () => {
    const s = await approvedSupplier('ACME');
    await issuedPo(s.id, '10', '4');
    const dash = ok(await get('/dashboard'));
    expect(dash.counts.pos_open).toBe(1);
    expect(dash.spend_month_base).toBe('40.00');
    for (const name of [
      'purchase-history',
      'supplier-performance',
      'delivery-performance',
      'purchase-price-analysis',
      'procurement-expenditure',
      'requisition-cycle-time',
      'discrepancies',
    ]) {
      const r = ok(await get(`/reports/${name}`));
      expect(r.report).toBe(name);
    }
    const hist = ok(await get('/reports/purchase-history'));
    expect(hist.summary.orders).toBe(1);
    const prices = ok(await get(`/price-history?item_id=${w.bolt}`));
    expect(prices[0]).toMatchObject({ unit_price: '4', source: 'purchase_order' });
  });

  it('keeps plants apart', async () => {
    const s = await approvedSupplier('ACME');
    await issuedPo(s.id, '10', '4');
    GRANTS.eve = { sites: { [w.plantB]: ['procurement.po.read', 'procurement.requisition.*'] } };
    const list = ok(await get('/purchase-orders', 'eve'));
    expect(list.items).toEqual([]);
    fail(
      await post(
        '/requisitions',
        { site_id: w.plantA, title: 'X', lines: [{ item_id: w.bolt, quantity: '1' }] },
        'eve',
      ),
      'PERMISSION_DENIED',
    );
  });
});

/** Checks the runtime type of each listed field (`?` = may be null). */
function shape(value: any, spec: Record<string, string>, where: string) {
  expect(value, where).toBeTruthy();
  for (const [key, t] of Object.entries(spec)) {
    const v = value[key];
    const nullable = t.endsWith('?');
    const type = nullable ? t.slice(0, -1) : t;
    if (nullable && v === null) continue;
    const actual = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    expect(actual, `${where}.${key}`).toBe(type);
  }
}

describe('contract conformance', () => {
  it('serves every read the web uses in the shape of @mom/contracts', async () => {
    const s = await approvedSupplier('ACME');
    const po = await issuedPo(s.id, '10', '4');
    const line = po.lines[0];
    ok(
      await post(`/purchase-orders/${po.id}/deliveries`, {
        carrier: 'DHL',
        lines: [{ po_line_id: line.id, quantity: '10' }],
      }),
      201,
    );
    const gr = ok(
      await post('/goods-receipts', {
        purchase_order_id: po.id,
        lines: [{ po_line_id: line.id, received_quantity: '4', location_id: w.binA }],
      }),
      201,
    );
    const rfq = ok(
      await post('/rfqs', {
        site_id: w.plantA,
        title: 'Bolts',
        lines: [{ item_id: w.bolt, quantity: '5', uom: 'EA' }],
        supplier_ids: [s.id],
      }),
      201,
    );
    const sent = ok(await act(`/rfqs/${rfq.id}/send`, rfq.version));
    const quote = ok(
      await post(`/rfqs/${rfq.id}/quotations`, {
        supplier_id: s.id,
        currency_code: 'USD',
        lines: [{ rfq_line_id: sent.lines[0].id, unit_price: '3.5' }],
      }),
      201,
    );

    const page = (body: any, where: string) => {
      expect(Array.isArray(body.items), where).toBe(true);
      expect(body.next_cursor === null || typeof body.next_cursor === 'string', where).toBe(true);
      return body.items;
    };
    const dash = ok(await get('/dashboard'));
    shape(
      dash,
      {
        base_currency: 'string',
        counts: 'object',
        spend_trend: 'array',
        top_suppliers: 'array',
        spend_month_base: 'string',
      },
      'dashboard',
    );
    shape(
      dash.counts,
      { pos_open: 'number', receipts_to_process: 'number', deliveries_in_transit: 'number' },
      'dashboard.counts',
    );

    const [sup] = page(ok(await get('/suppliers')), 'suppliers');
    shape(
      sup,
      {
        code: 'string',
        status: 'string',
        categories: 'array',
        certifications_expiring: 'number',
        version: 'number',
      },
      'supplier',
    );
    const sd = ok(await get(`/suppliers/${s.id}`));
    shape(
      sd,
      {
        contacts: 'array',
        addresses: 'array',
        category_assignments: 'array',
        certifications: 'array',
        qualifications: 'array',
        allowed_actions: 'array',
        pending_approval: 'object?',
      },
      'supplier detail',
    );
    shape(
      ok(await get(`/suppliers/${s.id}/performance`)),
      { orders_issued: 'number', on_time_rate: 'string?', lines_received: 'number' },
      'performance',
    );
    expect(Array.isArray(ok(await get(`/supplier-items?supplier_id=${s.id}`)))).toBe(true);
    expect(Array.isArray(ok(await get(`/supplier-communications?supplier_id=${s.id}`)))).toBe(true);

    const [req] = page(ok(await get(`/requisitions?site_id=${w.plantA}`)), 'requisitions');
    shape(
      req,
      {
        requisition_number: 'string',
        line_count: 'number',
        estimated_total: 'string',
        version: 'number',
      },
      'requisition',
    );
    const rd = ok(await get(`/requisitions/${req.id}`));
    shape(
      rd.lines[0],
      {
        quantity: 'string',
        outstanding_quantity: 'string',
        orders: 'array',
        rfqs: 'array',
        line_no: 'number',
      },
      'requisition line',
    );
    page(ok(await get('/demand-signals')), 'signals');
    expect(Array.isArray(ok(await get(`/requisition-lines/open?site_id=${w.plantA}`)))).toBe(true);

    const [r1] = page(ok(await get('/rfqs')), 'rfqs');
    shape(
      r1,
      {
        rfq_number: 'string',
        line_count: 'number',
        supplier_count: 'number',
        quotation_count: 'number',
      },
      'rfq',
    );
    const rdet = ok(await get(`/rfqs/${rfq.id}`));
    shape(
      rdet,
      {
        lines: 'array',
        suppliers: 'array',
        quotations: 'array',
        decisions: 'array',
        allowed_actions: 'array',
      },
      'rfq detail',
    );
    const cmp = ok(await get(`/rfqs/${rfq.id}/comparison`));
    shape(
      cmp,
      { base_currency: 'string', columns: 'array', lines: 'array', weights: 'object' },
      'comparison',
    );
    shape(
      cmp.columns[0],
      {
        landed_cost_base: 'string',
        weighted_score: 'string',
        cells: 'array',
        is_lowest_cost: 'boolean',
        orderable: 'boolean',
      },
      'comparison column',
    );
    const qd = ok(await get(`/quotations/${quote.id}`));
    shape(
      qd,
      {
        lines: 'array',
        charges: 'array',
        evaluations: 'array',
        revisions: 'array',
        revision_no: 'number',
        is_expired: 'boolean',
      },
      'quotation',
    );

    const [a] = page(ok(await get('/approvals')), 'approvals');
    shape(
      a,
      {
        request_number: 'string',
        subject_type: 'string',
        can_decide: 'boolean',
        is_overdue: 'boolean',
        decisions: 'array',
        required_levels: 'number',
      },
      'approval',
    );

    const [p1] = page(ok(await get('/purchase-orders?open=true')), 'orders');
    shape(
      p1,
      {
        po_number: 'string',
        supplier: 'object',
        line_count: 'number',
        outstanding_lines: 'number',
        total: 'string',
        amendment_pending: 'boolean',
      },
      'po',
    );
    const pd = ok(await get(`/purchase-orders/${po.id}`));
    shape(
      pd,
      {
        lines: 'array',
        charges: 'array',
        revisions: 'array',
        confirmations: 'array',
        approvals: 'array',
        allowed_actions: 'array',
      },
      'po detail',
    );
    shape(
      pd.lines[0],
      {
        outstanding_quantity: 'string',
        pending_receipt_quantity: 'string',
        is_overdue: 'boolean',
        requisitions: 'array',
      },
      'po line',
    );

    const [dl] = page(ok(await get(`/deliveries?purchase_order_id=${po.id}`)), 'deliveries');
    shape(dl, { delivery_number: 'string', is_delayed: 'boolean', supplier: 'object' }, 'delivery');
    shape(
      ok(await get(`/deliveries/${dl.id}`)),
      { lines: 'array', events: 'array', discrepancies: 'array', receipts: 'array' },
      'delivery detail',
    );
    page(ok(await get('/discrepancies')), 'discrepancies');

    const [g1] = page(ok(await get(`/goods-receipts?purchase_order_id=${po.id}`)), 'receipts');
    shape(g1, { receipt_number: 'string', line_count: 'number', status: 'string' }, 'receipt');
    const gd = ok(await get(`/goods-receipts/${gr.id}`));
    shape(
      gd,
      {
        lines: 'array',
        discrepancies: 'array',
        allowed_actions: 'array',
        posting_attempts: 'number',
      },
      'receipt detail',
    );
    shape(
      gd.lines[0],
      {
        received_quantity: 'string',
        accepted_quantity: 'string',
        serial_numbers: 'array',
        po_line_no: 'number',
      },
      'receipt line',
    );
    const [rl] = ok(await get(`/receiving-lines?site_id=${w.plantA}`));
    shape(
      rl,
      {
        po_number: 'string',
        outstanding_quantity: 'string',
        is_overdue: 'boolean',
        line_no: 'number',
      },
      'receiving line',
    );

    shape(
      ok(await get(`/timeline?type=purchase_order&id=${po.id}`)),
      { root: 'object', documents: 'array', entries: 'array', inventory_movements: 'array' },
      'timeline',
    );
    const report = ok(await get('/reports/supplier-performance'));
    shape(
      report,
      { columns: 'array', rows: 'array', summary: 'object', base_currency: 'string' },
      'report',
    );
    shape(
      ok(await get('/policy')),
      {
        base_currency: 'string',
        min_quotations: 'number',
        comparison_weights: 'object',
        approval_default_levels: 'object',
      },
      'policy',
    );
    for (const path of [
      '/categories',
      '/terms',
      '/tax-codes',
      '/exchange-rates',
      '/approval-rules',
      '/approval-authorities',
      '/delegations',
    ]) {
      expect(Array.isArray(ok(await get(path))), path).toBe(true);
    }
  });
});
