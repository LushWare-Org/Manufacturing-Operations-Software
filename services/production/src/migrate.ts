/** Apply pending migrations (run before deploying a new API version). */
import { runMigrations } from '@mom/service-kit';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, productionSettings } from './settings';

await runMigrations(productionSettings(), { rolePrefix: ROLE_PREFIX, migrations: MIGRATIONS });
