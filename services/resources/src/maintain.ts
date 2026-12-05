/**
 * Telemetry maintenance process for resources-service: runs the maintenance pass every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runTelemetryMaintenance } from './application/maintenance';
import { resourcesSettings } from './settings';

const settings = resourcesSettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 300) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runTelemetryMaintenance(db, new Date());
      console.log(`${settings.serviceName} telemetry maintenance`, JSON.stringify(result));
    } catch (error) {
      console.error('telemetry maintenance failed', error);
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
