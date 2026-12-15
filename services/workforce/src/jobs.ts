/**
 * Maintenance process for workforce-service: shift instance generation, roster rebuild, attendance
 * reconciliation, certification expiry and skill lapse. Runs every MAINTENANCE_INTERVAL_SECONDS
 * (default 300), or once with `node dist/maintain.js --once` (cron / Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runWorkforceMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 300,
  run: runWorkforceMaintenance,
};
