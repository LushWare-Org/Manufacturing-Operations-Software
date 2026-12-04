/**
 * Sites: plants, warehouses and offices, the root of the ISA-95 hierarchy.
 * Every operational record in every service is site-scoped (`site_id`).
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import type {
  AddressView,
  CreateSiteBody,
  SiteAction,
  SiteStatus,
  SiteType,
  UpdateSiteBody,
} from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  StateMachine,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import {
  checkCode,
  checkTimeZone,
  clean,
  normalizeAddress,
  normalizeCode,
  type Snapshot,
} from './common';

export { CODE_PATTERN, CODE_RULE } from './common';

export const SITE_LIFECYCLE = new StateMachine<SiteStatus, SiteAction>('Site', [
  { action: 'deactivate', from: ['active'], to: 'inactive' },
  { action: 'activate', from: ['inactive'], to: 'active' },
]);

const META: AggregateMeta = {
  aggregateType: 'Site',
  eventPrefix: 'mom.organization.site',
  publishesState: true,
};

export interface SiteDetails {
  name: string;
  siteType: SiteType;
  timeZone: string;
  description: string | null;
  email: string | null;
  phone: string | null;
  address: AddressView;
}

export interface SiteState extends SiteDetails {
  id: string;
  tenantId: string;
  code: string;
  status: SiteStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class Site extends AggregateRoot {
  readonly meta = META;
  code: string;
  status: SiteStatus;
  details: SiteDetails;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(state: SiteState) {
    super(state.id, state.tenantId, state.version);
    this.code = state.code;
    this.status = state.status;
    this.details = {
      name: state.name,
      siteType: state.siteType,
      timeZone: state.timeZone,
      description: state.description,
      email: state.email,
      phone: state.phone,
      address: state.address,
    };
    this.createdAt = state.createdAt;
    this.updatedAt = state.updatedAt;
    this.createdBy = state.createdBy;
    this.updatedBy = state.updatedBy;
  }

  static rehydrate(state: SiteState): Site {
    return new Site(state);
  }

  get name(): string {
    return this.details.name;
  }

  get timeZone(): string {
    return this.details.timeZone;
  }

  static create(input: {
    tenantId: string;
    code: string;
    name: string;
    timeZone: string;
    now: Date;
    siteType?: SiteType;
    description?: string | null;
    email?: string | null;
    phone?: string | null;
    address?: CreateSiteBody['address'];
    actorId?: string | null;
  }): Site {
    const code = normalizeCode(input.code);
    const errors = new ErrorCollector();
    checkCode(code, errors);
    const details = Site.validate(
      {
        name: input.name,
        siteType: input.siteType ?? 'plant',
        timeZone: input.timeZone,
        description: clean(input.description),
        email: clean(input.email),
        phone: clean(input.phone),
        address: normalizeAddress(input.address),
      },
      errors,
    );
    errors.throwIfAny('Invalid site');

    const site = new Site({
      id: uuid7(),
      tenantId: input.tenantId,
      code,
      status: 'active',
      ...details,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId ?? null,
      updatedBy: input.actorId ?? null,
    });
    site.markNew();
    site.recordTransition('create', null, site.status, input.now);
    site.recordEvent(
      'created',
      input.now,
      {
        site_id: site.id,
        code,
        name: details.name,
        time_zone: details.timeZone,
        site_type: details.siteType,
      },
      { siteId: site.id },
    );
    return site;
  }

  private static validate(details: SiteDetails, errors: ErrorCollector): SiteDetails {
    const name = details.name.trim();
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    checkTimeZone('time_zone', details.timeZone, errors);
    return { ...details, name };
  }

  snapshot(): Snapshot {
    const d = this.details;
    return {
      name: d.name,
      site_type: d.siteType,
      time_zone: d.timeZone,
      description: d.description,
      email: d.email,
      phone: d.phone,
      address: d.address,
    };
  }

  update(changes: UpdateSiteBody, now: Date, actorId: string): boolean {
    const before = JSON.stringify(this.snapshot());
    const d = { ...this.details };
    if (changes.name !== undefined) d.name = changes.name;
    if (changes.site_type !== undefined) d.siteType = changes.site_type;
    if (changes.time_zone !== undefined) d.timeZone = changes.time_zone;
    if (changes.description !== undefined) d.description = clean(changes.description);
    if (changes.email !== undefined) d.email = clean(changes.email);
    if (changes.phone !== undefined) d.phone = clean(changes.phone);
    if (changes.address !== undefined) d.address = normalizeAddress(changes.address);
    const errors = new ErrorCollector();
    const validated = Site.validate(d, errors);
    errors.throwIfAny('Invalid site');
    this.details = validated;
    if (JSON.stringify(this.snapshot()) === before) return false;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent(
      'updated',
      now,
      { site_id: this.id, code: this.code, name: validated.name, time_zone: validated.timeZone },
      { siteId: this.id },
    );
    return true;
  }

  apply(
    action: string,
    now: Date,
    reason: string | null = null,
    actorId: string | null = null,
  ): void {
    const previous = this.status;
    this.status = SITE_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
    if (actorId) this.updatedBy = actorId;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { site_id: this.id, code: this.code, from: previous, to: this.status, reason },
      { siteId: this.id },
    );
  }

  get allowedActions(): SiteAction[] {
    return SITE_LIFECYCLE.allowedActions(this.status);
  }

  override stateSnapshot(): JsonObject {
    return {
      site_id: this.id,
      code: this.code,
      name: this.details.name,
      time_zone: this.details.timeZone,
      status: this.status,
      site_type: this.details.siteType,
    };
  }
}
