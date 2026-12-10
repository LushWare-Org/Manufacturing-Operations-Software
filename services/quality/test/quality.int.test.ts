/**
 * quality-service against a real PostgreSQL (plan §11.2): schema model, plan versioning with
 * four-eyes approval, scenario 1 (receipt → incoming inspection → pass → release approval →
 * inventory instruction → applied), scenario 2 (in-process failure → NCR → containment → root
 * cause → disposition → CAPA → verification → closure), scenario 3 (repeat defects → draft CAPA →
 * not effective → reopened actions → effective), scenario 4 (critical failure → hold → instruction
 * rejected and resent → rework approval), duplicate events and commands, separation of duties and
 * plant isolation. Time is driven by a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  INVENTORY_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCTION_EVENTS,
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
import { createQualityApp } from '../src/app';
import { retryInstructions } from '../src/application/batches';
import { loadPolicy } from '../src/application/common';
import { OutboxSink, systemEnv } from '../src/application/events';
import {
  employeeRefHandler,
  instructionProcessedHandler,
  itemRefHandler,
  lotCreatedHandler,
  lotStatusHandler,
  operationCompletedHandler,
  productionOrderHandler,
  siteRefHandler,
  stockReceivedHandler,
  workflowOutcomeHandler,
} from '../src/consumers';
import { QUALITY_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, qualitySettings } from '../src/settings';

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
  bolt: string;
  shaft: string;
  inspector: string;
  engineer: string;
  types: Record<string, string>;
  codes: Record<string, string>;
}
let w: World;

const minutes = (m: number) => new Date(START.getTime() + m * 60_000);
const setTime = (m: number) => clock.set(minutes(m));

const h = (extra: Record<string, string> = {}, user?: string) =>
  cmdHeaders(tenant, extra, user ? { user } : {});
const url = (path: string) => `/api/v1/quality${path}`;
const get = (path: string, user?: string) =>
  client.get(url(path), auth(tenant, user ? { user } : {}));
const post = (path: string, body: object = {}, user?: string) =>
  client.post(url(path), body, h({}, user));
const put = (path: string, body: object = {}, user?: string) =>
  client.put(url(path), body, h({}, user));
const ok = <T = any>(res: { status: number; body: T }, status = 200): T => {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const fail = (res: { status: number; body: any }, code: string) => {
  expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
  expect(res.body.code, JSON.stringify(res.body)).toBe(code);
};

/** Deliver an event to a consumer handler at the clock's time. */
async function feed(
  handler: EventHandler,
  type: string,
  id: string,
  data: object,
  options: { version?: number; siteId?: string } = {},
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
  return (r.rows as { type: string; data: any }[])
    .map((x) => ({ type: x.type, data: x.data }))
    .filter((e) => !type || e.type === type);
}

async function item(code: string, itemType: string) {
  const id = uuid7();
  await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, id, {
    item_id: id,
    code,
    name: code,
    item_type: itemType,
    base_uom: 'EA',
    tracking: 'lot',
    procurement: 'buy',
    status: 'active',
    shelf_life_days: null,
  });
  return id;
}

