/**
 * Maintenance process for procurement-service: posting retries, approval escalation, RFQ closing,
 * delivery delay flags and certificate expiry. Runs every MAINTENANCE_INTERVAL_SECONDS (default
 * 300), or once with `node dist/maintain.js --once` (cron / Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runProcurementMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 300,
  run: runProcurementMaintenance,
};
