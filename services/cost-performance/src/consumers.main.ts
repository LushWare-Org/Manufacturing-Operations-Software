/** Consumer process for cost-performance-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { costPerformanceSettings } from './settings';

await runConsumers(costPerformanceSettings(), (db, dlq) =>
  buildConsumers(db, { dlqPublisher: dlq }),
);
