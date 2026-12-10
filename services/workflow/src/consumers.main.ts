/** Consumer process for workflow-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { workflowSettings } from './settings';

await runConsumers(workflowSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
