/**
 * Cross-service flow over real Kafka (docker compose Redpanda):
 *
 *   POST /api/v1/sites (organization) → outbox → relay → mom.organization.site.state.v1
 *     → product-definition consumer (inbox, RLS) → product_definition.site_ref
 *
 * Skipped when Kafka or Postgres is not reachable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { uuid7 } from '@mom/kernel';
import {
  Database,
  KafkaPublisher,
  nameUuid,
  KafkaSource,
  OutboxRelay,
  ensureTopics,
  kafkaAvailable,
  type ServiceApp,
} from '@mom/service-kit';
import {
  TEST_KAFKA,
  cmdHeaders,
  eventually,
  httpClient,
  migrateFresh,
  postgresAvailable,
  serviceTestDbUrls,
} from '@mom/service-kit/testing';
import { createOrganizationApp } from '@mom/organization-service/app';
import { MIGRATIONS as ORG_MIGRATIONS } from '@mom/organization-service/migrations';
import { provisionTenant } from '@mom/organization-service/provisioning';
import * as org from '@mom/organization-service/settings';
import { buildConsumers } from '@mom/product-definition-service/consumers';
import { siteRefTable } from '@mom/product-definition-service/tables';
import { MIGRATIONS as PD_MIGRATIONS } from '@mom/product-definition-service/migrations';
import * as pd from '@mom/product-definition-service/settings';

const ORG = serviceTestDbUrls(org.DATABASE, org.ROLE_PREFIX);
const PD = serviceTestDbUrls(pd.DATABASE, pd.ROLE_PREFIX);
const available = (await kafkaAvailable(TEST_KAFKA)) && (await postgresAvailable(ORG.owner));

describe.skipIf(!available)('site reference data flows between services over Kafka', () => {
  let orgDb: Database;
  let pdDb: Database;
  let app: ServiceApp;
  let publisher: KafkaPublisher;
  const stop = new AbortController();
  let consuming: Promise<void>;

  beforeAll(async () => {
    await migrateFresh({
      ownerUrl: ORG.owner,
      service: org.SERVICE,
      rolePrefix: org.ROLE_PREFIX,
      schemas: org.SCHEMAS,
      migrations: ORG_MIGRATIONS,
    });
    await migrateFresh({
      ownerUrl: PD.owner,
      service: pd.SERVICE,
      rolePrefix: pd.ROLE_PREFIX,
      schemas: pd.SCHEMAS,
      migrations: PD_MIGRATIONS,
    });
    orgDb = new Database({ appUrl: ORG.app, systemUrl: ORG.system });
    pdDb = new Database({ appUrl: PD.app, systemUrl: PD.system });
    app = await createOrganizationApp(
      org.organizationSettings({
        databaseUrl: ORG.app,
        databaseSystemUrl: ORG.system,
        databaseOwnerUrl: ORG.owner,
      }),
      { db: orgDb, logger: false },
    );
    publisher = new KafkaPublisher(TEST_KAFKA, 'e2e-organization-relay');
    await ensureTopics(TEST_KAFKA, [
      'mom.organization.site.state.v1',
      'mom.organization.site.events.v1',
    ]);

    const [consumer] = buildConsumers(pdDb, { dlqPublisher: publisher });
    // A fresh consumer group per run, so earlier runs' offsets never hide messages.
    const source = new KafkaSource(TEST_KAFKA, `e2e-${uuid7()}`);
    consuming = consumer!.run(source, stop.signal);
  });

  afterAll(async () => {
    stop.abort();
    await consuming?.catch(() => undefined);
    await publisher?.close();
    await app?.close();
    await orgDb?.close();
    await pdDb?.close();
  });

  it('a site created in organization appears in product-definition, and status changes follow', async () => {
    // The dev user `alice` (the test helpers' default) becomes the owner.
    const { tenant } = await provisionTenant(ORG.owner, {
      code: `E2E-${Date.now()}`,
      name: 'E2E',
      owner: { userId: nameUuid('alice'), email: 'alice@dev.local' },
    });
    const client = httpClient(app);
    const created = await client.post(
      '/api/v1/sites',
      { code: 'plant-e2e', name: 'E2E Plant', time_zone: 'Asia/Colombo' },
      cmdHeaders(tenant.id),
    );
    expect(created.status).toBe(201);
    const relay = new OutboxRelay(orgDb, publisher);
    expect(await relay.runOnce()).toBeGreaterThanOrEqual(2);

    const lookup = () =>
      pdDb.tenantTx(tenant.id, async (tx) => {
        const [row] = await tx
          .select()
          .from(siteRefTable)
          .where(eq(siteRefTable.id, created.body.id));
        return row;
      });
    const ref = await eventually(lookup, 45_000);
    expect(ref).toMatchObject({
      code: 'PLANT-E2E',
      status: 'active',
      version: 1,
      timeZone: 'Asia/Colombo',
    });

    await client.post(
      `/api/v1/sites/${created.body.id}/deactivate`,
      {},
      cmdHeaders(tenant.id, { 'if-match': '"1"' }),
    );
    await relay.runOnce();
    const updated = await eventually(async () => {
      const row = await lookup();
      return row?.version === 2 ? row : null;
    }, 45_000);
    expect(updated.status).toBe('inactive');
  });
});
