/** Outbox → Kafka relay process for cost-performance-service. */
import { runRelay } from '@mom/service-kit';
import { costPerformanceSettings } from './settings';

await runRelay(costPerformanceSettings());
