import { describe, expect, it } from 'vitest';
import { uuid7, type DomainEvent } from '@mom/kernel';
import {
  DevAuthProvider,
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
      code: 'AUTHENTICATION_REQUIRED',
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
