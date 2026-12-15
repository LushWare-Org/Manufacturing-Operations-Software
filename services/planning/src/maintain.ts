/** Maintenance process of planning-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { planningSettings } from './settings';

await runMaintenance(planningSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