async function employee(user: string, number: string, site: string) {
  const id = uuid7();
  await feed(employeeRefHandler, 'mom.workforce.employee.state.v1', id, {
    employee_id: id,
    employee_number: number,
    display_name: user,
    employment_status: 'active',
    primary_site_id: site,
    site_ids: [site],
    category_kind: 'inspector',
    job_title_id: null,
    department_id: null,
    user_id: nameUuid(user),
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
  const bolt = await item('BOLT-M10', 'raw');
  const shaft = await item('SHAFT-20', 'finished');
  const inspector = await employee('ivan', 'Q-1', plantA);
  const engineer = await employee('erin', 'Q-2', plantA);
  ok(await post('/checkpoint-types/seed-defaults'));
  ok(await post('/codes/seed-defaults'));
  const types = Object.fromEntries(
    ok(await get('/checkpoint-types')).items.map((t: any) => [t.code, t.id]),
  );
  const codes = Object.fromEntries(ok(await get('/codes')).items.map((c: any) => [c.code, c.id]));
  return { plantA, plantB, bolt, shaft, inspector, engineer, types, codes };
}

const od = (over: object = {}) => ({
  code: 'OD',
  name: 'Outer diameter',
  checkpoint_type_id: w.types.DIMENSION,
  unit: 'mm',
  target_value: '10',
  lower_limit: '9.95',
  upper_limit: '10.05',
  decimals: 2,
  ...over,
});
const crack = (over: object = {}) => ({
  code: 'CRACK',
  name: 'No cracks',
  checkpoint_type_id: w.types.PASS_FAIL,
  expected_boolean: true,
  criticality: 'critical',
  ...over,
});

/** Plan created by alice, submitted by alice, approved by bob (four eyes), with assignments. */
async function activePlan(
  type: string,
  code: string,
  assignments: object[],
  checkpoints: object[] = [od(), crack()],
  settings: object = { sampling_method: 'fixed', sample_size: 2, acceptance_number: 0 },
) {
  const plan = ok(
    await post('/inspection-plans', {
      plan_code: code,
      name: code,
      inspection_type: type,
      settings,
      checkpoints,
    }),
    201,
  );
  for (const a of assignments) ok(await post(`/inspection-plans/${plan.id}/assignments`, a), 201);
  const v1 = plan.versions[0];
  ok(await post(`/plan-versions/${v1.id}/submit`));
  ok(await post(`/plan-versions/${v1.id}/approve`, {}, 'bob'));
  return ok(await get(`/inspection-plans/${plan.id}`));
}

/** Record every checkpoint of every sample; `fails` lists `${code}:${sample}` entries that fail. */
async function recordAll(inspectionId: string, fails: string[] = [], user = 'ivan') {
  const i = ok(await get(`/inspections/${inspectionId}`));
  const entries = [];
  for (const c of i.checkpoints) {
    const samples = c.sample_scope === 'once' ? [null] : i.samples.map((s: any) => s.sample_no);
    for (const n of samples) {
      const bad = fails.includes(`${c.code}:${n}`);
      entries.push({
        checkpoint_id: c.id,
        sample_no: n,
        ...(c.evaluation === 'numeric'
          ? { readings: [bad ? '10.2' : '10.01'] }
          : { boolean_value: !bad }),
      });
    }
  }
  return ok(await post(`/inspections/${inspectionId}/record-results`, { entries }, user));
}

/** A supplier lot received into inspection at plant A (lot.created + stock.received). */
async function receiveLot(
  lotNumber: string,
  itemId = w.bolt,
  quantity = '100',
  movement = uuid7(),
) {
  const lot = uuid7();
  await feed(lotCreatedHandler, INVENTORY_EVENTS.LOT_CREATED, lot, {
    lot_id: lot,
    item_id: itemId,
    item_code: 'BOLT-M10',
    lot_number: lotNumber,
    origin: 'purchase',
    quality_status: 'inspection',
    supplier_code: 'ACME',
    supplier_name: 'Acme Fasteners',
    supplier_lot_number: `S-${lotNumber}`,
    purchase_order_reference: 'PO-7',
    production_order_id: null,
  });
  const receipt = {
    movement_id: movement,
    movement_number: 'MV-1',
    movement_type: 'purchase_receipt',
    site_id: w.plantA,
    is_reversal: false,
    lines: [
      {
        line_id: uuid7(),
        item_id: itemId,
        item_code: 'BOLT-M10',
        quantity,
        uom: 'EA',
        from_status: null,
        to_status: 'inspection',
        lot_id: lot,
        lot_number: lotNumber,
      },
    ],
  };
  await feed(stockReceivedHandler(db), INVENTORY_EVENTS.STOCK_RECEIVED, movement, receipt, {
    siteId: w.plantA,
  });
  return { lot, movement, receipt };
}

const batchOf = async (lot: string) => {
  const s = ok(await get(`/batches/${lot}/status?site_id=${w.plantA}`));
  return { batch: s.batches[0], decisions: s.decisions };
};

/** Inventory's answer to the latest pending instruction of a lot. */
async function answer(
  lot: string,
  outcome: 'applied' | 'already_applied' | 'rejected',
  extra: object = {},
) {
  const instructions = await outbox(QUALITY_EVENTS.BATCH_DISPOSITION_INSTRUCTED);
  const last = instructions.filter((e) => e.data.lot_id === lot).at(-1)!;
  await feed(
    instructionProcessedHandler(db),
    INVENTORY_EVENTS.LOT_QUALITY_INSTRUCTION_PROCESSED,
    lot,
    {
      instruction_id: last.data.instruction_id,
      lot_id: lot,
      outcome,
      quality_status: outcome === 'rejected' ? 'inspection' : last.data.target_status,
      movement_ids: outcome === 'applied' ? [uuid7()] : [],
      ...extra,
    },
  );
  return last.data;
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
  const settings = qualitySettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createQualityApp(settings, {
    db,
    clock,
    logger: !!process.env.QA_LOG,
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

describe('schema', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, QUALITY_TABLES)).toEqual([]);
  });
});

