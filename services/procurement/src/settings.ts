import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'procurement';
export const DATABASE = 'mom_procurement';
export const ROLE_PREFIX = 'procurement';
export const SCHEMAS = ['procurement'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function procurementSettings(
  overrides: Partial<ServiceSettingsInput> = {},
): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8109, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
