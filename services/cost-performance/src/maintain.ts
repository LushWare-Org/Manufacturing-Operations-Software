/** Maintenance process of cost-performance-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { costPerformanceSettings } from './settings';

await runMaintenance(costPerformanceSettings(), MAINTENANCE_JOB, {
  once: process.argv.includes('--once'),
});