describe('inspection plans', () => {
  it('versions plans with validation, four-eyes approval and frozen versions', async () => {
    const plan = ok(
      await post('/inspection-plans', {
        plan_code: 'iqc-bolt',
        name: 'Incoming bolts',
        inspection_type: 'incoming',
        settings: { sampling_method: 'fixed', sample_size: 2, acceptance_number: 2 },
        checkpoints: [od()],
      }),
      201,
    );
    // Checkpoints are validated when stored.
    fail(
      await post('/inspection-plans', {
        plan_code: 'bad',
        name: 'Bad',
        inspection_type: 'incoming',
        checkpoints: [od({ lower_limit: '10.1' })],
      }),
      'CHECKPOINT_INVALID',
    );
    expect(plan).toMatchObject({
      plan_code: 'IQC-BOLT',
      status: 'active',
      active_version_id: null,
    });
    const v1 = plan.versions[0];
    expect(v1).toMatchObject({ version_no: 1, status: 'draft' });
    // Invalid: the acceptance number is not below the sample size.
    const refused = await post(`/plan-versions/${v1.id}/submit`);
    fail(refused, 'PLAN_INVALID');
    ok(await client.patch(url(`/plan-versions/${v1.id}`), { acceptance_number: 0 }, h()));
    ok(await put(`/plan-versions/${v1.id}/checkpoints`, { checkpoints: [od(), crack()] }));
    ok(await post(`/plan-versions/${v1.id}/submit`));
    // The submitter cannot approve; bob can.
    fail(await post(`/plan-versions/${v1.id}/approve`), 'SELF_APPROVAL');
    const active = ok(await post(`/plan-versions/${v1.id}/approve`, {}, 'bob'));
    expect(active).toMatchObject({ status: 'active', checkpoint_count: 2 });
    ok(
      await post(`/inspection-plans/${plan.id}/assignments`, {
        target_type: 'item',
        target_id: w.bolt,
      }),
      201,
    );

    // An inspection created now keeps version 1 even after version 2 is approved.
    const i1 = ok(
      await post('/inspections', {
        site_id: w.plantA,
        inspection_type: 'incoming',
        item_id: w.bolt,
      }),
      201,
    );
    expect(i1).toMatchObject({
      plan_id: plan.id,
      version_no: 1,
      sample_size: 2,
      status: 'planned',
    });
    setTime(60);
    const v2 = ok(
      await post(`/inspection-plans/${plan.id}/versions`, { change_note: 'Tighter OD' }),
      201,
    );
    expect(v2).toMatchObject({ version_no: 2, status: 'draft', checkpoint_count: 2 });
    ok(
      await put(`/plan-versions/${v2.id}/checkpoints`, {
        checkpoints: [od({ lower_limit: '9.98', upper_limit: '10.02' }), crack()],
      }),
    );
    ok(await post(`/plan-versions/${v2.id}/submit`, {}, 'carol'));
    ok(await post(`/plan-versions/${v2.id}/approve`, {}, 'bob'));
    const detail = ok(await get(`/inspection-plans/${plan.id}`));
    expect(detail.active_version_no).toBe(2);
    expect(detail.versions.map((v: any) => [v.version_no, v.status])).toEqual([
      [2, 'active'],
      [1, 'superseded'],
    ]);
    expect(ok(await get(`/inspections/${i1.id}`)).version_no).toBe(1);
    const resolved = ok(
      await get(`/plan-resolution?inspection_type=incoming&item_id=${w.bolt}&site_id=${w.plantA}`),
    ).items;
    expect(resolved).toEqual([
      expect.objectContaining({ plan_id: plan.id, version_no: 2, matched_by: 'item' }),
    ]);
    // No plan for another item → PLAN_NOT_FOUND_FOR_CONTEXT.
    fail(
      await post('/inspections', {
        site_id: w.plantA,
        inspection_type: 'incoming',
        item_id: w.shaft,
      }),
      'PLAN_NOT_FOUND_FOR_CONTEXT',
    );
    const activated = await outbox(QUALITY_EVENTS.PLAN_VERSION_ACTIVATED);
    expect(activated.map((e) => e.data.version_no)).toEqual([1, 2]);
  });
});

