/** Outbox → Kafka relay process for workflow-service. */
import { runRelay } from '@mom/service-kit';
import { workflowSettings } from './settings';

await runRelay(workflowSettings());
