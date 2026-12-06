import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { CatalogController } from './api/catalog.controller';
import { OperationsController } from './api/operations.controller';
import { ReportsController } from './api/reports.controller';
import { StockController } from './api/stock.controller';
import { ADJUSTMENT_COMMANDS } from './application/adjustments';
import { CATALOG_COMMANDS } from './application/catalog';
import { PERMISSIONS } from './application/common';
import { CONSUMPTION_COMMANDS } from './application/consumption';
import { LOT_COMMANDS } from './application/lots';
import { MOVEMENT_COMMANDS } from './application/movements';
import { RESERVATION_COMMANDS } from './application/reservations';
import { WAREHOUSE_COMMANDS } from './application/warehouses';

export const INVENTORY_COMMANDS = [
  ...CATALOG_COMMANDS,
  ...WAREHOUSE_COMMANDS,
  ...MOVEMENT_COMMANDS,
  ...LOT_COMMANDS,
  ...RESERVATION_COMMANDS,
  ...CONSUMPTION_COMMANDS,
  ...ADJUSTMENT_COMMANDS,
];

export function createInventoryApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'inventory-service',
    slug: 'inventory',
    permissionPrefix: 'inventory',
    controllers: [CatalogController, StockController, OperationsController, ReportsController],
    commands: INVENTORY_COMMANDS,
    // Plant-owned tables: commands run in the plants where the caller can read stock.
    sitePermission: PERMISSIONS.STOCK_READ,
    ...overrides,
  });
}