describe('scenario 1: receipt → inspection → release → inventory', () => {
  it('creates the inspection from the receipt, releases with approval and tracks the instruction', async () => {
    const plan = await activePlan('incoming', 'IQC-BOLT', [
      { target_type: 'supplier', target_code: 'ACME' },
    ]);
    const { lot, movement, receipt } = await receiveLot('L-100');
    // A redelivered receipt (another event id) creates nothing new.
    await feed(stockReceivedHandler(db), INVENTORY_EVENTS.STOCK_RECEIVED, movement, receipt, {
      siteId: w.plantA,
    });
    const list = ok(await get(`/batches/${lot}/inspections`)).items;
    expect(list).toHaveLength(1);
    let i = list[0];
    expect(i).toMatchObject({
      plan_id: plan.id,
      source_type: 'inventory_receipt',
      supplier_code: 'ACME',
      lot_number: 'L-100',
      lot_quantity: '100',
      sample_size: 2,
      status: 'planned',
    });
    let { batch } = await batchOf(lot);
    expect(batch).toMatchObject({ quality_status: 'awaiting_inspection', plan_missing: false });

    // Ivan records (the first recording starts the inspection) and submits: passed.
    setTime(30);
    i = await recordAll(i.id);
    // The result is decided at submission; nothing mandatory is missing.
    expect(i).toMatchObject({ status: 'in_progress', result: 'pending', missing: [] });
    i = ok(await post(`/inspections/${i.id}/submit`, {}, 'ivan'));
    expect(i).toMatchObject({ status: 'completed', result: 'passed', first_pass_result: 'passed' });
    ({ batch } = await batchOf(lot));
    // Automation accepts but never releases: a release approval is pending.
    expect(batch.quality_status).toBe('accepted');
    expect(batch.pending_approval_id).not.toBeNull();
    const approvalId = batch.pending_approval_id;
    // The inspector may not approve the outcome of their own inspection.
    fail(await post(`/approvals/${approvalId}/approve`, {}, 'ivan'), 'SELF_APPROVAL');
    // Someone without the release permission is refused.
    GRANTS.dave = {
      permissions: ['quality.approval.decide', 'quality.batch.read', 'quality.inspection.read'],
    };
    fail(await post(`/approvals/${approvalId}/approve`, {}, 'dave'), 'PERMISSION_DENIED');
    const approved = ok(await post(`/approvals/${approvalId}/approve`, { comments: 'OK' }, 'mia'));
    expect(approved).toMatchObject({ status: 'approved', current_level: 1 });

    let status = await batchOf(lot);
    expect(status.batch).toMatchObject({ quality_status: 'released', sync_status: 'pending' });
    expect(status.decisions[0]).toMatchObject({
      decision: 'release',
      inventory_target: 'available',
      instruction_status: 'pending',
      instruction_attempts: 1,
    });
    // Releasing again is refused (no duplicate instruction).
    fail(
      await post(`/batches/${lot}/release`, { site_id: w.plantA, reason: 'again' }, 'mia'),
      'NO_CHANGE',
    );

    // Inventory applies the instruction; the answer and the status change are idempotent.
    const instruction = await answer(lot, 'applied');
    expect(instruction).toMatchObject({
      decision: 'release',
      target_status: 'available',
      attempt: 1,
    });
    await feed(lotStatusHandler(db), INVENTORY_EVENTS.LOT_STATUS_CHANGED, lot, {
      lot_id: lot,
      item_id: w.bolt,
      lot_number: 'L-100',
      from: 'inspection',
      to: 'available',
      quality_instruction_id: instruction.instruction_id,
    });
    status = await batchOf(lot);
    expect(status.batch).toMatchObject({ inventory_status: 'available', sync_status: 'in_sync' });
    expect(status.decisions[0]).toMatchObject({ instruction_status: 'applied' });
    expect(status.decisions[0].inventory_movement_ids).toHaveLength(1);

    // A manual change in inventory that contradicts the release is detected.
    setTime(90);
    await feed(lotStatusHandler(db), INVENTORY_EVENTS.LOT_STATUS_CHANGED, lot, {
      lot_id: lot,
      item_id: w.bolt,
      lot_number: 'L-100',
      from: 'available',
      to: 'blocked',
    });
    expect((await batchOf(lot)).batch).toMatchObject({
      sync_status: 'diverged',
      inventory_status: 'blocked',
    });

    const types = (await outbox()).map((e) => e.type);
    for (const t of [
      QUALITY_EVENTS.INSPECTION_CREATED,
      QUALITY_EVENTS.INSPECTION_COMPLETED,
      QUALITY_EVENTS.INSPECTION_PASSED,
      QUALITY_EVENTS.APPROVAL_REQUESTED,
      QUALITY_EVENTS.APPROVAL_COMPLETED,
      QUALITY_EVENTS.BATCH_RELEASED,
      QUALITY_EVENTS.BATCH_DISPOSITION_INSTRUCTED,
    ]) {
      expect(types, t).toContain(t);
    }
    // Traceability overlay for the lot.
    const summary = ok(await post('/batches/quality-summary', { lot_ids: [lot] }));
    expect(summary.items[0]).toMatchObject({
      lot_number: 'L-100',
      inspections: 1,
      failed_inspections: 0,
    });
  });

  it('flags a receipt without a resolving plan', async () => {
    const { lot } = await receiveLot('L-NOPLAN');
    expect(ok(await get(`/batches/${lot}/inspections`)).items).toHaveLength(0);
    expect((await batchOf(lot)).batch).toMatchObject({
      quality_status: 'awaiting_inspection',
      plan_missing: true,
    });
  });
});

