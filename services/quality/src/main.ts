/**
 * quality-service API process (inspection plans, inspections, defects, non-conformances, CAPA,
 * batch quality, approvals and reports).
 *
 *   pnpm --filter @mom/quality-service dev   (watch mode, :8108)
 *   node dist/main.js                         (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createQualityApp } from './app';
import { qualitySettings } from './settings';

const settings = qualitySettings();
await listen(await createQualityApp(settings), settings);
