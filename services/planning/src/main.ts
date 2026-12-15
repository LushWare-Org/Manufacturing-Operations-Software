/**
 * planning-service API process (production plans, capacity, availability, material readiness,
 * scheduling runs, schedules, revisions, priorities, exceptions and reports).
 *
 *   pnpm --filter @mom/planning-service dev   (watch mode, :8110)
 *   node dist/main.js                          (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createPlanningApp } from './app';
import { planningSettings } from './settings';

const settings = planningSettings();
await listen(await createPlanningApp(settings), settings);
