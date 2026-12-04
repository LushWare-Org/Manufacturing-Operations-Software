/**
 * Revision lifecycle shared by BOMs and routings (docs/DEV_SECTIONS/B §4.4).
 *
 *   draft → under_review (submit) → approved (approve) | draft (return)
 *   approved → active (activate; the previous active revision → superseded)
 *   draft | approved | superseded → archived
 *
 * One row per revision: a revision is identified by its number + revision and
 * never changes after it leaves draft (also enforced by database triggers).
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import Decimal from 'decimal.js';
import type { DefinitionAction, DefinitionStatus } from '@mom/contracts';
import {
  AggregateRoot,
  type ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  ValidationFailed,
} from '@mom/kernel';

export const DEFINITION_LIFECYCLE = new StateMachine<DefinitionStatus, DefinitionAction>(
  'Definition',
  [
    { action: 'submit', from: ['draft'], to: 'under_review' },
    { action: 'return', from: ['under_review'], to: 'draft' },
    { action: 'approve', from: ['under_review'], to: 'approved' },
    { action: 'activate', from: ['approved'], to: 'active' },
    { action: 'archive', from: ['draft', 'approved', 'superseded'], to: 'archived' },
  ],
);

/** Event name per action (`mom.product_definition.bom.<name>.v1`). */
export const ACTION_EVENT: Record<DefinitionAction, string> = {
  submit: 'submitted',
  return: 'returned',
  approve: 'approved',
  activate: 'activated',
  archive: 'archived',
};

/** Which permission an action needs: `<kind>` in `product_definition.bom.<kind>`. */
export const ACTION_PERMISSION: Record<DefinitionAction, 'update' | 'approve'> = {
  submit: 'update',
  return: 'approve',
  approve: 'approve',
  activate: 'approve',
  archive: 'approve',
};

/** Statuses whose structure counts for cycle checks and "has a BOM" (not retired). */
export const LIVE_STATUSES: DefinitionStatus[] = ['draft', 'under_review', 'approved', 'active'];
/** Statuses a production order may use. */
export const RELEASED_STATUSES: DefinitionStatus[] = ['approved', 'active'];

export type ChangeSet = Record<string, { from: unknown; to: unknown }>;

export interface HeaderState {
  id: string;
  tenantId: string;
  itemId: string;
  siteId: string | null;
  number: string;
  revision: number;
  name: string;
  description: string | null;
  status: DefinitionStatus;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  approvedAt: Date | null;
  approvedBy: string | null;
  activatedAt: Date | null;
  activatedBy: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export const NUMBER_PATTERN = /^[A-Z0-9][A-Z0-9._/-]{0,39}$/;

export function normalizeNumber(errors: ErrorCollector, field: string, raw: string): string {
  const value = raw.trim().toUpperCase();
  if (!NUMBER_PATTERN.test(value)) {
    errors.add(field, "1-40 chars: A-Z, 0-9, '.', '_', '/', '-'", 'INVALID_CODE');
  }
  return value;
}

export function checkEffectivity(
  errors: ErrorCollector,
  from: string | null,
  to: string | null,
): void {
  if (from && to && to < from) {
    errors.add('effective_to', 'Effective to must be on or after effective from', 'OUT_OF_RANGE');
  }
}

/** Normalized decimal string ("1.50" → "1.5"); `check` validates the range. */
export function decimal(
  errors: ErrorCollector,
  field: string,
  raw: string,
  check: (d: Decimal) => string | null,
): string {
  let value: Decimal;
  try {
    value = new Decimal(raw);
  } catch {
    errors.add(field, 'Not a decimal number', 'INVALID_NUMBER');
    return raw;
  }
  const problem = check(value);
  if (problem) errors.add(field, problem, 'OUT_OF_RANGE');
  return value.toFixed();
}

export const positive = (d: Decimal) => (d.gt(0) ? null : 'Must be greater than zero');
export const nonNegative = (d: Decimal) => (d.gte(0) ? null : 'Must not be negative');

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Base of BOM and routing revisions: header fields, lifecycle and draft-only guard. */
export abstract class DefinitionHeader extends AggregateRoot {
  itemId: string;
  siteId: string | null;
  readonly number: string;
  readonly revision: number;
  name: string;
  description: string | null;
  status: DefinitionStatus;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  approvedAt: Date | null;
  approvedBy: string | null;
  activatedAt: Date | null;
  activatedBy: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  protected abstract readonly label: string;
  protected abstract readonly notEditableCode: string;

