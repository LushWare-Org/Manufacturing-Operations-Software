/** Outbox → Kafka relay process for resources-service. */
import { runRelay } from '@mom/service-kit';
import { resourcesSettings } from './settings';

await runRelay(resourcesSettings());
