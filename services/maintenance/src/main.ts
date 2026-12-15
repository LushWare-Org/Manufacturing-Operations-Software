/**
 * maintenance-service API process (work orders, preventive maintenance, breakdowns, downtime,
 * labour, spare parts and costs).
 *
 *   pnpm --filter @mom/maintenance-service dev   (watch mode, :8107)
 *   node dist/main.js                             (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createMaintenanceApp } from './app';
import { maintenanceSettings } from './settings';

const settings = maintenanceSettings();
await listen(await createMaintenanceApp(settings), settings);
