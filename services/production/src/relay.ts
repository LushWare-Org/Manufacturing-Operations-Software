/** Outbox → Kafka relay process for production-service. */
import { runRelay } from '@mom/service-kit';
import { productionSettings } from './settings';

await runRelay(productionSettings());
