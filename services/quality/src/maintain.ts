/** Maintenance process of quality-service on its own (see ./jobs). `--once` runs a single pass. */
import { runMaintenance } from '@mom/service-kit';
import { MAINTENANCE_JOB } from './jobs';
import { qualitySettings } from './settings';

await runMaintenance(qualitySettings(), MAINTENANCE_JOB, { once: process.argv.includes('--once') });