describe('approvals in Workflow & Approval', () => {
  it('hands the release approval to the engine and applies its outcomes', async () => {
    ok(await put('/policy', { approval_engine: 'workflow' }));
    await activePlan('incoming', 'IQC-BOLT', [{ target_type: 'supplier', target_code: 'ACME' }]);
    const outcome = (id: string, result: string, reason: string | null = null) => ({
      request_id: uuid7(),
      request_number: 'WF-000001',
      source_module: 'quality',
      source_type: 'batch_release',
      source_id: null,
      source_request_key: id,
      outcome: result,
      reason,
      decided_by: nameUuid('mia'),
      decided_at: clock.now().toISOString(),
    });
    const pass = async (lotNumber: string) => {
      const { lot } = await receiveLot(lotNumber);
      let i = ok(await get(`/batches/${lot}/inspections`)).items[0];
      i = await recordAll(i.id);
      ok(await post(`/inspections/${i.id}/submit`, {}, 'ivan'));
      const { batch } = await batchOf(lot);
      expect(batch.quality_status).toBe('accepted');
      return { lot, approvalId: batch.pending_approval_id as string };
    };

    const first = await pass('L-300');
    const a = ok(await get(`/approvals/${first.approvalId}`));
    expect(a).toMatchObject({ engine: 'workflow', status: 'pending' });
    const submitted = await outbox('mom.quality.workflow_request.submitted.v1');
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.data).toMatchObject({
      source_module: 'quality',
      source_request_key: first.approvalId,
      category: 'quality',
    });
    fail(await post(`/approvals/${first.approvalId}/approve`, {}, 'mia'), 'APPROVAL_IN_WORKFLOW');

    const approved = 'mom.workflow.approval_request.approved.v1';
    await feed(
      workflowOutcomeHandler(db),
      approved,
      first.approvalId,
      outcome(first.approvalId, 'approved'),
      {
        siteId: w.plantA,
      },
    );
    expect((await batchOf(first.lot)).batch.quality_status).toBe('released');
    expect(ok(await get(`/approvals/${first.approvalId}`)).status).toBe('approved');
    // Redelivery is harmless.
    await feed(
      workflowOutcomeHandler(db),
      approved,
      first.approvalId,
      outcome(first.approvalId, 'approved'),
      {
        siteId: w.plantA,
      },
    );
    expect(
      (await outbox('mom.quality.workflow_request.executed.v1')).map((e) => e.data.status),
    ).toEqual(['executed']);

    // A rejection leaves the batch unreleased.
    const second = await pass('L-301');
    await feed(
      workflowOutcomeHandler(db),
      'mom.workflow.approval_request.rejected.v1',
      second.approvalId,
      outcome(second.approvalId, 'rejected', 'Paperwork missing'),
      { siteId: w.plantA },
    );
    expect(ok(await get(`/approvals/${second.approvalId}`)).status).toBe('rejected');
    expect((await batchOf(second.lot)).batch.quality_status).toBe('accepted');
  });
});

