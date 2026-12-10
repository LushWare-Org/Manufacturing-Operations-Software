/**
 * Maintenance process for planning-service: queued scheduling runs, priority escalation,
 * material and resource risk on published schedules, delays. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 60), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runPlanningMaintenance } from './application/maintenance';
import { planningSettings } from './settings';

const settings = planningSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 60) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runPlanningMaintenance(db, new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('planning maintenance failed', error);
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
