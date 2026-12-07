import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'quality';
export const DATABASE = 'mom_quality';
export const ROLE_PREFIX = 'quality';
export const SCHEMAS = ['quality'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function qualitySettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8108, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
