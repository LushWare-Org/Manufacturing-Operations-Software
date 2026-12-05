/** Consumer process for workforce-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { workforceSettings } from './settings';

await runConsumers(workforceSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
