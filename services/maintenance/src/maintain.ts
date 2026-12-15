/** Maintenance process of maintenance-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { maintenanceSettings } from './settings';

await runMaintenance(maintenanceSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
