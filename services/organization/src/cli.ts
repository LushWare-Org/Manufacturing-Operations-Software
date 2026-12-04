/**
 * organization-admin: operator CLI (owner connection, outside RLS; not exposed over HTTP).
 *
 *   pnpm --filter @mom/organization-service admin create-tenant --code DEMO --name "Demo Fabrication" \
 *        [--owner-user-id <uuid> --owner-email owner@example.com [--owner-name "Jane Doe"]]
 *   pnpm --filter @mom/organization-service admin grant-owner --code DEMO --owner-user-id <uuid> --owner-email <email>
 *   pnpm --filter @mom/organization-service admin suspend-tenant --code DEMO [--reason "..."]
 *   pnpm --filter @mom/organization-service admin activate-tenant --code DEMO
 */
import { parseArgs } from 'node:util';
import { DomainError, isUuid } from '@mom/kernel';
import { sslOptions } from '@mom/service-kit';
import {
  grantOwner,
  provisionTenant,
  setOrganizationStatus,
  type OwnerInput,
} from './provisioning';
import { organizationSettings } from './settings';

const USAGE = `usage:
  organization-admin create-tenant --code <CODE> --name <NAME> [--owner-user-id <UUID> --owner-email <EMAIL> [--owner-name <NAME>]]
  organization-admin grant-owner --code <CODE> --owner-user-id <UUID> --owner-email <EMAIL>
  organization-admin suspend-tenant --code <CODE> [--reason <TEXT>]
  organization-admin activate-tenant --code <CODE>`;

function fail(message = USAGE): never {
  console.error(message);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    code: { type: 'string' },
    name: { type: 'string' },
    'owner-user-id': { type: 'string' },
    'owner-email': { type: 'string' },
    'owner-name': { type: 'string' },
    reason: { type: 'string' },
  },
});
if (!values.code) fail();

function owner(required: boolean): OwnerInput | undefined {
  const userId = values['owner-user-id'];
  const email = values['owner-email'];
  if (!userId && !email) return required ? fail() : undefined;
  if (!userId || !isUuid(userId) || !email)
    fail('--owner-user-id (UUID) and --owner-email go together');
  return { userId, email, fullName: values['owner-name'] };
}

const settings = organizationSettings();
const options = { platformSchema: settings.databasePlatformSchema, ssl: sslOptions(settings) };
try {
  switch (command) {
    case 'create-tenant': {
      if (!values.name) fail();
      const { tenant, created, ownerMemberId } = await provisionTenant(
        settings.databaseOwnerUrl,
        { code: values.code, name: values.name, owner: owner(false) },
        options,
      );
      console.log(
        `${created ? 'created' : 'exists '} organization ${tenant.code}  id=${tenant.id}`,
      );
      if (ownerMemberId) console.log(`owner membership id=${ownerMemberId}`);
      break;
    }
    case 'grant-owner': {
      const result = await grantOwner(
        settings.databaseOwnerUrl,
        { code: values.code, owner: owner(true)! },
        options,
      );
      console.log(`owner granted  organization=${result.tenantId} member=${result.memberId}`);
      break;
    }
    case 'suspend-tenant':
    case 'activate-tenant': {
      const tenant = await setOrganizationStatus(
        settings.databaseOwnerUrl,
        {
          code: values.code,
          action: command === 'suspend-tenant' ? 'suspend' : 'activate',
          reason: values.reason ?? null,
        },
        options,
      );
      console.log(`organization ${tenant.code} is ${tenant.status}`);
      break;
    }
    default:
      fail();
  }
} catch (error) {
  if (error instanceof DomainError) {
    console.error(`${error.code}: ${error.message}`, error.violations);
    process.exit(1);
  }
  throw error;
}
