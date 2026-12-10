/** Consumer process for organization-service (workflow notifications → inbox). */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { organizationSettings } from './settings';

await runConsumers(organizationSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
