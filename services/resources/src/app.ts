import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ResourcesController } from './api/resources.controller';
import { PERMISSIONS, RESOURCES_COMMANDS } from './application/commands';

export function createResourcesApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'resources-service',
    slug: 'resources',
    permissionPrefix: 'resources',
    controllers: [ResourcesController],
    commands: RESOURCES_COMMANDS,
    // Plant-owned tables: commands default to the work-center read scope.
    sitePermission: PERMISSIONS.WORK_CENTER_READ,
    ...overrides,
  });
}
