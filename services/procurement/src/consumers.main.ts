/** Consumer process for procurement-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { procurementSettings } from './settings';

await runConsumers(procurementSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
