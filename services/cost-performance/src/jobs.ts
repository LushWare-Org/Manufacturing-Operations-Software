/**
 * Maintenance process for cost-performance-service: the recalculation queue, rolling machine-day
 * performance, open downtime and threshold events. Runs every MAINTENANCE_INTERVAL_SECONDS (default
 * 60), or once with `node dist/maintain.js --once` (cron / Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runCostPerformanceMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 60,
  run: runCostPerformanceMaintenance,
};
