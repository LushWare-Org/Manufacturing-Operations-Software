import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ItemsController } from './api/items.controller';
import { PRODUCT_DEFINITION_COMMANDS } from './application/items';

export function createProductDefinitionApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'product-definition-service',
    slug: 'product-definition',
    permissionPrefix: 'product_definition',
    controllers: [ItemsController],
    commands: PRODUCT_DEFINITION_COMMANDS,
    ...overrides,
  });
}
