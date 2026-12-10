/**
 * Machine & Asset Management against a real PostgreSQL (plan §8): registry, lifecycle,
 * locations, assignments, specifications/capabilities/suitability, operational status
 * and utilization, availability, meters, sensors and telemetry ingestion, production
 * integration, maintenance job, plant scope and RLS.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORGANIZATION_EVENTS, PLANNING_EVENTS, PLANNING_TOPICS } from '@mom/contracts';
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
import { createResourcesApp } from '../src/app';
import { runTelemetryMaintenance } from '../src/application/maintenance';
import {
  PLANNING_CONSUMER,
  buildConsumers,
  departmentRefHandler,
  maintenanceActivityHandler,
  productionActivityHandler,
  siteRefHandler,
} from '../src/consumers';
import { RESOURCES_TABLES } from '../src/infrastructure/tables';
import { MIGRATIONS } from '../src/migrations';
import { DATABASE, ROLE_PREFIX, SCHEMAS, SERVICE, resourcesSettings } from '../src/settings';

const URLS = serviceTestDbUrls(DATABASE, ROLE_PREFIX);
let app: ServiceApp;
let db: Database;
let client: HttpClient;
let tenant: string;
let plantA: string;
let plantB: string;
const GRANTS: Record<string, TestGrant> = {};

const H = (extra: Record<string, string> = {}) => cmdHeaders(tenant, extra);
const A = () => auth(tenant);

async function addSite(code: string): Promise<string> {
  const id = uuid7();
  await db.tenantTx(tenant, (tx) =>
    siteRefHandler(
      stateEvent(ORGANIZATION_EVENTS.SITE_STATE, tenant, id, {
        site_id: id,
        code,
        name: code,
        time_zone: 'UTC',
        status: 'active',
      }),
      tx,
    ),
  );
  return id;
}

async function ok(res: { status: number; body: any }, status = 200) {
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

async function category(code = 'CNC') {
  return ok(
    await client.post('/api/v1/machine-categories', { code, name: `${code} machines` }, H()),
    201,
  );
}

async function machine(siteId: string, code: string, extra: Record<string, unknown> = {}) {
  const cat =
    (await client.get('/api/v1/machine-categories', A())).body.items[0] ?? (await category());
  return ok(
    await client.post(
      '/api/v1/machines',
      {
        site_id: siteId,
        machine_code: code,
        name: `Machine ${code}`,
        category_id: cat.id,
        ...extra,
      },
      H(),
    ),
    201,
  );
}

async function activate(m: any) {
  return ok(
    await client.post(`/api/v1/machines/${m.id}/activate`, {}, H({ 'if-match': `"${m.version}"` })),
  );
}

async function setStatus(id: string, body: Record<string, unknown>) {
  return client.post(`/api/v1/machines/${id}/status-transitions`, body, H());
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
  const settings = resourcesSettings({
    databaseUrl: URLS.app,
    databaseSystemUrl: URLS.system,
    databaseOwnerUrl: URLS.owner,
  });
  app = await createResourcesApp(settings, { db, logger: false, auth: testAuth(GRANTS) });
  client = httpClient(app);
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

beforeEach(async () => {
  await truncateAll(URLS.owner, ['platform', ...SCHEMAS]);
  tenant = uuid7();
  plantA = await addSite('PA');
  plantB = await addSite('PB');
  GRANTS.reader_a = {
    sites: {
      [plantA]: [
        'resources.machine.read',
        'resources.asset_location.read',
        'resources.sensor.read',
      ],
    },
  };
  GRANTS.operator_a = {
    sites: { [plantA]: ['resources.machine.read', 'resources.machine.set_status'] },
  };
});

describe('registry and lifecycle', () => {
  it('registers machines with validation, duplicate detection and plant rules', async () => {
    const cat = await category();
    const man = await ok(
      await client.post(
        '/api/v1/machine-manufacturers',
        { code: 'dmg', name: 'DMG Mori', country_code: 'de' },
        H(),
      ),
      201,
    );
    expect(man).toMatchObject({ code: 'DMG', country_code: 'DE', status: 'active' });
    const hall = await ok(
      await client.post(
        '/api/v1/asset-locations',
        { site_id: plantA, code: 'hall-1', name: 'Hall 1', location_type: 'building' },
        H(),
      ),
      201,
    );
    const bay = await ok(
      await client.post(
        '/api/v1/asset-locations',
        { site_id: plantA, parent_location_id: hall.id, code: 'bay-2', name: 'Bay 2' },
        H(),
      ),
      201,
    );

    const m = await machine(plantA, 'cnc-01', {
      manufacturer_id: man.id,
      serial_number: 'SN-1',
      asset_number: 'A-1',
      location_id: bay.id,
      criticality: 'A',
    });
    expect(m).toMatchObject({
      machine_code: 'CNC-01',
      lifecycle_status: 'registered',
      operational_status: 'offline',
      criticality: 'A',
      location_id: bay.id,
    });

    const dupCode = await client.post(
      '/api/v1/machines',
      { site_id: plantA, machine_code: 'CNC-01', name: 'x', category_id: cat.id },
      H(),
    );
    expect([dupCode.status, dupCode.body.code]).toEqual([409, 'CODE_EXISTS']);
    const dupSerial = await client.post(
      '/api/v1/machines',
      {
        site_id: plantA,
        machine_code: 'CNC-02',
        name: 'x',
        category_id: cat.id,
        manufacturer_id: man.id,
        serial_number: 'SN-1',
      },
      H(),
    );
    expect([dupSerial.status, dupSerial.body.code]).toEqual([409, 'SERIAL_EXISTS']);
    const dupAsset = await client.post(
      '/api/v1/machines',
      {
        site_id: plantA,
        machine_code: 'CNC-03',
        name: 'x',
        category_id: cat.id,
        asset_number: 'A-1',
      },
      H(),
    );
    expect([dupAsset.status, dupAsset.body.code]).toEqual([409, 'ASSET_NUMBER_EXISTS']);
    // A plant-B machine cannot sit in a plant-A location.
    const wrong = await client.post(
      '/api/v1/machines',
      { site_id: plantB, machine_code: 'X', name: 'x', category_id: cat.id, location_id: bay.id },
      H(),
    );
    expect(wrong.status).toBe(422);
    expect(wrong.body.violations[0].code).toBe('WRONG_PLANT');

    const detail = await ok(await client.get(`/api/v1/machines/${m.id}`, A()));
    expect(detail.location_path.map((l: any) => l.code)).toEqual(['HALL-1', 'BAY-2']);
    expect(detail.manufacturer_name).toBe('DMG Mori');

    // Location filter includes descendants.
    const inHall = await ok(await client.get(`/api/v1/machines?location_id=${hall.id}`, A()));
    expect(inHall.items.map((i: any) => i.machine_code)).toEqual(['CNC-01']);

    // Locations in use cannot be deactivated; cycles are refused.
    const busy = await client.post(
      `/api/v1/asset-locations/${bay.id}/deactivate`,
      {},
      H({ 'if-match': `"${bay.version}"` }),
    );
    expect(busy.body.code).toBe('LOCATION_IN_USE');
    const cycle = await client.patch(
      `/api/v1/asset-locations/${hall.id}`,
      { parent_location_id: bay.id },
      H({ 'if-match': `"${hall.version}"` }),
    );
    expect(cycle.body.violations?.[0]?.code).toBe('LOCATION_CYCLE');
  });

  it('runs the lifecycle with side effects, history and the state snapshot', async () => {
    const m = await machine(plantA, 'press-1');
    const active = await activate(m);
    expect(active).toMatchObject({ lifecycle_status: 'active', operational_status: 'idle' });
    expect(active.commissioning_date).not.toBeNull();

    const noReason = await client.post(
      `/api/v1/machines/${m.id}/decommission`,
      {},
      H({ 'if-match': `"${active.version}"` }),
    );
    expect(noReason.body.code).toBe('REASON_REQUIRED');
    const dec = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/decommission`,
        { reason: 'Rebuild' },
        H({ 'if-match': `"${active.version}"` }),
      ),
    );
    expect(dec).toMatchObject({
      lifecycle_status: 'temporarily_decommissioned',
      operational_status: 'offline',
    });
    const refused = await setStatus(m.id, { status: 'running' });
    expect(refused.body.code).toBe('MACHINE_NOT_OPERATIONAL');

    const history = await ok(await client.get(`/api/v1/machines/${m.id}/lifecycle-history`, A()));
    expect(history.map((h: any) => h.action)).toEqual(['register', 'activate', 'decommission']);
    const timeline = await ok(await client.get(`/api/v1/machines/${m.id}/history`, A()));
    expect(timeline.items.map((e: any) => e.event_type)).toEqual(
      expect.arrayContaining([
        'machine.registered',
        'machine.activate',
        'machine.decommission',
        'status.changed',
      ]),
    );
    const state = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event WHERE type = 'mom.resources.machine.state.v1' ORDER BY recorded_at DESC, id DESC LIMIT 1`,
    );
    expect(state[0]!.data).toMatchObject({
      machine_code: 'PRESS-1',
      lifecycle_status: 'temporarily_decommissioned',
      workstations: [],
    });
    expect(state[0]!.data.operational_status).toBeUndefined();
  });
});

describe('operational status, utilization and downtime', () => {
  it('records intervals without bumping the version and emits downtime events', async () => {
    const m = await activate(await machine(plantA, 'mill-1'));
    const reason = await ok(
      await client.post('/api/v1/downtime-reasons', { code: 'tool', name: 'Tool breakage' }, H()),
      201,
    );

    const run = await ok(await setStatus(m.id, { status: 'running' }));
    expect(run.outcome).toBe('changed');
    expect(run.machine.version).toBe(m.version); // status is not master data
    expect((await ok(await setStatus(m.id, { status: 'running' }))).outcome).toBe('unchanged');

    const down = await ok(
      await setStatus(m.id, {
        status: 'faulted',
        reason_code_id: reason.id,
        reason: 'Broken drill',
      }),
    );
    expect(down.interval).toMatchObject({
      status: 'faulted',
      reason_name: 'Tool breakage',
      status_class: 'unplanned_stop',
    });
    // Sticky: an automated source cannot leave a manually set fault.
    const ignored = await ok(
      await setStatus(m.id, { status: 'running', source_type: 'integration' }),
    );
    expect(ignored.outcome).toBe('ignored');
    expect((await setStatus(m.id, { status: 'idle' })).body.code).toBe('REASON_REQUIRED');
    await ok(await setStatus(m.id, { status: 'idle', reason: 'Drill replaced' }));

    const types = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT type FROM platform.outbox_event WHERE aggregate_id = $1 ORDER BY recorded_at, id`,
      [m.id],
    );
    const names = types.map((t) => t.type);
    expect(names).toContain('mom.resources.machine.downtime_started.v1');
    expect(names).toContain('mom.resources.machine.downtime_ended.v1');
    expect(names.filter((n) => n === 'mom.resources.machine.status_changed.v1').length).toBe(4);

    // An If-Match taken before the status changes still works.
    const upd = await client.patch(
      `/api/v1/machines/${m.id}`,
      { name: 'Mill 1' },
      H({ 'if-match': `"${m.version}"` }),
    );
    expect(upd.status).toBe(200);

    // Status history, reclassification and the report.
    const hist = await ok(await client.get(`/api/v1/machines/${m.id}/status-history`, A()));
    expect(hist.map((h: any) => h.status)).toEqual([
      'idle',
      'faulted',
      'running',
      'idle',
      'offline',
    ]);
    const faulted = hist[1];
    const open = await client.post(
      `/api/v1/machines/${m.id}/status-history/${hist[0].id}/reclassify`,
      { status: 'setup', reason: 'x' },
      H(),
    );
    expect(open.body.code).toBe('INTERVAL_OPEN');
    const re = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/status-history/${faulted.id}/reclassify`,
        { status: 'under_maintenance', reason: 'It was a planned tool change' },
        H(),
      ),
    );
    expect(re).toMatchObject({ status: 'under_maintenance', original_status: 'faulted' });

    const util = await ok(await client.get(`/api/v1/machines/${m.id}/utilization`, A()));
    expect(util.rows).toHaveLength(1);
    expect(util.oee).toBeNull();
    expect(util.rows[0].machine_count).toBe(1);
    const board = await ok(await client.get('/api/v1/machines/status-board', A()));
    expect(board[0]).toMatchObject({
      machine_code: 'MILL-1',
      operational_status: 'idle',
      status_class: 'idle',
    });
    const dash = await ok(await client.get('/api/v1/machines/dashboard', A()));
    expect(dash).toMatchObject({ total: 1, idle: 1 });
  });

  it('enforces plant scope through HTTP and RLS', async () => {
    const a = await activate(await machine(plantA, 'a-1'));
    const b = await activate(await machine(plantB, 'b-1'));
    const reader = auth(tenant, { user: 'reader_a' });
    const list = await ok(await client.get('/api/v1/machines', reader));
    expect(list.items.map((m: any) => m.machine_code)).toEqual(['A-1']);
    expect((await client.get(`/api/v1/machines/${b.id}`, reader)).status).toBe(404);
    const op = () => cmdHeaders(tenant, {}, { user: 'operator_a' });
    expect(
      (
        await client.post(
          `/api/v1/machines/${a.id}/status-transitions`,
          { status: 'running' },
          op(),
        )
      ).status,
    ).toBe(200);
    const foreign = await client.post(
      `/api/v1/machines/${b.id}/status-transitions`,
      { status: 'running' },
      op(),
    );
    expect(foreign.status, JSON.stringify(foreign.body)).toBe(404);
    expect(
      (
        await client.post(
          `/api/v1/machines/${a.id}/decommission`,
          { reason: 'x' },
          cmdHeaders(tenant, { 'if-match': `"${a.version}"` }, { user: 'operator_a' }),
        )
      ).status,
    ).toBe(403);
    // Another organization sees nothing.
    const stranger = await client.get('/api/v1/machines', auth(uuid7()));
    expect(stranger.body.items).toEqual([]);
  });
});

describe('assignments, specifications, capabilities and suitability', () => {
  it('assigns workstations, revises specs and finds suitable machines', async () => {
    const m = await activate(await machine(plantA, 'laser-1'));
    const m2 = await activate(await machine(plantA, 'laser-2'));
    const wc = await ok(
      await client.post(
        '/api/v1/work-centers',
        { site_id: plantA, code: 'cut', name: 'Cutting' },
        H(),
      ),
      201,
    );
    const ws = await ok(
      await client.post(
        '/api/v1/workstations',
        { site_id: plantA, work_center_id: wc.id, code: 'cut-1', name: 'Cut 1' },
        H(),
      ),
      201,
    );
    await ok(
      await client.post(
        `/api/v1/machines/${m.id}/workstation-assignments`,
        { workstation_id: ws.id },
        H(),
      ),
      201,
    );
    const clash = await client.post(
      `/api/v1/machines/${m2.id}/workstation-assignments`,
      { workstation_id: ws.id },
      H(),
    );
    expect(clash.body.code).toBe('PRIMARY_EXISTS');
    await ok(
      await client.post(
        `/api/v1/machines/${m2.id}/workstation-assignments`,
        { workstation_id: ws.id, assignment_type: 'alternative' },
        H(),
      ),
      201,
    );
    const onWs = await ok(await client.get(`/api/v1/workstations/${ws.id}/machines`, A()));
    expect(onWs.map((a: any) => a.machine_code).sort()).toEqual(['LASER-1', 'LASER-2']);

    const spec = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/specifications`,
        { code: 'power', name: 'Laser power', value_kind: 'numeric', numeric_value: 6, unit: 'kW' },
        H(),
      ),
      201,
    );
    const bad = await client.post(
      `/api/v1/machines/${m.id}/specifications`,
      { code: 'bed', name: 'Bed', value_kind: 'numeric' },
      H(),
    );
    expect(bad.body.code).toBe('SPEC_VALUE_INVALID');
    const rev = await ok(
      await client.patch(
        `/api/v1/machines/${m.id}/specifications/${spec.id}`,
        { numeric_value: '8', change_reason: 'Resonator upgrade' },
        H(),
      ),
    );
    expect(rev).toMatchObject({ numeric_value: '8', supersedes_id: spec.id });
    const all = await ok(
      await client.get(`/api/v1/machines/${m.id}/specifications?history=true`, A()),
    );
    expect(all.map((s: any) => s.numeric_value)).toEqual(['8', '6']);

    const cap = await ok(
      await client.post(
        '/api/v1/capability-definitions',
        { code: 'laser_cut', name: 'Laser cutting' },
        H(),
      ),
      201,
    );
    await ok(
      await client.post(
        `/api/v1/machines/${m.id}/capabilities`,
        {
          capability_definition_id: cap.id,
          limits: [
            {
              parameter_code: 'thickness',
              limit_kind: 'range',
              minimum_value: 0.5,
              maximum_value: 20,
              unit: 'mm',
            },
            {
              parameter_code: 'material',
              limit_kind: 'set',
              allowed_values: ['steel', 'aluminium'],
            },
          ],
        },
        H(),
      ),
      201,
    );
    await ok(
      await client.post(
        `/api/v1/machines/${m2.id}/capabilities`,
        {
          capability_definition_id: cap.id,
          limits: [
            { parameter_code: 'thickness', limit_kind: 'range', maximum_value: 6, unit: 'mm' },
          ],
        },
        H(),
      ),
      201,
    );
    const dupCap = await client.post(
      `/api/v1/machines/${m.id}/capabilities`,
      { capability_definition_id: cap.id },
      H(),
    );
    expect(dupCap.body.code).toBe('CAPABILITY_EXISTS');

    const found = await ok(
      await client.post(
        '/api/v1/machines/suitability',
        {
          site_id: plantA,
          requirements: [
            {
              capability_code: 'LASER_CUT',
              parameters: [
                { code: 'thickness', value: 12, unit: 'mm' },
                { code: 'material', values: ['steel'] },
              ],
            },
          ],
          only_suitable: false,
        },
        A(),
      ),
    );
    expect(found.map((r: any) => [r.machine_code, r.suitable])).toEqual([
      ['LASER-1', true],
      ['LASER-2', false],
    ]);
    expect(found[0].workstation_ids).toEqual([ws.id]);
  });
});

describe('availability and meters', () => {
  it('blocks overlapping reservations and computes free windows', async () => {
    const m = await activate(await machine(plantA, 'robot-1'));
    const start = new Date(Date.now() + 3600_000);
    const at = (h: number) => new Date(start.getTime() + h * 3600_000).toISOString();
    await ok(
      await client.post(
        `/api/v1/machines/${m.id}/availability-periods`,
        {
          availability_type: 'reserved',
          start_at: at(0),
          end_at: at(2),
          source_type: 'planning',
          source_reference: 'PO-1',
        },
        H(),
      ),
      201,
    );
    const overlap = await client.post(
      `/api/v1/machines/${m.id}/availability-periods`,
      { availability_type: 'planned_maintenance', start_at: at(1), end_at: at(3) },
      H(),
    );
    expect(overlap.body.code).toBe('AVAILABILITY_CONFLICT');
    // Restricted periods may overlap.
    await ok(
      await client.post(
        `/api/v1/machines/${m.id}/availability-periods`,
        { availability_type: 'restricted', start_at: at(1), end_at: at(3), reason: 'Half speed' },
        H(),
      ),
      201,
    );
    const avail = await ok(
      await client.get(`/api/v1/machines/${m.id}/availability?from=${at(-1)}&to=${at(4)}`, A()),
    );
    expect(avail.available_now).toBe(true);
    expect(avail.free_windows).toEqual([
      { start_at: at(-1), end_at: at(0) },
      { start_at: at(2), end_at: at(4) },
    ]);
    expect(avail.available_seconds).toBe(3 * 3600);
    // Retire is refused while future reservations exist.
    const retire = await client.post(
      `/api/v1/machines/${m.id}/retire`,
      { reason: 'Old' },
      H({ 'if-match': `"${m.version}"` }),
    );
    expect(retire.body.code).toBe('MACHINE_HAS_RESERVATIONS');
  });

  it('records, rejects, resets and corrects meter readings', async () => {
    const m = await activate(await machine(plantA, 'comp-1'));
    const meter = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/meters`,
        {
          code: 'cycles',
          name: 'Cycles',
          meter_type: 'operating_cycles',
          unit: 'count',
          initial_value: 1000,
        },
        H(),
      ),
      201,
    );
    expect(meter.current_value).toBe('1000');
    const ts = (s: number) => new Date(Date.now() + s * 1000).toISOString();
    const r1 = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/meter-readings`,
        { meter_id: meter.id, value: 1500, recorded_at: ts(10) },
        H(),
      ),
      201,
    );
    expect(r1).toMatchObject({ delta: '500', lifetime_value: '1500' });
    const dec = await client.post(
      `/api/v1/machines/${m.id}/meter-readings`,
      { meter_id: meter.id, value: 1400, recorded_at: ts(20) },
      H(),
    );
    expect(dec.body.code).toBe('METER_DECREASED');
    const fix = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/meter-readings`,
        { meter_id: meter.id, value: 1450, reading_type: 'correction', reason: 'Typo' },
        H(),
      ),
      201,
    );
    expect(fix).toMatchObject({ value: '1450', corrects_reading_id: r1.id, delta: '450' });
    const reset = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/meter-readings`,
        {
          meter_id: meter.id,
          value: 0,
          reading_type: 'reset',
          reason: 'Counter replaced',
          recorded_at: ts(30),
        },
        H(),
      ),
      201,
    );
    expect(reset.lifetime_value).toBe('1450');
    const after = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/meter-readings`,
        { meter_id: meter.id, value: 10, recorded_at: ts(40) },
        H(),
      ),
      201,
    );
    expect(after.lifetime_value).toBe('1460');
    const readings = await ok(await client.get(`/api/v1/machines/${m.id}/meter-readings`, A()));
    expect(readings.find((r: any) => r.id === r1.id).corrected_by_reading_id).toBe(fix.id);
    const hours = await ok(await client.get(`/api/v1/machines/${m.id}/operating-hours`, A()));
    expect(hours.meters[0].current_lifetime_value).toBe('1460');
  });
});

describe('sensors and telemetry', () => {
  async function setup() {
    const m = await activate(await machine(plantA, 'spindle-1', { status_mode: 'automatic' }));
    const integ = await ok(
      await client.post(
        '/api/v1/sensor-integrations',
        { site_id: plantA, code: 'edge-1', name: 'Edge gateway' },
        H(),
      ),
      201,
    );
    expect(integ.api_key).toMatch(new RegExp(`^${integ.id}\\.`));
    const temp = await ok(
      await client.post(
        '/api/v1/sensors',
        {
          site_id: plantA,
          sensor_code: 'temp-1',
          name: 'Spindle temperature',
          measurement_type: 'temperature',
          machine_id: m.id,
          integration_id: integ.id,
          external_id: 'plc/spindle/temp',
        },
        H(),
      ),
      201,
    );
    const state = await ok(
      await client.post(
        '/api/v1/sensors',
        {
          site_id: plantA,
          sensor_code: 'run-1',
          name: 'Run signal',
          measurement_type: 'running_state',
          machine_id: m.id,
          integration_id: integ.id,
        },
        H(),
      ),
      201,
    );
    await ok(
      await client.post(
        `/api/v1/sensors/${temp.id}/thresholds`,
        { threshold_type: 'max', severity: 'critical', value: 80 },
        H(),
      ),
      201,
    );
    return { m, integ, temp, state };
  }
  const post = (key: string, body: unknown) =>
    client.post('/api/v1/integrations/telemetry', body, {
      'x-api-key': key,
      'x-organization-id': tenant,
    });

  it('ingests batches idempotently, converts units, opens violations and drives status', async () => {
    const { m, integ, temp } = await setup();
    const t0 = Date.now() - 60_000;
    const at = (s: number) => new Date(t0 + s * 1000).toISOString();
    const bad = await post(`${integ.id}.wrongsecretwrongsecret`, { readings: [] });
    expect(bad.status).toBe(401);

    const res = await ok(
      await post(integ.api_key, {
        readings: [
          { sensor: 'plc/spindle/temp', recorded_at: at(0), value: 70 },
          { sensor: 'TEMP-1', recorded_at: at(10), value: 185, unit: 'F' }, // 85 °C
          { sensor: 'temp-1', recorded_at: at(10), value: 1 }, // duplicate key
          { sensor: 'run-1', recorded_at: new Date().toISOString(), value: 'RUNNING' }, // after activation
          { sensor: 'temp-1', recorded_at: at(20), value: 'hot' }, // wrong kind
          { sensor: 'nope', recorded_at: at(20), value: 1 },
          { sensor: 'temp-1', recorded_at: new Date(t0 - 8 * 86_400_000).toISOString(), value: 1 },
          { sensor: 'temp-1', recorded_at: at(30), value: 50, unit: 'psi' },
          { bogus: true },
        ],
      }),
    );
    expect(res.accepted).toBe(3);
    expect(res.duplicates).toBe(1);
    expect(res.rejected.map((r: any) => r.code)).toEqual([
      'VALIDATION_FAILED',
      'VALUE_KIND_MISMATCH',
      'SENSOR_NOT_FOUND',
      'TIMESTAMP_OUT_OF_RANGE',
      'UNIT_INVALID',
    ]);

    const again = await ok(
      await post(integ.api_key, {
        readings: [{ sensor: 'temp-1', recorded_at: at(0), value: 70 }],
      }),
    );
    expect(again).toMatchObject({ accepted: 0, duplicates: 1 });

    const sensor = await ok(await client.get(`/api/v1/sensors/${temp.id}`, A()));
    expect(sensor).toMatchObject({
      connectivity: 'online',
      last_numeric_value: '85',
      is_stale: false,
    });
    const tele = await ok(await client.get(`/api/v1/machines/${m.id}/telemetry`, A()));
    expect(tele.open_violations).toHaveLength(1);
    expect(tele.open_violations[0]).toMatchObject({
      severity: 'critical',
      peak_value: '85',
      sensor_code: 'TEMP-1',
    });

    // The running-state signal moved the automatic machine to running.
    const status = await ok(await client.get(`/api/v1/machines/${m.id}/status`, A()));
    expect(status.interval).toMatchObject({ status: 'running', source_type: 'sensor' });

    // Clearing the violation.
    await ok(
      await post(integ.api_key, {
        readings: [{ sensor: 'temp-1', recorded_at: at(40), value: 60 }],
      }),
    );
    const cleared = await ok(
      await client.get(`/api/v1/sensors/${temp.id}/threshold-violations`, A()),
    );
    expect(cleared[0].ended_at).not.toBeNull();
    const readings = await ok(
      await client.get(`/api/v1/sensors/${temp.id}/readings?resolution=raw`, A()),
    );
    expect(readings.readings.map((r: any) => r.numeric_value)).toEqual(['70', '85', '60']);
    const events = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT type FROM platform.outbox_event WHERE type LIKE 'mom.resources.sensor.%'`,
    );
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        'mom.resources.sensor.threshold_exceeded.v1',
        'mom.resources.sensor.threshold_cleared.v1',
      ]),
    );

    // Revoked keys stop working; retire refuses installed sensors.
    await ok(
      await client.post(
        `/api/v1/sensor-integrations/${integ.id}/revoke`,
        { reason: 'Gateway replaced' },
        H(),
      ),
    );
    expect(
      (
        await post(integ.api_key, {
          readings: [{ sensor: 'temp-1', recorded_at: at(50), value: 1 }],
        })
      ).status,
    ).toBe(401);
    const cur = await ok(await client.get(`/api/v1/machines/${m.id}`, A()));
    const retire = await client.post(
      `/api/v1/machines/${m.id}/retire`,
      { reason: 'x' },
      H({ 'if-match': `"${cur.version}"` }),
    );
    expect(retire.body.code).toBe('MACHINE_HAS_SENSORS');
  });

  it('marks silent sensors stale, sets automatic machines unknown and rolls up hours', async () => {
    const { m, integ, state } = await setup();
    const old = new Date(Date.now() - 3 * 3600_000).toISOString();
    await ok(
      await post(integ.api_key, {
        readings: [
          { sensor: 'temp-1', recorded_at: old, value: 40 },
          { sensor: 'run-1', recorded_at: old, value: 'idle' },
        ],
      }),
    );
    // Pretend nothing was heard for an hour.
    await ownerQuery(
      URLS.owner,
      `UPDATE resources.sensor SET last_seen_at = now() - interval '1 hour' WHERE tenant_id = $1`,
      [tenant],
    );
    const result = await runTelemetryMaintenance(db, new Date());
    expect(result.sensorsMarkedStale).toBe(2);
    expect(result.machinesUnknown).toBe(1);
    expect(result.bucketsUpserted).toBeGreaterThanOrEqual(1);
    const s = await ok(await client.get(`/api/v1/sensors/${state.id}`, A()));
    expect(s).toMatchObject({ connectivity: 'stale', is_stale: true });
    const status = await ok(await client.get(`/api/v1/machines/${m.id}/status`, A()));
    expect(status.interval).toMatchObject({ status: 'unknown', source_type: 'system' });
    const hourly = await ok(
      await client.get(
        `/api/v1/sensors/${(await client.get('/api/v1/sensors?q=temp', A())).body.items[0].id}/readings?resolution=hour&from=${new Date(Date.now() - 6 * 3600_000).toISOString()}`,
        A(),
      ),
    );
    expect(hourly.buckets[0]).toMatchObject({ reading_count: 1, avg_value: '40' });
    // Idempotent: a second pass changes nothing.
    expect((await runTelemetryMaintenance(db, new Date())).sensorsMarkedStale).toBe(0);
  });
});

describe('integration with production and organization', () => {
  it('follows work orders on the timeline and in production mode', async () => {
    const m = await activate(await machine(plantA, 'lathe-1', { status_mode: 'production' }));
    const wc = await ok(
      await client.post(
        '/api/v1/work-centers',
        { site_id: plantA, code: 'turn', name: 'Turning' },
        H(),
      ),
      201,
    );
    const ws = await ok(
      await client.post(
        '/api/v1/workstations',
        { site_id: plantA, work_center_id: wc.id, code: 'turn-1', name: 'Turn 1' },
        H(),
      ),
      201,
    );
    await ok(
      await client.post(
        `/api/v1/machines/${m.id}/workstation-assignments`,
        { workstation_id: ws.id },
        H(),
      ),
      201,
    );
    const handler = productionActivityHandler(db);
    const woId = uuid7();
    const event = (name: string, from: string, to: string) => ({
      ...stateEvent(`mom.production.work_order.${name}.v1`, tenant, woId, {
        work_order_id: woId,
        work_order_number: 'WO-7',
        workstation_id: ws.id,
        from,
        to,
      }),
    });
    await db.tenantTx(tenant, (tx) => handler(event('started', 'ready', 'in_progress'), tx));
    let status = await ok(await client.get(`/api/v1/machines/${m.id}/status`, A()));
    expect(status.interval).toMatchObject({
      status: 'running',
      source_type: 'production',
      source_reference: 'work_order:WO-7',
    });
    await new Promise((r) => setTimeout(r, 5));
    await db.tenantTx(tenant, (tx) =>
      handler(event('paused', 'in_progress', 'partially_completed'), tx),
    );
    status = await ok(await client.get(`/api/v1/machines/${m.id}/status`, A()));
    expect(status.interval.status).toBe('waiting_for_production');
    const timeline = await ok(
      await client.get(`/api/v1/machines/${m.id}/history?category=production`, A()),
    );
    expect(timeline.items.map((e: any) => e.event_type)).toEqual([
      'production.work_order_paused',
      'production.work_order_started',
    ]);

    // Department projection feeds machine assignment.
    const dep = uuid7();
    await db.tenantTx(tenant, (tx) =>
      departmentRefHandler(
        stateEvent('mom.organization.department.state.v1', tenant, dep, {
          department_id: dep,
          code: 'MAINT',
          name: 'Maintenance',
          site_id: plantA,
          parent_id: null,
          status: 'active',
        }),
        tx,
      ),
    );
    const cur = await ok(await client.get(`/api/v1/machines/${m.id}`, A()));
    const upd = await ok(
      await client.patch(
        `/api/v1/machines/${m.id}`,
        { department_id: dep },
        H({ 'if-match': `"${cur.version}"` }),
      ),
    );
    expect(upd.department_id).toBe(dep);
  });

  it('follows maintenance downtime: faulted, under maintenance, then idle', async () => {
    const m = await activate(await machine(plantA, 'press-9'));
    const handler = maintenanceActivityHandler(db);
    const dt = uuid7();
    const bd = uuid7();
    const downtime = (name: string, phase: string | null, open = false) =>
      stateEvent(`mom.maintenance.downtime.${name}.v1`, tenant, dt, {
        downtime_event_id: dt,
        downtime_number: 'DT-000001',
        site_id: plantA,
        machine_id: m.id,
        is_planned: false,
        event_category: 'breakdown',
        phase,
        breakdown_id: bd,
        work_order_id: null,
        at: new Date().toISOString(),
        started_at: new Date().toISOString(),
        ended_at: name === 'ended' ? new Date().toISOString() : null,
        duration_minutes: name === 'ended' ? 42 : null,
        reason: 'Main drive vibration',
        machine_has_open_downtime: open,
      });
    const status = async () =>
      (await ok(await client.get(`/api/v1/machines/${m.id}/status`, A()))).interval;
    const tick = () => new Promise((r) => setTimeout(r, 5));

    await db.tenantTx(tenant, (tx) => handler(downtime('started', 'waiting_technician'), tx));
    expect(await status()).toMatchObject({
      status: 'faulted',
      source_type: 'maintenance',
      source_reference: 'downtime:DT-000001',
    });
    await tick();
    await db.tenantTx(tenant, (tx) => handler(downtime('phase_changed', 'inspection_testing'), tx));
    expect((await status()).status).toBe('under_maintenance');
    await tick();
    await db.tenantTx(tenant, (tx) => handler(downtime('ended', null), tx));
    expect((await status()).status).toBe('idle');

    // A milestone of an unknown machine is ignored; known ones go on the timeline.
    await db.tenantTx(tenant, (tx) =>
      handler(
        stateEvent('mom.maintenance.breakdown.reported.v1', tenant, bd, {
          site_id: plantA,
          machine_id: m.id,
          number: 'BD-000001',
          title: 'Main drive vibration',
          summary: 'Breakdown BD-000001 reported: Main drive vibration',
          status: 'reported',
        }),
        tx,
      ),
    );
    await db.tenantTx(tenant, (tx) =>
      handler(
        stateEvent('mom.maintenance.breakdown.reported.v1', tenant, uuid7(), {
          site_id: plantA,
          machine_id: uuid7(),
          number: 'BD-000002',
          title: 'Elsewhere',
          summary: 'Elsewhere',
          status: 'reported',
        }),
        tx,
      ),
    );
    const timeline = await ok(
      await client.get(`/api/v1/machines/${m.id}/history?category=maintenance`, A()),
    );
    expect(timeline.items.map((e: any) => e.event_type)).toEqual(
      expect.arrayContaining([
        'maintenance.downtime_started',
        'maintenance.downtime_ended',
        'maintenance.breakdown_reported',
      ]),
    );
  });

  it('records external history events and keeps the schema in sync', async () => {
    const m = await machine(plantA, 'oven-1');
    const ev = await ok(
      await client.post(
        `/api/v1/machines/${m.id}/events`,
        {
          event_type: 'maintenance.work_order_completed',
          summary: 'Replaced heating element',
          details: { mwo: 'MWO-12' },
          source_type: 'maintenance',
          source_reference: 'MWO-12',
        },
        H(),
      ),
      201,
    );
    expect(ev).toMatchObject({
      event_type: 'maintenance.work_order_completed',
      source_type: 'maintenance',
    });
    const bad = await client.post(
      `/api/v1/machines/${m.id}/events`,
      { event_type: 'hack.anything', summary: 'x' },
      H(),
    );
    expect(bad.status).toBe(422);
    expect(await verifySchema(URLS.owner, RESOURCES_TABLES)).toEqual([]);
  });
});

describe('planning reservations on the machine calendar (I §12.2)', () => {
  let offset = 0;
  const T = (h: number) => new Date(Date.UTC(2026, 11, 14, 6) + h * 3600_000).toISOString();

  async function deliver(type: string, scheduleId: string, data: object, time: string) {
    const consumer = buildConsumers(db, {
      dlqPublisher: { publish: async () => {} },
      maxAttempts: 1,
      log: { warn() {}, error() {}, info() {} },
    }).find((c) => c.name === PLANNING_CONSUMER)!;
    offset += 1;
    return consumer.handle({
      topic: PLANNING_TOPICS.SCHEDULE_EVENTS,
      key: scheduleId,
      value: JSON.stringify({
        ...stateEvent(type, tenant, scheduleId, data as Record<string, unknown>),
        time,
      }),
      headers: [],
      partition: 0,
      offset: String(offset),
    });
  }

  const published = (
    schedule: { id: string; number: string; version: number },
    time: string,
    ops: {
      machine: string;
      order: string;
      code: string;
      from: number;
      to: number;
      type?: string;
    }[],
  ) =>
    deliver(
      PLANNING_EVENTS.SCHEDULE_PUBLISHED,
      schedule.id,
      {
        schedule_id: schedule.id,
        schedule_number: schedule.number,
        version_id: uuid7(),
        version_no: schedule.version,
        previous_version_id: null,
        revision_id: null,
        site_id: plantA,
        plan_id: null,
        operations: ops.map((o, i) => ({
          scheduled_operation_id: uuid7(),
          production_order_id: uuid7(),
          order_number: o.order,
          operation_code: o.code,
          sequence: i,
          work_center_id: null,
          resource_type: o.type ?? 'machine',
          resource_id: o.machine,
          start_at: T(o.from),
          end_at: T(o.to),
          quantity: '10',
        })),
      },
      time,
    );

  const periods = (machineId: string) =>
    ownerQuery<{
      start_at: Date;
      end_at: Date;
      status: string;
      reason: string;
      source_reference: string;
    }>(
      URLS.owner,
      `SELECT start_at, end_at, status, reason, source_reference FROM resources.machine_availability_period
        WHERE machine_id = $1 AND source_type = 'planning' ORDER BY status, start_at`,
      [machineId],
    );
  const active = async (machineId: string) =>
    (await periods(machineId))
      .filter((p) => p.status === 'active')
      .map((p) => [p.start_at.toISOString(), p.end_at.toISOString()]);

  it('mirrors published versions, merges parallel slots, keeps clear of blocked time and releases', async () => {
    const m1 = await activate(await machine(plantA, 'cnc-1'));
    const m2 = await activate(await machine(plantA, 'cnc-2'));
    // Planned maintenance already blocks cnc-2 from +3 h to +4 h.
    await ok(
      await client.post(
        `/api/v1/machines/${m2.id}/availability-periods`,
        { availability_type: 'planned_maintenance', start_at: T(3), end_at: T(4) },
        H(),
      ),
      201,
    );
    const s1 = { id: uuid7(), number: 'SCH-2026-00001', version: 1 };
    expect(
      await published(s1, '2026-12-10T10:00:00.000Z', [
        // Two parallel slots on cnc-1 overlap: one period.
        { machine: m1.id, order: 'PO-1', code: '10', from: 0, to: 2 },
        { machine: m1.id, order: 'PO-2', code: '10', from: 1, to: 3 },
        // Adjacent: a period of its own.
        { machine: m1.id, order: 'PO-1', code: '20', from: 3, to: 4 },
        // Across the maintenance window on cnc-2: split around it.
        { machine: m2.id, order: 'PO-3', code: '10', from: 2, to: 5 },
        // Not a machine known here: skipped.
        { machine: uuid7(), order: 'PO-4', code: '10', from: 0, to: 1 },
      ]),
    ).toBe('processed');
    expect(await active(m1.id)).toEqual([
      [T(0), T(3)],
      [T(3), T(4)],
    ]);
    expect((await periods(m1.id))[0]).toMatchObject({
      reason: 'Planning SCH-2026-00001 v1: PO-1 · 10, PO-2 · 10',
      source_reference: s1.id,
    });
    expect(await active(m2.id)).toEqual([
      [T(2), T(3)],
      [T(4), T(5)],
    ]);
    const clash = await ownerQuery<{ summary: string; details: any }>(
      URLS.owner,
      `SELECT summary, details FROM resources.machine_event WHERE machine_id = $1
        AND event_type = 'availability.planning_reserved'`,
      [m2.id],
    );
    expect(clash[0]!.summary).toMatch(/1 operation\(s\) overlap time already blocked/);
    expect(clash[0]!.details.overlapping_operations).toEqual(['PO-3 · 10']);
    // The machine calendar shows the bookings: no free time while cnc-1 is reserved.
    const avail = await ok(
      await client.get(`/api/v1/machines/${m1.id}/availability?from=${T(0)}&to=${T(5)}`, A()),
    );
    expect(avail.free_windows).toEqual([{ start_at: T(4), end_at: T(5) }]);
    const events = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT type FROM platform.outbox_event WHERE tenant_id = $1 AND type = 'mom.resources.machine.availability_changed.v1'
        AND data->>'source_type' = 'planning'`,
      [tenant],
    );
    expect(events).toHaveLength(4);

    // v2 replaces v1; a late v1 and a redelivery change nothing.
    await published({ ...s1, version: 2 }, '2026-12-10T11:00:00.000Z', [
      { machine: m1.id, order: 'PO-1', code: '10', from: 6, to: 7 },
    ]);
    await published(s1, '2026-12-10T10:30:00.000Z', [
      { machine: m1.id, order: 'PO-1', code: '10', from: 0, to: 2 },
    ]);
    expect(await active(m1.id)).toEqual([[T(6), T(7)]]);
    expect(await active(m2.id)).toEqual([]);
    const cancelled = (await periods(m1.id)).filter((p) => p.status === 'cancelled');
    expect(cancelled).toHaveLength(2);

    // Released: everything goes; a publication after the release is ignored.
    const release = {
      schedule_id: s1.id,
      schedule_number: s1.number,
      site_id: plantA,
      status: 'archived',
      reason: null,
      published_version_id: null,
    };
    expect(
      await deliver(PLANNING_EVENTS.SCHEDULE_RELEASED, s1.id, release, '2026-12-10T12:00:00.000Z'),
    ).toBe('processed');
    expect(await active(m1.id)).toEqual([]);
    await published({ ...s1, version: 3 }, '2026-12-10T13:00:00.000Z', [
      { machine: m1.id, order: 'PO-1', code: '10', from: 8, to: 9 },
    ]);
    expect(await active(m1.id)).toEqual([]);
  });
  it('keeps workstation bookings with their load against the capacity units', async () => {
    const wc = await ok(
      await client.post(
        '/api/v1/work-centers',
        { site_id: plantA, code: 'asm', name: 'Assembly' },
        H(),
      ),
      201,
    );
    const ws = await ok(
      await client.post(
        '/api/v1/workstations',
        {
          site_id: plantA,
          work_center_id: wc.id,
          code: 'asm-1',
          name: 'Bench 1',
          capacity_units: 2,
        },
        H(),
      ),
      201,
    );
    const load = async (from = T(0), to = T(10)) =>
      ok(
        await client.get(
          `/api/v1/workstations/${ws.id}/planning-load?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
          A(),
        ),
      );
    const s1 = { id: uuid7(), number: 'SCH-2026-00011', version: 1 };
    const s2 = { id: uuid7(), number: 'SCH-2026-00012', version: 1 };
    await published(s1, '2026-12-10T10:00:00.000Z', [
      { machine: ws.id, type: 'workstation', order: 'PO-1', code: '10', from: 0, to: 2 },
      { machine: ws.id, type: 'workstation', order: 'PO-2', code: '10', from: 1, to: 3 },
      // Unknown workstation: left out.
      { machine: uuid7(), type: 'workstation', order: 'PO-9', code: '10', from: 0, to: 1 },
    ]);
    let l = await load();
    expect(l).toMatchObject({ capacity_units: 2, booked_minutes: 240, over_capacity: false });
    expect(l.bookings.map((b: any) => [b.order_number, b.concurrent, b.over_capacity])).toEqual([
      ['PO-1', 2, false],
      ['PO-2', 2, false],
    ]);
    // Another schedule books a third job at the same time: over the two units.
    await published(s2, '2026-12-10T10:05:00.000Z', [
      { machine: ws.id, type: 'workstation', order: 'PO-3', code: '20', from: 1, to: 2 },
    ]);
    l = await load();
    expect(l.over_capacity).toBe(true);
    expect(l.bookings.map((b: any) => [b.order_number, b.concurrent, b.over_capacity])).toEqual([
      ['PO-1', 3, true],
      ['PO-2', 3, true],
      ['PO-3', 3, true],
    ]);
    // Browser fixture (apps/web/e2e/fixtures/resources.json), opt-in: CAPTURE_BROWSER_FIXTURES=<file>.
    if (process.env.CAPTURE_BROWSER_FIXTURES) {
      const fs = await import('node:fs');
      const station = await ok(await client.get(`/api/v1/workstations/${ws.id}`, A()));
      fs.writeFileSync(
        process.env.CAPTURE_BROWSER_FIXTURES,
        `${JSON.stringify({ plantA, workstation: station, planningLoad: l }, null, 2)}
`,
      );
    }
    // A booking starting before the window still counts inside it.
    l = await load(T(2.5), T(10));
    expect(l.bookings.map((b: any) => b.order_number)).toEqual(['PO-2']);
    expect(l.booked_minutes).toBe(30);

    // A new version of s1 replaces its bookings; a late v1 changes nothing.
    await published({ ...s1, version: 2 }, '2026-12-10T11:00:00.000Z', [
      { machine: ws.id, type: 'workstation', order: 'PO-1', code: '10', from: 5, to: 6 },
    ]);
    await published(s1, '2026-12-10T10:30:00.000Z', [
      { machine: ws.id, type: 'workstation', order: 'PO-1', code: '10', from: 0, to: 2 },
    ]);
    l = await load();
    expect(l.over_capacity).toBe(false);
    expect(l.bookings.map((b: any) => [b.order_number, b.schedule_number, b.version_no])).toEqual([
      ['PO-3', s2.number, 1],
      ['PO-1', s1.number, 2],
    ]);

    // Released schedules leave nothing behind.
    await deliver(
      PLANNING_EVENTS.SCHEDULE_RELEASED,
      s2.id,
      {
        schedule_id: s2.id,
        schedule_number: s2.number,
        site_id: plantA,
        status: 'archived',
        reason: null,
        published_version_id: null,
      },
      '2026-12-10T12:00:00.000Z',
    );
    l = await load();
    expect(l.bookings.map((b: any) => b.order_number)).toEqual(['PO-1']);
    // An empty or reversed window is refused.
    expect(
      (
        await client.get(
          `/api/v1/workstations/${ws.id}/planning-load?from=${encodeURIComponent(T(2))}&to=${encodeURIComponent(T(1))}`,
          A(),
        )
      ).status,
    ).toBe(422);
  });
});
