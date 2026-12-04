import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { BomsController } from './api/boms.controller';
import { ItemsController } from './api/items.controller';
import { RoutingsController } from './api/routings.controller';
import { BOM_COMMANDS } from './application/boms';
import { PRODUCT_DEFINITION_COMMANDS } from './application/items';
import { ROUTING_COMMANDS } from './application/routings';

export function createProductDefinitionApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'product-definition-service',
    slug: 'product-definition',
    permissionPrefix: 'product_definition',
    controllers: [ItemsController, BomsController, RoutingsController],
    commands: [...PRODUCT_DEFINITION_COMMANDS, ...BOM_COMMANDS, ...ROUTING_COMMANDS],
    ...overrides,
  });
}