describe('scenario 2: in-process failure → NCR → CAPA → closure', () => {
  it('runs containment, root cause, disposition with approval, CAPA and verification', async () => {
    await activePlan(
      'in_process',
      'IPQC-SHAFT',
      [{ target_type: 'operation', target_code: 'OP20' }],
      [od()],
      {
        sampling_method: 'fixed',
        sample_size: 3,
        acceptance_number: 0,
      },
    );
    const order = uuid7();
    await feed(productionOrderHandler(db), PRODUCTION_EVENTS.ORDER_STATE, order, {
      order_id: order,
      site_id: w.plantA,
      order_number: 'PO-500',
      item_id: w.shaft,
      uom: 'EA',
      status: 'in_progress',
      planned_quantity: '50',
      released_quantity: '50',
      finished_good_quantity: '0',
      scrap_quantity: '0',
      bom_id: null,
      routing_id: null,
      planned_start_at: null,
      planned_end_at: null,
      actual_start_at: null,
      actual_end_at: null,
    });
    const op = uuid7();
    const opData = {
      operation_id: op,
      order_id: order,
      operation_code: 'OP20',
      good_quantity: '50',
      scrap_quantity: '0',
    };
    await feed(operationCompletedHandler(db), PRODUCTION_EVENTS.OPERATION_COMPLETED, op, opData, {
      siteId: w.plantA,
    });
    await feed(operationCompletedHandler(db), PRODUCTION_EVENTS.OPERATION_COMPLETED, op, opData, {
      siteId: w.plantA,
    });
    const inspections = ok(await get(`/inspections?production_order_id=${order}`)).items;
    expect(inspections).toHaveLength(1);
    let i = inspections[0];
    expect(i).toMatchObject({
      inspection_type: 'in_process',
      operation_code: 'OP20',
      order_number: 'PO-500',
    });

    i = await recordAll(i.id, ['OD:2']);
    i = ok(await post(`/inspections/${i.id}/submit`, {}, 'ivan'));
    expect(i).toMatchObject({ status: 'completed', result: 'failed', defective_samples: 1 });
    const failed = await outbox(QUALITY_EVENTS.INSPECTION_FAILED);
    expect(failed[0]!.data.production_hold_recommended).toBe(true);

    // The failure raised an NCR; a defect is reported against the failed result.
    let ncr = ok(await get(`/non-conformances?inspection_id=${i.id}`)).items[0];
    expect(ncr).toMatchObject({ status: 'reported', severity: 'major', source_type: 'inspection' });
    const detail = ok(await get(`/inspections/${i.id}`));
    const failedResult = detail.results.find((r: any) => r.outcome === 'fail');
    const defect = ok(
      await post(
        '/defects',
        {
          site_id: w.plantA,
          inspection_id: i.id,
          checkpoint_result_id: failedResult.id,
          defect_code_id: w.codes.OVERSIZE,
          severity: 'major',
          title: 'OD oversize on sample 2',
          quantity: '1',
        },
        'ivan',
      ),
      201,
    );
    ok(await post(`/non-conformances/${ncr.id}/defects`, { defect_ids: [defect.id] }, 'erin'));

    // Review → containment required (major) → containment done → investigate.
    ncr = ok(await post(`/non-conformances/${ncr.id}/review`, {}, 'erin'));
    expect(ncr.status).toBe('containment_required');
    fail(
      await post(`/non-conformances/${ncr.id}/investigate`, {}, 'erin'),
      'CONTAINMENT_INCOMPLETE',
    );
    ncr = ok(
      await post(
        `/non-conformances/${ncr.id}/containment`,
        { description: 'Segregate WIP of PO-500' },
        'erin',
      ),
      201,
    );
    const action = ncr.actions.find((a: any) => a.action_type === 'containment');
    ok(await post(`/ncr-actions/${action.id}/complete`, { notes: '12 pcs segregated' }, 'erin'));
    ncr = ok(await post(`/non-conformances/${ncr.id}/investigate`, {}, 'erin'));
    expect(ncr.status).toBe('under_investigation');
    ncr = ok(
      await post(
        `/non-conformances/${ncr.id}/root-cause`,
        { root_cause: 'Worn turning insert', root_cause_code_id: w.codes.MACHINE },
        'erin',
      ),
    );
    expect(ncr.status).toBe('awaiting_disposition');

    // Disposition rework with CAPA: major needs one approval level, not by the requester.
    ncr = ok(
      await post(
        `/non-conformances/${ncr.id}/disposition`,
        { disposition: 'rework', notes: 'Regrind to size', requires_capa: true },
        'erin',
      ),
    );
    expect(ncr.disposition_status).toBe('pending_approval');
    const pending = ok(await get(`/approvals?subject_type=ncr_disposition&status=pending`)).items;
    expect(pending).toHaveLength(1);
    fail(await post(`/approvals/${pending[0].id}/approve`, {}, 'erin'), 'SELF_APPROVAL');
    ok(await post(`/approvals/${pending[0].id}/approve`, {}, 'mia'));
    ncr = ok(await get(`/non-conformances/${ncr.id}`));
    expect(ncr).toMatchObject({ status: 'corrective_action_required', disposition: 'rework' });
    const defectAfter = ok(await get(`/defects/${defect.id}`));
    expect(defectAfter.status).toBe('dispositioned');

    // The CAPA created by the disposition is owned by Erin; Mia verifies it.
    let capa = ok(await get(`/capa?ncr_id=${ncr.id}`)).items[0];
    expect(capa).toMatchObject({ capa_type: 'corrective', source: 'ncr' });
    ok(await client.patch(url(`/capa/${capa.id}`), { owner_employee_id: w.engineer }, h()));
    if (capa.status === 'draft') capa = ok(await post(`/capa/${capa.id}/submit`));
    capa = ok(await post(`/capa/${capa.id}/start-investigation`, {}, 'erin'));
    capa = ok(await post(`/capa/${capa.id}/plan-actions`, {}, 'erin'));
    expect(capa.status).toBe('actions_in_progress');
    capa = ok(
      await post(
        `/capa/${capa.id}/actions`,
        {
          action_type: 'corrective',
          description: 'Insert change every 400 pcs',
          owner_employee_id: w.engineer,
        },
        'erin',
      ),
      201,
    );
    const capaAction = capa.actions[0];
    ok(
      await post(
        `/capa-actions/${capaAction.id}/complete`,
        { notes: 'Tool life set in CNC' },
        'erin',
      ),
    );
    capa = ok(await get(`/capa/${capa.id}`));
    expect(capa.status).toBe('pending_verification');
    fail(
      await post(
        `/capa/${capa.id}/verify-effectiveness`,
        { result: 'effective', evidence: '0 defects' },
        'erin',
      ),
      'VERIFIER_IS_OWNER',
    );
    capa = ok(
      await post(
        `/capa/${capa.id}/verify-effectiveness`,
        { result: 'effective', evidence: '0 defects in 3 lots' },
        'mia',
      ),
    );
    expect(capa.status).toBe('closed');

    // The CAPA closure moves the NCR to verification; verify and close.
    ncr = ok(await get(`/non-conformances/${ncr.id}`));
    expect(ncr.status).toBe('pending_verification');
    ncr = ok(
      await post(
        `/non-conformances/${ncr.id}/verify`,
        { effective: true, notes: 'Re-inspected OK' },
        'mia',
      ),
    );
    expect(ncr.status).toBe('resolved');
    ncr = ok(
      await post(
        `/non-conformances/${ncr.id}/close`,
        { resolution: 'Reworked; tooling rule added' },
        'mia',
      ),
    );
    expect(ncr.status).toBe('closed');
    const types = (await outbox()).map((e) => e.type);
    expect(types).toContain(QUALITY_EVENTS.NCR_CLOSED);
    expect(types).toContain(QUALITY_EVENTS.CAPA_EFFECTIVENESS_VERIFIED);
  });
});

