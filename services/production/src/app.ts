import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ExecutionController } from './api/execution.controller';
import { OrdersController } from './api/orders.controller';
import { PERMISSIONS } from './application/common';
import { ORDER_COMMANDS } from './application/orders';
import { PutProductionPolicy, ReleaseRequestAction } from './application/release-approval';
import { WORK_ORDER_COMMANDS } from './application/work-orders';

export function createProductionApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'production-service',
    slug: 'production',
    permissionPrefix: 'production',
    controllers: [OrdersController, ExecutionController],
    commands: [
      ...ORDER_COMMANDS,
      ...WORK_ORDER_COMMANDS,
      PutProductionPolicy,
      ReleaseRequestAction,
    ],
    // Plant-owned tables: commands run in the plants where the caller may read orders.
    sitePermission: PERMISSIONS.ORDER_READ,
    ...overrides,
  });
}
