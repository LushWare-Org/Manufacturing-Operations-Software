/**
 * Maintenance process for planning-service: queued scheduling runs, priority escalation, material
 * and resource risk on published schedules, delays. Runs every MAINTENANCE_INTERVAL_SECONDS
 * (default 60), or once with `node dist/maintain.js --once` (cron / Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runPlanningMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 60,
  run: runPlanningMaintenance,
};
