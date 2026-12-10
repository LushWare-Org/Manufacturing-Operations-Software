/**
 * Operator actions (CLI). They run with the owner connection, outside RLS, so
 * they are not available over HTTP. Still event-sourced: events and state
 * snapshots go to the outbox in the same transaction, and every action leaves
 * an audit record attributed to the operator CLI.
 *
 * Self-service creation (POST /api/v1/organizations) is the normal path; this
 * one exists for bootstrapping, support and tests.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { SystemClock, uuid7, type AggregateRoot, type Clock } from '@mom/kernel';
import {
  appendToOutbox,
  createPool,
  platformTables,
  stateType,
  wrapEvent,
  type Actor,
  type DbSsl,
  type Tx,
} from '@mom/service-kit';
import { Member } from './domain/member';
import { Organization } from './domain/organization';
import { OWNER_ROLE, SYSTEM_ROLES } from './domain/rbac';
import { Role } from './domain/role';
import { MemberRepository, RoleRepository } from './infrastructure/access.repository';
import { OrganizationRepository } from './infrastructure/repositories';
import { profileTable } from './infrastructure/tables';

export const CLI_ACTOR: Actor = {
  type: 'system',
  id: '00000000-0000-7000-8000-000000000001',
  name: 'organization-admin',
  onbehalfof: null,
};

export interface ProvisionOptions {
  platformSchema?: string;
  ssl?: DbSsl;
  clock?: Clock;
}

export interface OwnerInput {
  /** Supabase Auth user id (auth.users.id) or the dev user id. */
  userId: string;
  email: string;
  fullName?: string;
}

async function ownerTx<T>(
  ownerUrl: string,
  options: ProvisionOptions,
  fn: (tx: Tx, now: Date) => Promise<T>,
) {
  const pool = createPool(ownerUrl, { max: 1, ssl: options.ssl });
  const now = (options.clock ?? new SystemClock()).now();
  try {
    return await drizzle(pool).transaction((tx) => fn(tx as unknown as Tx, now));
  } finally {
    await pool.end();
  }
}

async function publish(
  tx: Tx,
  options: ProvisionOptions,
  tenantId: string,
  aggregates: AggregateRoot[],
  now: Date,
  audit: { commandType: string; resourceType: string; resourceId: string; payload: object },
): Promise<void> {
  const platform = platformTables(options.platformSchema ?? 'platform');
  const commandId = uuid7();
  const wrap = { tenantId, commandId, correlationId: commandId, actor: CLI_ACTOR };
  const envelopes = [];
  for (const aggregate of aggregates) {
    envelopes.push(...aggregate.pullEvents().map((e) => wrapEvent(e, wrap)));
    if (aggregate.meta.publishesState) {
      envelopes.push(
        wrapEvent(
          {
            type: stateType(aggregate.meta.eventPrefix),
            aggregateType: aggregate.meta.aggregateType,
            aggregateId: aggregate.id,
            aggregateVersion: aggregate.version,
            occurredAt: now,
            data: aggregate.stateSnapshot(),
            siteId: null,
          },
          { ...wrap, kind: 'state' },
        ),
      );
    }
  }
  await appendToOutbox(tx, platform, envelopes, now);
  await tx.insert(platform.auditRecord).values({
    id: uuid7(),
    tenantId,
    commandId,
    commandType: audit.commandType,
    actor: CLI_ACTOR,
    status: 'executed',
    payload: audit.payload,
    resourceType: audit.resourceType,
    resourceId: audit.resourceId,
    correlationId: commandId,
    recordedAt: now,
  });
}

/**
 * Create an organization with its system roles and, optionally, its first
 * owner. Idempotent on the code: an existing organization is returned as is.
 */
