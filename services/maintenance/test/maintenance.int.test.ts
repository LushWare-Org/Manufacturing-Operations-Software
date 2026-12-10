/**
 * maintenance-service against a real PostgreSQL (plan §11.2): schema model, the breakdown →
 * corrective work order → verification flow with downtime phases and reliability KPIs, preventive
 * generation (idempotent, compliance, overdue, missed, meter triggers), workforce and inventory
 * projections (assignment, labour, spare parts, consumption value), costs with separation of
 * duties, plant isolation and the events written to the outbox. Time is driven by a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  INVENTORY_EVENTS,
  MACHINE_EVENTS,
  ORGANIZATION_EVENTS,
  PRODUCT_DEFINITION_EVENTS,
  type CloudEvent,
} from '@mom/contracts';
import { FixedClock, uuid7 } from '@mom/kernel';
import {
  Database,
  nameUuid,
  verifySchema,
  ROLE_TEMPLATES,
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
import { createMaintenanceApp } from '../src/app';
import { runPreventiveScheduler } from '../src/application/preventive';
import {
  employeeRefHandler,
  itemRefHandler,
  machineHandler,
  meterReadingHandler,
  METER_READING_RECORDED,
  reservationHandler,
  siteRefHandler,
  stockHandler,
  taskAssignmentHandler,
  workflowOutcomeHandler,
} from '../src/consumers';
import { MAINTENANCE_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, maintenanceSettings } from '../src/settings';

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
  press: string;
  lathe: string;
  machineB: string;
  meter: string;
  tech: string;
  bearing: string;
  grease: string;
  types: Record<string, string>;
  codes: Record<string, string>;
}
let w: World;

const minutes = (m: number) => new Date(START.getTime() + m * 60_000);
const at = (m: number) => minutes(m).toISOString();
const setTime = (m: number) => clock.set(minutes(m));

const h = (extra: Record<string, string> = {}, user?: string) =>
  cmdHeaders(tenant, extra, user ? { user } : {});
const url = (path: string) => `/api/v1/maintenance${path}`;
const get = (path: string, user?: string) =>
  client.get(url(path), auth(tenant, user ? { user } : {}));
const post = (path: string, body: object = {}, user?: string) =>
  client.post(url(path), body, h({}, user));
const act = (path: string, version: number, body: object = {}, user?: string) =>
  client.post(url(path), body, h({ 'if-match': `"${version}"` }, user));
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
  options: { version?: number; time?: Date; siteId?: string } = {},
) {
  const event: CloudEvent = {
    ...stateEvent(type, tenant, id, data as Record<string, unknown>, options.version ?? 1),
    time: (options.time ?? clock.now()).toISOString(),
    siteid: options.siteId ?? null,
  };
  await db.tenantTx(tenant, (tx) => handler(event, tx));
}

const machineData = (id: string, site: string, code: string, lifecycle = 'active') => ({
  machine_id: id,
  site_id: site,
  machine_code: code,
  name: code,
  category_id: '0190f5a0-0000-7000-8000-000000000001',
  work_center_id: null,
  production_line_id: null,
  location_id: null,
  lifecycle_status: lifecycle,
  workstations: [],
});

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
  const press = uuid7();
  const lathe = uuid7();
  const machineB = uuid7();
  for (const [id, site, code] of [
    [press, plantA, 'PRESS-1'],
    [lathe, plantA, 'LATHE-1'],
    [machineB, plantB, 'MILL-B'],
  ] as const) {
    await feed(machineHandler(db), MACHINE_EVENTS.STATE, id, machineData(id, site, code));
  }
  const tech = uuid7();
  await feed(employeeRefHandler, 'mom.workforce.employee.state.v1', tech, {
    employee_id: tech,
    employee_number: 'E-100',
    display_name: 'Tess Technician',
    employment_status: 'active',
    primary_site_id: plantA,
    site_ids: [plantA],
    category_kind: 'technician',
    job_title_id: null,
    department_id: null,
    user_id: nameUuid('tess'),
  });
  const item = async (code: string, itemType: string) => {
    const id = uuid7();
    await feed(itemRefHandler, PRODUCT_DEFINITION_EVENTS.ITEM_STATE, id, {
      item_id: id,
      code,
      name: code,
      item_type: itemType,
      base_uom: 'EA',
      tracking: 'none',
      procurement: 'buy',
      status: 'active',
      shelf_life_days: null,
    });
    return id;
  };
  const bearing = await item('BRG-6204', 'spare');
  const grease = await item('GREASE', 'consumable');
  ok(await post('/work-order-types/seed-defaults'));
  ok(await post('/failure-codes/seed-defaults'));
  const types = Object.fromEntries(
    (ok(await get('/work-order-types')) as any[]).map((t) => [t.code, t.id]),
  );
  const codes = Object.fromEntries(
    (ok(await get('/failure-codes')) as any[]).map((c) => [c.code, c.id]),
  );
  const meter = uuid7();
  return { plantA, plantB, press, lathe, machineB, meter, tech, bearing, grease, types, codes };
}

async function outboxTypes(): Promise<string[]> {
  const r = await db.systemTx((tx) =>
    tx.execute(
      sql`SELECT type FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
    ),
  );
  return (r.rows as { type: string }[]).map((x) => x.type);
}

async function assign(workOrderId: string, assignmentId = uuid7(), employeeId = w.tech) {
  await feed(taskAssignmentHandler(db), 'mom.workforce.task_assignment.assigned.v1', assignmentId, {
    assignment_id: assignmentId,
    employee_id: employeeId,
    task_source: 'maintenance',
    external_reference: workOrderId,
    assignment_role: 'technician',
    planned_start_at: clock.now().toISOString(),
    planned_end_at: new Date(clock.now().getTime() + 2 * 3_600_000).toISOString(),
    qualification_status: 'qualified',
  });
  return assignmentId;
}

async function createCorrective(extra: object = {}, user?: string) {
  return ok(
    await post(
      '/work-orders',
      {
        site_id: w.plantA,
        machine_id: w.lathe,
        work_order_type_id: w.types.CM,
        title: 'Replace worn chuck jaws',
        estimated_minutes: 90,
        ...extra,
      },
      user,
    ),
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
  const settings = maintenanceSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createMaintenanceApp(settings, {
    db,
    clock,
    logger: !!process.env.MNT_LOG,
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
    expect(await verifySchema(URLS.owner, MAINTENANCE_TABLES)).toEqual([]);
  });
});

describe('breakdown → corrective work → verification (scenario 1)', () => {
  it('tracks milestones, downtime phases, separation of duties and reliability', async () => {
    // 08:00 an operator reports a stopped press that failed at 07:40.
    const bd = ok(
      await post('/breakdowns', {
        site_id: w.plantA,
        machine_id: w.press,
        title: 'Main drive vibration',
        symptoms: 'Loud vibration, machine tripped',
        severity: 'critical',
        operational_impact: 'machine_stopped',
        category_code_id: w.codes.MECH,
        occurred_at: at(-20),
      }),
      201,
    );
    expect(bd).toMatchObject({ status: 'reported', is_repeat: false });
    const downtime = ok(await get(`/downtime-events?breakdown_id=${bd.id}`)).items;
    expect(downtime).toHaveLength(1);
    expect(downtime[0]).toMatchObject({
      status: 'open',
      current_phase: 'waiting_technician',
      is_planned: false,
    });
    const wos = ok(await get(`/work-orders?breakdown_id=${bd.id}`)).items;
    expect(wos).toHaveLength(1);
    let wo = wos[0];
    expect(wo).toMatchObject({ status: 'approved', priority: 1, category: 'breakdown' });

    // Workforce assigns Tess; she arrives at 08:10 and starts at 08:20.
    const assignment = await assign(wo.id);
    wo = ok(await get(`/work-orders/${wo.id}`));
    expect(wo.status).toBe('assigned');
    setTime(10);
    // Otto is neither the assignee nor a planner, so he may not record her arrival.
    GRANTS.otto = {
      permissions: ['maintenance.work_order.read', 'maintenance.work_order.execute'],
    };
    fail(await post(`/assignments/${assignment}/arrive`, {}, 'otto'), 'NOT_ASSIGNEE');
    ok(await post(`/assignments/${assignment}/arrive`, {}, 'tess'));
    setTime(20);
    wo = ok(await act(`/work-orders/${wo.id}/start`, wo.version));
    expect(wo.status).toBe('in_progress');

    // Completion needs failure codes; 09:20 completed → awaiting inspection, machine restored.
    setTime(80);
    fail(
      await act(`/work-orders/${wo.id}/complete`, wo.version, {
        completion_notes: 'Replaced bearing',
      }),
      'COMPLETION_INCOMPLETE',
    );
    wo = ok(
      await act(`/work-orders/${wo.id}/complete`, wo.version, {
        completion_notes: 'Replaced drive bearing, aligned shaft',
        problem_code_id: w.codes.VIBR,
        cause_code_id: w.codes.WEAR,
        remedy_code_id: w.codes.REPLACE,
      }),
    );
    expect(wo.status).toBe('awaiting_inspection');
    fail(await act(`/work-orders/${wo.id}/inspect`, wo.version, { passed: true }), 'SELF_APPROVAL');
    setTime(90);
    wo = ok(await act(`/work-orders/${wo.id}/inspect`, wo.version, { passed: true }, 'bob'));
    expect(wo.status).toBe('completed');

    // The machine is still down (inspection / testing) until the restoration is verified.
    fail(await act(`/work-orders/${wo.id}/close`, wo.version), 'DOWNTIME_OPEN');
    let b = ok(await get(`/breakdowns/${bd.id}`));
    expect(b.status).toBe('restored');
    fail(
      await act(`/breakdowns/${bd.id}/verify`, b.version, { verification_notes: 'Runs smoothly' }),
      'VERIFIER_SAME_AS_REPAIRER',
    );
    setTime(100);
    b = ok(
      await post(`/breakdowns/${bd.id}/verify`, { verification_notes: 'Runs smoothly' }, 'bob'),
    );
    expect(b.verified_at).toBe(at(100));

    const dt = ok(await get(`/downtime-events/${downtime[0].id}`));
    expect(dt.status).toBe('closed');
    expect(dt.intervals.map((i: any) => [i.phase, i.minutes])).toEqual([
      ['waiting_technician', 30],
      ['diagnosis', 10],
      ['repair', 60],
      ['inspection_testing', 20],
    ]);
    expect(dt.minutes).toBe(120);

    wo = ok(await get(`/work-orders/${wo.id}`));
    wo = ok(await act(`/work-orders/${wo.id}/close`, wo.version));
    expect(wo.status).toBe('closed');
    b = ok(
      await post(`/breakdowns/${bd.id}/resolve`, { resolution: 'Bearing worn out; replaced' }),
    );
    expect(b.status).toBe('resolved');
    b = ok(await post(`/breakdowns/${bd.id}/close`));
    expect(b.status).toBe('closed');

    const history = ok(await get(`/work-orders/${wo.id}/history`)) as any[];
    expect(history.map((t) => t.to_state ?? t.toState)).toEqual(
      expect.arrayContaining([
        'approved',
        'assigned',
        'in_progress',
        'awaiting_inspection',
        'completed',
        'closed',
      ]),
    );

    const rel = ok(await get(`/reports/reliability?machine_id=${w.press}`));
    expect(rel.rows[0]).toMatchObject({
      failures: 1,
      unplanned_downtime_minutes: 120,
      mttr_repair_minutes: '60.0',
      mttr_total_minutes: '100.0',
      mean_response_minutes: '10.0',
      incomplete_records: 0,
    });
    const timeline = ok(await get(`/equipment/${w.press}/history`)).items as any[];
    expect(timeline.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['breakdown', 'work_order', 'downtime']),
    );

    const types = await outboxTypes();
    expect(types).toEqual(
      expect.arrayContaining([
        'mom.maintenance.breakdown.reported.v1',
        'mom.maintenance.downtime.started.v1',
        'mom.maintenance.downtime.phase_changed.v1',
        'mom.maintenance.downtime.ended.v1',
        'mom.maintenance.work_order.created.v1',
        'mom.maintenance.work_order.completed.v1',
        'mom.maintenance.work_order.closed.v1',
      ]),
    );
  });

  it('flags repeat failures of the same category within the policy window', async () => {
    const report = (m: number) =>
      post('/breakdowns', {
        site_id: w.plantA,
        machine_id: w.press,
        title: 'Hydraulic leak',
        severity: 'minor',
        operational_impact: 'none',
        category_code_id: w.codes.HYD,
        occurred_at: at(m),
        create_work_order: false,
      });
    const first = ok(await report(-60), 201);
    const second = ok(await report(-5), 201);
    expect(first.is_repeat).toBe(false);
    expect(second.is_repeat).toBe(true);
    // No downtime for a breakdown without operational impact.
    expect(ok(await get(`/downtime-events?machine_id=${w.press}`)).items).toHaveLength(0);
    fail(
      await post('/breakdowns', {
        site_id: w.plantA,
        machine_id: w.press,
        title: 'Future',
        severity: 'minor',
        occurred_at: at(30),
      }),
      'FUTURE_TIME',
    );
  });
});

describe('preventive maintenance (scenario 2)', () => {
  async function plan(extra: object = {}) {
    const p = ok(
      await post('/preventive-plans', {
        site_id: w.plantA,
        code: 'PM-LUBE',
        name: 'Monthly lubrication',
        work_order_type_id: w.types.PM,
        estimated_minutes: 45,
        parts: [{ item_id: w.grease, quantity: '0.5' }],
        ...extra,
      }),
      201,
    );
    return ok(await act(`/preventive-plans/${p.id}/activate`, p.version));
  }

  it('generates once per due date, rates compliance and moves the series forward', async () => {
    const p = await plan();
    ok(
      await post(`/preventive-plans/${p.id}/schedules`, {
        machine_id: w.press,
        trigger_type: 'calendar',
        frequency: 'monthly',
        interval_count: 1,
        start_on: '2026-12-05',
        tolerance_before_days: 2,
        tolerance_after_days: 3,
        lead_days: 7,
      }),
      201,
    );
    expect(await runPreventiveScheduler(db, clock.now())).toMatchObject({
      generated: 1,
      failures: 0,
    });
    // Concurrent / repeated runs never duplicate.
    const again = await Promise.all([
      runPreventiveScheduler(db, clock.now()),
      runPreventiveScheduler(db, clock.now()),
    ]);
    expect(again.reduce((s, r) => s + r.generated, 0)).toBe(0);
    const occ = ok(await get('/occurrences?status=open')).items;
    expect(occ).toHaveLength(1);
    expect(occ[0]).toMatchObject({
      due_on: '2026-12-05',
      window_start: '2026-12-03',
      window_end: '2026-12-08',
    });
    let wo = ok(await get(`/work-orders/${occ[0].work_order.id}`));
    expect(wo).toMatchObject({
      status: 'approved',
      category: 'preventive',
      source_type: 'preventive',
    });
    const parts = ok(await get(`/work-orders/${wo.id}/spare-parts`));
    expect(parts.requirements.map((r: any) => [r.item.code, r.quantity])).toEqual([
      ['GREASE', '0.5'],
    ]);

    // Done on 4 December → on time; next due 5 January (not generated yet: lead 7 days).
    setTime(3 * 24 * 60);
    wo = ok(await act(`/work-orders/${wo.id}/start`, wo.version));
    wo = ok(
      await act(`/work-orders/${wo.id}/complete`, wo.version, { completion_notes: 'Lubricated' }),
    );
    expect(wo.status).toBe('completed');
    const done = ok(await get('/occurrences?status=completed')).items;
    expect(done[0]).toMatchObject({ compliance: 'on_time' });
    expect(await runPreventiveScheduler(db, clock.now())).toMatchObject({ generated: 0 });
    const schedules = ok(await get(`/schedules?plan_id=${p.id}`));
    expect((schedules.items ?? schedules)[0].next_due_on).toBe('2027-01-05');

    // 9 January: generated late, then flagged overdue (window ended 8 January).
    clock.set(new Date('2027-01-09T06:00:00Z'));
    expect(await runPreventiveScheduler(db, clock.now())).toMatchObject({ generated: 1 });
    expect(await runPreventiveScheduler(db, clock.now())).toMatchObject({ overdue: 1 });
    const overdue = ok(await get('/schedules/overdue')).items;
    expect(overdue).toHaveLength(1);
    // Cancelling its work order marks the occurrence missed.
    wo = ok(await get(`/work-orders/${overdue[0].work_order.id}`));
    ok(
      await act(`/work-orders/${wo.id}/cancel`, wo.version, {
        reason: 'Machine sold off-site for refit',
      }),
    );
    expect(ok(await get('/occurrences?status=missed')).items).toHaveLength(1);
    const compliance = ok(
      await get('/reports/preventive-compliance?from=2026-12-01&to=2027-01-31'),
    );
    expect(compliance.totals).toMatchObject({
      due: 2,
      on_time: 1,
      missed: 1,
      compliance_percent: '50.00',
    });
    expect(await outboxTypes()).toEqual(
      expect.arrayContaining([
        'mom.maintenance.preventive_schedule.due.v1',
        'mom.maintenance.preventive_schedule.completed.v1',
        'mom.maintenance.preventive_schedule.overdue.v1',
        'mom.maintenance.preventive_schedule.missed.v1',
      ]),
    );
  });

  it('triggers meter schedules from the newest reading only', async () => {
    const p = await plan({ code: 'PM-HOURS', name: '500 h service', parts: [] });
    // The meter is known once a reading arrives.
    const reading = (lifetime: string, time: Date) =>
      feed(
        meterReadingHandler(db),
        METER_READING_RECORDED,
        w.press,
        {
          machine_id: w.press,
          meter_id: w.meter,
          meter_code: 'HRS',
          meter_type: 'runtime_hours',
          reading_type: 'reading',
          value: lifetime,
          lifetime_value: lifetime,
          unit: 'h',
        },
        { time, siteId: w.plantA },
      );
    await reading('1200', minutes(-60));
    ok(
      await post(`/preventive-plans/${p.id}/schedules`, {
        machine_id: w.press,
        trigger_type: 'meter',
        meter_id: w.meter,
        meter_interval: '500',
        meter_lead: '20',
        meter_tolerance: '25',
        last_completed_meter: '1000',
      }),
      201,
    );
    await reading('1470', minutes(0));
    expect(ok(await get('/occurrences?status=open')).items).toHaveLength(0);
    // A late, older reading changes nothing.
    await reading('1490', minutes(-30));
    expect(ok(await get('/occurrences?status=open')).items).toHaveLength(0);
    await reading('1481', minutes(5));
    const occ = ok(await get('/occurrences?status=open')).items;
    expect(occ).toHaveLength(1);
    expect(occ[0]).toMatchObject({ trigger_reason: 'meter', due_meter: '1500' });
  });
});

describe('workforce, spare parts and costs (scenario 3)', () => {
  it('projects labour, reservations and consumption, and keeps cost approvals four-eyed', async () => {
    ok(
      await post('/labor-rates', {
        site_id: w.plantA,
        name: 'Plant A technicians',
        hourly_rate: '42',
        valid_from: '2026-01-01',
      }),
      201,
    );
    let wo = await createCorrective({
      submit: true,
      spare_parts: [{ item_id: w.bearing, quantity: '2' }],
    });
    expect(wo.status).toBe('submitted');
    fail(await act(`/work-orders/${wo.id}/approve`, wo.version), 'SELF_APPROVAL');
    wo = ok(await act(`/work-orders/${wo.id}/approve`, wo.version, {}, 'bob'));
    const assignment = await assign(wo.id);

    // Inventory reserves the bearings with a shortage of one → awaiting parts (policy).
    const reservation = uuid7();
    const reserve = (kind: string, data: object) =>
      feed(reservationHandler(db), `mom.inventory.reservation.${kind}.v1`, reservation, {
        reservation_id: reservation,
        reservation_number: 'RSV-000001',
        reference_type: 'maintenance_work_order',
        reference_id: wo.id,
        ...data,
      });
    await reserve('created', { status: 'draft', lines: [{ item_id: w.bearing, quantity: '2' }] });
    await reserve('shortage_detected', { lines: [{ item_id: w.bearing, shortage: '1' }] });
    wo = ok(await get(`/work-orders/${wo.id}`));
    expect(wo).toMatchObject({ status: 'awaiting_parts', material_status: 'shortage' });
    await reserve('allocated', { lines: [{ item_id: w.bearing, quantity: '2' }] });
    wo = ok(await get(`/work-orders/${wo.id}`));
    expect(wo.status).toBe('assigned');

    // Workforce: started 08:30, completed 10:00 with 90 worked minutes → labour at 42/h.
    setTime(30);
    await feed(taskAssignmentHandler(db), 'mom.workforce.task_assignment.started.v1', assignment, {
      assignment_id: assignment,
      employee_id: w.tech,
      task_source: 'maintenance',
      external_reference: wo.id,
    });
    expect(ok(await get(`/work-orders/${wo.id}`)).status).toBe('in_progress');
    // Inventory issues the two bearings at 25 each (ledger value −50).
    const movement = uuid7();
    const issue = {
      movement_id: movement,
      movement_number: 'MV-000010',
      movement_type: 'material_issue',
      is_reversal: false,
      reference_type: 'maintenance_work_order',
      reference_id: wo.id,
      reservation_id: reservation,
      occurred_at: at(40),
      posted_at: at(40),
      lines: [{ item_id: w.bearing, uom: 'EA', lot_id: null, serial_numbers: [] }],
      entries: [
        { item_id: w.bearing, location_id: uuid7(), lot_id: null, quantity: '-2', value: '-50' },
      ],
    };
    await feed(stockHandler(db), INVENTORY_EVENTS.STOCK_ISSUED, movement, issue);
    // Redelivery of the same movement is ignored.
    await feed(stockHandler(db), INVENTORY_EVENTS.STOCK_ISSUED, movement, issue);
    setTime(120);
    const completed = {
      assignment_id: assignment,
      employee_id: w.tech,
      task_source: 'maintenance',
      external_reference: wo.id,
      worked_minutes: 90,
    };
    await feed(
      taskAssignmentHandler(db),
      'mom.workforce.task_assignment.completed.v1',
      assignment,
      completed,
    );
    await feed(
      taskAssignmentHandler(db),
      'mom.workforce.task_assignment.completed.v1',
      assignment,
      completed,
    );

    const parts = ok(await get(`/work-orders/${wo.id}/spare-parts`));
    expect(parts.summary[0]).toMatchObject({
      required: '2',
      issued: '2',
      consumed: '2',
      value: '50',
    });
    const labor = ok(await get(`/work-orders/${wo.id}/labor`));
    expect(labor.entries).toHaveLength(1);
    expect(labor.entries[0]).toMatchObject({ minutes: 90, source: 'workforce_task' });

    // External cost and an adjustment that someone else must approve.
    let costs = ok(
      await post(`/work-orders/${wo.id}/costs`, {
        category: 'contractor',
        description: 'Alignment specialist',
        amount: '120',
      }),
      201,
    );
    const entry = costs.entries[0];
    costs = ok(
      await post(
        `/work-orders/${wo.id}/costs`,
        {
          category: 'contractor',
          description: 'Agreed discount',
          amount: '-20',
          adjusts_entry_id: entry.id,
        },
        undefined,
      ),
      201,
    );
    const adj = costs.entries.find((e: any) => e.adjusts_entry_id === entry.id);
    expect(adj.status).toBe('pending_approval');
    expect(costs.pending_adjustments).toBe('-20');
    fail(await act(`/cost-entries/${adj.id}/approve`, adj.version), 'SELF_APPROVAL');
    costs = ok(await act(`/cost-entries/${adj.id}/approve`, adj.version, {}, 'bob'));
    expect(costs.lines.find((l: any) => l.category === 'labor').actual).toBe('63');
    expect(costs.lines.find((l: any) => l.category === 'spare_parts').actual).toBe('50');
    expect(costs.lines.find((l: any) => l.category === 'contractor').actual).toBe('100');
    expect(costs.actual_total).toBe('213');

    const report = ok(await get(`/reports/maintenance-costs?machine_id=${w.lathe}`));
    expect(report.totals).toMatchObject({
      labor: '63',
      spare_parts: '50',
      external: '100',
      total: '213',
    });
    expect(await outboxTypes()).toEqual(
      expect.arrayContaining([
        'mom.maintenance.materials.requested.v1',
        'mom.maintenance.materials.consumed.v1',
        'mom.maintenance.cost.recorded.v1',
      ]),
    );
  });
});

describe('approvals in Workflow & Approval', () => {
  it('hands work order approval to the engine and applies its outcomes', async () => {
    const policy = ok(await get('/policy'));
    ok(
      await client.put(
        url('/policy'),
        { approval_engine: 'workflow' },
        h({ 'if-match': `"${policy.version}"` }),
      ),
    );
    const events = async (type: string) => {
      const r = await db.systemTx((tx) =>
        tx.execute(
          sql`SELECT data FROM platform.outbox_event WHERE tenant_id = ${tenant} AND type = ${type} ORDER BY seq`,
        ),
      );
      return (r.rows as { data: any }[]).map((x) => x.data);
    };
    const outcome = (woId: string, key: string, result: string, reason: string | null = null) => ({
      request_id: uuid7(),
      request_number: 'WF-000001',
      source_module: 'maintenance',
      source_type: 'work_order',
      source_id: woId,
      source_request_key: key,
      outcome: result,
      reason,
      decided_by: nameUuid('bob'),
      decided_at: clock.now().toISOString(),
    });
    const submitted = async () => {
      const wo = await createCorrective({ submit: true });
      expect(wo.status).toBe('submitted');
      expect(ok(await get(`/work-orders/${wo.id}`, 'bob')).actions).not.toContain('approve');
      fail(
        await act(`/work-orders/${wo.id}/approve`, wo.version, {}, 'bob'),
        'APPROVAL_IN_WORKFLOW',
      );
      const sub = (await events('mom.maintenance.workflow_request.submitted.v1')).find(
        (d) => d.source_id === wo.id,
      );
      expect(sub).toMatchObject({ source_module: 'maintenance', category: 'maintenance' });
      return { wo, key: sub.source_request_key as string };
    };

    const first = await submitted();
    const approved = 'mom.workflow.approval_request.approved.v1';
    const handler = workflowOutcomeHandler(db);
    await feed(handler, approved, first.wo.id, outcome(first.wo.id, first.key, 'approved'));
    expect(ok(await get(`/work-orders/${first.wo.id}`)).status).toBe('approved');
    await feed(handler, approved, first.wo.id, outcome(first.wo.id, first.key, 'approved'));
    expect(
      (await events('mom.maintenance.workflow_request.executed.v1')).map((d) => d.status),
    ).toEqual(['executed']);

    const second = await submitted();
    await feed(
      handler,
      'mom.workflow.approval_request.rejected.v1',
      second.wo.id,
      outcome(second.wo.id, second.key, 'rejected', 'Not needed'),
    );
    // Rejection sends the work order back to draft, as a local rejection does.
    expect(ok(await get(`/work-orders/${second.wo.id}`)).status).toBe('draft');
  });
});

describe('lifecycle rules and access', () => {
  it('requires If-Match, reasons and valid transitions', async () => {
    let wo = await createCorrective();
    expect(wo.status).toBe('draft');
    const noVersion = await post(`/work-orders/${wo.id}/submit`);
    expect(noVersion.status).toBe(428);
    fail(await act(`/work-orders/${wo.id}/complete`, wo.version), 'INVALID_STATE_TRANSITION');
    fail(await act(`/work-orders/${wo.id}/submit`, wo.version + 5), 'VERSION_CONFLICT');
    wo = ok(await act(`/work-orders/${wo.id}/submit`, wo.version));
    fail(await act(`/work-orders/${wo.id}/reject`, wo.version, {}, 'bob'), 'REASON_REQUIRED');
    wo = ok(
      await act(
        `/work-orders/${wo.id}/reject`,
        wo.version,
        { reason: 'Duplicate of MWO-1' },
        'bob',
      ),
    );
    expect(wo.status).toBe('draft');
  });

  it('confines plant-scoped users to their plant', async () => {
    const other = ok(
      await post('/work-orders', {
        site_id: w.plantB,
        machine_id: w.machineB,
        work_order_type_id: w.types.PM,
        title: 'Plant B task',
      }),
      201,
    );
    await createCorrective();
    GRANTS.anna = {
      sites: { [w.plantA]: ['maintenance.work_order.read', 'maintenance.work_order.create'] },
    };
    const mine = ok(await get('/work-orders', 'anna')).items as any[];
    expect(mine.map((x) => x.site_id)).toEqual([w.plantA]);
    expect((await get(`/work-orders/${other.id}`, 'anna')).status).toBe(404);
    const denied = await post(
      '/work-orders',
      { site_id: w.plantB, machine_id: w.machineB, work_order_type_id: w.types.PM, title: 'No' },
      'anna',
    );
    expect(denied.status).toBe(403);
    fail(
      await post('/work-orders', {
        site_id: w.plantA,
        machine_id: w.machineB,
        work_order_type_id: w.types.PM,
        title: 'Wrong plant',
      }),
      'WRONG_PLANT',
    );
  });

  it('suspends schedules of a retired machine and refuses new work on it', async () => {
    const p = ok(
      await post('/preventive-plans', {
        site_id: w.plantA,
        code: 'PM-X',
        name: 'Weekly check',
        work_order_type_id: w.types.PM,
      }),
      201,
    );
    ok(await act(`/preventive-plans/${p.id}/activate`, p.version));
    ok(
      await post(`/preventive-plans/${p.id}/schedules`, {
        machine_id: w.lathe,
        trigger_type: 'calendar',
        frequency: 'weekly',
        interval_count: 1,
        start_on: '2026-12-20',
      }),
      201,
    );
    await feed(
      machineHandler(db),
      MACHINE_EVENTS.STATE,
      w.lathe,
      machineData(w.lathe, w.plantA, 'LATHE-1', 'retired'),
      {
        version: 2,
      },
    );
    const s = ok(await get(`/schedules?machine_id=${w.lathe}`));
    expect((s.items ?? s)[0].status).toBe('suspended');
    fail(
      await post('/work-orders', {
        site_id: w.plantA,
        machine_id: w.lathe,
        work_order_type_id: w.types.CM,
        title: 'Too late',
      }),
      'MACHINE_NOT_MAINTAINABLE',
    );
  });

  it('serves the dashboard and every report', async () => {
    await createCorrective({ submit: true, planned_end_at: at(-60), planned_start_at: at(-120) });
    const dash = ok(await get(`/dashboard?site_id=${w.plantA}`));
    expect(dash).toMatchObject({ active_work_orders: 1, overdue_work_orders: 1 });
    for (const name of [
      'reliability',
      'downtime',
      'preventive-compliance',
      'maintenance-costs',
      'backlog',
      'technicians',
      'repeat-failures',
      'work-orders',
    ]) {
      const r = ok(await get(`/reports/${name}?site_id=${w.plantA}`));
      expect(r.definition, name).toBeTruthy();
    }
    expect((await get('/reports/unknown')).status).toBe(404);
    const summary = ok(await get(`/equipment/${w.lathe}/summary`));
    expect(summary).toMatchObject({ open_work_orders: 1, open_breakdowns: 0 });
  });
});

describe('downtime overlaps, reassignment, reversals and roles', () => {
  async function approvedCorrective() {
    let wo = await createCorrective({ submit: true });
    wo = ok(await act(`/work-orders/${wo.id}/approve`, wo.version, {}, 'bob'));
    return wo;
  }

  it('keeps intervals of one event ordered and unions overlapping events in availability', async () => {
    const a = ok(
      await post('/downtime-events', {
        site_id: w.plantA,
        machine_id: w.lathe,
        is_planned: false,
        event_category: 'corrective',
        phase: 'repair',
        started_at: at(-120),
      }),
      201,
    );
    // A phase change or an end before the open interval started would overlap it.
    fail(
      await act(`/downtime-events/${a.id}/phase`, a.version, {
        phase: 'waiting_parts',
        at: at(-150),
      }),
      'INVALID_RANGE',
    );
    fail(await act(`/downtime-events/${a.id}/end`, a.version, { at: at(-130) }), 'INVALID_RANGE');
    fail(
      await act(`/downtime-events/${a.id}/phase`, a.version, {
        phase: 'waiting_parts',
        at: at(30),
      }),
      'FUTURE_TIME',
    );
    // A second event of the same machine may overlap the first (different cause).
    ok(
      await post('/downtime-events', {
        site_id: w.plantA,
        machine_id: w.lathe,
        is_planned: false,
        event_category: 'inspection',
        phase: 'inspection_testing',
        started_at: at(-100),
        ended_at: at(-60),
      }),
      201,
    );
    let d = ok(
      await act(`/downtime-events/${a.id}/phase`, a.version, {
        phase: 'waiting_parts',
        at: at(-90),
      }),
    );
    d = ok(await act(`/downtime-events/${a.id}/end`, d.version, { at: at(-30) }));
    expect(d.intervals.map((i: any) => [i.phase, i.minutes])).toEqual([
      ['repair', 30],
      ['waiting_parts', 60],
    ]);
    fail(await act(`/downtime-events/${a.id}/end`, d.version, {}), 'DOWNTIME_CLOSED');
    const availability = ok(await get(`/equipment/${w.lathe}/availability`));
    // 06:00–07:30 once, not 90 + 40 minutes.
    expect(availability.unplanned_downtime_minutes).toBe(90);
  });

  it('links downtime to its work order and refuses it on another machine or a cancelled one', async () => {
    let wo = await approvedCorrective();
    const planned = {
      site_id: w.plantA,
      machine_id: w.lathe,
      is_planned: true,
      event_category: 'corrective',
      phase: 'planned_maintenance',
      work_order_id: wo.id,
    };
    fail(
      await post('/downtime-events', { ...planned, machine_id: w.press, started_at: at(-60) }),
      'WORK_ORDER_NOT_FOUND',
    );
    const d = ok(await post('/downtime-events', { ...planned, started_at: at(-60) }), 201);
    expect(d.work_order).toEqual({ id: wo.id, wo_number: wo.wo_number });
    // Listed by work order (what the work order's Downtime tab shows) and blocking its closure.
    const listed = ok(await get(`/downtime-events?work_order_id=${wo.id}`)).items;
    expect(listed.map((x: any) => x.id)).toEqual([d.id]);
    expect(ok(await get(`/work-orders/${wo.id}`)).open_downtime).toBe(true);
    ok(await act(`/downtime-events/${d.id}/end`, d.version, { at: at(-10) }));
    wo = ok(await get(`/work-orders/${wo.id}`));
    expect(wo.open_downtime).toBe(false);
    ok(await act(`/work-orders/${wo.id}/cancel`, wo.version, { reason: 'Duplicate request' }));
    fail(await post('/downtime-events', { ...planned, started_at: at(-5) }), 'WORK_ORDER_CLOSED');
  });

  it('projects a workforce reassignment and ignores stale or foreign task events', async () => {
    let wo = await approvedCorrective();
    const first = await assign(wo.id);
    setTime(5);
    await feed(taskAssignmentHandler(db), 'mom.workforce.task_assignment.cancelled.v1', first, {
      assignment_id: first,
      employee_id: w.tech,
      task_source: 'maintenance',
      external_reference: wo.id,
      reason: 'Reassigned',
    });
    const otherTech = uuid7();
    await feed(employeeRefHandler, 'mom.workforce.employee.state.v1', otherTech, {
      employee_id: otherTech,
      employee_number: 'E-200',
      display_name: 'Rafi Repair',
      employment_status: 'active',
      primary_site_id: w.plantA,
      site_ids: [w.plantA],
      category_kind: 'technician',
      job_title_id: null,
      department_id: null,
      user_id: null,
    });
    setTime(6);
    const second = uuid7();
    await feed(taskAssignmentHandler(db), 'mom.workforce.task_assignment.assigned.v1', second, {
      assignment_id: second,
      employee_id: otherTech,
      task_source: 'maintenance',
      external_reference: wo.id,
      assignment_role: 'technician',
      replaces_assignment_id: first,
      qualification_status: 'qualified',
    });
    // A late "started" of the cancelled assignment (sent before the cancellation) changes nothing.
    await feed(
      taskAssignmentHandler(db),
      'mom.workforce.task_assignment.started.v1',
      first,
      {
        assignment_id: first,
        employee_id: w.tech,
        task_source: 'maintenance',
        external_reference: wo.id,
      },
      { time: minutes(2) },
    );
    // Non-maintenance work referencing the same id is not ours.
    await feed(taskAssignmentHandler(db), 'mom.workforce.task_assignment.assigned.v1', uuid7(), {
      assignment_id: uuid7(),
      employee_id: w.tech,
      task_source: 'other',
      external_reference: wo.id,
    });
    wo = ok(await get(`/work-orders/${wo.id}`));
    expect(wo.status).toBe('assigned');
    expect(wo.assignments.map((a: any) => [a.id, a.status, a.replaces_assignment_id])).toEqual(
      expect.arrayContaining([
        [first, 'cancelled', null],
        [second, 'planned', first],
      ]),
    );
    expect(wo.assignments).toHaveLength(2);
    expect(wo.technicians.map((t: any) => t.display_name)).toEqual(['Rafi Repair']);
  });

  it('nets a reversed issue to zero consumption and zero parts cost', async () => {
    const wo = await approvedCorrective();
    const bin = uuid7();
    const movement = (id: string, reversal: boolean) => ({
      movement_id: id,
      movement_number: reversal ? 'MV-000021' : 'MV-000020',
      movement_type: 'material_issue',
      is_reversal: reversal,
      reference_type: 'maintenance_work_order',
      reference_id: wo.id,
      occurred_at: at(0),
      posted_at: at(0),
      lines: [{ item_id: w.bearing, uom: 'EA', lot_id: null, serial_numbers: [] }],
      entries: [
        {
          item_id: w.bearing,
          location_id: bin,
          lot_id: null,
          quantity: reversal ? '2' : '-2',
          value: reversal ? '50' : '-50',
        },
      ],
    });
    const issue = uuid7();
    const reversal = uuid7();
    await feed(stockHandler(db), INVENTORY_EVENTS.STOCK_ISSUED, issue, movement(issue, false));
    await feed(
      stockHandler(db),
      INVENTORY_EVENTS.STOCK_MOVEMENT_REVERSED,
      reversal,
      movement(reversal, true),
    );
    // Redelivery of the reversal is ignored.
    await feed(
      stockHandler(db),
      INVENTORY_EVENTS.STOCK_MOVEMENT_REVERSED,
      reversal,
      movement(reversal, true),
    );
    const parts = ok(await get(`/work-orders/${wo.id}/spare-parts`));
    expect(parts.transactions).toHaveLength(2);
    expect(parts.summary[0]).toMatchObject({
      issued: '2',
      returned: '2',
      consumed: '0',
      value: '0',
    });
    const costs = ok(await get(`/work-orders/${wo.id}/costs`));
    expect(costs.lines.find((l: any) => l.category === 'spare_parts').actual).toBe('0');
  });

  it('enforces the role matrix: operator, technician and planner', async () => {
    GRANTS.olga = { permissions: [...ROLE_TEMPLATES.operator!] };
    GRANTS.tess = { permissions: [...ROLE_TEMPLATES.maintenance_technician!] };
    GRANTS.pat = { permissions: [...ROLE_TEMPLATES.maintenance_planner!] };
    const newWo = {
      site_id: w.plantA,
      machine_id: w.lathe,
      work_order_type_id: w.types.CM,
      title: 'Coolant pump noise',
      submit: true,
    };

    // Operator: reads and reports breakdowns, nothing else.
    expect((await get('/work-orders', 'olga')).status).toBe(200);
    expect((await post('/work-orders', newWo, 'olga')).status).toBe(403);
    ok(
      await post(
        '/breakdowns',
        {
          site_id: w.plantA,
          machine_id: w.lathe,
          title: 'Strange noise',
          severity: 'minor',
          operational_impact: 'none',
          occurred_at: at(-5),
          create_work_order: false,
        },
        'olga',
      ),
      201,
    );
    expect(
      (
        await post(
          '/preventive-plans',
          { site_id: w.plantA, code: 'X', name: 'X', work_order_type_id: w.types.PM },
          'olga',
        )
      ).status,
    ).toBe(403);

    // Technician: requests and executes work, cannot approve, close, reopen, cost or configure.
    let wo = ok(await post('/work-orders', newWo, 'tess'), 201);
    expect((await act(`/work-orders/${wo.id}/approve`, wo.version, {}, 'tess')).status).toBe(403);
    expect(
      (
        await post(
          '/labor-rates',
          { name: 'x', hourly_rate: '1', valid_from: '2026-01-01' },
          'tess',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          `/work-orders/${wo.id}/costs`,
          { category: 'other', description: 'x', amount: '5' },
          'tess',
        )
      ).status,
    ).toBe(403);
    // The planner approves (someone other than the requester), the technician executes.
    wo = ok(await act(`/work-orders/${wo.id}/approve`, wo.version, {}, 'pat'));
    wo = ok(await act(`/work-orders/${wo.id}/start`, wo.version, {}, 'tess'));
    wo = ok(
      await act(
        `/work-orders/${wo.id}/complete`,
        wo.version,
        {
          completion_notes: 'Replaced pump bearing',
          problem_code_id: w.codes.NOISE,
          remedy_code_id: w.codes.REPLACE,
        },
        'tess',
      ),
    );
    expect(wo.status).toBe('completed');
    expect((await act(`/work-orders/${wo.id}/close`, wo.version, {}, 'tess')).status).toBe(403);
    wo = ok(await act(`/work-orders/${wo.id}/close`, wo.version, {}, 'pat'));

    // Reopen needs its own permission and a reason.
    expect(
      (await act(`/work-orders/${wo.id}/reopen`, wo.version, { reason: 'Leaks again' }, 'tess'))
        .status,
    ).toBe(403);
    fail(await act(`/work-orders/${wo.id}/reopen`, wo.version, {}, 'pat'), 'REASON_REQUIRED');
    wo = ok(
      await act(`/work-orders/${wo.id}/reopen`, wo.version, { reason: 'Leaks again' }, 'pat'),
    );
    expect(wo).toMatchObject({ status: 'in_progress', reopen_count: 1, closed_at: null });
    // The detail only offers what the caller may do.
    const asTess = ok(await get(`/work-orders/${wo.id}`, 'tess'));
    expect(asTess.actions).not.toContain('reopen');
  });
});
