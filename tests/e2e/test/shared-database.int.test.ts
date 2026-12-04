/**
 * Supabase "shared project" mode (docs/runbooks/supabase.md, option A), simulated
 * on the local Postgres:
 *
 * - one database for both services, migrated by a NON-superuser owner (like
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

  it('migrates both services as a non-superuser and matches each model', async () => {
    const orgPlatform = platformTables('organization_platform');
    const pdPlatform = platformTables('product_definition_platform');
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
      ]),
    ).toEqual([]);
    const schemas = (
      await query(
        OWNER,
        "SELECT nspname FROM pg_namespace WHERE nspname LIKE '%platform%' ORDER BY 1",
      )
    ).map((r) => r.nspname);
    expect(schemas).toEqual(['organization_platform', 'product_definition_platform']);
    const history = (
      await query(
        OWNER,
        "SELECT tablename FROM pg_tables WHERE tablename LIKE 'mom_schema_migrations_%' ORDER BY 1",
      )
    ).map((r) => r.tablename);
    expect(history).toEqual([
      'mom_schema_migrations_organization',
      'mom_schema_migrations_product_definition',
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
    expect(await new OutboxRelay(db, broker.publisher()).runOnce()).toBe(4);
    expect([...broker.topics.keys()].sort()).toEqual([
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
});
