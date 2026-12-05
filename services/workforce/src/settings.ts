import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'workforce';
export const DATABASE = 'mom_workforce';
export const ROLE_PREFIX = 'workforce';
export const SCHEMAS = ['workforce'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function workforceSettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8105, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
