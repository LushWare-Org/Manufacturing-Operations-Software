import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'production';
export const DATABASE = 'mom_production';
export const ROLE_PREFIX = 'production';
export const SCHEMAS = ['production'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function productionSettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8104, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
