/**
 * Every process of product-definition-service in one container (the image's default command):
 * migrations, API, outbox relay, event consumers. See runService for
 * MOM_MIGRATE_ON_START and MOM_PROCESSES.
 */
import { runService } from '@mom/service-kit';
import { createProductDefinitionApp } from './app';
import { buildConsumers } from './consumers';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, productDefinitionSettings } from './settings';

await runService({
  settings: productDefinitionSettings(),
  rolePrefix: ROLE_PREFIX,
  migrations: MIGRATIONS,
  createApp: createProductDefinitionApp,
  consumers: (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }),
});
