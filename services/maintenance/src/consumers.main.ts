/** Consumer process for maintenance-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { maintenanceSettings } from './settings';

await runConsumers(maintenanceSettings(), (db, dlq) => buildConsumers(db, { dlqPublisher: dlq }));
