/** Outbox → Kafka relay process for maintenance-service. */
import { runRelay } from '@mom/service-kit';
import { maintenanceSettings } from './settings';

await runRelay(maintenanceSettings());
