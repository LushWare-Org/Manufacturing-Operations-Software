/** Maintenance process of inventory-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { inventorySettings } from './settings';

await runMaintenance(inventorySettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
