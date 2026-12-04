/**
 * A customer organization (the tenant). `tenantId` equals `id` (it owns itself).
 * Persisted in `organization.tenant`; events keep the `mom.organization.tenant`
 * prefix (published contract).
 */
import type {
  AddressView,
  CompanySize,
  CreateOrganizationBody,
  Industry,
  TenantStatus,
  UpdateOrganizationBody,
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

const META: AggregateMeta = {
  aggregateType: 'Tenant',
  eventPrefix: 'mom.organization.tenant',
  publishesState: true,
};

export const ORGANIZATION_LIFECYCLE = new StateMachine<TenantStatus, 'suspend' | 'activate'>(
  'Organization',
  [
    { action: 'suspend', from: ['active'], to: 'suspended' },
    { action: 'activate', from: ['suspended'], to: 'active' },
  ],
);

export interface OrganizationProfile {
  name: string;
  legalName: string | null;
  industry: Industry | null;
  companySize: CompanySize | null;
  email: string | null;
  phone: string | null;
  website: string | null;
  taxRegistrationNumber: string | null;
  logoPath: string | null;
  address: AddressView;
  timeZone: string;
  defaultCurrency: string;
  settings: Record<string, unknown>;
}

export interface OrganizationState extends OrganizationProfile {
  id: string;
  code: string;
  status: TenantStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

const SETTINGS_MAX_BYTES = 32 * 1024;

export class Organization extends AggregateRoot {
  readonly meta = META;
  readonly code: string;
  status: TenantStatus;
  profile: OrganizationProfile;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(state: OrganizationState) {
    super(state.id, state.id, state.version);
    this.code = state.code;
    this.status = state.status;
    const {
      id: _id,
      code: _c,
      status: _s,
      version: _v,
      createdAt,
      updatedAt,
      createdBy,
      updatedBy,
      ...profile
    } = state;
    this.profile = profile;
    this.createdAt = createdAt;
    this.updatedAt = updatedAt;
    this.createdBy = createdBy;
    this.updatedBy = updatedBy;
  }

  static rehydrate(state: OrganizationState): Organization {
    return new Organization(state);
  }

  static normalizeCode(code: string): string {
    return normalizeCode(code);
  }

  /** Self-service creation (the creator becomes owner) or operator provisioning. */
  static create(input: {
    id?: string;
    body: Omit<CreateOrganizationBody, 'time_zone' | 'default_currency'> & {
      time_zone?: string;
      default_currency?: string;
    };
    now: Date;
    actorId: string | null;
  }): Organization {
    const code = normalizeCode(input.body.code);
    const errors = new ErrorCollector();
    checkCode(code, errors);
    const profile = Organization.validateProfile(
      {
        name: input.body.name,
        legalName: clean(input.body.legal_name),
        industry: input.body.industry ?? null,
        companySize: input.body.company_size ?? null,
        email: clean(input.body.email),
        phone: clean(input.body.phone),
        website: clean(input.body.website),
        taxRegistrationNumber: clean(input.body.tax_registration_number),
        logoPath: null,
        address: normalizeAddress(input.body.address),
        timeZone: input.body.time_zone ?? 'UTC',
        defaultCurrency: (input.body.default_currency ?? 'USD').toUpperCase(),
        settings: {},
      },
      errors,
    );
    errors.throwIfAny('Invalid organization');
    const org = new Organization({
      id: input.id ?? uuid7(),
      code,
      status: 'active',
      ...profile,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    org.markNew();
    org.recordTransition('create', null, org.status, input.now);
    org.recordEvent('created', input.now, { tenant_id: org.id, code, name: profile.name });
    return org;
  }

  private static validateProfile(
    profile: OrganizationProfile,
    errors: ErrorCollector,
  ): OrganizationProfile {
    const name = profile.name.trim();
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    checkTimeZone('time_zone', profile.timeZone, errors);
    if (JSON.stringify(profile.settings).length > SETTINGS_MAX_BYTES) {
      errors.add('settings', 'Settings are too large (32 KB max)', 'TOO_LARGE');
    }
    return { ...profile, name };
  }

  snapshot(): Snapshot {
    const p = this.profile;
    return {
      name: p.name,
      legal_name: p.legalName,
      industry: p.industry,
      company_size: p.companySize,
      email: p.email,
      phone: p.phone,
      website: p.website,
      tax_registration_number: p.taxRegistrationNumber,
      logo_path: p.logoPath,
      address: p.address,
      time_zone: p.timeZone,
      default_currency: p.defaultCurrency,
      settings: p.settings,
    };
  }

  /** Partial update; `logo_path` must already be validated by the caller (storage prefix). */
  update(changes: UpdateOrganizationBody, now: Date, actorId: string): boolean {
    const before = JSON.stringify(this.snapshot());
    const p = { ...this.profile };
    if (changes.name !== undefined) p.name = changes.name;
    if (changes.legal_name !== undefined) p.legalName = clean(changes.legal_name);
    if (changes.industry !== undefined) p.industry = changes.industry ?? null;
    if (changes.company_size !== undefined) p.companySize = changes.company_size ?? null;
    if (changes.email !== undefined) p.email = clean(changes.email);
    if (changes.phone !== undefined) p.phone = clean(changes.phone);
    if (changes.website !== undefined) p.website = clean(changes.website);
    if (changes.tax_registration_number !== undefined)
      p.taxRegistrationNumber = clean(changes.tax_registration_number);
    if (changes.address !== undefined) p.address = normalizeAddress(changes.address);
    if (changes.time_zone !== undefined) p.timeZone = changes.time_zone;
    if (changes.default_currency !== undefined) p.defaultCurrency = changes.default_currency;
    if (changes.settings !== undefined) p.settings = changes.settings;
    if (changes.logo_path !== undefined) p.logoPath = changes.logo_path ?? null;
    const errors = new ErrorCollector();
    const validated = Organization.validateProfile(p, errors);
    errors.throwIfAny('Invalid organization');
    this.profile = validated;
    if (JSON.stringify(this.snapshot()) === before) return false;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('updated', now, { tenant_id: this.id, code: this.code, name: validated.name });
    return true;
  }

  /** Operator action (CLI): a suspended organization is closed to all members. */
  apply(action: 'suspend' | 'activate', now: Date, reason: string | null, actorId: string): void {
    const previous = this.status;
    this.status = ORGANIZATION_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent('status_changed', now, {
      tenant_id: this.id,
      from: previous,
      to: this.status,
      reason,
    });
  }

  override stateSnapshot(): JsonObject {
    return {
      tenant_id: this.id,
      code: this.code,
      name: this.profile.name,
      status: this.status,
      time_zone: this.profile.timeZone,
      default_currency: this.profile.defaultCurrency,
    };
  }
}
