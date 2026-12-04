import { describe, expect, it } from 'vitest';
import { uuid7, type DomainEvent } from '@mom/kernel';
import {
  DevAuthProvider,
  DevIdentityProvider,
  RemoteAccessResolver,
  diffSnapshots,
  InMemoryBroker,
  Principal,
  PublishError,
  canonicalJson,
  decodeCursor,
  dlqTopic,
  encodeCursor,
  globMatch,
  loadSettings,
  nameUuid,
  parseEventType,
  parseIfMatch,
  platformTables,
  resolvePermissions,
  stateType,
  topicFor,
  wrapEvent,
} from '../src';

function principal(roles: string[], siteScope?: string[]) {
  return new Principal({
    id: uuid7(),
    kind: 'user',
    tenantId: uuid7(),
    displayName: 'alice',
    roles,
    permissions: resolvePermissions(roles),
    siteScope: siteScope ?? null,
  });
}

describe('permissions', () => {
  it('admin wildcard grants everything', () => {
    expect(principal(['tenant_admin']).can('product_definition.item.create')).toBe(true);
  });

  it('viewer reads only', () => {
    const viewer = principal(['viewer']);
    expect(viewer.can('product_definition.item.read')).toBe(true);
    expect(viewer.can('product_definition.item.create')).toBe(false);
  });

  it('process engineer is scoped to product definition', () => {
    const pe = principal(['process_engineer']);
    expect(pe.can('product_definition.item.create')).toBe(true);
    expect(pe.can('organization.site.read')).toBe(true);
    expect(pe.can('organization.site.create')).toBe(false);
  });

  it('site scope limits actions', () => {
    const site = uuid7();
    const scoped = principal(['tenant_admin'], [site]);
    expect(scoped.can('x.y.z', site)).toBe(true);
    expect(scoped.can('x.y.z', uuid7())).toBe(false);
    expect(scoped.can('x.y.z')).toBe(true);
  });

  it('unknown roles grant nothing', () => {
    expect(resolvePermissions(['nope']).size).toBe(0);
  });

  it('globs match like fnmatch', () => {
    expect(globMatch('mom.organization.site.state.v1', 'mom.organization.site.*')).toBe(true);
    expect(globMatch('mom.organization.site.state.v1', 'mom.organization.tenant.*')).toBe(false);
    expect(globMatch('a.b', 'a?b')).toBe(true);
  });
});

describe('dev auth', () => {
  it('requires a tenant header', async () => {
    await expect(
      new DevAuthProvider().authenticate({ authorization: 'Bearer dev' }),
    ).rejects.toMatchObject({
      code: 'ORGANIZATION_REQUIRED',
      status: 401,
    });
    await expect(new DevAuthProvider().authenticate({})).rejects.toMatchObject({ status: 401 });
  });

  it('builds a stable principal', async () => {
    const tenant = uuid7();
    const headers = {
      authorization: 'Bearer dev',
      'x-tenant-id': tenant,
      'x-dev-user': 'bob',
      'x-dev-roles': 'viewer',
    };
    const a = await new DevAuthProvider().authenticate(headers);
    const b = await new DevAuthProvider().authenticate(headers);
    expect(a.id).toBe(b.id);
    expect(a.id).toBe(nameUuid('bob'));
    expect(a.tenantId).toBe(tenant);
    expect([...a.roles]).toEqual(['viewer']);
    expect(a.asActor()).toEqual({ type: 'user', id: a.id, name: 'bob', onbehalfof: null });
  });
});

