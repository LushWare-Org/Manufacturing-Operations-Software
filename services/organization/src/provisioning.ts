/**
 * Tenant provisioning. A platform-operator action, not a tenant-scoped command,
 * so it runs with the owner connection (outside RLS) instead of the API role.
 * Still event-sourced: the tenant's created event and state snapshot go to the
 * outbox in the same transaction, so other services learn about the tenant.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { SystemClock, uuid7, type Clock } from '@mom/kernel';
import {
  appendToOutbox,
  createPool,
  platformTables,
  stateType,
  wrapEvent,
  type Actor,
  type DbSsl,
} from '@mom/service-kit';
import { Tenant } from './domain/tenant';
import { TenantRepository } from './infrastructure/repositories';

export const CLI_ACTOR: Actor = {
  type: 'system',
  id: '00000000-0000-7000-8000-000000000001',
  name: 'organization-admin',
  onbehalfof: null,
};

export async function provisionTenant(
  ownerUrl: string,
  input: { code: string; name: string },
  options: { platformSchema?: string; ssl?: DbSsl; clock?: Clock } = {},
): Promise<{ tenant: Tenant; created: boolean }> {
  const pool = createPool(ownerUrl, { max: 1, ssl: options.ssl });
  const db = drizzle(pool);
  const platform = platformTables(options.platformSchema ?? 'platform');
  const now = (options.clock ?? new SystemClock()).now();
  try {
    return await db.transaction(async (tx) => {
      const repo = new TenantRepository(tx);
      const existing = await repo.findByCode(input.code);
      if (existing) return { tenant: existing, created: false };

      const tenant = Tenant.provision({ ...input, now });
      await repo.insert(tenant);
      const commandId = uuid7();
      const wrap = { tenantId: tenant.id, commandId, correlationId: commandId, actor: CLI_ACTOR };
      const events = tenant.pullEvents();
      await appendToOutbox(
        tx,
        platform,
        [
          ...events.map((e) => wrapEvent(e, wrap)),
          wrapEvent(
            {
              type: stateType(tenant.meta.eventPrefix),
              aggregateType: tenant.meta.aggregateType,
              aggregateId: tenant.id,
              aggregateVersion: tenant.version,
              occurredAt: now,
              data: tenant.stateSnapshot(),
              siteId: null,
            },
            { ...wrap, kind: 'state' },
          ),
        ],
        now,
      );
      return { tenant, created: true };
    });
  } finally {
    await pool.end();
  }
}
