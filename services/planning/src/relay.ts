/** Outbox → Kafka relay process for planning-service. */
import { runRelay } from '@mom/service-kit';
import { planningSettings } from './settings';

await runRelay(planningSettings());
