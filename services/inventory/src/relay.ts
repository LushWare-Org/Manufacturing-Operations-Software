/** Outbox → Kafka relay process for inventory-service. */
import { runRelay } from '@mom/service-kit';
import { inventorySettings } from './settings';

await runRelay(inventorySettings());
