/**
 * organization-admin: operator CLI.
 *
 *   pnpm --filter @mom/organization-service admin create-tenant --code DEMO --name "Demo Fabrication"
 */
import { parseArgs } from 'node:util';
import { DomainError } from '@mom/kernel';
import { sslOptions } from '@mom/service-kit';
import { provisionTenant } from './provisioning';
import { organizationSettings } from './settings';

const USAGE = 'usage: organization-admin create-tenant --code <CODE> --name <NAME>';

const [command, ...rest] = process.argv.slice(2);
if (command !== 'create-tenant') {
  console.error(USAGE);
  process.exit(2);
}
const { values } = parseArgs({
  args: rest,
  options: { code: { type: 'string' }, name: { type: 'string' } },
});
if (!values.code || !values.name) {
  console.error(USAGE);
  process.exit(2);
}
const settings = organizationSettings();
try {
  const { tenant, created } = await provisionTenant(
    settings.databaseOwnerUrl,
    { code: values.code, name: values.name },
    { platformSchema: settings.databasePlatformSchema, ssl: sslOptions(settings) },
  );
  console.log(`${created ? 'created' : 'exists '} tenant ${tenant.code}  id=${tenant.id}`);
} catch (error) {
  if (error instanceof DomainError) {
    console.error(`${error.code}: ${error.message}`, error.violations);
    process.exit(1);
  }
  throw error;
}
