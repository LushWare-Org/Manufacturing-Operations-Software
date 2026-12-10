/**
 * workforce-service against a real PostgreSQL (plan §8.2): schema model, employees and plant
 * memberships, plant isolation (HTTP and RLS), skills / certifications / qualification,
 * shifts → rosters → attendance → working time, availability, task assignments with labour
 * time and the production work-order consumer, attendance ingestion with API keys,
 * self-service and the maintenance job. Time is driven by a FixedClock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AttendanceDevice,
  AttendanceEvent,
  AttendanceIntegration,
  AttendanceIntegrationWithKey,
  AttendanceRecord,
  AttendanceSyncLog,
  Employee,
  EmployeeAvailability,
  EmployeeAvailabilityTimeline,
  EmployeeCertification,
  EmployeeIdentifier,
  EmployeePrivate,
  EmployeeQualificationStatus,
  EmployeeSkill,
  EmployeeWorkstationAssignment,
  EmploymentEvent,
  MACHINE_EVENTS,
  MyWork,
  ORGANIZATION_EVENTS,
  PRODUCTION_EVENTS,
  QualificationReport,
  RESOURCES_EVENTS,
  RosterEntry,
  Shift,
  ShiftAssignment,
  ShiftInstance,
  ShiftPattern,
  SkillAssessment,
  SkillMatrix,
  EmployeePlanningLoad,
  PLANNING_EVENTS,
  StateTransition,
  TaskAssignment,
  TaskTimeLog,
  WorkforceAvailabilityPeriod,
  WorkforceCatalogEntry,
  WorkforceDashboard,
  WorkforceRequirement,
  WorkingTimeAdjustment,
  WorkingTimePolicy,
  WorkingTimeRecord,
  WorkingTimeSummary,
  WorkOrderWorkforce,
  page,
} from '@mom/contracts';
import { FixedClock, uuid7 } from '@mom/kernel';
import { Database, nameUuid, verifySchema, type ServiceApp } from '@mom/service-kit';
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
import { createWorkforceApp } from '../src/app';
import { runWorkforceMaintenance } from '../src/application/maintenance';
import {
  departmentRefHandler,
  machineRefHandler,
  memberRefHandler,
  planningScheduleHandler,
  siteRefHandler,
  workCenterRefHandler,
  workOrderHandler,
  workstationRefHandler,
} from '../src/consumers';
import { WORKFORCE_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, workforceSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
const START = new Date('2026-12-01T00:00:00Z'); // Tuesday
const clock = new FixedClock(START);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
const GRANTS: Record<string, TestGrant> = {};

interface World {
  plantA: string;
  plantB: string;
  dept: string;
  wc: string;
  ws: string;
  ws2: string;
  machine: string;
  category: string;
}
let w: World;

const h = (extra: Record<string, string> = {}, user?: string) =>
  cmdHeaders(tenant, extra, user ? { user } : {});
const ifMatch = (version: number, user?: string) => h({ 'if-match': `"${version}"` }, user);
const url = (path: string) => `/api/v1/workforce${path}`;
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
const at = (iso: string) => clock.set(new Date(iso));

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

async function buildWorld(): Promise<World> {
  const plantA = uuid7();
  const plantB = uuid7();
  for (const [id, code, tz] of [
    [plantA, 'PA', 'UTC'],
    [plantB, 'PB', 'Asia/Colombo'],
  ] as const) {
    await feed(siteRefHandler, ORGANIZATION_EVENTS.SITE_STATE, id, {
      site_id: id,
      code,
      name: code,
      time_zone: tz,
      status: 'active',
    });
  }
  const dept = uuid7();
  await feed(departmentRefHandler, ORGANIZATION_EVENTS.DEPARTMENT_STATE, dept, {
    department_id: dept,
    code: 'MFG',
    name: 'Manufacturing',
    site_id: plantA,
    parent_id: null,
    status: 'active',
  });
  const wc = uuid7();
  await feed(workCenterRefHandler, RESOURCES_EVENTS.WORK_CENTER_STATE, wc, {
    work_center_id: wc,
    site_id: plantA,
    code: 'MACH',
    name: 'Machining',
    status: 'active',
  });
  const ws = uuid7();
  const ws2 = uuid7();
  for (const [id, code] of [
    [ws, 'CNC-1'],
    [ws2, 'CNC-2'],
  ] as const) {
    await feed(workstationRefHandler, RESOURCES_EVENTS.WORKSTATION_STATE, id, {
      workstation_id: id,
      site_id: plantA,
      work_center_id: wc,
      production_line_id: null,
      code,
      name: code,
      workstation_type: 'machining',
      status: 'active',
      availability: 'available',
    });
  }
  const machine = uuid7();
  const category = uuid7();
  await feed(machineRefHandler, MACHINE_EVENTS.STATE, machine, {
    machine_id: machine,
    site_id: plantA,
    machine_code: 'M-1',
    name: 'Lathe',
    category_id: category,
    work_center_id: wc,
    production_line_id: null,
    location_id: null,
    lifecycle_status: 'active',
    workstations: [{ workstation_id: ws, assignment_type: 'primary' }],
  });
  for (const user of ['olga', 'peter']) {
    await feed(memberRefHandler, 'mom.organization.member.joined.v1', uuid7(), {
      member_id: uuid7(),
      user_id: nameUuid(user),
      via: 'invitation',
      invited_by: null,
    });
  }
  return { plantA, plantB, dept, wc, ws, ws2, machine, category };
}

async function workOrder(status = 'ready', version = 1, extra: object = {}) {
  const id = (extra as { id?: string }).id ?? uuid7();
  await feed(
    workOrderHandler(db),
    PRODUCTION_EVENTS.WORK_ORDER_STATE,
    id,
    {
      work_order_id: id,
      site_id: w.plantA,
      order_id: uuid7(),
      order_number: 'MO-2026-00001',
      operation_id: uuid7(),
      work_order_number: `WO-${id.slice(-4)}`,
      work_center_id: w.wc,
      workstation_id: w.ws,
      status,
      planned_quantity: '10',
      planned_start_at: '2026-12-01T06:00:00Z',
      planned_end_at: '2026-12-01T10:00:00Z',
      actual_start_at: null,
      actual_end_at: null,
      ...extra,
    },
    version,
  );
  return id;
}

async function catalogs() {
  const jobTitle = ok(await post('/job-titles', { code: 'op', name: 'Machine operator' }), 201);
  const category = ok(
    await post('/employee-categories', {
      code: 'OPS',
      name: 'Operators',
      category_kind: 'operator',
    }),
    201,
  );
  const scale = ok(
    await post('/proficiency-scales', {
      code: 'STD',
      name: 'Standard',
      levels: [
        { rank: 1, code: 'L1', name: 'Trainee' },
        { rank: 2, code: 'L2', name: 'Assisted' },
        { rank: 3, code: 'L3', name: 'Independent' },
        { rank: 4, code: 'L4', name: 'Trainer' },
      ],
    }),
    201,
  );
  const skill = ok(
    await post('/skills', {
      code: 'CNC',
      name: 'CNC turning',
      proficiency_scale_id: scale.id,
      reassessment_months: 12,
    }),
    201,
  );
  const cert = ok(
    await post('/certification-types', {
      code: 'SAFE',
      name: 'Machine safety',
      validity_months: 12,
      renewal_warning_days: 30,
    }),
    201,
  );
  return { jobTitle, category, scale, skill, cert };
}

async function employee(body: object = {}, user?: string) {
  return ok(
    await post(
      '/employees',
      {
        first_name: 'Ada',
        last_name: 'Lovelace',
        primary_site_id: w.plantA,
        employment_start_date: '2026-01-05',
        ...body,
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
  const settings = workforceSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createWorkforceApp(settings, {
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
  w = await buildWorld();
  for (const k of Object.keys(GRANTS)) delete GRANTS[k];
});

describe('schema', () => {
  it('matches the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, WORKFORCE_TABLES)).toEqual([]);
  });
});

describe('employees', () => {
  it('registers, numbers, updates with versions, records history and terminates', async () => {
    const c = await catalogs();
    const e = await employee({
      job_title_id: c.jobTitle.id,
      employee_category_id: c.category.id,
      department_id: w.dept,
      additional_site_ids: [w.plantB],
    });
    expect(e).toMatchObject({
      employee_number: 'EMP-000001',
      employment_status: 'active',
      primary_site_id: w.plantA,
    });
    expect(e.sites.map((s: any) => s.site_id).sort()).toEqual([w.plantA, w.plantB].sort());
    expect((await employee({ first_name: 'Grace' })).employee_number).toBe('EMP-000002');
    const dup = await post('/employees', {
      first_name: 'X',
      last_name: 'Y',
      employee_number: 'EMP-000001',
      primary_site_id: w.plantA,
      employment_start_date: '2026-01-05',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('EMPLOYEE_NUMBER_EXISTS');

    const updated = ok(
      await client.patch(
        url(`/employees/${e.id}`),
        { preferred_name: 'Countess', job_title_id: null },
        ifMatch(e.version),
      ),
    );
    expect(updated.preferred_name).toBe('Countess');
    const stale = await client.patch(
      url(`/employees/${e.id}`),
      { preferred_name: 'Old' },
      ifMatch(e.version),
    );
    expect(stale.status, JSON.stringify(stale.body)).toBeGreaterThanOrEqual(409);

    const terminated = ok(
      await act(`/employees/${e.id}/terminate`, updated.version, {
        reason: 'Moved away',
        effective_date: '2026-12-01',
      }),
    );
    expect(terminated.employment_status).toBe('terminated');
    const history = ok(await get(`/employees/${e.id}/employment-history`));
    expect(history.map((x: any) => x.event_type)).toEqual(
      expect.arrayContaining(['hired', 'terminated']),
    );
    const transitions = ok(await get(`/employees/${e.id}/history`));
    expect(transitions.length).toBeGreaterThan(0);
    const reactivate = await act(`/employees/${e.id}/activate`, terminated.version);
    expect(reactivate.status).toBe(409);
  });

  it('keeps private data behind read_private and validates manager cycles', async () => {
    const boss = await employee({ first_name: 'Boss' });
    const e = await employee({ reporting_manager_id: boss.id });
    // Private details carry their own version (0 until first saved).
    expect(ok(await get(`/employees/${e.id}/private`)).version).toBe(0);
    ok(
      await client.put(
        url(`/employees/${e.id}/private`),
        { personal_email: 'ada@example.com', emergency_contact_name: 'Byron' },
        ifMatch(0),
      ),
    );
    GRANTS.reader = { sites: { [w.plantA]: ['workforce.employee.read'] } };
    expect((await get(`/employees/${e.id}/private`, 'reader')).status).toBe(403);
    expect(ok(await get(`/employees/${e.id}/private`)).personal_email).toBe('ada@example.com');
    const fresh = ok(await get(`/employees/${boss.id}`));
    const cycle = await client.patch(
      url(`/employees/${boss.id}`),
      { reporting_manager_id: e.id },
      ifMatch(fresh.version),
    );
    expect(cycle.status, JSON.stringify(cycle.body)).toBe(422);
    expect(cycle.body.code).toBe('MANAGER_CYCLE');
  });

  it('isolates plants over HTTP and in the database', async () => {
    const a = await employee();
    const b = await employee({ first_name: 'Bea', primary_site_id: w.plantB });
    GRANTS.bob = {
      sites: { [w.plantB]: ['workforce.employee.read', 'workforce.employee.create'] },
    };
    const list = ok(await get('/employees', 'bob'));
    expect(list.items.map((x: any) => x.id)).toEqual([b.id]);
    expect((await get(`/employees/${a.id}`, 'bob')).status).toBe(404);
    const denied = await post(
      '/employees',
      {
        first_name: 'Z',
        last_name: 'Z',
        primary_site_id: w.plantA,
        employment_start_date: '2026-01-05',
      },
      'bob',
    );
    expect(denied.status).toBe(403);
    // RLS: a transaction scoped to plant B sees only plant B employees.
    const seen = await db.tenantTx({ tenantId: tenant, siteIds: [w.plantB] }, (tx) =>
      tx.execute(sql`SELECT id FROM workforce.employee`),
    );
    expect(seen.rows.map((r: any) => r.id)).toEqual([b.id]);
    // Another organization sees nothing.
    const other = await db.tenantTx(uuid7(), (tx) =>
      tx.execute(sql`SELECT id FROM workforce.employee`),
    );
    expect(other.rows).toEqual([]);
  });
});

describe('skills, certifications and qualification', () => {
  it('assesses, certifies, verifies, checks requirements and enforces them on assignment', async () => {
    const c = await catalogs();
    const e = await employee();
    const assessed = ok(
      await post(`/employees/${e.id}/skill-assessments`, {
        skill_id: c.skill.id,
        level_rank: 2,
        assessed_at: '2026-11-30T10:00:00Z',
      }),
      201,
    );
    expect(assessed).toMatchObject({ level_rank: 2, result: 'passed' });
    const bad = await post(`/employees/${e.id}/skill-assessments`, {
      skill_id: c.skill.id,
      level_rank: 9,
    });
    expect(bad.body.code).toBe('LEVEL_NOT_IN_SCALE');
    const skills = ok(await get(`/employees/${e.id}/skills`));
    expect(skills[0]).toMatchObject({ level_rank: 2, is_valid: true, valid_until: '2027-11-30' });

    ok(
      await post('/requirements', {
        target_type: 'workstation',
        target_id: w.ws,
        requirement_type: 'skill',
        skill_id: c.skill.id,
        min_level_rank: 3,
      }),
      201,
    );
    ok(
      await post('/requirements', {
        target_type: 'machine_category',
        target_id: w.category,
        requirement_type: 'certification',
        certification_type_id: c.cert.id,
      }),
      201,
    );
    const dupReq = await post('/requirements', {
      target_type: 'workstation',
      target_id: w.ws,
      requirement_type: 'skill',
      skill_id: c.skill.id,
      min_level_rank: 2,
    });
    expect(dupReq.body.code).toBe('DUPLICATE_REQUIREMENT');

    const check = ok(
      await client.post(
        url('/qualification-check'),
        { site_id: w.plantA, target_type: 'workstation', target_id: w.ws, employee_ids: [e.id] },
        auth(tenant),
      ),
    );
    expect(check.results[0].status).toBe('not_qualified');
    expect(check.results[0].unmet.map((u: any) => u.problem).sort()).toEqual([
      'insufficient_level',
      'missing',
    ]);

    const wo = await workOrder();
    const refused = await post(`/work-orders/${wo}/assignments`, { employee_id: e.id });
    expect(refused.body.code, JSON.stringify(refused.body)).toBe('NOT_QUALIFIED');

    ok(
      await post(`/employees/${e.id}/skill-assessments`, { skill_id: c.skill.id, level_rank: 3 }),
      201,
    );
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-01-10',
      }),
      201,
    );
    expect(cert).toMatchObject({ expires_on: '2027-01-10', validity: 'pending_verification' });
    const stillRefused = await post(`/work-orders/${wo}/assignments`, { employee_id: e.id });
    expect(stillRefused.body.code).toBe('NOT_QUALIFIED');
    const verified = ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    expect(verified.validity).toBe('valid');

    const assigned = ok(await post(`/work-orders/${wo}/assignments`, { employee_id: e.id }), 201);
    expect(assigned).toMatchObject({
      status: 'planned',
      qualification_status: 'qualified',
      assignment_role: 'operator',
    });
    const status = ok(await get(`/employees/${e.id}/qualification-status`));
    expect(status).toMatchObject({ valid_skill_count: 1, valid_certification_count: 1 });

    // Override needs the override permission and a reason.
    const other = await employee({ first_name: 'Nobody' });
    GRANTS.sup = {
      sites: {
        [w.plantA]: [
          'workforce.employee.read',
          'workforce.task_assignment.create',
          'workforce.task_assignment.read',
        ],
      },
    };
    const noOverride = await post(
      `/work-orders/${wo}/assignments`,
      { employee_id: other.id, override_reason: 'Short staffed' },
      'sup',
    );
    expect(noOverride.body.code).toBe('NOT_QUALIFIED');
    // Training on a workstation is how people become qualified: not enforced.
    const training = ok(
      await post(`/employees/${other.id}/workstation-assignments`, {
        workstation_id: w.ws,
        assignment_type: 'training',
      }),
      201,
    );
    expect(training.qualification_status).toBe('not_required');
    const forced = ok(
      await post(`/work-orders/${wo}/assignments`, {
        employee_id: other.id,
        assignment_role: 'inspector',
        override_reason: 'Short staffed',
      }),
      201,
    );
    expect(forced.qualification_status).toBe('overridden');
  });
});

describe('shifts, attendance and working time', () => {
  async function dayShift() {
    const shift = ok(
      await post('/shifts', {
        site_id: w.plantA,
        code: 'DAY',
        name: 'Day',
        start_time: '06:00',
        end_time: '14:00',
        breaks: [
          { name: 'Lunch', start_offset_minutes: 240, duration_minutes: 30, is_paid: false },
        ],
      }),
      201,
    );
    ok(
      await post('/shift-instances/generate', {
        site_id: w.plantA,
        from: '2026-12-01',
        to: '2026-12-07',
      }),
    );
    return shift;
  }

  it('rosters, reconciles attendance, calculates and approves working time', async () => {
    const shift = await dayShift();
    expect(shift).toMatchObject({ planned_minutes: 450, crosses_midnight: false });
    const e = await employee();
    ok(
      await post(`/employees/${e.id}/shift-assignments`, {
        site_id: w.plantA,
        shift_id: shift.id,
        effective_from: '2026-12-01',
      }),
      201,
    );
    const overlap = await post(`/employees/${e.id}/shift-assignments`, {
      site_id: w.plantA,
      shift_id: shift.id,
      effective_from: '2026-12-03',
    });
    expect(overlap.body.code).toBe('SHIFT_ASSIGNMENT_CONFLICT');
    const roster = ok(await get(`/roster?site_id=${w.plantA}&from=2026-12-01&to=2026-12-07`));
    expect(roster).toHaveLength(7);
    expect(roster[0]).toMatchObject({
      work_date: '2026-12-01',
      starts_at: '2026-12-01T06:00:00.000Z',
      status: 'scheduled',
    });

    at('2026-12-01T06:12:00Z');
    ok(
      await post('/attendance/events', {
        employee_id: e.id,
        event_type: 'clock_in',
        occurred_at: '2026-12-01T06:12:00Z',
      }),
      201,
    );
    const dup = ok(
      await post('/attendance/events', {
        employee_id: e.id,
        event_type: 'clock_in',
        occurred_at: '2026-12-01T06:12:30Z',
      }),
      201,
    );
    expect(dup.validation_status).toBe('duplicate');
    at('2026-12-01T15:00:00Z');
    ok(
      await post('/attendance/events', {
        employee_id: e.id,
        event_type: 'clock_out',
        occurred_at: '2026-12-01T15:00:00Z',
      }),
      201,
    );

    const records = ok(await get(`/attendance?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`));
    expect(records[0]).toMatchObject({
      status: 'late',
      late_minutes: 12,
      attended_minutes: 528,
      exceptions: ['late_arrival'],
    });
    const hours = ok(await get(`/working-hours?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`));
    expect(hours[0]).toMatchObject({
      worked_minutes: 498,
      regular_minutes: 450,
      overtime_minutes: 48,
      unpaid_break_minutes: 30,
      status: 'open',
    });

    // Day 2: nobody clocks in → absent once the shift is over (maintenance reconciles).
    at('2026-12-02T15:00:00Z');
    const result = await runWorkforceMaintenance(db, clock.now());
    expect(result.failures).toBe(0);
    const absent = ok(
      await get(`/attendance/exceptions?site_id=${w.plantA}&from=2026-12-02&to=2026-12-02`),
    );
    expect(absent[0]).toMatchObject({ status: 'absent', exceptions: ['absent'] });

    // Adjustment: requested by alice, approved by someone else (four eyes).
    const adj = ok(
      await post('/working-hours/adjustments', {
        working_time_record_id: hours[0].id,
        category: 'regular',
        minutes: 15,
        reason: 'Forgot to clock out of break',
      }),
      201,
    );
    expect((await post(`/adjustments/${adj.id}/approve`, {})).body.code).toBe('SELF_APPROVAL');
    GRANTS.sam = {
      sites: {
        [w.plantA]: [
          'workforce.employee.read',
          'workforce.working_time.read',
          'workforce.working_time.approve',
        ],
      },
    };
    ok(await post(`/adjustments/${adj.id}/approve`, {}, 'sam'));
    const after = ok(await get(`/working-hours?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`));
    expect(after[0]).toMatchObject({ adjustment_minutes: 15, total_minutes: 513 });
    const approved = ok(await post(`/working-hours/${after[0].id}/approve`, {}, 'sam'));
    expect(approved.status).toBe('approved');
    const summary = ok(
      await get(
        `/working-hours/summary?site_id=${w.plantA}&from=2026-11-30&to=2026-12-06&group=week`,
      ),
    );
    expect(summary.rows[0]).toMatchObject({
      period_start: '2026-11-30',
      worked_minutes: 498,
      adjustment_minutes: 15,
    });

    // Correction: void the clock-out → record becomes incomplete; approved time stays frozen.
    const events = ok(await get(`/attendance/events?employee_id=${e.id}`));
    const out = events.items.find((x: any) => x.event_type === 'clock_out');
    ok(
      await post('/attendance/corrections', {
        correction_type: 'void_event',
        event_id: out.id,
        reason: 'Badge misuse',
      }),
      201,
    );
    const corrected = ok(await get(`/employees/${e.id}/attendance?from=2026-12-01&to=2026-12-01`));
    expect(corrected[0]).toMatchObject({ status: 'incomplete', is_corrected: true });
  });

  it('blocks assignments during approved leave and rejects overlapping leave', async () => {
    const e = await employee();
    const leave = ok(
      await post(`/employees/${e.id}/availability-periods`, {
        availability_type: 'leave',
        start_at: '2026-12-01T00:00:00Z',
        end_at: '2026-12-03T00:00:00Z',
        approve: true,
      }),
      201,
    );
    expect(leave.approval_status).toBe('approved');
    const overlap = await post(`/employees/${e.id}/availability-periods`, {
      availability_type: 'absence',
      start_at: '2026-12-02T00:00:00Z',
      end_at: '2026-12-04T00:00:00Z',
      approve: true,
    });
    expect(overlap.body.code).toBe('AVAILABILITY_CONFLICT');
    const wo = await workOrder();
    const blocked = await post(`/work-orders/${wo}/assignments`, { employee_id: e.id });
    expect(blocked.body.code).toBe('EMPLOYEE_UNAVAILABLE');
    const board = ok(
      await get(
        `/availability?site_id=${w.plantA}&from=2026-12-01T08:00:00Z&to=2026-12-01T09:00:00Z`,
      ),
    );
    expect(board.find((x: any) => x.employee.id === e.id).status).toBe('on_leave');
  });
});

describe('task assignments and labour time', () => {
  it('starts, pauses, completes, prevents overlaps and closes on work-order completion', async () => {
    const e = await employee();
    const wo1 = await workOrder();
    const wo2 = await workOrder();
    const t1 = ok(await post(`/work-orders/${wo1}/assignments`, { employee_id: e.id }), 201);
    const clash = await post(`/work-orders/${wo2}/assignments`, { employee_id: e.id });
    expect(clash.body.code).toBe('ASSIGNMENT_CONFLICT');
    const t2 = ok(
      await post(`/work-orders/${wo2}/assignments`, {
        employee_id: e.id,
        planned_start_at: '2026-12-01T10:00:00Z',
        planned_end_at: '2026-12-01T12:00:00Z',
      }),
      201,
    );

    at('2026-12-01T06:00:00Z');
    const started = ok(await act(`/task-assignments/${t1.id}/start`, t1.version));
    expect(started.status).toBe('in_progress');
    at('2026-12-01T07:00:00Z');
    // Starting another task pauses the running one: one running log per employee.
    ok(await act(`/task-assignments/${t2.id}/start`, t2.version));
    expect(ok(await get(`/task-assignments/${t1.id}`)).status).toBe('paused');
    at('2026-12-01T07:30:00Z');
    const t2now = ok(await get(`/task-assignments/${t2.id}`));
    ok(await act(`/task-assignments/${t2.id}/complete`, t2now.version));
    const logs = ok(await get(`/task-assignments/${t1.id}/time-logs`));
    expect(logs).toMatchObject([{ minutes: 60 }]);

    // Production completes WO 1: the paused assignment completes, labour time stays.
    at('2026-12-01T09:00:00Z');
    await workOrder('completed', 2, { id: wo1, actual_end_at: '2026-12-01T08:30:00Z' });
    const closed = ok(await get(`/task-assignments/${t1.id}`));
    expect(closed).toMatchObject({ status: 'completed', worked_minutes: 60 });
    const coverage = ok(await get(`/work-orders/${wo1}/workforce`));
    expect(coverage.work_order.status).toBe('completed');
    const outbox = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT type FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
      ),
    );
    expect(outbox.rows.map((r: any) => r.type)).toEqual(
      expect.arrayContaining([
        'mom.workforce.task_assignment.assigned.v1',
        'mom.workforce.task_assignment.completed.v1',
      ]),
    );
  });
});

describe('maintenance task assignments', () => {
  it('checks the machine chain and the work order skills, and publishes maintenance facts', async () => {
    const c = await catalogs();
    const e = await employee();
    ok(
      await post('/requirements', {
        target_type: 'machine_category',
        target_id: w.category,
        requirement_type: 'certification',
        certification_type_id: c.cert.id,
      }),
      201,
    );
    const mwo = uuid7();
    const body = {
      site_id: w.plantA,
      employee_id: e.id,
      task_source: 'maintenance',
      external_reference: mwo,
      machine_id: w.machine,
      required_skills: [{ skill_id: c.skill.id, min_level_rank: 3 }],
      assignment_role: 'technician',
      planned_start_at: '2026-12-01T12:00:00Z',
      planned_end_at: '2026-12-01T14:00:00Z',
    };
    // Neither the certificate (machine → category) nor the skill level of the work order.
    let refused = await post('/task-assignments', body);
    expect(refused.body.code, JSON.stringify(refused.body)).toBe('NOT_QUALIFIED');
    ok(
      await post(`/employees/${e.id}/skill-assessments`, { skill_id: c.skill.id, level_rank: 2 }),
      201,
    );
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-01-10',
      }),
      201,
    );
    ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    // Certified, but level 2 is below the work order's minimum of 3.
    refused = await post('/task-assignments', body);
    expect(refused.body.code).toBe('NOT_QUALIFIED');
    ok(
      await post(`/employees/${e.id}/skill-assessments`, { skill_id: c.skill.id, level_rank: 3 }),
      201,
    );
    const task = ok(await post('/task-assignments', body), 201);
    expect(task).toMatchObject({
      task_source: 'maintenance',
      external_reference: mwo,
      qualification_status: 'qualified',
    });

    at('2026-12-01T12:00:00Z');
    const started = ok(await act(`/task-assignments/${task.id}/start`, task.version));
    at('2026-12-01T13:15:00Z');
    ok(await act(`/task-assignments/${task.id}/complete`, started.version));
    const events = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT type, data FROM platform.outbox_event
            WHERE tenant_id = ${tenant} AND type LIKE 'mom.workforce.task_assignment.%' ORDER BY seq`,
      ),
    );
    const byType = new Map(
      (events.rows as { type: string; data: Record<string, unknown> }[]).map((r) => [
        r.type,
        r.data,
      ]),
    );
    for (const kind of ['assigned', 'started', 'completed']) {
      expect(byType.get(`mom.workforce.task_assignment.${kind}.v1`), kind).toMatchObject({
        task_source: 'maintenance',
        external_reference: mwo,
      });
    }
    expect(byType.get('mom.workforce.task_assignment.assigned.v1')).toMatchObject({
      machine_id: w.machine,
      qualification_status: 'qualified',
    });
    expect(byType.get('mom.workforce.task_assignment.completed.v1')).toMatchObject({
      worked_minutes: 75,
    });
  });
});

describe('planning crew bookings (I §12.2)', () => {
  const T = (h: number) => new Date(Date.UTC(2026, 11, 14, 6) + h * 3600_000).toISOString();
  async function deliver(type: string, scheduleId: string, data: object, time: string) {
    await db.tenantTx(tenant, (tx) =>
      planningScheduleHandler(
        { ...stateEvent(type, tenant, scheduleId, data as Record<string, unknown>), time },
        tx,
      ),
    );
  }
  const published = (
    s: { id: string; number: string; version: number },
    time: string,
    ops: { order: string; orderId?: string; code: string; crew: [string, number, number][] }[],
  ) =>
    deliver(
      PLANNING_EVENTS.SCHEDULE_PUBLISHED,
      s.id,
      {
        schedule_id: s.id,
        schedule_number: s.number,
        version_id: uuid7(),
        version_no: s.version,
        previous_version_id: null,
        revision_id: null,
        site_id: w.plantA,
        plan_id: null,
        operations: ops.map((o, i) => ({
          scheduled_operation_id: uuid7(),
          production_order_id: o.orderId ?? uuid7(),
          order_number: o.order,
          operation_code: o.code,
          sequence: i,
          work_center_id: w.wc,
          resource_type: 'workstation',
          resource_id: w.ws,
          start_at: T(Math.min(...o.crew.map((c) => c[1]))),
          end_at: T(Math.max(...o.crew.map((c) => c[2]))),
          quantity: '10',
          crew: o.crew.map(([employee_id, from, to]) => ({
            employee_id,
            skill_code: 'CNC',
            start_at: T(from),
            end_at: T(to),
          })),
        })),
      },
      time,
    );
  const load = async (id: string, from = T(0), to = T(24)) =>
    EmployeePlanningLoad.parse(
      ok(
        await get(
          `/employees/${id}/planning-load?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        ),
      ),
    );

  it('mirrors the crew, flags clashes and follows versions and release', async () => {
    const ada = await employee();
    const bob = await employee({ first_name: 'Bob' });
    // Somebody of the other plant: the schedule's plant does not know them.
    const carl = await employee({ first_name: 'Carl', primary_site_id: w.plantB });
    ok(
      await post(`/employees/${ada.id}/availability-periods`, {
        availability_type: 'training',
        start_at: T(3),
        end_at: T(5),
        approve: true,
      }),
      201,
    );
    const sameOrder = uuid7();
    const task = ok(
      await post('/task-assignments', {
        site_id: w.plantA,
        employee_id: bob.id,
        task_source: 'other',
        external_reference: 'Kaizen workshop',
        assignment_role: 'other',
        planned_start_at: T(1),
        planned_end_at: T(2),
      }),
      201,
    );
    expect(task.is_exclusive).toBe(true);

    const s1 = { id: uuid7(), number: 'SCH-2026-00021', version: 1 };
    await published(s1, '2026-12-10T10:00:00.000Z', [
      {
        order: 'PO-1',
        code: '10',
        crew: [
          [ada.id, 0, 2],
          [bob.id, 0, 2],
        ],
      },
      {
        order: 'PO-2',
        orderId: sameOrder,
        code: '20',
        crew: [
          [ada.id, 4, 6],
          [carl.id, 4, 6],
        ],
      },
    ]);
    const a = await load(ada.id);
    expect(a).toMatchObject({ booked_minutes: 240, has_clashes: true });
    expect(
      a.bookings.map((b) => [b.order_number, b.skill_code, b.clashes.map((c) => c.label)]),
    ).toEqual([
      ['PO-1', 'CNC', []],
      ['PO-2', 'CNC', ['training']],
    ]);
    expect(a.bookings[1]!.clashes[0]).toMatchObject({
      kind: 'absence',
      start_at: T(3),
      end_at: T(5),
    });
    const b = await load(bob.id);
    expect(b.bookings[0]!.clashes).toEqual([
      { kind: 'task', id: task.id, label: 'other', start_at: T(1), end_at: T(2) },
    ]);
    expect((await load(carl.id)).bookings).toEqual([]);
    // Only the part inside the window counts.
    expect((await load(ada.id, T(1), T(5))).booked_minutes).toBe(120);

    // v2 replaces v1; a late v1 and a release of another schedule change nothing.
    await published({ ...s1, version: 2 }, '2026-12-10T11:00:00.000Z', [
      { order: 'PO-1', code: '10', crew: [[ada.id, 8, 9]] },
    ]);
    await published(s1, '2026-12-10T10:30:00.000Z', [
      { order: 'PO-1', code: '10', crew: [[ada.id, 0, 2]] },
    ]);
    expect((await load(ada.id)).bookings.map((x) => [x.start_at, x.version_no])).toEqual([
      [T(8), 2],
    ]);
    expect((await load(bob.id)).bookings).toEqual([]);

    // An exclusive task over ada's booking takes her away from it: only with a reason.
    const meeting = {
      site_id: w.plantA,
      employee_id: ada.id,
      task_source: 'other',
      external_reference: 'Safety briefing',
      assignment_role: 'other',
      planned_start_at: T(8.5),
      planned_end_at: T(9.5),
    };
    const refused = await post('/task-assignments', meeting);
    expect([refused.status, refused.body.code]).toEqual([409, 'PLANNING_BOOKING_CONFLICT']);
    expect(refused.body.title, JSON.stringify(refused.body)).toMatch(
      /PO-1 · 10 \(SCH-2026-00021\)/,
    );
    expect(refused.body.details).toMatchObject({
      order_number: 'PO-1',
      schedule_number: 'SCH-2026-00021',
    });
    const forced = ok(
      await post('/task-assignments', { ...meeting, override_reason: 'Mandatory briefing' }),
      201,
    );
    expect(forced.override_reason).toBe('Mandatory briefing');
    expect(forced.warnings).toContain('planning_booking');
    // Outside the booking: no reason needed.
    ok(
      await post('/task-assignments', {
        ...meeting,
        planned_start_at: T(12),
        planned_end_at: T(13),
      }),
      201,
    );

    const release = (id: string, number: string) => ({
      schedule_id: id,
      schedule_number: number,
      site_id: w.plantA,
      status: 'archived',
      reason: null,
      published_version_id: null,
    });
    await deliver(
      PLANNING_EVENTS.SCHEDULE_RELEASED,
      s1.id,
      release(s1.id, s1.number),
      '2026-12-10T12:00:00.000Z',
    );
    expect((await load(ada.id)).bookings).toEqual([]);
    // Published after its release: ignored.
    await published({ ...s1, version: 3 }, '2026-12-10T13:00:00.000Z', [
      { order: 'PO-1', code: '10', crew: [[ada.id, 10, 11]] },
    ]);
    expect((await load(ada.id)).bookings).toEqual([]);
    // Unknown employee: 404; reversed window: 422.
    expect((await get(`/employees/${uuid7()}/planning-load`)).status).toBe(404);
    expect(
      (
        await get(
          `/employees/${ada.id}/planning-load?from=${encodeURIComponent(T(2))}&to=${encodeURIComponent(T(1))}`,
        )
      ).status,
    ).toBe(422);
  });
});

/**
 * Browser fixture (apps/web/e2e/fixtures/workforce-world.json), opt-in: run with
 * CAPTURE_BROWSER_FIXTURES=<any file in that folder>. An employee with something in most tabs, and
 * the response of every GET of the employee page (templates in workforce-urls.json).
 */
