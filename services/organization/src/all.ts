/**
 * Every process of organization-service in one container (the image's default command):
 * migrations, API, outbox relay, event consumers. See runService for
 * MOM_MIGRATE_ON_START and MOM_PROCESSES.
 */
import { runService } from '@mom/service-kit';
import { createOrganizationApp } from './app';
import { buildConsumers } from './consumers';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, organizationSettings } from './settings';

await runService({
  settings: organizationSettings(),
  rolePrefix: ROLE_PREFIX,
  migrations: MIGRATIONS,
  createApp: createOrganizationApp,
  consumers: (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }),
});
