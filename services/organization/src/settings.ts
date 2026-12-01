import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'organization';
export const DATABASE = 'mom_organization';
export const ROLE_PREFIX = 'organization';
export const SCHEMAS = ['organization'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function organizationSettings(
  overrides: Partial<ServiceSettingsInput> = {},
): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8101, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
