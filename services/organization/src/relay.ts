/** Outbox → Kafka relay process for organization-service. */
import { runRelay } from '@mom/service-kit';
import { organizationSettings } from './settings';

await runRelay(organizationSettings());
