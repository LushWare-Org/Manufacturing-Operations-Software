import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { SitesController } from './api/sites.controller';
import { ORGANIZATION_COMMANDS } from './application/commands';

export function createOrganizationApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'organization-service',
    slug: 'organization',
    permissionPrefix: 'organization',
    controllers: [SitesController],
    commands: ORGANIZATION_COMMANDS,
    ...overrides,
  });
}
