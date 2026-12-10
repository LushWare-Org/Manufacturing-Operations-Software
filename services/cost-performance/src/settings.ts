import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'cost-performance';
export const DATABASE = 'mom_cost_performance';
export const ROLE_PREFIX = 'cost_performance';
export const SCHEMAS = ['cost_performance'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function costPerformanceSettings(
  overrides: Partial<ServiceSettingsInput> = {},
): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8112, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