describe('scenario 3: repeat defects → CAPA → not effective → effective', () => {
  it('opens a draft CAPA at the threshold and reopens actions when not effective', async () => {
    for (let n = 1; n <= 3; n += 1) {
      setTime(n * 60);
      ok(
        await post(
          '/defects',
          {
            site_id: w.plantA,
            source: 'production',
            item_id: w.shaft,
            defect_code_id: w.codes.SCRATCH,
            severity: 'minor',
            title: `Scratch #${n}`,
          },
          'ivan',
        ),
        201,
      );
    }
    let capas = ok(await get('/capa')).items;
    expect(capas).toHaveLength(1);
    let capa = capas[0];
    expect(capa).toMatchObject({ status: 'draft', source: 'trend' });
    // A fourth defect does not open a second CAPA.
    ok(
      await post(
        '/defects',
        {
          site_id: w.plantA,
          source: 'production',
          item_id: w.shaft,
          defect_code_id: w.codes.SCRATCH,
          severity: 'minor',
          title: 'Scratch #4',
        },
        'ivan',
      ),
      201,
    );
    capas = ok(await get('/capa')).items;
    expect(capas).toHaveLength(1);

    ok(await client.patch(url(`/capa/${capa.id}`), { owner_employee_id: w.engineer }, h()));
    capa = ok(await post(`/capa/${capa.id}/submit`, {}, 'erin'));
    capa = ok(await post(`/capa/${capa.id}/start-investigation`, {}, 'erin'));
    fail(await post(`/capa/${capa.id}/plan-actions`, {}, 'erin'), 'RCA_REQUIRED');
    const rca = ok(
      await post(
        '/rca',
        { capa_id: capa.id, method: 'five_whys', problem_statement: 'Scratches on shafts' },
        'erin',
      ),
      201,
    );
    fail(await post(`/rca/${rca.id}/complete`, {}, 'erin'), 'ROOT_CAUSE_REQUIRED');
    ok(
      await client.patch(
        url(`/rca/${rca.id}`),
        { root_cause: 'Unpadded transfer chute', root_cause_code_id: w.codes.MACHINE },
        h({}, 'erin'),
      ),
    );
    ok(await post(`/rca/${rca.id}/complete`, {}, 'erin'));
    capa = ok(await post(`/capa/${capa.id}/plan-actions`, {}, 'erin'));
    capa = ok(
      await post(
        `/capa/${capa.id}/actions`,
        { action_type: 'corrective', description: 'Pad chute', owner_employee_id: w.engineer },
        'erin',
      ),
      201,
    );
    ok(await post(`/capa-actions/${capa.actions[0].id}/complete`, { notes: 'Padded' }, 'erin'));
    capa = ok(
      await post(
        `/capa/${capa.id}/verify-effectiveness`,
        { result: 'not_effective', evidence: 'Still 2 scratches/day' },
        'mia',
      ),
    );
    expect(capa).toMatchObject({ status: 'actions_in_progress', reopen_count: 1 });
    capa = ok(
      await post(
        `/capa/${capa.id}/actions`,
        { action_type: 'corrective', description: 'Replace chute', owner_employee_id: w.engineer },
        'erin',
      ),
      201,
    );
    const open = capa.actions.find((a: any) => a.status !== 'done');
    ok(await post(`/capa-actions/${open.id}/complete`, { notes: 'Replaced' }, 'erin'));
    capa = ok(
      await post(
        `/capa/${capa.id}/verify-effectiveness`,
        { result: 'effective', evidence: '0 in 2 weeks' },
        'mia',
      ),
    );
    expect(capa.status).toBe('closed');
  });
});

