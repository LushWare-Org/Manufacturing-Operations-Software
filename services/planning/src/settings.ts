import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'planning';
export const DATABASE = 'mom_planning';
export const ROLE_PREFIX = 'planning';
export const SCHEMAS = ['planning'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function planningSettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8110, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
