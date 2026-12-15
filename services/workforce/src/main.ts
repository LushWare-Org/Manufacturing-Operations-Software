/**
 * workforce-service API process (employees, skills, shifts, attendance, assignments).
 *
 *   pnpm --filter @mom/workforce-service dev   (watch mode, :8105)
 *   node dist/main.js                           (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createWorkforceApp } from './app';
import { workforceSettings } from './settings';

const settings = workforceSettings();
await listen(await createWorkforceApp(settings), settings);
