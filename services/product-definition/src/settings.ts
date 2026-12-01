import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'product-definition';
export const DATABASE = 'mom_product_definition';
export const ROLE_PREFIX = 'product_definition';
export const SCHEMAS = ['product_definition'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function productDefinitionSettings(
  overrides: Partial<ServiceSettingsInput> = {},
): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8102, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
