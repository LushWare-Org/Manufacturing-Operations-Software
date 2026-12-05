import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { CATALOG_CONTROLLERS } from './api/catalogs.controller';
import { MachinesController } from './api/machines.controller';
import { ResourcesController } from './api/resources.controller';
import { SensorsController } from './api/sensors.controller';
import { PERMISSIONS, RESOURCES_COMMANDS } from './application/commands';
import { MACHINE_COMMANDS } from './application/machine-commands';
import { SENSOR_COMMANDS } from './application/sensor-commands';

export function createResourcesApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'resources-service',
    slug: 'resources',
    permissionPrefix: 'resources',
    controllers: [
      ResourcesController,
      ...CATALOG_CONTROLLERS,
      MachinesController,
      SensorsController,
    ],
    commands: [...RESOURCES_COMMANDS, ...MACHINE_COMMANDS, ...SENSOR_COMMANDS],
    // Plant-owned tables: commands default to the work-center read scope.
    sitePermission: PERMISSIONS.WORK_CENTER_READ,
    ...overrides,
  });
}
