/**
 * Maintenance process for inventory-service: reservation expiry, lot expiry warnings and
 * auto-block, and the ledger / balance reconciliation check. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `node dist/maintain.js --once` (cron /
 * Kubernetes job).
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runInventoryMaintenance } from './application/maintenance';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 300,
  run: runInventoryMaintenance,
};