  protected constructor(s: HeaderState) {
    super(s.id, s.tenantId, s.version);
    this.itemId = s.itemId;
    this.siteId = s.siteId;
    this.number = s.number;
    this.revision = s.revision;
    this.name = s.name;
    this.description = s.description;
    this.status = s.status;
    this.effectiveFrom = s.effectiveFrom;
    this.effectiveTo = s.effectiveTo;
    this.approvedAt = s.approvedAt;
    this.approvedBy = s.approvedBy;
    this.activatedAt = s.activatedAt;
    this.activatedBy = s.activatedBy;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  /** Lines and defining fields change only in draft; later changes need a new revision. */
  requireDraft(): void {
    if (this.status !== 'draft') {
      throw new InvalidStateTransition(
        `${this.label} ${this.number} revision ${this.revision} is ${this.status}; create a new revision to change it`,
        { code: this.notEditableCode, details: { status: this.status } },
      );
    }
  }

  get allowedActions(): DefinitionAction[] {
    return DEFINITION_LIFECYCLE.allowedActions(this.status);
  }

  /** Is this revision valid on `day` (YYYY-MM-DD)? */
  effectiveOn(day: string): boolean {
    return (
      (!this.effectiveFrom || this.effectiveFrom <= day) &&
      (!this.effectiveTo || this.effectiveTo >= day)
    );
  }

  protected touchBy(now: Date, actorId: string | null): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
  }

  /** Apply header changes (draft only); returns wire-name changes. */
  protected applyHeader(next: Record<string, unknown>, wire: Record<string, string>): ChangeSet {
    const changes: ChangeSet = {};
    for (const [field, value] of Object.entries(next)) {
      const current = (this as unknown as Record<string, unknown>)[field];
      if (value !== undefined && !same(current, value)) {
        changes[wire[field] ?? field] = { from: current, to: value };
        (this as unknown as Record<string, unknown>)[field] = value;
      }
    }
    return changes;
  }

  protected validateHeader(errors: ErrorCollector): void {
    if (!this.name.trim()) errors.add('name', 'Name is required', 'REQUIRED');
    checkEffectivity(errors, this.effectiveFrom, this.effectiveTo);
  }

  /** submit | return | approve | activate | archive. */
  apply(action: string, now: Date, actorId: string | null, reason: string | null = null): void {
    const previous = this.status;
    this.status = DEFINITION_LIFECYCLE.target(previous, action);
    if (action === 'approve') {
      this.approvedAt = now;
      this.approvedBy = actorId;
    }
    if (action === 'activate') {
      this.activatedAt = now;
      this.activatedBy = actorId;
    }
    this.touchBy(now, actorId);
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent(
      ACTION_EVENT[action as DefinitionAction],
      now,
      { ...this.reference(), action, from: previous, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  /** The active revision is replaced by a newly activated one of the same number. */
  supersede(now: Date, actorId: string | null, byId: string): void {
    if (this.status !== 'active') {
      throw new InvalidStateTransition(`Only the active revision can be superseded`);
    }
    this.status = 'superseded';
    this.touchBy(now, actorId);
    const reason = `Superseded by ${byId}`;
    this.recordTransition('supersede', 'active', 'superseded', now, reason);
    this.recordEvent(
      'superseded',
      now,
      { ...this.reference(), superseded_by: byId },
      { siteId: this.siteId },
    );
  }

  protected abstract reference(): Record<string, unknown>;
}

export function throwIfAny(errors: ErrorCollector, message: string, code: string): void {
  const violations = errors.violations;
  if (violations.length > 0) throw new ValidationFailed(message, { code, violations });
}