describe.runIf(Boolean(process.env.CAPTURE_BROWSER_FIXTURES))('employee page world', () => {
  it('captures the employee page world', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dir = path.dirname(process.env.CAPTURE_BROWSER_FIXTURES!);
    const templates: string[] = JSON.parse(
      fs.readFileSync(path.join(dir, 'workforce-urls.json'), 'utf8'),
    );
    const c = await catalogs();
    const e = await employee({ job_title_id: c.jobTitle.id, employee_category_id: c.category.id });
    ok(
      await post(`/employees/${e.id}/skill-assessments`, { skill_id: c.skill.id, level_rank: 3 }),
      201,
    );
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-01-10',
      }),
      201,
    );
    ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    const shift = ok(
      await post('/shifts', {
        site_id: w.plantA,
        code: 'DAY',
        name: 'Day',
        start_time: '06:00',
        end_time: '14:00',
        breaks: [],
      }),
      201,
    );
    ok(
      await post('/shift-instances/generate', {
        site_id: w.plantA,
        from: '2026-12-01',
        to: '2026-12-31',
      }),
    );
    ok(
      await post(`/employees/${e.id}/shift-assignments`, {
        site_id: w.plantA,
        shift_id: shift.id,
        effective_from: '2026-12-01',
      }),
      201,
    );
    ok(
      await post(`/employees/${e.id}/workstation-assignments`, {
        workstation_id: w.ws,
        assignment_type: 'training',
      }),
      201,
    );
    ok(
      await post(`/employees/${e.id}/availability-periods`, {
        availability_type: 'training',
        start_at: '2026-12-14T09:00:00Z',
        end_at: '2026-12-14T11:00:00Z',
        approve: true,
      }),
      201,
    );
    ok(
      await post('/task-assignments', {
        site_id: w.plantA,
        employee_id: e.id,
        task_source: 'other',
        external_reference: 'Toolroom tidy-up',
        assignment_role: 'other',
        planned_start_at: '2026-12-10T06:00:00Z',
        planned_end_at: '2026-12-10T07:00:00Z',
      }),
      201,
    );
    const scheduleId = uuid7();
    const slots: [string, string, string][] = [
      ['PO-1', '2026-12-14T06:00:00Z', '2026-12-14T08:00:00Z'],
      ['PO-2', '2026-12-14T10:00:00Z', '2026-12-14T12:00:00Z'],
    ];
    await db.tenantTx(tenant, (tx) =>
      planningScheduleHandler(
        {
          ...stateEvent(PLANNING_EVENTS.SCHEDULE_PUBLISHED, tenant, scheduleId, {
            schedule_id: scheduleId,
            schedule_number: 'SCH-2026-00001',
            version_id: uuid7(),
            version_no: 1,
            previous_version_id: null,
            revision_id: null,
            site_id: w.plantA,
            plan_id: null,
            operations: slots.map(([order, start, end], i) => ({
              scheduled_operation_id: uuid7(),
              production_order_id: uuid7(),
              order_number: order,
              operation_code: '0010',
              sequence: i,
              work_center_id: w.wc,
              resource_type: 'workstation',
              resource_id: w.ws,
              start_at: start,
              end_at: end,
              quantity: '10',
              crew: [{ employee_id: e.id, skill_code: 'CNC', start_at: start, end_at: end }],
            })),
          }),
          time: '2026-12-08T10:00:00.000Z',
        },
        tx,
      ),
    );
    const ids: Record<string, string> = { employeeId: e.id, siteId: w.plantA };
    const responses: Record<string, { status: number; body: unknown }> = {};
    for (const template of templates) {
      const concrete = template.replace(/\{(\w+)\}/g, (_, k: string) => ids[k] ?? `{${k}}`);
      const res = await get(concrete);
      expect(res.status, `${template}: ${JSON.stringify(res.body)}`).toBe(200);
      responses[template] = { status: res.status, body: res.body };
    }
    fs.writeFileSync(
      path.join(dir, 'workforce-world.json'),
      `${JSON.stringify({ ids, responses }, null, 2)}\n`,
    );
  });
});

