/** Consumer process for quality-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { qualitySettings } from './settings';

await runConsumers(qualitySettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
