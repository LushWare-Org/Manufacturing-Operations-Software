/** Consumer process for production-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { productionSettings } from './settings';

await runConsumers(productionSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
