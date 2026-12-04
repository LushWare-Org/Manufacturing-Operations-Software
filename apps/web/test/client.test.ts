import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Item, type AccessGrant } from '@mom/contracts';

const storage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
});

const { ApiError, api, describeError } = await import('../src/api/client');
const { setSession, signInDev, authHeaders, getSession } = await import('../src/api/session');
const { accessFrom } = await import('../src/api/access');
const { diffItem } = await import('../src/lib/item-diff');

const ORG = '01a23200-6f98-7203-8775-164947be3690';
const PLANT = '01a23200-6f98-7203-8775-164947be3691';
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

const sentHeaders = (fetchImpl: ReturnType<typeof respond>) =>
  (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<
    string,
    string
  >;

describe('api client', () => {
  beforeEach(() => {
    signInDev('Alice', 'Alice@Example.com');
    setSession({ organizationId: ORG });
  });

  it('sends identity, organization, idempotency and If-Match headers and validates the response', async () => {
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
    const headers = sentHeaders(fetchImpl);
    expect(headers['x-organization-id']).toBe(ORG);
    expect(headers['x-dev-email']).toBe('alice@example.com');
    expect(headers['if-match']).toBe('"3"');
    expect(headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('omits the organization on user-scoped calls', async () => {
    const fetchImpl = respond(200, ITEM);
    await api('/api/v1/me', { schema: Item, scope: 'user', fetchImpl });
    expect(sentHeaders(fetchImpl)['x-organization-id']).toBeUndefined();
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

  it('refuses organization calls without an organization, and any call when signed out', async () => {
    setSession({ organizationId: '' });
    await expect(api('/x', { schema: Item, fetchImpl: respond(200, {}) })).rejects.toMatchObject({
      code: 'NO_ORGANIZATION',
    });
    setSession({ user: null });
    await expect(
      api('/x', { schema: Item, scope: 'user', fetchImpl: respond(200, {}) }),
    ).rejects.toMatchObject({ code: 'NO_SESSION' });
  });

  it('never sends a Supabase service key or dev headers with a Supabase session', () => {
    setSession({ mode: 'supabase', accessToken: 'jwt-token' });
    const headers = authHeaders(getSession());
    expect(headers).toEqual({ authorization: 'Bearer jwt-token', 'x-organization-id': ORG });
  });
});

describe('access', () => {
  const grant: AccessGrant = {
    organization_id: ORG,
    user_id: ORG,
    member_id: ORG,
    roles: ['supervisor'],
    permissions: ['organization.site.read'],
    site_permissions: { [PLANT]: ['organization.document.upload'] },
  };

  it('distinguishes organization-wide and plant permissions', () => {
    const access = accessFrom(grant);
    expect(access.can('organization.site.read')).toBe(true);
    expect(access.can('organization.document.upload')).toBe(false);
    expect(access.can('organization.document.upload', PLANT)).toBe(true);
    expect(access.canAny('organization.document.upload')).toBe(true);
    expect(access.canAny('organization.role.manage')).toBe(false);
    expect(access.isOwner).toBe(false);
  });

  it('treats "*" as every permission and knows nothing without a grant', () => {
    expect(
      accessFrom({ ...grant, roles: ['owner'], permissions: ['*'] }).can('anything.at.all'),
    ).toBe(true);
    expect(accessFrom(undefined).canAny('organization.site.read')).toBe(false);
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
