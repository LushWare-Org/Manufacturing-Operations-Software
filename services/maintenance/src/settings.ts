import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'maintenance';
export const DATABASE = 'mom_maintenance';
export const ROLE_PREFIX = 'maintenance';
export const SCHEMAS = ['maintenance'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function maintenanceSettings(
  overrides: Partial<ServiceSettingsInput> = {},
): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8107, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
