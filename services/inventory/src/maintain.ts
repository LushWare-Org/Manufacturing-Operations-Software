/**
 * Maintenance process for inventory-service: reservation expiry, lot expiry warnings and auto-block,
 * and the ledger / balance reconciliation check. Runs every
 * MAINTENANCE_INTERVAL_SECONDS (default 300), or once with `--once` (cron / Kubernetes job).
 */
import { Database, stopSignal } from '@mom/service-kit';
import { runInventoryMaintenance } from './application/maintenance';
import { inventorySettings } from './settings';

const settings = inventorySettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.MAINTENANCE_INTERVAL_SECONDS ?? 300) * 1000;
const signal = stopSignal();

try {
  do {
    try {
      const result = await runInventoryMaintenance(db, new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('inventory maintenance failed', error);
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