describe('scenario 4: critical failure → hold → rejected instruction → rework', () => {
  it('holds the batch, survives a refused instruction and needs approval for rework', async () => {
    await activePlan('incoming', 'IQC-BOLT', [{ target_type: 'item', target_id: w.bolt }]);
    const { lot } = await receiveLot('L-200');
    let i = ok(await get(`/batches/${lot}/inspections`)).items[0];
    i = await recordAll(i.id, ['CRACK:1']);
    i = ok(await post(`/inspections/${i.id}/submit`, {}, 'ivan'));
    expect(i.result).toBe('failed');
    let status = await batchOf(lot);
    expect(status.batch.quality_status).toBe('on_hold');
    expect(status.decisions[0]).toMatchObject({
      decision: 'hold',
      inventory_target: 'blocked',
      instruction_status: 'pending',
    });
    const ncr = ok(await get(`/non-conformances?lot_id=${lot}`)).items[0];
    expect(ncr).toMatchObject({ severity: 'critical' });

    // Inventory refuses (reserved stock): the batch is out of sync; a manual resend retries.
    await answer(lot, 'rejected', {
      error_code: 'LOT_RESERVED',
      error_message: 'Lot has reserved stock',
    });
    status = await batchOf(lot);
    expect(status.batch.sync_status).toBe('failed');
    expect(status.decisions[0]).toMatchObject({
      instruction_status: 'rejected',
      instruction_error_code: 'LOT_RESERVED',
    });
    ok(await post(`/batches/${lot}/resend`, { site_id: w.plantA }, 'erin'));
    status = await batchOf(lot);
    expect(status.decisions[0]).toMatchObject({
      instruction_status: 'pending',
      instruction_attempts: 2,
    });

    // Unanswered instructions are re-sent by the job, then failed after the policy's attempts.
    setTime(30);
    const job = async () =>
      db.tenantTx(tenant, async (tx) => {
        const sink = new OutboxSink();
        const r = await retryInstructions(
          systemEnv(tx, tenant, clock.now(), sink.sink),
          await loadPolicy(tx),
        );
        await sink.flush(tx, db, { tenantId: tenant }, clock.now());
        return r;
      });
    expect(await job()).toEqual({ resent: 1, failed: 0 });
    await answer(lot, 'applied');
    expect((await batchOf(lot)).batch).toMatchObject({ sync_status: 'in_sync' });

    // Rework needs an approval; it is not executed until approved.
    const r = ok(
      await post(
        `/batches/${lot}/rework`,
        { site_id: w.plantA, reason: 'Re-thread', ncr_id: ncr.id },
        'erin',
      ),
    );
    expect(r).toMatchObject({ pending_approval: true, decision: null });
    expect((await batchOf(lot)).batch.quality_status).toBe('on_hold');
    ok(await post(`/approvals/${r.approval_request.id}/approve`, {}, 'mia'));
    expect((await batchOf(lot)).batch.quality_status).toBe('rework_required');
    // Releasing a batch in rework is refused.
    fail(
      await post(`/batches/${lot}/release`, { site_id: w.plantA, reason: 'x' }),
      'INVALID_STATE_TRANSITION',
    );
  });
});

describe('access', () => {
  it('isolates plants and refuses commands without permissions', async () => {
    await activePlan('incoming', 'IQC-BOLT', [{ target_type: 'item', target_id: w.bolt }]);
    const { lot } = await receiveLot('L-300');
    const i = ok(await get(`/batches/${lot}/inspections`)).items[0];
    // Bea works in plant B only: she sees nothing of plant A and cannot act there.
    GRANTS.bea = {
      sites: {
        [w.plantB]: [
          'quality.inspection.read',
          'quality.inspection.execute',
          'quality.batch.read',
          'quality.batch.hold',
        ],
      },
    };
    expect(ok(await get('/inspections', 'bea')).items).toHaveLength(0);
    fail(await get(`/inspections/${i.id}`, 'bea'), 'INSPECTION_NOT_FOUND');
    const hold = await post(`/batches/${lot}/hold`, { site_id: w.plantA, reason: 'x' }, 'bea');
    expect(hold.status).toBeGreaterThanOrEqual(403);
    // An inspector cannot release.
    GRANTS.ivan = {
      permissions: [
        'quality.inspection.read',
        'quality.inspection.execute',
        'quality.batch.read',
        'quality.batch.hold',
      ],
    };
    fail(
      await post(`/batches/${lot}/release`, { site_id: w.plantA, reason: 'x' }, 'ivan'),
      'PERMISSION_DENIED',
    );
    // Idempotent commands: the same key replays the first response.
    const key = { 'idempotency-key': uuid7() };
    const a = await client.post(
      url(`/batches/${lot}/hold`),
      { site_id: w.plantA, reason: 'Audit' },
      h(key),
    );
    const b = await client.post(
      url(`/batches/${lot}/hold`),
      { site_id: w.plantA, reason: 'Audit' },
      h(key),
    );
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect((await outbox(QUALITY_EVENTS.BATCH_ON_HOLD)).length).toBe(1);
  });
});

describe('reports', () => {
  it('computes the dashboard from inspections, defects and NCRs', async () => {
    await activePlan('incoming', 'IQC-BOLT', [{ target_type: 'item', target_id: w.bolt }]);
    const a = await receiveLot('L-401');
    const b = await receiveLot('L-402');
    for (const [lot, fails] of [
      [a.lot, []],
      [b.lot, ['OD:1']],
    ] as const) {
      const i = ok(await get(`/batches/${lot}/inspections`)).items[0];
      await recordAll(i.id, [...fails]);
      ok(await post(`/inspections/${i.id}/submit`, {}, 'ivan'));
    }
    const d = ok(await get(`/dashboard?from=2026-12-01&to=2026-12-02`));
    expect(d).toMatchObject({ inspections_completed: 2, pass_rate: '50.0', failure_rate: '50.0' });
    expect(d.open_ncrs).toBe(1);
    expect(d.batches_on_hold).toBe(1);
    const report = ok(await get(`/reports/inspection-performance?from=2026-12-01&to=2026-12-02`));
    expect(report).toBeDefined();
  });
});
