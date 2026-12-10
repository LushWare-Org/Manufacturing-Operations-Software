/**
 * Supabase "shared project" mode (docs/runbooks/supabase.md, option A), simulated
 * on the local Postgres:
 *
 * - one database for all four services, migrated by a NON-superuser owner (like
 *   Supabase's `postgres` role), so no BYPASSRLS anywhere
 * - per-service platform schemas (`<svc>_platform`) and migration history tables
 * - each service's roles are denied the other service's schemas
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  nameUuid,
  Database,
  InMemoryBroker,
  OutboxRelay,
  migrate,
  platformTables,
  verifySchema,
  type ServiceApp,
} from '@mom/service-kit';
import { TEST_DB_HOST, cmdHeaders, httpClient, postgresAvailable } from '@mom/service-kit/testing';
import { createOrganizationApp } from '@mom/organization-service/app';
import { MIGRATIONS as ORG_MIGRATIONS } from '@mom/organization-service/migrations';
import { provisionTenant } from '@mom/organization-service/provisioning';
import * as org from '@mom/organization-service/settings';
import { PRODUCT_DEFINITION_TABLES } from '@mom/product-definition-service/tables';
import { MIGRATIONS as PD_MIGRATIONS } from '@mom/product-definition-service/migrations';
import * as pd from '@mom/product-definition-service/settings';
import { RESOURCES_TABLES } from '@mom/resources-service/tables';
import { MIGRATIONS as RES_MIGRATIONS } from '@mom/resources-service/migrations';
import * as res from '@mom/resources-service/settings';
import { PRODUCTION_TABLES } from '@mom/production-service/tables';
import { MIGRATIONS as PROD_MIGRATIONS } from '@mom/production-service/migrations';
import * as prod from '@mom/production-service/settings';
import { WORKFORCE_TABLES } from '@mom/workforce-service/tables';
import { MIGRATIONS as WF_MIGRATIONS } from '@mom/workforce-service/migrations';
import * as wf from '@mom/workforce-service/settings';
import { INVENTORY_TABLES } from '@mom/inventory-service/tables';
import { MIGRATIONS as INV_MIGRATIONS } from '@mom/inventory-service/migrations';
import * as inv from '@mom/inventory-service/settings';
import { MAINTENANCE_TABLES } from '@mom/maintenance-service/tables';
import { MIGRATIONS as MNT_MIGRATIONS } from '@mom/maintenance-service/migrations';
import * as mnt from '@mom/maintenance-service/settings';
import { QUALITY_TABLES } from '@mom/quality-service/tables';
import { MIGRATIONS as QA_MIGRATIONS } from '@mom/quality-service/migrations';
import * as qa from '@mom/quality-service/settings';
import { PROCUREMENT_TABLES } from '@mom/procurement-service/tables';
import { MIGRATIONS as PROC_MIGRATIONS } from '@mom/procurement-service/migrations';
import * as proc from '@mom/procurement-service/settings';
import { PLANNING_TABLES } from '@mom/planning-service/tables';
import { MIGRATIONS as PLAN_MIGRATIONS } from '@mom/planning-service/migrations';
import * as plan from '@mom/planning-service/settings';

/** Module B–I services, migrated after organization and product-definition. */
const MODULE_B = [
  { settings: res, schema: 'resources_platform', migrations: RES_MIGRATIONS },
  { settings: prod, schema: 'production_platform', migrations: PROD_MIGRATIONS },
  { settings: wf, schema: 'workforce_platform', migrations: WF_MIGRATIONS },
  { settings: inv, schema: 'inventory_platform', migrations: INV_MIGRATIONS },
  { settings: mnt, schema: 'maintenance_platform', migrations: MNT_MIGRATIONS },
  { settings: qa, schema: 'quality_platform', migrations: QA_MIGRATIONS },
  { settings: proc, schema: 'procurement_platform', migrations: PROC_MIGRATIONS },
  { settings: plan, schema: 'planning_platform', migrations: PLAN_MIGRATIONS },
] as const;

const DB = 'mom_shared_test';
const OWNER_ROLE = 'mom_shared_owner';
const SUPERUSER = `postgres://postgres:postgres@${TEST_DB_HOST}/postgres`;
const OWNER = `postgres://${OWNER_ROLE}:${OWNER_ROLE}@${TEST_DB_HOST}/${DB}`;
const url = (role: string) => `postgres://${role}:${role}@${TEST_DB_HOST}/${DB}`;
const available = await postgresAvailable(SUPERUSER);

async function superuser(statements: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: SUPERUSER });
  await client.connect();
  try {
    for (const s of statements) await client.query(s);
  } finally {
    await client.end();
  }
}

async function query(connectionString: string, statement: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return (await client.query(statement)).rows;
  } finally {
    await client.end();
  }
}

