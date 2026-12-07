import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ConfigController } from './api/config.controller';
import { CorrectiveController } from './api/corrective.controller';
import { PreventiveController } from './api/preventive.controller';
import { ReportsController } from './api/reports.controller';
import { WorkOrdersController } from './api/work-orders.controller';
import { ASSIGNMENT_COMMANDS } from './application/assignments';
import { BREAKDOWN_COMMANDS } from './application/breakdowns';
import { CATALOG_COMMANDS } from './application/catalog';
import { PERMISSIONS } from './application/common';
import { COST_COMMANDS } from './application/costs';
import { DOWNTIME_COMMANDS } from './application/downtime';
import { MATERIAL_COMMANDS } from './application/materials';
import { PREVENTIVE_COMMANDS } from './application/preventive';
import { TASK_COMMANDS } from './application/tasks';
import { WORK_ORDER_COMMANDS } from './application/work-orders';

export const MAINTENANCE_COMMANDS = [
  ...CATALOG_COMMANDS,
  ...WORK_ORDER_COMMANDS,
  ...TASK_COMMANDS,
  ...ASSIGNMENT_COMMANDS,
  ...MATERIAL_COMMANDS,
  ...PREVENTIVE_COMMANDS,
  ...BREAKDOWN_COMMANDS,
  ...DOWNTIME_COMMANDS,
  ...COST_COMMANDS,
];

export function createMaintenanceApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'maintenance-service',
    slug: 'maintenance',
    permissionPrefix: 'maintenance',
    controllers: [
      ConfigController,
      WorkOrdersController,
      PreventiveController,
      CorrectiveController,
      ReportsController,
    ],
    commands: MAINTENANCE_COMMANDS,
    // Plant-owned tables: commands run in the plants where the caller can read work orders.
    sitePermission: PERMISSIONS.WO_READ,
    ...overrides,
  });
}
