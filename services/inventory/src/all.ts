/**
 * Every process of inventory-service in one container (the image's default command):
 * migrations, API, outbox relay, event consumers and maintenance. See runService for
 * MOM_MIGRATE_ON_START and MOM_PROCESSES.
 */
import { runService } from '@mom/service-kit';
import { createInventoryApp } from './app';
import { buildConsumers } from './consumers';
import { MAINTENANCE_JOB } from './jobs';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, inventorySettings } from './settings';

await runService({
  settings: inventorySettings(),
  rolePrefix: ROLE_PREFIX,
  migrations: MIGRATIONS,
  createApp: createInventoryApp,
  consumers: (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }),
  maintenance: MAINTENANCE_JOB,
});
