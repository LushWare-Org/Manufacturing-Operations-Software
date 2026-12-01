/** A customer organisation. `tenantId` equals `id` (it owns itself). */
import type { TenantStatus } from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import { CODE_PATTERN, CODE_RULE } from './site';

const META: AggregateMeta = {
  aggregateType: 'Tenant',
  eventPrefix: 'mom.organization.tenant',
  publishesState: true,
};

export interface TenantState {
  id: string;
  code: string;
  name: string;
  status: TenantStatus;
  version: number;
  createdAt: Date;
}

export class Tenant extends AggregateRoot {
  readonly meta = META;
  code: string;
  name: string;
  status: TenantStatus;
  readonly createdAt: Date;

  private constructor(state: TenantState) {
    super(state.id, state.id, state.version);
    this.code = state.code;
    this.name = state.name;
    this.status = state.status;
    this.createdAt = state.createdAt;
  }

  static rehydrate(state: TenantState): Tenant {
    return new Tenant(state);
  }

  static normalizeCode(code: string): string {
    return code.trim().toUpperCase();
  }

  static provision(input: { code: string; name: string; now: Date }): Tenant {
    const code = Tenant.normalizeCode(input.code);
    const name = input.name.trim();
    const errors = new ErrorCollector();
    if (!CODE_PATTERN.test(code)) errors.add('code', CODE_RULE, 'INVALID_CODE');
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    errors.throwIfAny('Invalid tenant');
    const tenant = new Tenant({
      id: uuid7(),
      code,
      name,
      status: 'active',
      version: 1,
      createdAt: input.now,
    });
    tenant.markNew();
    tenant.recordEvent('created', input.now, { tenant_id: tenant.id, code, name });
    return tenant;
  }

  override stateSnapshot(): JsonObject {
    return { tenant_id: this.id, code: this.code, name: this.name, status: this.status };
  }
}
