/**
 * cost-performance-service API process (production costs, rates, machine performance, OEE,
 * downtime, maintenance and quality loss costs, allocation, adjustments, periods, analytics).
 *
 *   pnpm --filter @mom/cost-performance-service dev   (watch mode, :8112)
 *   node dist/main.js                                  (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createCostPerformanceApp } from './app';
import { costPerformanceSettings } from './settings';

const settings = costPerformanceSettings();
await listen(await createCostPerformanceApp(settings), settings);
