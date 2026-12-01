import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { platformTables, verifySchema } from '@mom/service-kit';
import { auth, cmdHeaders, ownerQuery } from '@mom/service-kit/testing';
import { PRODUCT_DEFINITION_TABLES } from '../src/infrastructure/tables';
import { BRACKET, URLS, createItem, useService } from './setup';

const ctx = useService();
const EVENTS = '/api/v1/product-definition/events';

describe('items API', () => {
  it('creates an item with ETag and Location', async () => {
    const res = await ctx.client.post('/api/v1/items', BRACKET, cmdHeaders(ctx.tenantA));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      code: 'BRK-100',
      procurement: 'make',
      status: 'active',
      version: 1,
      allowed_actions: ['block', 'obsolete'],
    });
    expect(res.headers.etag).toBe('"1"');
    expect(res.headers.location).toBe(`/api/v1/items/${res.body.id}`);
    expect(res.headers['x-command-status']).toBe('executed');
  });

  it('writes event, state, audit and transition atomically with the change', async () => {
    const res = await ctx.client.post('/api/v1/items', BRACKET, cmdHeaders(ctx.tenantA));
    const commandId = res.headers['x-command-id'] as string;
    const outbox = await ownerQuery<{ kind: string; type: string; topic: string }>(
      URLS.owner,
      'SELECT kind, type, topic FROM platform.outbox_event WHERE command_id = $1 ORDER BY seq',
      [commandId],
    );
    expect(outbox.map((r) => [r.kind, r.type, r.topic])).toEqual([
      ['event', 'mom.product_definition.item.created.v1', 'mom.product_definition.item.events.v1'],
      ['state', 'mom.product_definition.item.state.v1', 'mom.product_definition.item.state.v1'],
    ]);
    const audit = await ownerQuery<{ status: string; command_type: string }>(
      URLS.owner,
      'SELECT status, command_type FROM platform.audit_record WHERE command_id = $1',
      [commandId],
    );
    expect(audit).toEqual([
      { status: 'executed', command_type: 'product_definition.CreateItem.v1' },
    ]);
    const transitions = await ownerQuery<{ action: string; to_state: string }>(
      URLS.owner,
      'SELECT action, to_state FROM platform.state_transition_log WHERE command_id = $1',
      [commandId],
    );
    expect(transitions).toEqual([{ action: 'create', to_state: 'active' }]);
  });

  it('replays the original result for a repeated Idempotency-Key', async () => {
    const headers = cmdHeaders(ctx.tenantA);
    const first = await ctx.client.post('/api/v1/items', BRACKET, headers);
    const second = await ctx.client.post('/api/v1/items', BRACKET, headers);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.headers['x-command-id']).toBe(first.headers['x-command-id']);
    const rows = await ownerQuery(URLS.owner, 'SELECT 1 FROM product_definition.item');
    expect(rows).toHaveLength(1);
  });

  it('rejects reuse of an Idempotency-Key with a different body', async () => {
    const headers = cmdHeaders(ctx.tenantA);
    await ctx.client.post('/api/v1/items', BRACKET, headers);
    const res = await ctx.client.post('/api/v1/items', { ...BRACKET, code: 'OTHER' }, headers);
    expect([res.status, res.body.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('requires an Idempotency-Key on commands', async () => {
    const res = await ctx.client.post('/api/v1/items', BRACKET, auth(ctx.tenantA));
    expect([res.status, res.body.code]).toEqual([428, 'IDEMPOTENCY_KEY_REQUIRED']);
  });

  it('returns problem details for domain validation', async () => {
    const res = await ctx.client.post(
      '/api/v1/items',
      { ...BRACKET, item_type: 'raw', procurement: 'make', shelf_life_days: 10 },
      cmdHeaders(ctx.tenantA),
    );
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.violations.map((v: { code: string }) => v.code).sort()).toEqual([
      'PROCUREMENT_TYPE_MISMATCH',
      'SHELF_LIFE_REQUIRES_TRACKING',
    ]);
    const schema = await ctx.client.post(
      '/api/v1/items',
      { ...BRACKET, item_type: 'gas' },
      cmdHeaders(ctx.tenantA),
    );
    expect(schema.body.violations[0].field).toBe('item_type');
  });

  it('audits a duplicate code conflict as rejected', async () => {
    await createItem(ctx, ctx.tenantA);
    const res = await ctx.client.post('/api/v1/items', BRACKET, cmdHeaders(ctx.tenantA));
    expect([res.status, res.body.code]).toEqual([409, 'ITEM_CODE_EXISTS']);
    const audit = await ctx.client.get(
      '/api/v1/product-definition/audit?status=rejected',
      auth(ctx.tenantA),
    );
    expect(audit.body.items).toHaveLength(1);
    expect(audit.body.items[0].error.code).toBe('ITEM_CODE_EXISTS');
  });

  it('requires If-Match on updates and detects stale versions', async () => {
    const item = await createItem(ctx, ctx.tenantA);
    const url = `/api/v1/items/${item.id}`;
    expect((await ctx.client.patch(url, { name: 'X' }, cmdHeaders(ctx.tenantA))).status).toBe(428);
    const ok = await ctx.client.patch(
      url,
      { description: 'Coated' },
      cmdHeaders(ctx.tenantA, { 'if-match': '"1"' }),
    );
    expect([ok.status, ok.body.version, ok.headers.etag]).toEqual([200, 2, '"2"']);
    const stale = await ctx.client.patch(
      url,
      { name: 'Y' },
      cmdHeaders(ctx.tenantA, { 'if-match': '"1"' }),
    );
    expect([stale.status, stale.body.code]).toEqual([409, 'VERSION_CONFLICT']);
    const cleared = await ctx.client.patch(
      url,
      { clear: ['description'] },
      cmdHeaders(ctx.tenantA, { 'if-match': '"2"' }),
    );
    expect(cleared.body.description).toBeNull();
  });

  it('runs lifecycle actions and rejects invalid transitions', async () => {
    const item = await createItem(ctx, ctx.tenantA);
    const blocked = await ctx.client.post(
      `/api/v1/items/${item.id}/block`,
      { reason: 'Quality hold' },
      cmdHeaders(ctx.tenantA, { 'if-match': '"1"' }),
    );
    expect(blocked.body).toMatchObject({
      status: 'blocked',
      allowed_actions: ['obsolete', 'unblock'],
    });
    const invalid = await ctx.client.post(
      `/api/v1/items/${item.id}/block`,
      {},
      cmdHeaders(ctx.tenantA, { 'if-match': '"2"' }),
    );
    expect([invalid.status, invalid.body.code]).toEqual([409, 'INVALID_STATE_TRANSITION']);
    expect(invalid.body.details.allowed_from).toEqual(['active']);
  });

  it('validates on dry run without side effects', async () => {
    const res = await ctx.client.post('/api/v1/items?dry_run=true', BRACKET, auth(ctx.tenantA));
    expect([res.status, res.headers['x-command-status']]).toEqual([200, 'dry_run']);
    expect(res.body.code).toBe('BRK-100');
    expect(await ownerQuery(URLS.owner, 'SELECT 1 FROM product_definition.item')).toEqual([]);
    expect(await ownerQuery(URLS.owner, 'SELECT 1 FROM platform.outbox_event')).toEqual([]);
    expect(await ownerQuery(URLS.owner, 'SELECT 1 FROM platform.audit_record')).toEqual([]);
  });

  it('audits permission denials', async () => {
    const res = await ctx.client.post(
      '/api/v1/items',
      BRACKET,
      cmdHeaders(ctx.tenantA, {}, { roles: 'viewer' }),
    );
    expect([res.status, res.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const rows = await ownerQuery<{ status: string }>(
      URLS.owner,
      'SELECT status FROM platform.audit_record',
    );
    expect(rows).toEqual([{ status: 'rejected' }]);
  });

  it('rejects unauthenticated requests', async () => {
    expect((await ctx.client.get('/api/v1/items')).status).toBe(401);
  });

  it('pages, filters and searches', async () => {
    for (const code of ['A-1', 'A-2', 'B-1'])
      await createItem(ctx, ctx.tenantA, { ...BRACKET, code });
    const first = await ctx.client.get('/api/v1/items?limit=2', auth(ctx.tenantA));
    expect(first.body.items.map((i: { code: string }) => i.code)).toEqual(['A-1', 'A-2']);
    const second = await ctx.client.get(
      `/api/v1/items?limit=2&cursor=${first.body.next_cursor}`,
      auth(ctx.tenantA),
    );
    expect(second.body.items.map((i: { code: string }) => i.code)).toEqual(['B-1']);
    expect(second.body.next_cursor).toBeNull();
    const search = await ctx.client.get('/api/v1/items?q=b-', auth(ctx.tenantA));
    expect(search.body.items).toHaveLength(1);
  });
});

describe('tenant isolation', () => {
  it('tenants cannot see each other', async () => {
    await createItem(ctx, ctx.tenantA);
    expect((await ctx.client.get('/api/v1/items', auth(ctx.tenantB))).body.items).toEqual([]);
    expect((await ctx.client.get(EVENTS, auth(ctx.tenantB))).body.items).toEqual([]);
    await createItem(ctx, ctx.tenantB); // same code allowed in another tenant
  });

  it('RLS blocks cross-tenant rows even without filters', async () => {
    await createItem(ctx, ctx.tenantA);
    const count = await ctx.db.tenantTx(ctx.tenantB, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM product_definition.item`),
    );
    expect(count.rows[0]?.n).toBe(0);
    await expect(
      ctx.db.tenantTx(ctx.tenantB, (tx) =>
        tx.execute(sql`INSERT INTO product_definition.site_ref (id, tenant_id, code, name, time_zone, status, version, synced_at)
                       VALUES (gen_random_uuid(), ${ctx.tenantA}, 'X', 'X', 'UTC', 'active', 1, now())`),
      ),
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining('row-level security') } });
  });

  it('the app role cannot rewrite history', async () => {
    await createItem(ctx, ctx.tenantA);
    for (const statement of [
      'UPDATE platform.audit_record SET status = $$executed$$',
      'DELETE FROM platform.outbox_event',
      'DELETE FROM platform.inbox_event',
      'UPDATE platform.state_transition_log SET action = $$x$$',
    ]) {
      await expect(
        ctx.db.tenantTx(ctx.tenantA, (tx) => tx.execute(sql.raw(statement))),
      ).rejects.toMatchObject({
        cause: { code: '42501' },
      });
    }
  });
});

describe('schema', () => {
  it('migrations match the Drizzle model', async () => {
    const p = platformTables();
    expect(
      await verifySchema(URLS.owner, [
        ...PRODUCT_DEFINITION_TABLES,
        p.outboxEvent,
        p.inboxEvent,
        p.auditRecord,
        p.stateTransitionLog,
        p.idempotencyRecord,
      ]),
    ).toEqual([]);
  });
});
