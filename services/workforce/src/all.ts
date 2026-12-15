/**
 * Every process of workforce-service in one container (the image's default command):
 * migrations, API, outbox relay, event consumers and maintenance. See runService for
 * MOM_MIGRATE_ON_START and MOM_PROCESSES.
 */
import { runService } from '@mom/service-kit';
import { createWorkforceApp } from './app';
import { buildConsumers } from './consumers';
import { MAINTENANCE_JOB } from './jobs';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, workforceSettings } from './settings';

await runService({
  settings: workforceSettings(),
  rolePrefix: ROLE_PREFIX,
  migrations: MIGRATIONS,
  createApp: createWorkforceApp,
  consumers: (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }),
  maintenance: MAINTENANCE_JOB,
});
