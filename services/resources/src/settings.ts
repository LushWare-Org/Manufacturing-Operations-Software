import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'resources';
export const DATABASE = 'mom_resources';
export const ROLE_PREFIX = 'resources';
export const SCHEMAS = ['resources'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function resourcesSettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8103, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
