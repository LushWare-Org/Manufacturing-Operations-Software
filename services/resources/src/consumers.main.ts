/** Consumer process for resources-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { resourcesSettings } from './settings';

await runConsumers(resourcesSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
