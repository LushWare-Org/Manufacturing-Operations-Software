/** Outbox → Kafka relay process for quality-service. */
import { runRelay } from '@mom/service-kit';
import { qualitySettings } from './settings';

await runRelay(qualitySettings());
