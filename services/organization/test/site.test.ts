import { describe, expect, it } from 'vitest';
import { InvalidStateTransition, ValidationFailed, uuid7 } from '@mom/kernel';
import { Site } from '../src/domain/site';
import { Tenant } from '../src/domain/tenant';

const now = new Date('2026-03-01T08:00:00Z');

describe('Site', () => {
  it('reports all validation problems at once', () => {
    try {
      Site.create({ tenantId: uuid7(), code: 'bad code!', name: ' ', timeZone: 'Mars/Base', now });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationFailed);
      expect((e as ValidationFailed).violations.map((v) => v.code).sort()).toEqual([
        'INVALID_CODE',
        'INVALID_TIME_ZONE',
        'REQUIRED',
      ]);
    }
  });

  it('normalises the code and records created event, transition and state', () => {
    const site = Site.create({
      tenantId: uuid7(),
      code: ' plant-01 ',
      name: 'Plant 1',
      timeZone: 'Asia/Colombo',
      now,
    });
    expect(site.code).toBe('PLANT-01');
    expect(site.status).toBe('active');
    expect(site.allowedActions).toEqual(['deactivate']);
    expect(site.pullEvents().map((e) => [e.type, e.siteId])).toEqual([
      ['mom.organization.site.created.v1', site.id],
    ]);
    expect(site.pullTransitions()).toMatchObject([
      { action: 'create', fromState: null, toState: 'active' },
    ]);
    expect(site.stateSnapshot()).toMatchObject({ code: 'PLANT-01', status: 'active' });
  });

  it('follows its lifecycle', () => {
    const site = Site.create({ tenantId: uuid7(), code: 'P1', name: 'P', timeZone: 'UTC', now });
    site.markPersisted();
    site.apply('deactivate', now, 'Closed for audit');
    expect(site.status).toBe('inactive');
    expect(site.version).toBe(2);
    expect(() => site.apply('deactivate', now)).toThrow(InvalidStateTransition);
  });
});

describe('Tenant', () => {
  it('owns itself and validates its code', () => {
    const tenant = Tenant.provision({ code: 'acme', name: 'Acme', now });
    expect(tenant.tenantId).toBe(tenant.id);
    expect(tenant.code).toBe('ACME');
    expect(() => Tenant.provision({ code: '', name: '', now })).toThrow(ValidationFailed);
  });
});
