/**
 * A live stack for the browser (apps/web/playwright.live.config.ts): organization, product
 * definition, resources, production, workforce and planning run on their usual ports against
 * the Docker Postgres test databases and Redpanda, wired by their real outbox relays and Kafka
 * consumers. Nothing is stubbed: the browser talks to the services through the Vite proxy.
 *
 * Once seeded through the services' own APIs (a plant, a workstation, a released order, an
 * operator with a shift and the skill, a published schedule with crew), it writes what it made
 * to apps/web/e2e/live/.stack.json and answers http://localhost:8199/ready.
 *
 *   pnpm --filter @mom/e2e-tests live-stack      (needs `docker compose up postgres redpanda`)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { uuid7 } from '@mom/kernel';
import {
  Database,
  KafkaPublisher,
  KafkaSource,
  OutboxRelay,
  kafkaAvailable,
  nameUuid,
  type EventConsumer,
  type ServiceApp,
} from '@mom/service-kit';
import {
  TEST_KAFKA,
  cmdHeaders,
  httpClient,
  migrateFresh,
  postgresAvailable,
  serviceTestDbUrls,
  testAuth,
  type HttpClient,
} from '@mom/service-kit/testing';
import { createOrganizationApp } from '@mom/organization-service/app';
import { MIGRATIONS as ORG_MIGRATIONS } from '@mom/organization-service/migrations';
import { provisionTenant } from '@mom/organization-service/provisioning';
import * as org from '@mom/organization-service/settings';
import { createProductDefinitionApp } from '@mom/product-definition-service/app';
import { buildConsumers as pdConsumers } from '@mom/product-definition-service/consumers';
import { MIGRATIONS as PD_MIGRATIONS } from '@mom/product-definition-service/migrations';
import * as pd from '@mom/product-definition-service/settings';
import { createResourcesApp } from '@mom/resources-service/app';
import { buildConsumers as resConsumers } from '@mom/resources-service/consumers';
import { MIGRATIONS as RES_MIGRATIONS } from '@mom/resources-service/migrations';
import * as res from '@mom/resources-service/settings';
import { createProductionApp } from '@mom/production-service/app';
import { buildConsumers as prodConsumers } from '@mom/production-service/consumers';
import { MIGRATIONS as PROD_MIGRATIONS } from '@mom/production-service/migrations';
import * as prod from '@mom/production-service/settings';
import { createWorkforceApp } from '@mom/workforce-service/app';
import { runWorkforceMaintenance } from '@mom/workforce-service/maintenance';
import { buildConsumers as wfConsumers } from '@mom/workforce-service/consumers';
import { MIGRATIONS as WF_MIGRATIONS } from '@mom/workforce-service/migrations';
import * as wf from '@mom/workforce-service/settings';
import { createPlanningApp } from '@mom/planning-service/app';
import { buildConsumers as planConsumers } from '@mom/planning-service/consumers';
import { MIGRATIONS as PLAN_MIGRATIONS } from '@mom/planning-service/migrations';
import * as plan from '@mom/planning-service/settings';

/** The dev sign-in identity the browser uses (owner of the organization). */
export const EMAIL = 'planner@example.test';
const OUT = new URL('../../../apps/web/e2e/live/.stack.json', import.meta.url);
const READY_PORT = 8199;

type Key = 'org' | 'pd' | 'res' | 'prod' | 'wf' | 'plan';
const SPEC = {
  org: { settings: org, migrations: ORG_MIGRATIONS, port: 8101 },
  pd: { settings: pd, migrations: PD_MIGRATIONS, port: 8102 },
  res: { settings: res, migrations: RES_MIGRATIONS, port: 8103 },
  prod: { settings: prod, migrations: PROD_MIGRATIONS, port: 8104 },
  wf: { settings: wf, migrations: WF_MIGRATIONS, port: 8105 },
  plan: { settings: plan, migrations: PLAN_MIGRATIONS, port: 8110 },
} as const;

interface Service {
  db: Database;
  app: ServiceApp;
  client: HttpClient;
  relay: OutboxRelay;
}

const log = (message: string) => console.log(`[live-stack] ${message}`);

