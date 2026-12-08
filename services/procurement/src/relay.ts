/** Outbox → Kafka relay process for procurement-service. */
import { runRelay } from '@mom/service-kit';
import { procurementSettings } from './settings';

await runRelay(procurementSettings());