describe('concurrent assignment of one operator', () => {
  it('lets exactly one of two simultaneous overlapping assignments through', async () => {
    const e = await employee();
    const orders = await Promise.all(Array.from({ length: 4 }, () => workOrder()));
    // Four overlapping work orders, assigned to the same operator at the same moment.
    const results = await Promise.all(
      orders.map((wo) => post(`/work-orders/${wo}/assignments`, { employee_id: e.id })),
    );
    const created = results.filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.body.code, JSON.stringify(r.body)).toBe('ASSIGNMENT_CONFLICT');
    }
    const tasks = ok(await get(`/employees/${e.id}/task-assignments`));
    expect(tasks.filter((t: { status: string }) => t.status === 'planned')).toHaveLength(1);
  });
});

describe('attendance ingestion', () => {
  it('authenticates API keys, deduplicates, matches identifiers and logs the sync', async () => {
    const e = await employee();
    const integration = ok(
      await post('/attendance/integrations', {
        site_id: w.plantA,
        code: 'zk',
        name: 'Gate clocks',
      }),
      201,
    );
    expect(integration.api_key).toMatch(new RegExp(`^${integration.id}\\.`));
    const leak = await post('/attendance/integrations', {
      site_id: w.plantA,
      code: 'x',
      name: 'x',
      configuration: { password: 'p' },
    });
    expect(leak.body.code).toBe('SECRET_IN_CONFIGURATION');
    ok(
      await post(`/employees/${e.id}/identifiers`, { identifier_type: 'badge', value: 'B-100' }),
      201,
    );

    const ingest = (body: object, key = integration.api_key) =>
      client.post(url('/integrations/attendance'), body, {
        'x-api-key': key,
        'x-organization-id': tenant,
      });
    at('2026-12-01T06:01:00Z');
    const batch = {
      events: [
        {
          external_event_id: 'e-1',
          identifier_type: 'badge',
          identifier_value: 'B-100',
          event_type: 'clock_in',
          occurred_at: '2026-12-01T06:00:00Z',
        },
        {
          external_event_id: 'e-2',
          identifier_type: 'badge',
          identifier_value: 'B-999',
          event_type: 'clock_in',
          occurred_at: '2026-12-01T06:00:00Z',
        },
        {
          external_event_id: 'e-3',
          employee_number: e.employee_number,
          event_type: 'clock_out',
          occurred_at: '2027-01-01T00:00:00Z',
        },
      ],
    };
    const first = ok(await ingest(batch));
    expect(first).toMatchObject({ received: 3, accepted: 1, unmatched: 1, invalid: 1 });
    const replay = ok(await ingest(batch));
    expect(replay).toMatchObject({ accepted: 0, duplicates: 3 });
    expect((await ingest(batch, `${integration.id}.wrong-secret-wrong-secret`)).status).toBe(401);
    expect(
      (
        await client.post(url('/integrations/attendance'), batch, {
          'x-api-key': integration.api_key,
          'x-organization-id': uuid7(),
        })
      ).status,
    ).toBe(401);

    const logs = ok(await get('/attendance/sync-logs'));
    expect(logs).toHaveLength(2);
    const unmatched = ok(await get('/attendance/events?match_status=unmatched'));
    expect(unmatched.items).toHaveLength(1);

    const revoked = ok(
      await act(`/attendance/integrations/${integration.id}/revoke`, integration.version),
    );
    expect(revoked.status).toBe('revoked');
    expect((await ingest(batch)).status).toBe(401);
  });
});