describe('site-scoped permissions', () => {
  it('grants per site without leaking to other sites or the organization', () => {
    const plant = uuid7();
    const p = new Principal({
      id: uuid7(),
      kind: 'user',
      tenantId: uuid7(),
      displayName: 'sam',
      roles: ['factory_manager'],
      permissions: ['organization.site.read'],
      sitePermissions: { [plant]: ['organization.site.update'] },
    });
    expect(p.can('organization.site.update', plant)).toBe(true);
    expect(p.can('organization.site.update', uuid7())).toBe(false);
    expect(p.can('organization.site.update')).toBe(false);
    expect(p.hasAnyPermission('organization.site.update')).toBe(true);
    expect([...(p.sitesWith('organization.site.update') ?? [])]).toEqual([plant]);
    expect(p.sitesWith('organization.site.read')).toBeNull();
  });
});

describe('dev identity', () => {
  it('derives a stable email and reads the organization header', async () => {
    const org = uuid7();
    const id = await new DevIdentityProvider().identify({
      authorization: 'Bearer dev',
      'x-dev-user': 'Bob Smith',
      'x-organization-id': org.toUpperCase(),
    });
    expect(id.email).toBe('bob-smith@dev.local');
    expect(id.requestedTenantId).toBe(org);
    await expect(
      new DevIdentityProvider().identify({ authorization: 'Bearer dev', 'x-organization-id': 'x' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('template access works without an organization on user-level routes', async () => {
    const auth = new DevAuthProvider();
    const p = await auth.authenticate({ authorization: 'Bearer dev' }, { tenantRequired: false });
    expect(p.hasTenant).toBe(false);
    expect(p.permissions.size).toBe(0);
  });
});

describe('remote access', () => {
  it('asks organization-service once per token and organization (cached)', async () => {
    const org = uuid7();
    const site = uuid7();
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          organization_id: org,
          user_id: uuid7(),
          roles: ['employee'],
          permissions: ['organization.site.read'],
          site_permissions: { [site]: ['organization.document.upload'] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const resolver = new RemoteAccessResolver('http://org', { fetchImpl });
    const identity = await new DevIdentityProvider().identify({
      authorization: 'Bearer dev',
      'x-organization-id': org,
    });
    const p = await resolver.resolve(identity, { tenantRequired: true });
    await resolver.resolve(identity, { tenantRequired: true });
    expect(calls).toBe(1);
    expect(p.can('organization.document.upload', site)).toBe(true);
    expect(p.can('organization.site.read')).toBe(true);
    // Another user with the same (dev) token never gets this user's cached grant.
    const other = await new DevIdentityProvider().identify({
      authorization: 'Bearer dev',
      'x-dev-user': 'someone-else',
      'x-organization-id': org,
    });
    await resolver.resolve(other, { tenantRequired: true });
    expect(calls).toBe(2);
  });

  it('maps 403 to NOT_A_MEMBER', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ code: 'NOT_A_MEMBER', title: 'Not a member' }), {
        status: 403,
      })) as unknown as typeof fetch;
    const identity = await new DevIdentityProvider().identify({
      authorization: 'Bearer dev',
      'x-organization-id': uuid7(),
    });
    await expect(
      new RemoteAccessResolver('http://org', { fetchImpl }).resolve(identity, {
        tenantRequired: true,
      }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
  });
});

describe('audit diffs', () => {
  it('reports only changed fields', () => {
    expect(diffSnapshots({ a: 1, b: 'x', c: null }, { a: 1, b: 'y', d: 2 })).toEqual({
      b: { from: 'x', to: 'y' },
      d: { from: null, to: 2 },
    });
  });
});

describe('http helpers', () => {
  it('round-trips cursors', () => {
    const id = uuid7();
    expect(decodeCursor(encodeCursor(id))).toBe(id);
    expect(() => decodeCursor('abc')).toThrow(/cursor/);
  });

  it('parses If-Match ETags', () => {
    expect(parseIfMatch('"3"')).toBe(3);
    expect(parseIfMatch('W/"12"')).toBe(12);
    expect(parseIfMatch(undefined)).toBeNull();
    expect(() => parseIfMatch('"abc"')).toThrow(/ETag/);
  });

  it('hashes payloads independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe('topics and envelopes', () => {
  it('names topics', () => {
    expect(parseEventType('mom.product_definition.item.created.v1')).toEqual({
      context: 'product_definition',
      entity: 'item',
      name: 'created',
      major: 1,
    });
    expect(topicFor('mom.organization.site.created.v2')).toBe('mom.organization.site.events.v2');
    expect(topicFor(stateType('mom.organization.site'), 'state')).toBe(
      'mom.organization.site.state.v1',
    );
    expect(dlqTopic('product-definition.reference-data')).toBe(
      'product-definition.reference-data.dlq',
    );
  });

  it.each(['item.created', 'mom.Item.created.v1', 'mom.a.b.c.d.v1', 'mom.a.b.c'])(
    'rejects invalid event type %s',
    (bad) => {
      expect(() => parseEventType(bad)).toThrow(/mom/);
    },
  );

  it('routes events and state to their topics', () => {
    const event: DomainEvent = {
      type: 'mom.organization.site.created.v1',
      aggregateType: 'Site',
      aggregateId: uuid7(),
      aggregateVersion: 1,
      occurredAt: new Date(),
      data: {},
      siteId: null,
    };
    const tenantId = uuid7();
    const commandId = uuid7();
    const env = wrapEvent(event, {
      tenantId,
      commandId,
      correlationId: commandId,
      actor: { type: 'user', id: uuid7(), name: 'a', onbehalfof: null },
    });
    expect([env.kind, env.topic]).toEqual(['event', 'mom.organization.site.events.v1']);
    expect(env.source).toBe(`mom://tenant/${tenantId}/organization`);
    expect(env.causationId).toBe(commandId);
  });
});

describe('in-memory broker', () => {
  it('redelivers uncommitted messages', async () => {
    const broker = new InMemoryBroker();
    await broker.publisher().publish([
      { topic: 't', key: 'k', value: '1' },
      { topic: 't', key: 'k', value: '2' },
    ]);
    const first = broker.source('g');
    let seen = 0;
    await expect(
      first.drain(['t'], async () => {
        seen += 1;
        if (seen === 2) throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash');
    // Only the first message was committed; a restarted consumer resumes at the second.
    expect(broker.source('g').peek('t')?.value).toBe('2');
    expect(broker.source('other').peek('t')?.value).toBe('1');
  });

  it('can simulate an outage', async () => {
    const broker = new InMemoryBroker();
    broker.failNextPublish = true;
    await expect(
      broker.publisher().publish([{ topic: 't', key: 'k', value: 'v' }]),
    ).rejects.toBeInstanceOf(PublishError);
    await broker.publisher().publish([{ topic: 't', key: 'k', value: 'v' }]);
    expect(broker.messages('t')).toHaveLength(1);
  });
});

describe('settings and shared-database mode', () => {
  const base = {
    serviceName: 'organization',
    databaseUrl: 'postgres://a',
    databaseSystemUrl: 'postgres://b',
    databaseOwnerUrl: 'postgres://c',
  };

  it('reads MOM_* variables over defaults', () => {
    const s = loadSettings(
      base,
      {},
      { MOM_DATABASE_PLATFORM_SCHEMA: 'organization_platform', MOM_PORT: '8101' },
    );
    expect(s.databasePlatformSchema).toBe('organization_platform');
    expect(s.port).toBe(8101);
    expect(s.authMode).toBe('dev');
  });

  it('refuses dev auth in production and unsafe schema names', () => {
    expect(() => loadSettings(base, {}, { MOM_ENVIRONMENT: 'production' })).toThrow(/Dev auth/);
    expect(() => loadSettings(base, {}, { MOM_DATABASE_PLATFORM_SCHEMA: 'x; drop' })).toThrow();
  });

  it('builds platform tables in the configured schema', () => {
    expect(platformTables().schemaName).toBe('platform');
    const shared = platformTables('product_definition_platform');
    expect(shared.schemaName).toBe('product_definition_platform');
    expect(platformTables('product_definition_platform')).toBe(shared);
  });
});
