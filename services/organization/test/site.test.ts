import { describe, expect, it } from 'vitest';
import { InvalidStateTransition, ValidationFailed, uuid7 } from '@mom/kernel';
import { Organization } from '../src/domain/organization';
import { Site } from '../src/domain/site';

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
      address: { city: 'Colombo', country_code: 'lk' },
      now,
    });
    expect(site.code).toBe('PLANT-01');
    expect(site.status).toBe('active');
    expect(site.details.siteType).toBe('plant');
    expect(site.details.address.country_code).toBe('LK');
    expect(site.allowedActions).toEqual(['deactivate']);
    expect(site.pullEvents().map((e) => [e.type, e.siteId])).toEqual([
      ['mom.organization.site.created.v1', site.id],
    ]);
    expect(site.pullTransitions()).toMatchObject([
      { action: 'create', fromState: null, toState: 'active' },
    ]);
    expect(site.stateSnapshot()).toMatchObject({ code: 'PLANT-01', status: 'active' });
  });

  it('updates details and reports whether anything changed', () => {
    const site = Site.create({ tenantId: uuid7(), code: 'P1', name: 'P', timeZone: 'UTC', now });
    site.markPersisted();
    site.pullEvents();
    const actor = uuid7();
    expect(site.update({ name: 'P' }, now, actor)).toBe(false);
    expect(site.update({ name: 'Plant One', site_type: 'warehouse' }, now, actor)).toBe(true);
    expect(site.details).toMatchObject({ name: 'Plant One', siteType: 'warehouse' });
    expect(site.pullEvents().map((e) => e.type)).toEqual(['mom.organization.site.updated.v1']);
    expect(() => site.update({ time_zone: 'Nowhere/City' }, now, actor)).toThrow(ValidationFailed);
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

describe('Organization', () => {
  it('owns itself, normalises its code and validates its profile', () => {
    const org = Organization.create({
      body: { code: 'acme', name: 'Acme', default_currency: 'lkr', time_zone: 'Asia/Colombo' },
      now,
      actorId: uuid7(),
    });
    expect(org.tenantId).toBe(org.id);
    expect(org.code).toBe('ACME');
    expect(org.profile.defaultCurrency).toBe('LKR');
    expect(() => Organization.create({ body: { code: '', name: '' }, now, actorId: null })).toThrow(
      ValidationFailed,
    );
  });

  it('is suspended and reactivated by the operator only through its lifecycle', () => {
    const org = Organization.create({ body: { code: 'X1', name: 'X' }, now, actorId: null });
    org.markPersisted();
    org.apply('suspend', now, 'billing', uuid7());
    expect(org.status).toBe('suspended');
    expect(() => org.apply('suspend', now, null, uuid7())).toThrow(InvalidStateTransition);
    org.apply('activate', now, null, uuid7());
    expect(org.status).toBe('active');
  });
});
