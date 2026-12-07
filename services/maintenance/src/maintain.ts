/**
 * Scheduler process for maintenance-service (plan §4.2): generates preventive occurrences and work
 * orders that are due, and flags overdue occurrences. Runs every SCHEDULER_INTERVAL_SECONDS
 * (default 300), or once with `--once` (cron / Kubernetes job). Each schedule is evaluated in its
 * own transaction with SKIP LOCKED, so parallel runners and failures stay isolated.
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runPreventiveScheduler } from './application/preventive';
import { maintenanceSettings } from './settings';

const settings = maintenanceSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.SCHEDULER_INTERVAL_SECONDS ?? 300) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runPreventiveScheduler(db, new Date());
      console.log(`${settings.serviceName} scheduler`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('maintenance scheduler failed', error);
      if (once) process.exitCode = 1;
    }
    if (!once) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  } while (!once && !signal.aborted);
} finally {
  await db.close();
}
