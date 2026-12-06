/** Apply pending migrations (run before deploying a new API version). */
import { runMigrations } from '@mom/service-kit';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, inventorySettings } from './settings';

await runMigrations(inventorySettings(), { rolePrefix: ROLE_PREFIX, migrations: MIGRATIONS });
