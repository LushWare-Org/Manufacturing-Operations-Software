/**
 * production-service API process (production orders, work orders, records, WIP).
 *
 *   pnpm --filter @mom/production-service dev   (watch mode, :8104)
 *   node dist/main.js                           (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createProductionApp } from './app';
import { productionSettings } from './settings';

const settings = productionSettings();
await listen(await createProductionApp(settings), settings);
