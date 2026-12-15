/**
 * product-definition-service API process.
 *
 *   pnpm --filter @mom/product-definition-service dev   (watch mode, :8102)
 *   node dist/main.js                                    (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createProductDefinitionApp } from './app';
import { productDefinitionSettings } from './settings';

const settings = productDefinitionSettings();
await listen(await createProductDefinitionApp(settings), settings);
