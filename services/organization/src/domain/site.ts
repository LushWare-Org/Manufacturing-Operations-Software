/**
 * Sites: plants / factories, the root of the ISA-95 hierarchy. Every operational
 * record in every service is site-scoped. Areas, lines, calendars, shift
 * patterns, UoM and reason codes join this service in Phase 1 (docs/09 §9.3).
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import type { SiteAction, SiteStatus } from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  StateMachine,
  isValidTimeZone,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._-]{0,39}$/;
export const CODE_RULE = "1-40 chars: A-Z, 0-9, '.', '_', '-'";

export const SITE_LIFECYCLE = new StateMachine<SiteStatus, SiteAction>('Site', [
  { action: 'deactivate', from: ['active'], to: 'inactive' },
  { action: 'activate', from: ['inactive'], to: 'active' },
]);

const META: AggregateMeta = {
  aggregateType: 'Site',
  eventPrefix: 'mom.organization.site',
  publishesState: true,
};

export interface SiteState {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  timeZone: string;
  status: SiteStatus;
  address: Record<string, string>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class Site extends AggregateRoot {
  readonly meta = META;
  code: string;
  name: string;
  timeZone: string;
  status: SiteStatus;
  address: Record<string, string>;
  readonly createdAt: Date;
  updatedAt: Date;

  private constructor(state: SiteState) {
    super(state.id, state.tenantId, state.version);
    this.code = state.code;
    this.name = state.name;
    this.timeZone = state.timeZone;
    this.status = state.status;
    this.address = state.address;
    this.createdAt = state.createdAt;
    this.updatedAt = state.updatedAt;
  }

  static rehydrate(state: SiteState): Site {
    return new Site(state);
  }

  static create(input: {
    tenantId: string;
    code: string;
    name: string;
    timeZone: string;
    now: Date;
    address?: Record<string, string>;
  }): Site {
    const code = input.code.trim().toUpperCase();
    const name = input.name.trim();
    const errors = new ErrorCollector();
    if (!CODE_PATTERN.test(code)) errors.add('code', CODE_RULE, 'INVALID_CODE');
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    if (!isValidTimeZone(input.timeZone)) {
      errors.add('time_zone', `Unknown IANA time zone '${input.timeZone}'`, 'INVALID_TIME_ZONE');
    }
    errors.throwIfAny('Invalid site');

    const site = new Site({
      id: uuid7(),
      tenantId: input.tenantId,
      code,
      name,
      timeZone: input.timeZone,
      status: 'active',
      address: input.address ?? {},
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
    });
    site.markNew();
    site.recordTransition('create', null, site.status, input.now);
    site.recordEvent(
      'created',
      input.now,
      { site_id: site.id, code, name, time_zone: site.timeZone },
      { siteId: site.id },
    );
    return site;
  }

  apply(action: string, now: Date, reason: string | null = null): void {
    const previous = this.status;
    this.status = SITE_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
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
      name: this.name,
      time_zone: this.timeZone,
      status: this.status,
    };
  }
}