describe('self-service', () => {
  it('shows the linked employee their own work and gates self clock-in by policy', async () => {
    const e = await employee({ user_id: nameUuid('olga') });
    const notMember = await post('/employees', {
      first_name: 'X',
      last_name: 'Y',
      primary_site_id: w.plantA,
      employment_start_date: '2026-01-05',
      user_id: nameUuid('nobody'),
    });
    expect(notMember.body.code).toBe('USER_NOT_MEMBER');
    const opts = { user: 'olga', roles: 'operator' };
    const me = ok(await client.get(url('/me'), auth(tenant, opts)));
    expect(me.employee.id).toBe(e.id);
    expect(me.self_clock_allowed).toBe(false);
    const clockIn = await client.post(
      url('/attendance/clock'),
      { event_type: 'clock_in' },
      cmdHeaders(tenant, {}, opts),
    );
    expect(clockIn.body.code).toBe('SELF_CLOCK_DISABLED');

    ok(
      await post('/working-time-policies', {
        site_id: w.plantA,
        code: 'PA',
        name: 'Plant A',
        self_clock_allowed: true,
      }),
      201,
    );
    ok(
      await client.post(
        url('/attendance/clock'),
        { event_type: 'clock_in' },
        cmdHeaders(tenant, {}, opts),
      ),
      201,
    );
    const peter = await client.post(
      url('/attendance/clock'),
      { event_type: 'clock_in' },
      cmdHeaders(tenant, {}, { user: 'peter', roles: 'operator' }),
    );
    expect(peter.body.code).toBe('SELF_SERVICE_NOT_LINKED');
    const mine = ok(await client.get(url('/me'), auth(tenant, opts)));
    expect(mine.last_event).toMatchObject({ event_type: 'clock_in' });
  });
});

