/** Consumer process for product-definition-service. */
import { runConsumers } from '@mom/service-kit';
import { buildConsumers } from './consumers';
import { productDefinitionSettings } from './settings';

await runConsumers(productDefinitionSettings(), (db, dlq) =>
  buildConsumers(db, { dlqPublisher: dlq }),
);
