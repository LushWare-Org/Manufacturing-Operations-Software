/**
 * Scheduler process for maintenance-service (plan §4.2): generates preventive occurrences and work
 * orders that are due, and flags overdue occurrences. Runs every SCHEDULER_INTERVAL_SECONDS
 * (default 300), or once with `node dist/maintain.js --once` (cron / Kubernetes job). Each schedule
 * is evaluated in its own transaction with SKIP LOCKED, so parallel runners and failures stay
 * isolated.
 */
import type { MaintenanceJob } from '@mom/service-kit';
import { runPreventiveScheduler } from './application/preventive';

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'scheduler',
  intervalEnv: 'SCHEDULER_INTERVAL_SECONDS',
  defaultIntervalSeconds: 300,
  run: runPreventiveScheduler,
};
