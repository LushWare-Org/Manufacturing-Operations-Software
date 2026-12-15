/** Maintenance process of workflow-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { workflowSettings } from './settings';

await runMaintenance(workflowSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
