/** Maintenance process of workforce-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { workforceSettings } from './settings';

await runMaintenance(workforceSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
