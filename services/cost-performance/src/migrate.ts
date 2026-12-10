/** Apply pending migrations (run before deploying a new API version). */
import { runMigrations } from '@mom/service-kit';
import { MIGRATIONS } from './migrations';
import { ROLE_PREFIX, costPerformanceSettings } from './settings';

await runMigrations(costPerformanceSettings(), { rolePrefix: ROLE_PREFIX, migrations: MIGRATIONS });
