/**
 * Telemetry maintenance process for resources-service: runs the maintenance pass every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `node dist/maintain.js --once` (cron /
 * Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runTelemetryMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'telemetry maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 300,
  run: runTelemetryMaintenance,
};
