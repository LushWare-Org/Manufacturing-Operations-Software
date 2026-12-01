/** Outbox → Kafka relay process for product-definition-service. */
import { runRelay } from '@mom/service-kit';
import { productDefinitionSettings } from './settings';

await runRelay(productDefinitionSettings());
