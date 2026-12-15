/**
 * Maintenance process for workflow-service: due approval tasks, reminders, escalations, wait
 * timers, exception SLAs, instance recovery and delegation expiry. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 60), or once with `node dist/maintain.js --once` (cron /
 * Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runWorkflowMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 60,
  run: runWorkflowMaintenance,
};