describe('dashboard', () => {
  it('summarizes headcount, availability and certificates', async () => {
    const c = await catalogs();
    const e = await employee({ employee_category_id: c.category.id });
    await employee({ first_name: 'Idle' });
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-01-01',
        expires_on: '2026-12-20',
      }),
      201,
    );
    ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    const d = ok(await get(`/dashboard?site_id=${w.plantA}`));
    expect(d).toMatchObject({
      total_employees: 2,
      active_employees: 2,
      operators: 1,
      expiring_certifications: 1,
      expired_certifications: 0,
    });
    const expiring = ok(await get('/certifications/expiring?within_days=30'));
    expect(expiring.map((x: any) => x.id)).toEqual([cert.id]);
  });
});

describe('idempotency and maintenance', () => {
  it('replays a command with the same Idempotency-Key instead of running it twice', async () => {
    const headers = h({ 'idempotency-key': 'register-ada-once' });
    const body = {
      first_name: 'Ada',
      last_name: 'Lovelace',
      primary_site_id: w.plantA,
      employment_start_date: '2026-01-05',
    };
    const first = await client.post(url('/employees'), body, headers);
    const second = await client.post(url('/employees'), body, headers);
    expect(first.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect(ok(await get('/employees')).items).toHaveLength(1);
  });

  it('publishes certificate expiry once and lapses expired skills', async () => {
    const c = await catalogs();
    const e = await employee();
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-01-01',
        expires_on: '2026-12-15',
      }),
      201,
    );
    ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    ok(
      await post(`/employees/${e.id}/skill-assessments`, {
        skill_id: c.skill.id,
        level_rank: 2,
        valid_until: '2026-12-02',
      }),
      201,
    );

    const first = await runWorkforceMaintenance(db, clock.now());
    expect(first).toMatchObject({
      certificationsExpiring: 1,
      certificationsExpired: 0,
      skillsLapsed: 0,
      failures: 0,
    });
    expect((await runWorkforceMaintenance(db, clock.now())).certificationsExpiring).toBe(0);
    at('2026-12-16T00:00:00Z');
    const later = await runWorkforceMaintenance(db, clock.now());
    expect(later).toMatchObject({ certificationsExpired: 1, skillsLapsed: 1 });
    expect(ok(await get(`/employees/${e.id}/skills`))[0]).toMatchObject({
      status: 'lapsed',
      is_valid: false,
    });
    const types = await db.systemTx((tx) =>
      tx.execute(
        sql`SELECT type FROM platform.outbox_event WHERE tenant_id = ${tenant} ORDER BY seq`,
      ),
    );
    const names = types.rows.map((r: any) => r.type);
    expect(
      names.filter((t: string) => t === 'mom.workforce.employee.certification_expiring.v1'),
    ).toHaveLength(1);
    expect(
      names.filter((t: string) => t === 'mom.workforce.employee.certification_expired.v1'),
    ).toHaveLength(1);
  });

  it('publishes planning profiles only when they change', async () => {
    const c = await catalogs();
    const e = await employee();
    const profiles = async () =>
      (
        await db.systemTx((tx) =>
          tx.execute(
            sql`SELECT data FROM platform.outbox_event WHERE tenant_id = ${tenant}
                AND type = 'mom.workforce.employee.planning_profile.v1' ORDER BY seq`,
          ),
        )
      ).rows.map((r: any) => r.data);
    const first = await runWorkforceMaintenance(db, clock.now());
    expect(first.planningProfiles).toBe(1);
    expect((await runWorkforceMaintenance(db, clock.now())).planningProfiles).toBe(0);
    ok(
      await post(`/employees/${e.id}/skill-assessments`, {
        skill_id: c.skill.id,
        level_rank: 2,
        valid_until: '2027-06-30',
      }),
      201,
    );
    expect((await runWorkforceMaintenance(db, clock.now())).planningProfiles).toBe(1);
    const list = await profiles();
    expect(list).toHaveLength(2);
    expect(list[1]).toMatchObject({ employee_id: e.id, primary_site_id: w.plantA });
    expect(list[1].skills).toEqual([
      expect.objectContaining({ skill_id: c.skill.id, level: 2, valid_until: '2027-06-30' }),
    ]);
  });
});

