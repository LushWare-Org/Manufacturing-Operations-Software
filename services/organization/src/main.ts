/**
 * organization-service API process.
 *
 *   pnpm --filter @mom/organization-service dev       (watch mode, :8101)
 *   node dist/main.js                                  (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createOrganizationApp } from './app';
import { organizationSettings } from './settings';

const settings = organizationSettings();
await listen(await createOrganizationApp(settings), settings);
