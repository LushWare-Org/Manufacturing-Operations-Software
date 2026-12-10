/**
 * Module B across all four services over real Kafka (docker compose Redpanda). Every
 * reference production needs reaches it through outbox → relay → topic → consumer:
 *
 *   organization  site.state ─────────────► resources, product-definition, production
 *   resources     work_center/workstation.state ─► product-definition, production
 *   product-def.  item/bom/routing.state ──────► production
 *   production    production_order.events ─► (a downstream subscriber)
 *   production    production_order.state ───► planning (with all of the above)
 *   planning      schedule.events ──────────► (a downstream subscriber)
 *
 * The production order is then confirmed against those projections only (no fixture
 * rows): its snapshot proves the BOM, routing, work centers and workstation arrived
 * intact. Planning, fed only by the same topics, then schedules the released order and publishes
 * the schedule. Skipped when Kafka or Postgres is not reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
} from '@mom/contracts';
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
  auth,
  cmdHeaders,
  eventually,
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
import { createResourcesApp } from '@mom/resources-service/app';
import { buildConsumers as resourcesConsumers } from '@mom/resources-service/consumers';
import { MIGRATIONS as RES_MIGRATIONS } from '@mom/resources-service/migrations';
import { siteRefTable as resSiteRef } from '@mom/resources-service/tables';
import * as res from '@mom/resources-service/settings';
import { createProductDefinitionApp } from '@mom/product-definition-service/app';
import { buildConsumers as pdConsumers } from '@mom/product-definition-service/consumers';
import { MIGRATIONS as PD_MIGRATIONS } from '@mom/product-definition-service/migrations';
import {
  siteRefTable as pdSiteRef,
  workCenterRefTable as pdWorkCenterRef,
} from '@mom/product-definition-service/tables';
import * as pd from '@mom/product-definition-service/settings';
import { createProductionApp } from '@mom/production-service/app';
import { buildConsumers as productionConsumers } from '@mom/production-service/consumers';
import { MIGRATIONS as PROD_MIGRATIONS } from '@mom/production-service/migrations';
import {
  bomRefTable,
  itemRefTable,
  routingRefTable,
  siteRefTable as prodSiteRef,
  workCenterRefTable as prodWorkCenterRef,
  workstationRefTable as prodWorkstationRef,
} from '@mom/production-service/tables';
import * as prod from '@mom/production-service/settings';
import { createPlanningApp } from '@mom/planning-service/app';
import { buildConsumers as planningConsumers } from '@mom/planning-service/consumers';
import { MIGRATIONS as PLAN_MIGRATIONS } from '@mom/planning-service/migrations';
import {
  productionOrderRefTable as planOrderRef,
  routingRefTable as planRoutingRef,
  siteRefTable as planSiteRef,
  workstationRefTable as planWorkstationRef,
} from '@mom/planning-service/tables';
import * as plan from '@mom/planning-service/settings';

const URLS = {
  org: serviceTestDbUrls(org.DATABASE, org.ROLE_PREFIX),
  res: serviceTestDbUrls(res.DATABASE, res.ROLE_PREFIX),
  pd: serviceTestDbUrls(pd.DATABASE, pd.ROLE_PREFIX),
  prod: serviceTestDbUrls(prod.DATABASE, prod.ROLE_PREFIX),
  plan: serviceTestDbUrls(plan.DATABASE, plan.ROLE_PREFIX),
};
const available = (await kafkaAvailable(TEST_KAFKA)) && (await postgresAvailable(URLS.org.owner));
const WAIT = 45_000;

interface Service {
  db: Database;
  app: ServiceApp;
  client: HttpClient;
  relay: OutboxRelay;
}

describe.skipIf(!available)('production reference data and orders over Kafka', () => {
  const services = {} as Record<'org' | 'res' | 'pd' | 'prod' | 'plan', Service>;
  let publisher: KafkaPublisher;
  const stop = new AbortController();
  const running: Promise<void>[] = [];
  let tenant: string;

  beforeAll(async () => {
    const plans = [
      ['org', org, ORG_MIGRATIONS],
      ['res', res, RES_MIGRATIONS],
      ['pd', pd, PD_MIGRATIONS],
      ['prod', prod, PROD_MIGRATIONS],
      ['plan', plan, PLAN_MIGRATIONS],
    ] as const;
    for (const [key, settings, migrations] of plans) {
      await migrateFresh({
        ownerUrl: URLS[key].owner,
        service: settings.SERVICE,
        rolePrefix: settings.ROLE_PREFIX,
        schemas: settings.SCHEMAS,
        migrations,
      });
    }
    publisher = new KafkaPublisher(TEST_KAFKA, 'e2e-production-relay');
    const overrides = (key: keyof typeof URLS) => ({
      databaseUrl: URLS[key].app,
      databaseSystemUrl: URLS[key].system,
      databaseOwnerUrl: URLS[key].owner,
    });
    const make = async (
      key: keyof typeof URLS,
      create: (db: Database) => Promise<ServiceApp>,
    ): Promise<void> => {
      const db = new Database({ appUrl: URLS[key].app, systemUrl: URLS[key].system });
      const app = await create(db);
      services[key] = { db, app, client: httpClient(app), relay: new OutboxRelay(db, publisher) };
    };
    // Organization resolves members and roles itself; the other services use role templates
    // for the dev user (an organization admin).
    await make('org', (db) =>
      createOrganizationApp(org.organizationSettings(overrides('org')), { db, logger: false }),
    );
    await make('res', (db) =>
      createResourcesApp(res.resourcesSettings(overrides('res')), {
        db,
        logger: false,
        auth: testAuth({}),
      }),
    );
    await make('pd', (db) =>
      createProductDefinitionApp(pd.productDefinitionSettings(overrides('pd')), {
        db,
        logger: false,
        auth: testAuth({}),
      }),
    );
    await make('prod', (db) =>
      createProductionApp(prod.productionSettings(overrides('prod')), {
        db,
        logger: false,
        auth: testAuth({}),
      }),
    );
    await make('plan', (db) =>
      createPlanningApp(plan.planningSettings(overrides('plan')), {
        db,
        logger: false,
        auth: testAuth({}),
      }),
    );

    // Real consumers on fresh groups, so earlier runs' offsets never hide messages.
    const consumers: EventConsumer[] = [
      ...resourcesConsumers(services.res.db, { dlqPublisher: publisher }),
      ...pdConsumers(services.pd.db, { dlqPublisher: publisher }),
      ...productionConsumers(services.prod.db, { dlqPublisher: publisher }),
      ...planningConsumers(services.plan.db, { dlqPublisher: publisher }),
    ];
    for (const consumer of consumers) {
      running.push(consumer.run(new KafkaSource(TEST_KAFKA, `e2e-${uuid7()}`), stop.signal));
    }

    ({
      tenant: { id: tenant },
    } = await provisionTenant(URLS.org.owner, {
      code: `E2E-PROD-${Date.now()}`,
      name: 'E2E Production',
      owner: { userId: nameUuid('alice'), email: 'alice@dev.local' },
    }));
  });

  afterAll(async () => {
    stop.abort();
    await Promise.all(running.map((r) => r.catch(() => undefined)));
    await publisher?.close();
    for (const s of Object.values(services)) {
      await s.app?.close();
      await s.db?.close();
    }
  });

  /** Row of a projection table by id, read under the organization's RLS context. */
  const row = (db: Database, table: any, id: string) =>
    db.tenantTx(tenant, async (tx) => {
      const [found] = await tx.select().from(table).where(eq(table.id, id));
      return found as Record<string, any> | undefined;
    });

  const ok = async (promise: Promise<{ status: number; body: any }>, status = 200) => {
    const r = await promise;
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body;
  };

  it('relays plant, resources and definitions to production, which builds and releases an order', async () => {
    const { org: o, res: r, pd: d, prod: p } = services;
    const h = (extra: Record<string, string> = {}) => cmdHeaders(tenant, extra);
    const ifMatch = (v: number) => h({ 'if-match': `"${v}"` });

    // 1. Plant: organization → resources, product-definition, production.
    const plant = await ok(
      o.client.post('/api/v1/sites', { code: 'plant-1', name: 'Plant 1', time_zone: 'UTC' }, h()),
      201,
    );
    expect(await o.relay.runOnce()).toBeGreaterThanOrEqual(2);
    for (const [db, table] of [
      [r.db, resSiteRef],
      [d.db, pdSiteRef],
      [p.db, prodSiteRef],
    ] as const) {
      const site = await eventually(() => row(db, table, plant.id), WAIT);
      expect(site).toMatchObject({ code: 'PLANT-1', status: 'active' });
    }

    // 2. Work centers and a workstation: resources → product-definition, production.
    const mach = await ok(
      r.client.post(
        '/api/v1/work-centers',
        { site_id: plant.id, code: 'MACH', name: 'Machining' },
        h(),
      ),
      201,
    );
    const assy = await ok(
      r.client.post(
        '/api/v1/work-centers',
        { site_id: plant.id, code: 'ASSY', name: 'Assembly' },
        h(),
      ),
      201,
    );
    const cnc = await ok(
      r.client.post(
        '/api/v1/workstations',
        {
          site_id: plant.id,
          work_center_id: mach.id,
          code: 'CNC-1',
          name: 'CNC 1',
          workstation_type: 'machining',
        },
        h(),
      ),
      201,
    );
    expect(await r.relay.runOnce()).toBeGreaterThanOrEqual(3);
    for (const wc of [mach, assy]) {
      await eventually(() => row(d.db, pdWorkCenterRef, wc.id), WAIT);
      expect(await eventually(() => row(p.db, prodWorkCenterRef, wc.id), WAIT)).toMatchObject({
        code: wc.code,
        status: 'active',
      });
    }
    expect(await eventually(() => row(p.db, prodWorkstationRef, cnc.id), WAIT)).toMatchObject({
      code: 'CNC-1',
      workCenterId: mach.id,
      availability: 'available',
    });

    // 3. Items, BOM and routing: product-definition → production.
    const item = async (code: string, item_type: string, procurement?: string) =>
      (
        await ok(
          d.client.post(
            '/api/v1/items',
            { code, name: code, item_type, base_uom: 'EA', ...(procurement && { procurement }) },
            h(),
          ),
          201,
        )
      ).id as string;
    const pump = await item('PUMP', 'finished');
    const motor = await item('MOTOR', 'component', 'buy');
    const bolt = await item('BOLT', 'raw');
    const release = async (path: string, resource: { id: string; version: number }) => {
      let current = resource;
      for (const action of ['submit', 'approve', 'activate']) {
        current = await ok(
          d.client.post(`/api/v1/${path}/${current.id}/${action}`, {}, ifMatch(current.version)),
        );
      }
      return current as any;
    };
    const bom = await release(
      'boms',
      await ok(
        d.client.post(
          '/api/v1/boms',
          {
            item_id: pump,
            bom_number: 'BOM-PUMP',
            name: 'Pump',
            lines: [
              { component_item_id: motor, quantity: '1', consume_at_operation: '0020' },
              { component_item_id: bolt, quantity: '4', scrap_percentage: '5' },
            ],
          },
          h(),
        ),
        201,
      ),
    );
    const routing = await release(
      'routings',
      await ok(
        d.client.post(
          '/api/v1/routings',
          {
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
          },
          h(),
        ),
        201,
      ),
    );
    expect(bom.status).toBe('active');
    expect(routing.status).toBe('active');
    expect(await d.relay.runOnce()).toBeGreaterThanOrEqual(5);
    for (const id of [pump, motor, bolt]) await eventually(() => row(p.db, itemRefTable, id), WAIT);
    expect(
      await eventually(async () => {
        const ref = await row(p.db, bomRefTable, bom.id);
        return ref?.status === 'active' ? ref : null;
      }, WAIT),
    ).toMatchObject({ bomNumber: 'BOM-PUMP', revision: 1 });
    await eventually(async () => {
      const ref = await row(p.db, routingRefTable, routing.id);
      return ref?.status === 'active' ? ref : null;
    }, WAIT);

    // A subscriber downstream of production (e.g. a future inventory or quality module).
    const seen: { type: string; aggregateid: string }[] = [];
    const downstream = new KafkaSource(TEST_KAFKA, `e2e-downstream-${uuid7()}`).consume(
      [PRODUCTION_TOPICS.ORDER_EVENTS],
      async (message) => {
        const event = JSON.parse(message.value) as {
          type: string;
          aggregateid: string;
          tenantid: string;
        };
        if (event.tenantid === tenant)
          seen.push({ type: event.type, aggregateid: event.aggregateid });
      },
      stop.signal,
    );
    running.push(downstream);

    // 4. Production order built from the projections alone.
    const created = await ok(
      p.client.post(
        '/api/v1/production-orders',
        {
          site_id: plant.id,
          item_id: pump,
          planned_quantity: '10',
          planned_start_at: new Date().toISOString(),
          planned_end_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
        h(),
      ),
      201,
    );
    expect(created).toMatchObject({
      bom: { number: 'BOM-PUMP', revision: 1 },
      routing: { number: 'RT-PUMP', revision: 1 },
    });
    let order = created;
    for (const action of ['confirm', 'plan', 'release']) {
      order = await ok(
        p.client.post(
          `/api/v1/production-orders/${order.id}/${action}`,
          {},
          ifMatch(order.version),
        ),
      );
    }
    expect(order.status).toBe('released');
    const materials = await ok(
      p.client.get(`/api/v1/production-orders/${order.id}/materials`, auth(tenant)),
    );
    expect(materials.map((m: any) => [m.item.code, m.required_quantity])).toEqual([
      ['MOTOR', '10'],
      ['BOLT', '42'],
    ]);
    const workOrders = await ok(
      p.client.get(`/api/v1/production-orders/${order.id}/work-orders`, auth(tenant)),
    );
    expect(
      workOrders.map((w: any) => [
        w.operation_code,
        w.work_center.code,
        w.workstation?.code ?? null,
      ]),
    ).toEqual([
      ['0010', 'MACH', 'CNC-1'],
      ['0020', 'ASSY', null],
    ]);

    // 5. Production publishes its own events.
    expect(await p.relay.runOnce()).toBeGreaterThanOrEqual(3);
    await eventually(
      async () => seen.some((e) => e.type === PRODUCTION_EVENTS.ORDER_RELEASED),
      WAIT,
    );
    expect(seen.filter((e) => e.aggregateid === order.id).map((e) => e.type)).toEqual(
      expect.arrayContaining([
        PRODUCTION_EVENTS.ORDER_CREATED,
        PRODUCTION_EVENTS.ORDER_CONFIRMED,
        PRODUCTION_EVENTS.ORDER_RELEASED,
      ]),
    );

    // 6. Planning has the plant, routing, workstation and order from the same topics only; it
    //    schedules the released order and publishes the schedule to its own topic.
    const pl = services.plan;
    await eventually(() => row(pl.db, planSiteRef, plant.id), WAIT);
    await eventually(() => row(pl.db, planWorkstationRef, cnc.id), WAIT);
    await eventually(async () => {
      const ref = await row(pl.db, planRoutingRef, routing.id);
      return ref?.status === 'active' ? ref : null;
    }, WAIT);
    await eventually(async () => {
      const ref = await row(pl.db, planOrderRef, order.id);
      return ref?.status === 'released' ? ref : null;
    }, WAIT);
    const plannable = await ok(
      pl.client.get(`/api/v1/planning/orders/plannable?site_id=${plant.id}`, auth(tenant)),
    );
    expect(plannable.map((o: any) => o.id)).toContain(order.id);
    const scheduleEvents: { type: string; data: any }[] = [];
    running.push(
      new KafkaSource(TEST_KAFKA, `e2e-planning-downstream-${uuid7()}`).consume(
        [PLANNING_TOPICS.SCHEDULE_EVENTS],
        async (message) => {
          const event = JSON.parse(message.value) as { type: string; tenantid: string; data: any };
          if (event.tenantid === tenant)
            scheduleEvents.push({ type: event.type, data: event.data });
        },
        stop.signal,
      ),
    );
    const run = await ok(
      pl.client.post(
        '/api/v1/planning/scheduling-runs',
        { site_id: plant.id, production_order_ids: [order.id] },
        h(),
      ),
      201,
    );
    expect(run).toMatchObject({ status: 'completed', unscheduled_count: 0, scheduled_count: 2 });
    let version = await ok(
      pl.client.get(`/api/v1/planning/schedule-versions/${run.result_version_id}`, auth(tenant)),
    );
    // Operation 0010 is bound to its workstation by the routing.
    const op10 = version.operations.find((x: any) => x.operation_code === '0010');
    expect(op10.resource).toMatchObject({ id: cnc.id, code: 'CNC-1' });
    for (const action of ['submit', 'approve', 'publish']) {
      version = await ok(
        pl.client.post(
          `/api/v1/planning/schedule-versions/${version.id}/${action}`,
          {},
          ifMatch(version.version),
        ),
      );
    }
    expect(version.status).toBe('published');
    expect(await pl.relay.runOnce()).toBeGreaterThanOrEqual(1);
    const published = await eventually(
      async () => scheduleEvents.find((e) => e.type === PLANNING_EVENTS.SCHEDULE_PUBLISHED),
      WAIT,
    );
    expect(published!.data.operations.map((x: any) => x.production_order_id)).toEqual([
      order.id,
      order.id,
    ]);
    // Production records the schedule beside its own planned dates.
    const scheduled = await eventually(async () => {
      const o = await ok(p.client.get(`/api/v1/production-orders/${order.id}`, auth(tenant)));
      return o.schedule?.version_id === version.id ? o : null;
    }, WAIT);
    expect(scheduled!.schedule).toMatchObject({
      schedule_number: published!.data.schedule_number,
      start_at: op10.start_at,
    });
    expect(scheduled!.planned_start_at).toBe(order.planned_start_at);
    const prodOps = await ok(
      p.client.get(`/api/v1/production-orders/${order.id}/operations`, auth(tenant)),
    );
    expect(prodOps.find((x: any) => x.operation_code === '0010').schedule).toMatchObject({
      start_at: op10.start_at,
      resource_id: cnc.id,
    });
    // Its work order (not started, dates not set by hand) follows the slot.
    const prodWos = await ok(
      p.client.get(`/api/v1/production-orders/${order.id}/work-orders`, auth(tenant)),
    );
    expect(prodWos.find((x: any) => x.operation_code === '0010')).toMatchObject({
      planned_start_at: op10.start_at,
      planned_end_at: op10.end_at,
      planned_dates_source: 'schedule',
    });

    // 7. A later change follows: the workstation goes into maintenance.
    await ok(
      r.client.post(
        `/api/v1/workstations/${cnc.id}/availability`,
        { availability: 'maintenance', reason: 'Spindle service' },
        ifMatch(cnc.version),
      ),
    );
    await r.relay.runOnce();
    await eventually(async () => {
      const ref = await row(p.db, prodWorkstationRef, cnc.id);
      return ref?.availability === 'maintenance' ? ref : null;
    }, WAIT);
  });
});