describe('contract conformance', () => {
  /** The web parses every response with the contract schema: any drift breaks a screen. */
  it('serves every read the web uses in the shape of @mom/contracts', async () => {
    const c = await catalogs();
    const e = await employee({
      user_id: nameUuid('olga'),
      employee_category_id: c.category.id,
      job_title_id: c.jobTitle.id,
      department_id: w.dept,
    });
    ok(await act(`/employees/${e.id}/sites`, e.version, { site_id: w.plantB }));
    ok(
      await client.put(
        url(`/employees/${e.id}/private`),
        { personal_phone: '+94 11 000 0000' },
        ifMatch(0),
      ),
    );
    ok(
      await post(`/employees/${e.id}/identifiers`, { identifier_type: 'badge', value: 'B-1' }),
      201,
    );
    ok(
      await post(`/employees/${e.id}/skill-assessments`, { skill_id: c.skill.id, level_rank: 3 }),
      201,
    );
    const cert = ok(
      await post(`/employees/${e.id}/certifications`, {
        certification_type_id: c.cert.id,
        issued_on: '2026-06-01',
      }),
      201,
    );
    ok(await act(`/certifications/${cert.id}/verify`, cert.version));
    ok(
      await post('/requirements', {
        site_id: w.plantA,
        target_type: 'workstation',
        target_id: w.ws,
        requirement_type: 'skill',
        skill_id: c.skill.id,
        min_level_rank: 2,
      }),
      201,
    );
    ok(
      await post('/working-time-policies', {
        site_id: w.plantA,
        code: 'PA',
        name: 'Plant A',
        self_clock_allowed: true,
      }),
      201,
    );
    const shift = ok(
      await post('/shifts', {
        site_id: w.plantA,
        code: 'DAY',
        name: 'Day',
        start_time: '06:00',
        end_time: '14:00',
      }),
      201,
    );
    ok(
      await post('/shift-patterns', {
        site_id: w.plantA,
        code: 'ROT',
        name: 'Rotation',
        cycle_length_days: 2,
        days: [
          { day_number: 1, shift_id: shift.id },
          { day_number: 2, shift_id: null },
        ],
      }),
      201,
    );
    ok(
      await post('/shift-instances/generate', {
        site_id: w.plantA,
        from: '2026-12-01',
        to: '2026-12-07',
      }),
    );
    ok(
      await post(`/employees/${e.id}/shift-assignments`, {
        site_id: w.plantA,
        shift_id: shift.id,
        effective_from: '2026-12-01',
      }),
      201,
    );
    ok(
      await post(`/employees/${e.id}/workstation-assignments`, {
        workstation_id: w.ws,
        assignment_type: 'default',
      }),
      201,
    );
    const wo = await workOrder();
    const task = ok(await post(`/work-orders/${wo}/assignments`, { employee_id: e.id }), 201);
    at('2026-12-01T06:05:00Z');
    ok(await act(`/task-assignments/${task.id}/start`, task.version));
    ok(
      await post('/attendance/events', {
        employee_id: e.id,
        event_type: 'clock_in',
        occurred_at: '2026-12-01T06:05:00Z',
      }),
      201,
    );
    ok(
      await post('/attendance/devices', {
        site_id: w.plantA,
        device_code: 'GATE-1',
        name: 'Gate',
        device_type: 'rfid_reader',
      }),
      201,
    );
    const integration = ok(
      await post('/attendance/integrations', { site_id: w.plantA, code: 'zk', name: 'Clocks' }),
      201,
    );
    expect(() => AttendanceIntegrationWithKey.parse(integration)).not.toThrow();
    ok(
      await client.post(
        url('/integrations/attendance'),
        {
          events: [
            {
              external_event_id: 'x1',
              identifier_type: 'badge',
              identifier_value: 'NOBODY',
              event_type: 'clock_in',
              occurred_at: '2026-12-01T06:00:00Z',
            },
          ],
        },
        { 'x-api-key': integration.api_key, 'x-organization-id': tenant },
      ),
    );
    ok(
      await post(`/employees/${e.id}/availability-periods`, {
        availability_type: 'leave',
        start_at: '2026-12-10T00:00:00Z',
        end_at: '2026-12-12T00:00:00Z',
      }),
      201,
    );
    at('2026-12-01T15:00:00Z');
    ok(
      await post('/attendance/events', {
        employee_id: e.id,
        event_type: 'clock_out',
        occurred_at: '2026-12-01T14:30:00Z',
      }),
      201,
    );
    const hours = ok(await get(`/working-hours?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`));
    ok(
      await post('/working-hours/adjustments', {
        working_time_record_id: hours[0].id,
        category: 'overtime',
        minutes: 10,
        reason: 'Handover',
      }),
      201,
    );

    const checks: [string, z.ZodType][] = [
      ['/job-titles', page(WorkforceCatalogEntry)],
      ['/proficiency-scales', page(WorkforceCatalogEntry)],
      ['/skills', page(WorkforceCatalogEntry)],
      ['/certification-types', page(WorkforceCatalogEntry)],
      ['/employees?status=onboarding,active,inactive', page(Employee)],
      [`/employees/${e.id}`, Employee],
      [`/employees/${e.id}/private`, EmployeePrivate],
      [`/employees/${e.id}/identifiers`, z.array(EmployeeIdentifier)],
      [`/employees/${e.id}/employment-history`, z.array(EmploymentEvent)],
      [`/employees/${e.id}/history`, z.array(StateTransition)],
      [`/employees/${e.id}/skills`, z.array(EmployeeSkill)],
      [`/employees/${e.id}/skill-assessments`, z.array(SkillAssessment)],
      [`/employees/${e.id}/certifications?include_history=true`, z.array(EmployeeCertification)],
      [`/employees/${e.id}/qualification-status`, EmployeeQualificationStatus],
      ['/skill-matrix', SkillMatrix],
      ['/certifications/expiring?within_days=365', z.array(EmployeeCertification)],
      [`/requirements?site_id=${w.plantA}`, z.array(WorkforceRequirement)],
      [`/shifts?site_id=${w.plantA}`, z.array(Shift)],
      [`/shift-patterns?site_id=${w.plantA}`, z.array(ShiftPattern)],
      [
        `/shift-instances?site_id=${w.plantA}&from=2026-12-01&to=2026-12-07`,
        z.array(ShiftInstance),
      ],
      [`/roster?site_id=${w.plantA}&from=2026-12-01&to=2026-12-07`, z.array(RosterEntry)],
      [`/employees/${e.id}/shift-assignments`, z.array(ShiftAssignment)],
      ['/working-time-policies', z.array(WorkingTimePolicy)],
      [
        `/working-hours?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`,
        z.array(WorkingTimeRecord),
      ],
      [
        `/working-hours/summary?site_id=${w.plantA}&from=2026-11-30&to=2026-12-06&group=week`,
        WorkingTimeSummary,
      ],
      ['/adjustments?status=requested', z.array(WorkingTimeAdjustment)],
      [`/availability?site_id=${w.plantA}`, z.array(EmployeeAvailability)],
      [
        `/availability?site_id=${w.plantA}&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`,
        z.array(EmployeeAvailability),
      ],
      [`/availability-periods?site_id=${w.plantA}`, z.array(WorkforceAvailabilityPeriod)],
      [`/employees/${e.id}/availability-periods`, z.array(WorkforceAvailabilityPeriod)],
      [`/workstations/${w.ws}/employees`, z.array(EmployeeWorkstationAssignment)],
      [`/employees/${e.id}/workstation-assignments`, z.array(EmployeeWorkstationAssignment)],
      [`/work-orders/${wo}/workforce`, WorkOrderWorkforce],
      [`/employees/${e.id}/task-assignments`, z.array(TaskAssignment)],
      [`/task-assignments/${task.id}/time-logs`, z.array(TaskTimeLog)],
      [`/attendance?site_id=${w.plantA}&from=2026-12-01&to=2026-12-01`, z.array(AttendanceRecord)],
      ['/attendance/events?limit=200', page(AttendanceEvent)],
      ['/attendance/devices', z.array(AttendanceDevice)],
      ['/attendance/integrations', z.array(AttendanceIntegration)],
      ['/attendance/sync-logs', z.array(AttendanceSyncLog)],
      [
        `/task-assignments?site_id=${w.plantA}&status=planned,in_progress,paused`,
        page(TaskAssignment),
      ],
      [
        `/employees/${e.id}/availability?from=2026-12-01T00:00:00Z&to=2026-12-15T00:00:00Z`,
        EmployeeAvailabilityTimeline,
      ],
      [`/certifications?site_id=${w.plantA}&include_history=true`, z.array(EmployeeCertification)],
      [`/dashboard?site_id=${w.plantA}`, WorkforceDashboard],
    ];
    const problems: string[] = [];
    for (const [path, schema] of checks) {
      const body = ok(await get(path));
      const parsed = schema.safeParse(body);
      if (!parsed.success)
        problems.push(
          `${path}: ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.')} ${i.message}`)
            .join('; ')}`,
        );
      else if (
        Array.isArray(body)
          ? body.length === 0
          : Array.isArray(body.items) && body.items.length === 0
      )
        problems.push(`${path}: empty (fixture does not exercise it)`);
    }
    const qualified = ok(
      await post('/qualified-employees', {
        site_id: w.plantA,
        target_type: 'workstation',
        target_id: w.ws,
      }),
    );
    if (!QualificationReport.safeParse(qualified).success) problems.push('/qualified-employees');
    const me = ok(await client.get(url('/me'), auth(tenant, { user: 'olga', roles: 'operator' })));
    const mine = MyWork.safeParse(me);
    if (!mine.success)
      problems.push(
        `/me: ${mine.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      );
    expect(problems).toEqual([]);
  });
});

