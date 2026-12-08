/**
 * Maintenance process for procurement-service: posting retries, approval escalation,
 * RFQ closing, delivery delay flags and certificate expiry. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runProcurementMaintenance } from './application/maintenance';
import { procurementSettings } from './settings';

const settings = procurementSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 300) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runProcurementMaintenance(db, new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('procurement maintenance failed', error);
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