describe.skipIf(!available)('shared database (Supabase project) mode', () => {
  let db: Database;
  let app: ServiceApp;

  beforeAll(async () => {
    await superuser([
      `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`,
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER_ROLE}') THEN
           CREATE ROLE ${OWNER_ROLE} LOGIN PASSWORD '${OWNER_ROLE}' NOSUPERUSER CREATEROLE;
         END IF;
       END $$`,
      `CREATE DATABASE ${DB} OWNER ${OWNER_ROLE}`,
    ]);
    await migrate({
      ownerUrl: OWNER,
      service: org.SERVICE,
      rolePrefix: org.ROLE_PREFIX,
      platformSchema: 'organization_platform',
      migrations: ORG_MIGRATIONS,
    });
    await migrate({
      ownerUrl: OWNER,
      service: pd.SERVICE,
      rolePrefix: pd.ROLE_PREFIX,
      platformSchema: 'product_definition_platform',
      migrations: PD_MIGRATIONS,
    });
    for (const service of MODULE_B) {
      await migrate({
        ownerUrl: OWNER,
        service: service.settings.SERVICE,
        rolePrefix: service.settings.ROLE_PREFIX,
        platformSchema: service.schema,
        migrations: service.migrations,
      });
    }
    db = new Database({
      appUrl: url('organization_app'),
      systemUrl: url('organization_system'),
      platformSchema: 'organization_platform',
    });
    app = await createOrganizationApp(
      org.organizationSettings({
        databaseUrl: url('organization_app'),
        databaseSystemUrl: url('organization_system'),
        databaseOwnerUrl: OWNER,
        databasePlatformSchema: 'organization_platform',
      }),
      { db, logger: false },
    );
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (available) await superuser([`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`]);
  });

  it('migrates all services as a non-superuser and matches each model', async () => {
    const orgPlatform = platformTables('organization_platform');
    const pdPlatform = platformTables('product_definition_platform');
    const moduleB = MODULE_B.flatMap(({ schema }) => {
      const t = platformTables(schema);
      return [
        t.outboxEvent,
        t.inboxEvent,
        t.auditRecord,
        t.stateTransitionLog,
        t.idempotencyRecord,
      ];
    });
    expect(
      await verifySchema(OWNER, [
        ...PRODUCT_DEFINITION_TABLES,
        pdPlatform.outboxEvent,
        pdPlatform.inboxEvent,
        pdPlatform.auditRecord,
        pdPlatform.stateTransitionLog,
        pdPlatform.idempotencyRecord,
        orgPlatform.outboxEvent,
        orgPlatform.idempotencyRecord,
        ...RESOURCES_TABLES,
        ...PRODUCTION_TABLES,
        ...WORKFORCE_TABLES,
        ...INVENTORY_TABLES,
        ...MAINTENANCE_TABLES,
        ...QUALITY_TABLES,
        ...PROCUREMENT_TABLES,
        ...PLANNING_TABLES,
        ...moduleB,
      ]),
    ).toEqual([]);
    const schemas = (
      await query(
        OWNER,
        "SELECT nspname FROM pg_namespace WHERE nspname LIKE '%platform%' ORDER BY 1",
      )
    ).map((r) => r.nspname);
    expect(schemas).toEqual([
      'inventory_platform',
      'maintenance_platform',
      'organization_platform',
      'planning_platform',
      'procurement_platform',
      'product_definition_platform',
      'production_platform',
      'quality_platform',
      'resources_platform',
      'workforce_platform',
    ]);
    const history = (
      await query(
        OWNER,
        "SELECT tablename FROM pg_tables WHERE tablename LIKE 'mom_schema_migrations_%' ORDER BY 1",
      )
    ).map((r) => r.tablename);
    expect(history).toEqual([
      'mom_schema_migrations_inventory',
      'mom_schema_migrations_maintenance',
      'mom_schema_migrations_organization',
      'mom_schema_migrations_planning',
      'mom_schema_migrations_procurement',
      'mom_schema_migrations_product_definition',
      'mom_schema_migrations_production',
      'mom_schema_migrations_quality',
      'mom_schema_migrations_resources',
      'mom_schema_migrations_workforce',
    ]);
    // Re-running is a no-op.
    expect(
      await migrate({
        ownerUrl: OWNER,
        service: org.SERVICE,
        rolePrefix: org.ROLE_PREFIX,
        platformSchema: 'organization_platform',
        migrations: ORG_MIGRATIONS,
      }),
    ).toEqual([]);
  });

  it('provisions, serves commands and relays from the per-service platform schema', async () => {
    const { tenant } = await provisionTenant(
      OWNER,
      // The dev user `alice` (the test helpers' default) becomes the owner.
      {
        code: 'SHARED',
        name: 'Shared Mode',
        owner: { userId: nameUuid('alice'), email: 'alice@dev.local' },
      },
      { platformSchema: 'organization_platform' },
    );
    const res = await httpClient(app).post(
      '/api/v1/sites',
      { code: 'plant-01', name: 'Plant 1', time_zone: 'UTC' },
      cmdHeaders(tenant.id),
    );
    expect(res.status).toBe(201);
    const broker = new InMemoryBroker();
    // tenant created + state, owner member joined, site created + state
    expect(await new OutboxRelay(db, broker.publisher()).runOnce()).toBe(5);
    expect([...broker.topics.keys()].sort()).toEqual([
      'mom.organization.member.events.v1',
      'mom.organization.site.events.v1',
      'mom.organization.site.state.v1',
      'mom.organization.tenant.events.v1',
      'mom.organization.tenant.state.v1',
    ]);
  });

  it("denies each service's roles access to the other service's schemas", async () => {
    for (const target of ['product_definition.item', 'product_definition_platform.outbox_event']) {
      await expect(query(url('organization_app'), `SELECT 1 FROM ${target}`)).rejects.toMatchObject(
        { code: '42501' },
      );
      await expect(
        query(url('organization_system'), `SELECT 1 FROM ${target}`),
      ).rejects.toMatchObject({ code: '42501' });
    }
    await expect(
      query(url('product_definition_app'), 'SELECT 1 FROM organization.site'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('keeps the Module B services out of each other and out of the older services', async () => {
    // Each pair: a role of one service, a table of another. Reference data crosses only
    // through Kafka, never through another service's schema.
    const denied: [string, string][] = [
      ['production_app', 'resources.work_center'],
      ['production_app', 'product_definition.bom'],
      ['production_app', 'organization.site'],
      ['production_system', 'resources_platform.outbox_event'],
      ['resources_app', 'production.production_order'],
      ['resources_app', 'product_definition.item'],
      ['resources_system', 'production_platform.outbox_event'],
      ['product_definition_app', 'production.production_record'],
      ['product_definition_app', 'resources.workstation'],
      ['organization_app', 'production.work_order'],
      ['workforce_app', 'production.work_order'],
      ['workforce_app', 'organization.member'],
      ['workforce_system', 'production_platform.outbox_event'],
      ['production_app', 'workforce.employee'],
      ['resources_app', 'workforce.employee_private'],
      ['organization_app', 'workforce.attendance_event'],
      ['inventory_app', 'production.production_order'],
      ['inventory_app', 'product_definition.item'],
      ['inventory_system', 'workforce_platform.outbox_event'],
      ['production_app', 'inventory.inventory_balance'],
      ['resources_app', 'inventory.stock_movement'],
      ['workforce_app', 'inventory.inventory_ledger_entry'],
      ['maintenance_app', 'inventory.inventory_balance'],
      ['maintenance_app', 'workforce.employee'],
      ['maintenance_app', 'resources.machine'],
      ['maintenance_system', 'inventory_platform.outbox_event'],
      ['inventory_app', 'maintenance.work_order'],
      ['resources_app', 'maintenance.downtime_event'],
      ['workforce_app', 'maintenance.labor_entry'],
      ['quality_app', 'inventory.inventory_lot'],
      ['quality_app', 'production.production_order'],
      ['quality_app', 'maintenance.work_order'],
      ['quality_system', 'inventory_platform.outbox_event'],
      ['inventory_app', 'quality.batch_quality'],
      ['inventory_system', 'quality_platform.outbox_event'],
      ['production_app', 'quality.inspection'],
      ['procurement_app', 'inventory.stock_movement'],
      ['procurement_app', 'quality.inspection'],
      ['procurement_system', 'inventory_platform.outbox_event'],
      ['inventory_app', 'procurement.purchase_order'],
      ['inventory_system', 'procurement_platform.outbox_event'],
      ['quality_app', 'procurement.supplier'],
      ['planning_app', 'production.production_order'],
      ['planning_app', 'inventory.inventory_balance'],
      ['planning_system', 'procurement_platform.outbox_event'],
      ['production_app', 'planning.production_schedule'],
      ['procurement_system', 'planning_platform.outbox_event'],
    ];
    for (const [role, table] of denied) {
      await expect(
        query(url(role), `SELECT 1 FROM ${table}`),
        `${role} → ${table}`,
      ).rejects.toMatchObject({ code: '42501' });
    }
    // Each service still reads its own schema (RLS hides rows without a tenant context).
    expect(await query(url('production_app'), 'SELECT 1 FROM production.production_order')).toEqual(
      [],
    );
    expect(await query(url('resources_app'), 'SELECT 1 FROM resources.work_center')).toEqual([]);
    expect(await query(url('workforce_app'), 'SELECT 1 FROM workforce.employee')).toEqual([]);
    expect(await query(url('inventory_app'), 'SELECT 1 FROM inventory.inventory_balance')).toEqual(
      [],
    );
    expect(await query(url('maintenance_app'), 'SELECT 1 FROM maintenance.work_order')).toEqual([]);
    expect(await query(url('quality_app'), 'SELECT 1 FROM quality.inspection')).toEqual([]);
    expect(await query(url('procurement_app'), 'SELECT 1 FROM procurement.purchase_order')).toEqual(
      [],
    );
    expect(await query(url('planning_app'), 'SELECT 1 FROM planning.production_schedule')).toEqual(
      [],
    );
  });
});
