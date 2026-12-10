/**
 * Maintenance process for workflow-service: due approval tasks, reminders,
 * escalations, wait timers, exception SLAs, instance recovery and delegation expiry. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 60), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runWorkflowMaintenance } from './application/maintenance';
import { workflowSettings } from './settings';

const settings = workflowSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 60) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runWorkflowMaintenance(db, new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('workflow maintenance failed', error);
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
