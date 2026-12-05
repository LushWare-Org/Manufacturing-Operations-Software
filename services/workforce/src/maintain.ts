/**
 * Maintenance process for workforce-service: shift instance generation, roster rebuild,
 * attendance reconciliation, certification expiry and skill lapse. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runWorkforceMaintenance } from './application/maintenance';
import { workforceSettings } from './settings';

const settings = workforceSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 300) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runWorkforceMaintenance(db, new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('workforce maintenance failed', error);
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
