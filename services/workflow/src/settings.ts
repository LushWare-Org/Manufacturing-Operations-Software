import {
  loadSettings,
  localDbUrls,
  type ServiceSettings,
  type ServiceSettingsInput,
} from '@mom/service-kit';

export const SERVICE = 'workflow';
export const DATABASE = 'mom_workflow';
export const ROLE_PREFIX = 'workflow';
export const SCHEMAS = ['workflow'];

/** Local-development defaults; every value is overridable via MOM_* env vars. */
export function workflowSettings(overrides: Partial<ServiceSettingsInput> = {}): ServiceSettings {
  return loadSettings(
    { serviceName: SERVICE, port: 8111, ...localDbUrls(DATABASE, ROLE_PREFIX) },
    overrides,
  );
}
