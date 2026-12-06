/** Consumer process for inventory-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { inventorySettings } from './settings';

await runConsumers(inventorySettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