async function main() {
  const urls = Object.fromEntries(
    (Object.keys(SPEC) as Key[]).map((k) => [
      k,
      serviceTestDbUrls(SPEC[k].settings.DATABASE, SPEC[k].settings.ROLE_PREFIX),
    ]),
  ) as Record<Key, ReturnType<typeof serviceTestDbUrls>>;
  if (!(await kafkaAvailable(TEST_KAFKA)) || !(await postgresAvailable(urls.org.owner))) {
    throw new Error(
      'Postgres or Kafka is not reachable: run `docker compose up postgres redpanda`',
    );
  }
  for (const k of Object.keys(SPEC) as Key[]) {
    const s = SPEC[k].settings;
    await migrateFresh({
      ownerUrl: urls[k].owner,
      service: s.SERVICE,
      rolePrefix: s.ROLE_PREFIX,
      schemas: s.SCHEMAS,
      migrations: SPEC[k].migrations,
    });
  }
  log('databases migrated');

  const publisher = new KafkaPublisher(TEST_KAFKA, 'live-stack-relay');
  const overrides = (k: Key) => ({
    databaseUrl: urls[k].app,
    databaseSystemUrl: urls[k].system,
    databaseOwnerUrl: urls[k].owner,
  });
  const dbs = Object.fromEntries(
    (Object.keys(SPEC) as Key[]).map((k) => [
      k,
      new Database({ appUrl: urls[k].app, systemUrl: urls[k].system }),
    ]),
  ) as Record<Key, Database>;
  const auth = testAuth({});
  const apps: Record<Key, ServiceApp> = {
    org: await createOrganizationApp(org.organizationSettings(overrides('org')), {
      db: dbs.org,
      logger: false,
    }),
    pd: await createProductDefinitionApp(pd.productDefinitionSettings(overrides('pd')), {
      db: dbs.pd,
      logger: false,
      auth,
    }),
    res: await createResourcesApp(res.resourcesSettings(overrides('res')), {
      db: dbs.res,
      logger: false,
      auth,
    }),
    prod: await createProductionApp(prod.productionSettings(overrides('prod')), {
      db: dbs.prod,
      logger: false,
      auth,
    }),
    wf: await createWorkforceApp(wf.workforceSettings(overrides('wf')), {
      db: dbs.wf,
      logger: false,
      auth,
    }),
    plan: await createPlanningApp(plan.planningSettings(overrides('plan')), {
      db: dbs.plan,
      logger: false,
      auth,
    }),
  };
  const services = {} as Record<Key, Service>;
  for (const k of Object.keys(SPEC) as Key[]) {
    // '::' accepts IPv4 and IPv6, so `localhost` in the Vite proxy reaches it either way.
    await apps[k].listen({ port: SPEC[k].port, host: '::' });
    services[k] = {
      db: dbs[k],
      app: apps[k],
      client: httpClient(apps[k]),
      relay: new OutboxRelay(dbs[k], publisher),
    };
  }
  log(
    `services listening on ${Object.values(SPEC)
      .map((s) => s.port)
      .join(', ')}`,
  );

  const stop = new AbortController();
  const consumers: EventConsumer[] = [
    ...pdConsumers(dbs.pd, { dlqPublisher: publisher }),
    ...resConsumers(dbs.res, { dlqPublisher: publisher }),
    ...prodConsumers(dbs.prod, { dlqPublisher: publisher }),
    ...wfConsumers(dbs.wf, { dlqPublisher: publisher }),
    ...planConsumers(dbs.plan, { dlqPublisher: publisher }),
  ];
  for (const consumer of consumers) {
    void consumer.run(new KafkaSource(TEST_KAFKA, `live-${uuid7()}`), stop.signal);
  }
  // Relays: outbox → Kafka, continuously, like the relay processes of docker compose.
  void (async () => {
    while (!stop.signal.aborted) {
      for (const s of Object.values(services)) await s.relay.runOnce().catch(() => 0);
      await new Promise((r) => setTimeout(r, 250));
    }
  })();

  const {
    tenant: { id: tenant },
  } = await provisionTenant(urls.org.owner, {
    code: `LIVE-${Date.now()}`,
    name: 'Live browser tests',
    owner: { userId: nameUuid(EMAIL), email: EMAIL },
  });
  const seeded = await seed(services, tenant);
  mkdirSync(new URL('.', OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify({ tenant, email: EMAIL, ...seeded }, null, 2)}\n`);
  createServer((_req, reply) => reply.end('ready')).listen(READY_PORT);
  log(`ready: ${JSON.stringify(seeded)}`);

  const shutdown = async () => {
    stop.abort();
    await publisher.close().catch(() => undefined);
    for (const s of Object.values(services)) {
      await s.app.close().catch(() => undefined);
      await s.db.close().catch(() => undefined);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

type Res = { status: number; body: any };

/** Repeat a call until it answers `status` (a projection it needs may not have arrived yet). */
async function until(what: string, call: () => Promise<Res>, status = 200, ms = 90_000) {
  const end = Date.now() + ms;
  let last: Res | null = null;
  while (Date.now() < end) {
    last = await call();
    if (last.status === status) return last.body;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what}: still ${last?.status} ${JSON.stringify(last?.body)}`);
}

