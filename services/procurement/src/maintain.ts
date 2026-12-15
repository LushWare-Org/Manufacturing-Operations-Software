/** Maintenance process of procurement-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { procurementSettings } from './settings';

await runMaintenance(procurementSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