describe('edits used by the web', () => {
  it('changes tasks, leave, requirements, devices, shifts, integrations and the photo reference', async () => {
    const c = await catalogs();
    const e = await employee();
    const wo = await workOrder();
    const task = ok(await post(`/work-orders/${wo}/assignments`, { employee_id: e.id }), 201);
    const moved = ok(
      await client.patch(
        url(`/task-assignments/${task.id}`),
        {
          assignment_role: 'setup_technician',
          responsibility: 'Set up the fixture',
          planned_start_at: '2026-12-01T07:00:00Z',
          planned_end_at: '2026-12-01T09:00:00Z',
        },
        ifMatch(task.version),
      ),
    );
    expect(moved).toMatchObject({
      assignment_role: 'setup_technician',
      planned_start_at: '2026-12-01T07:00:00.000Z',
    });

    const leave = ok(
      await post(`/employees/${e.id}/availability-periods`, {
        availability_type: 'leave',
        start_at: '2026-12-10T00:00:00Z',
        end_at: '2026-12-12T00:00:00Z',
      }),
      201,
    );
    const changed = ok(
      await client.patch(
        url(`/availability-periods/${leave.id}`),
        {
          start_at: '2026-12-11T00:00:00Z',
          end_at: '2026-12-13T00:00:00Z',
          reason: 'Moved',
        },
        ifMatch(leave.version),
      ),
    );
    expect(changed).toMatchObject({ start_at: '2026-12-11T00:00:00.000Z', reason: 'Moved' });

    const req = ok(
      await post('/requirements', {
        site_id: w.plantA,
        target_type: 'workstation',
        target_id: w.ws,
        requirement_type: 'skill',
        skill_id: c.skill.id,
        min_level_rank: 2,
      }),
      201,
    );
    const req2 = ok(
      await client.patch(
        url(`/requirements/${req.id}`),
        { min_level_rank: 3, is_mandatory: false, notes: 'Advisory for now' },
        ifMatch(req.version),
      ),
    );
    expect(req2).toMatchObject({ min_level_rank: 3, is_mandatory: false });

    const device = ok(
      await post('/attendance/devices', {
        site_id: w.plantA,
        device_code: 'G1',
        name: 'Gate',
        device_type: 'rfid_reader',
      }),
      201,
    );
    const device2 = ok(
      await client.patch(
        url(`/attendance/devices/${device.id}`),
        { name: 'North gate', location_description: 'Gate 1' },
        ifMatch(device.version),
      ),
    );
    expect(device2).toMatchObject({ name: 'North gate', location_description: 'Gate 1' });

    const shift = ok(
      await post('/shifts', {
        site_id: w.plantA,
        code: 'N',
        name: 'Night',
        start_time: '22:00',
        end_time: '06:00',
        department_id: w.dept,
      }),
      201,
    );
    expect(shift).toMatchObject({ department_id: w.dept, crosses_midnight: true });
    const shift2 = ok(
      await client.patch(
        url(`/shifts/${shift.id}`),
        { department_id: null },
        ifMatch(shift.version),
      ),
    );
    expect(shift2.department_id).toBeNull();

    const integration = ok(
      await post('/attendance/integrations', {
        site_id: w.plantA,
        code: 'hr',
        name: 'HR',
        configuration: { timezone: 'UTC', field_map: { badge: 'card_no' } },
      }),
      201,
    );
    expect(integration.configuration).toEqual({ timezone: 'UTC', field_map: { badge: 'card_no' } });

    const photo = `document:${uuid7()}`;
    const withPhoto = ok(
      await client.patch(
        url(`/employees/${e.id}`),
        { profile_photo_path: photo },
        ifMatch(e.version),
      ),
    );
    expect(withPhoto.profile_photo_path).toBe(photo);
  });
});
