/** Outbox → Kafka relay process for workforce-service. */
import { runRelay } from '@mom/service-kit';
import { workforceSettings } from './settings';

await runRelay(workforceSettings());
