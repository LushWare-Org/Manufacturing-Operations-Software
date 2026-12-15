/**
 * procurement-service API process (suppliers, requisitions, RFQs and quotations, approvals,
 * purchase orders, supplier deliveries, goods receipts and reports).
 *
 *   pnpm --filter @mom/procurement-service dev   (watch mode, :8109)
 *   node dist/main.js                             (API only; the container runs dist/all.js)
 */
import { listen } from '@mom/service-kit';
import { createProcurementApp } from './app';
import { procurementSettings } from './settings';

const settings = procurementSettings();
await listen(await createProcurementApp(settings), settings);
