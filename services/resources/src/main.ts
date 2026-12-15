/**
 * resources-service API process (production lines, work centers, workstations).
 *
 *   pnpm --filter @mom/resources-service dev   (watch mode, :8103)
 *   node dist/main.js                           (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createResourcesApp } from './app';
import { resourcesSettings } from './settings';

const settings = resourcesSettings();
await listen(await createResourcesApp(settings), settings);
