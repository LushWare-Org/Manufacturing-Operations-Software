/** Consumer process for planning-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { planningSettings } from './settings';

await runConsumers(planningSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
