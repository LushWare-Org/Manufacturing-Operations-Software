import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'inventory';
export const DATABASE = 'mom_inventory';
export const ROLE_PREFIX = 'inventory';
export const SCHEMAS = ['inventory'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function inventorySettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8106, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
