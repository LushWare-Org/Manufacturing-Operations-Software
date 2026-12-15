/**
 * inventory-service API process (stock ledger, warehouses, lots, reservations, consumption).
 *
 *   pnpm --filter @mom/inventory-service dev   (watch mode, :8106)
 *   node dist/main.js                           (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createInventoryApp } from './app';
import { inventorySettings } from './settings';

const settings = inventorySettings();
await listen(await createInventoryApp(settings), settings);
