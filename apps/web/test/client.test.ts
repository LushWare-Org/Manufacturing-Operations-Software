import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Item } from '@mom/contracts';

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
});

const { ApiError, api, describeError } = await import('../src/api/client');
const { setSession, hasPermission } = await import('../src/api/session');
const { diffItem } = await import('../src/lib/item-diff');

const TENANT = '01a23200-6f98-7203-8775-164947be3690';
const ITEM: Item = {
  id: '01a23200-9284-70c1-ba6d-0cf7927a5242',
  code: 'BRK-100',
  name: 'Bracket',
  description: 'Old',
  item_type: 'finished',
  base_uom: 'EA',
  tracking: 'lot',
  procurement: 'make',
  status: 'active',
  shelf_life_days: 30,
  attributes: {},
  allowed_actions: ['block', 'obsolete'],
  version: 3,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function respond(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

describe('api client', () => {
  beforeEach(() => setSession({ tenantId: TENANT, user: 'alice', roles: 'tenant_admin' }));

  it('sends dev auth, idempotency and If-Match headers and validates the response', async () => {
    const fetchImpl = respond(200, ITEM);
    const result = await api('/api/v1/items/x/block', {
      method: 'POST',
      body: {},
      schema: Item,
      command: true,
      version: 3,
      fetchImpl,
    });
    expect(result.code).toBe('BRK-100');
    const headers = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1]
      .headers as Record<string, string>;
    expect(headers['x-tenant-id']).toBe(TENANT);
    expect(headers['if-match']).toBe('"3"');
    expect(headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('turns problem documents into ApiError', async () => {
    const problem = {
      type: 'https://errors.mom.dev/validation-failed',
      title: 'Invalid item',
      status: 422,
      code: 'VALIDATION_FAILED',
      violations: [{ field: 'base_uom', message: 'Unit of measure code', code: 'INVALID_UOM' }],
    };
    const error = await api('/api/v1/items', {
      schema: Item,
      fetchImpl: respond(422, problem),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(describeError(error)).toBe('Unit of measure code');
  });

  it('refuses to call without a tenant', async () => {
    setSession({ tenantId: '', user: 'a', roles: 'viewer' });
    await expect(api('/x', { schema: Item, fetchImpl: respond(200, {}) })).rejects.toMatchObject({
      code: 'NO_SESSION',
    });
  });

  it('hides write actions from read-only roles', () => {
    expect(
      hasPermission(
        { tenantId: TENANT, user: 'v', roles: 'viewer' },
        'product_definition.item.create',
      ),
    ).toBe(false);
    expect(
      hasPermission(
        { tenantId: TENANT, user: 'p', roles: 'process_engineer' },
        'product_definition.item.update',
      ),
    ).toBe(true);
    expect(
      hasPermission(
        { tenantId: TENANT, user: 'p', roles: 'process_engineer' },
        'organization.site.create',
      ),
    ).toBe(false);
  });
});

describe('item edit diff', () => {
  it('sends only changes and clears emptied fields', () => {
    expect(
      diffItem(ITEM, {
        name: 'Bracket',
        description: '',
        procurement: 'both',
        shelf_life_days: null,
      }),
    ).toEqual({ clear: ['description', 'shelf_life_days'], procurement: 'both' });
    expect(
      diffItem(ITEM, {
        name: ' Bracket ',
        description: 'Old',
        procurement: 'make',
        shelf_life_days: 30,
      }),
    ).toEqual({
      clear: [],
    });
  });
});