export async function provisionTenant(
  ownerUrl: string,
  input: { code: string; name: string; timeZone?: string; owner?: OwnerInput },
  options: ProvisionOptions = {},
): Promise<{ tenant: Organization; created: boolean; ownerMemberId: string | null }> {
  return ownerTx(ownerUrl, options, async (tx, now) => {
    const orgs = new OrganizationRepository(tx);
    const existing = await orgs.findByCode(Organization.normalizeCode(input.code));
    if (existing) return { tenant: existing, created: false, ownerMemberId: null };

    const tenant = Organization.create({
      body: { code: input.code, name: input.name, time_zone: input.timeZone ?? 'UTC' },
      now,
      actorId: null,
    });
    await orgs.insert(tenant);
    const roles = new RoleRepository(tx);
    let ownerRole: Role | null = null;
    for (const def of SYSTEM_ROLES) {
      const role = Role.seedSystem(tenant.id, def, now, null);
      await roles.save(role);
      if (def.code === OWNER_ROLE) ownerRole = role;
    }
    const aggregates: AggregateRoot[] = [tenant];
    let ownerMemberId: string | null = null;
    if (input.owner) {
      const member = await addOwner(tx, tenant.id, ownerRole!, input.owner, now);
      aggregates.push(member);
      ownerMemberId = member.id;
    }
    await publish(tx, options, tenant.id, aggregates, now, {
      commandType: 'organization.ProvisionOrganization.v1',
      resourceType: 'Tenant',
      resourceId: tenant.id,
      payload: { code: tenant.code, name: input.name, owner_user_id: input.owner?.userId ?? null },
    });
    return { tenant, created: true, ownerMemberId };
  });
}

async function addOwner(tx: Tx, tenantId: string, ownerRole: Role, owner: OwnerInput, now: Date) {
  await tx
    .insert(profileTable)
    .values({
      id: owner.userId,
      email: owner.email.trim().toLowerCase(),
      fullName: (owner.fullName ?? '').slice(0, 200),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: profileTable.id });
  const members = new MemberRepository(tx, tenantId);
  const member = Member.join({
    tenantId,
    userId: owner.userId,
    invitedBy: null,
    now,
    via: 'provisioning',
  });
  await members.save(member);
  await members.addAssignments(member.id, [{ roleId: ownerRole.id, siteId: null }], now, null);
  await members.publishAccess(member, now);
  return member;
}

/** Add an owner to an existing organization (recovery when every owner left). */
export async function grantOwner(
  ownerUrl: string,
  input: { code: string; owner: OwnerInput },
  options: ProvisionOptions = {},
): Promise<{ tenantId: string; memberId: string }> {
  return ownerTx(ownerUrl, options, async (tx, now) => {
    const tenant = await new OrganizationRepository(tx).findByCode(
      Organization.normalizeCode(input.code),
    );
    if (!tenant) throw new Error(`Organization ${input.code} not found`);
    const ownerRole = await new RoleRepository(tx).findByCode(OWNER_ROLE, tenant.id);
    if (!ownerRole) throw new Error('Owner role missing');
    const members = new MemberRepository(tx, tenant.id);
    let member = await members.findByUser(input.owner.userId, { forUpdate: true });
    if (!member) {
      member = await addOwner(tx, tenant.id, ownerRole, input.owner, now);
    } else {
      if (member.status === 'removed') member.rejoin(CLI_ACTOR.id, now);
      else if (member.status === 'suspended')
        member.apply('reactivate', now, 'operator recovery', CLI_ACTOR.id);
      await members.save(member);
      await members.removeAssignments(member.id, [{ roleId: ownerRole.id, siteId: null }]);
      await members.addAssignments(member.id, [{ roleId: ownerRole.id, siteId: null }], now, null);
      await members.publishAccess(member, now);
    }
    await publish(tx, options, tenant.id, [member], now, {
      commandType: 'organization.GrantOwner.v1',
      resourceType: 'Member',
      resourceId: member.id,
      payload: { user_id: input.owner.userId },
    });
    return { tenantId: tenant.id, memberId: member.id };
  });
}

/** Suspend or reactivate a whole organization (support / billing). */
export async function setOrganizationStatus(
  ownerUrl: string,
  input: { code: string; action: 'suspend' | 'activate'; reason: string | null },
  options: ProvisionOptions = {},
): Promise<Organization> {
  return ownerTx(ownerUrl, options, async (tx, now) => {
    const orgs = new OrganizationRepository(tx);
    const found = await orgs.findByCode(Organization.normalizeCode(input.code));
    if (!found) throw new Error(`Organization ${input.code} not found`);
    const tenant = await orgs.get(found.id, { forUpdate: true });
    tenant.apply(input.action, now, input.reason, CLI_ACTOR.id);
    await orgs.save(tenant);
    await publish(tx, options, tenant.id, [tenant], now, {
      commandType: `organization.${input.action === 'suspend' ? 'Suspend' : 'Activate'}Organization.v1`,
      resourceType: 'Tenant',
      resourceId: tenant.id,
      payload: { reason: input.reason },
    });
    return tenant;
  });
}
