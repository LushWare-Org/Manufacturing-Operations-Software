/** Maintenance process of resources-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { resourcesSettings } from './settings';

await runMaintenance(resourcesSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