/** Repeat a read until `ok` accepts it. */
async function waitFor<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean) {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what}: timed out`);
}

async function seed(s: Record<Key, Service>, tenant: string) {
  const who = { user: EMAIL, email: EMAIL };
  const h = (extra: Record<string, string> = {}) => cmdHeaders(tenant, extra, who);
  const ifMatch = (v: number) => h({ 'if-match': `"${v}"` });
  const read = (k: Key, path: string) => s[k].client.get(path, cmdHeaders(tenant, {}, who));
  const post = (k: Key, path: string, body: object, headers = h()) =>
    s[k].client.post(path, body, headers);
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  // Plant (organization → everyone).
  const plant = await until(
    'plant',
    () => post('org', '/api/v1/sites', { code: 'plant-1', name: 'Plant 1', time_zone: 'UTC' }),
    201,
  );
  // Work centers and a workstation (resources).
  const wc = (code: string, name: string) =>
    until(
      `work center ${code}`,
      () => post('res', '/api/v1/work-centers', { site_id: plant.id, code, name }),
      201,
    );
  const mach = await wc('MACH', 'Machining');
  const assy = await wc('ASSY', 'Assembly');
  const cnc = await until(
    'workstation',
    () =>
      post('res', '/api/v1/workstations', {
        site_id: plant.id,
        work_center_id: mach.id,
        code: 'CNC-1',
        name: 'CNC 1',
        workstation_type: 'machining',
      }),
    201,
  );
  // Items, BOM and routing (product definition).
  const item = async (code: string, item_type: string, procurement?: string) =>
    (
      await until(
        `item ${code}`,
        () =>
          post('pd', '/api/v1/items', {
            code,
            name: code,
            item_type,
            base_uom: 'EA',
            ...(procurement && { procurement }),
          }),
        201,
      )
    ).id as string;
  const pump = await item('PUMP', 'finished');
  const motor = await item('MOTOR', 'component', 'buy');
  const activate = async (path: string, created: { id: string; version: number }) => {
    let current = created;
    for (const action of ['submit', 'approve', 'activate']) {
      current = await until(`${path} ${action}`, () =>
        post('pd', `/api/v1/${path}/${current.id}/${action}`, {}, ifMatch(current.version)),
      );
    }
    return current;
  };
  await activate(
    'boms',
    await until(
      'bom',
      () =>
        post('pd', '/api/v1/boms', {
          item_id: pump,
          bom_number: 'BOM-PUMP',
          name: 'Pump',
          lines: [{ component_item_id: motor, quantity: '1' }],
        }),
      201,
    ),
  );
  await activate(
    'routings',
    await until(
      'routing',
      () =>
        post('pd', '/api/v1/routings', {
          item_id: pump,
          routing_number: 'RT-PUMP',
          name: 'Pump',
          site_id: plant.id,
          operations: [
            {
              operation_code: '0010',
              sequence: 10,
              name: 'Machine casing',
              work_center_id: mach.id,
              workstation_id: cnc.id,
              setup_minutes: '30',
              run_minutes_per_unit: '2',
            },
            {
              operation_code: '0020',
              sequence: 20,
              name: 'Assemble',
              work_center_id: assy.id,
              run_minutes_per_unit: '5',
            },
          ],
        }),
      201,
    ),
  );
  // A released production order (production, built from the projections).
  let order = await until(
    'production order',
    () =>
      post('prod', '/api/v1/production-orders', {
        site_id: plant.id,
        item_id: pump,
        planned_quantity: '10',
        planned_start_at: new Date().toISOString(),
        planned_end_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      }),
    201,
  );
  for (const action of ['confirm', 'plan', 'release']) {
    const current = order;
    order = await until(`order ${action}`, () =>
      post(
        'prod',
        `/api/v1/production-orders/${current.id}/${action}`,
        {},
        ifMatch(current.version),
      ),
    );
  }

  // An operator with the skill and a day shift (workforce); the planning profile follows.
  const scale = await until(
    'scale',
    () =>
      post('wf', '/api/v1/workforce/proficiency-scales', {
        code: 'STD',
        name: 'Standard',
        levels: [
          { rank: 1, code: 'L1', name: 'Trainee' },
          { rank: 2, code: 'L2', name: 'Assisted' },
          { rank: 3, code: 'L3', name: 'Independent' },
        ],
      }),
    201,
  );
  const skill = await until(
    'skill',
    () =>
      post('wf', '/api/v1/workforce/skills', {
        code: 'CNC',
        name: 'CNC turning',
        proficiency_scale_id: scale.id,
      }),
    201,
  );
  const employee = await until(
    'employee',
    () =>
      post('wf', '/api/v1/workforce/employees', {
        first_name: 'Olga',
        last_name: 'Operator',
        primary_site_id: plant.id,
        employment_start_date: day(-30),
      }),
    201,
  );
  await until(
    'assessment',
    () =>
      post('wf', `/api/v1/workforce/employees/${employee.id}/skill-assessments`, {
        skill_id: skill.id,
        level_rank: 3,
      }),
    201,
  );
  const shift = await until(
    'shift',
    () =>
      post('wf', '/api/v1/workforce/shifts', {
        site_id: plant.id,
        code: 'DAY',
        name: 'Day',
        start_time: '06:00',
        end_time: '18:00',
        breaks: [],
      }),
    201,
  );
  await until('shift instances', () =>
    post('wf', '/api/v1/workforce/shift-instances/generate', {
      site_id: plant.id,
      from: day(0),
      to: day(13),
    }),
  );
  await until(
    'shift assignment',
    () =>
      post('wf', `/api/v1/workforce/employees/${employee.id}/shift-assignments`, {
        site_id: plant.id,
        shift_id: shift.id,
        effective_from: day(0),
      }),
    201,
  );
  log(
    `workforce maintenance: ${JSON.stringify(await runWorkforceMaintenance(s.wf.db, new Date()))}`,
  );

  // Planning: CNC work needs the skill; schedule the order with crew and publish it.
  await until(
    'labour requirement',
    () =>
      post('plan', '/api/v1/planning/labor-requirements', {
        site_id: plant.id,
        work_center_id: mach.id,
        skill_code: 'CNC',
        min_level: 2,
      }),
    201,
  );
  const window = `site_id=${plant.id}&from=${encodeURIComponent(new Date().toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 14 * 86_400_000).toISOString())}`;
  await waitFor(
    'operator profile in planning',
    async () =>
      (await read('plan', `/api/v1/planning/resource-availability/workforce?${window}`)).body,
    (rows: any) => Array.isArray(rows) && rows.some((r) => r.employee_id === employee.id),
  );
  await waitFor(
    'released order in planning',
    async () => (await read('plan', `/api/v1/planning/orders/plannable?site_id=${plant.id}`)).body,
    (rows: any) => Array.isArray(rows) && rows.some((o) => o.id === order.id),
  );
  const run = await until(
    'scheduling run',
    () =>
      post('plan', '/api/v1/planning/scheduling-runs', {
        site_id: plant.id,
        production_order_ids: [order.id],
        strategy: { labor_mode: 'hard' },
      }),
    201,
  );
  if (run.unscheduled_count !== 0) throw new Error(`run left operations: ${JSON.stringify(run)}`);
  let version = (await read('plan', `/api/v1/planning/schedule-versions/${run.result_version_id}`))
    .body;
  for (const action of ['submit', 'approve', 'publish']) {
    const current = version;
    version = await until(`version ${action}`, () =>
      post(
        'plan',
        `/api/v1/planning/schedule-versions/${current.id}/${action}`,
        {},
        ifMatch(current.version),
      ),
    );
  }
  // The schedule reached production, resources and workforce.
  await waitFor(
    'schedule in production',
    async () => (await read('prod', `/api/v1/production-orders/${order.id}`)).body,
    (o: any) => o.schedule?.version_id === version.id,
  );
  await waitFor(
    'workstation bookings',
    async () => (await read('res', `/api/v1/workstations/${cnc.id}/planning-load`)).body,
    (l: any) => l.bookings?.length > 0,
  );
  await waitFor(
    'crew bookings',
    async () => (await read('wf', `/api/v1/workforce/employees/${employee.id}/planning-load`)).body,
    (l: any) => l.bookings?.length > 0,
  );
  return {
    plantId: plant.id as string,
    workstationId: cnc.id as string,
    workstationVersion: cnc.version as number,
    orderId: order.id as string,
    orderNumber: order.order_number as string,
    employeeId: employee.id as string,
    employeeName: employee.display_name as string,
    scheduleId: run.schedule_id as string,
    scheduleNumber: (await read('plan', `/api/v1/planning/schedules/${run.schedule_id}`)).body
      .schedule_number as string,
    versionId: version.id as string,
  };
}

main().catch((error: unknown) => {
  console.error('[live-stack] failed:', error);
  process.exit(1);
});
