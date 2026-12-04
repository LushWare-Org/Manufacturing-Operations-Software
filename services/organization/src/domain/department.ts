/**
 * Departments: organization-wide or belonging to one plant, optionally nested.
 *
 * Hierarchy rules (also enforced by the database trigger trg_department_hierarchy):
 * - a parent belongs to the same organization (composite FK);
 * - an organization-wide department only has organization-wide parents; a plant
 *   department's parent is organization-wide or in the same plant;
 * - the parent is active; no cycles; at most 6 levels.
 */
import type { DepartmentAction, DepartmentStatus } from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  StateMachine,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import { checkCode, clean, normalizeCode, type Snapshot } from './common';

export const DEPARTMENT_LIFECYCLE = new StateMachine<DepartmentStatus, DepartmentAction>(
  'Department',
  [
    { action: 'deactivate', from: ['active'], to: 'inactive' },
    { action: 'activate', from: ['inactive'], to: 'active' },
  ],
);

export const MAX_DEPARTMENT_DEPTH = 6;

const META: AggregateMeta = {
  aggregateType: 'Department',
  eventPrefix: 'mom.organization.department',
  publishesState: true,
};

export interface DepartmentState {
  id: string;
  tenantId: string;
  siteId: string | null;
  parentId: string | null;
  code: string;
  name: string;
  description: string | null;
  status: DepartmentStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

/** What the hierarchy check needs to know about the proposed parent. */
export interface ParentFacts {
  id: string;
  siteId: string | null;
  status: DepartmentStatus;
  /** Ids from the parent up to the root (parent first). */
  ancestorIds: string[];
}

function hierarchyError(message: string): ValidationFailed {
  return new ValidationFailed(message, {
    code: 'INVALID_HIERARCHY',
    violations: [{ field: 'parent_id', message, code: 'INVALID_HIERARCHY' }],
  });
}

export function checkParent(
  self: { id: string; siteId: string | null },
  parent: ParentFacts | null,
): void {
  if (!parent) return;
  if (parent.id === self.id || parent.ancestorIds.includes(self.id)) {
    throw hierarchyError('A department cannot be placed under itself or its own sub-department');
  }
  if (parent.siteId !== null && parent.siteId !== self.siteId) {
    throw hierarchyError('The parent department belongs to another plant');
  }
  if (parent.status !== 'active') throw hierarchyError('The parent department is inactive');
  if (parent.ancestorIds.length + 2 > MAX_DEPARTMENT_DEPTH) {
    throw hierarchyError(`Departments can be nested at most ${MAX_DEPARTMENT_DEPTH} levels deep`);
  }
}

export class Department extends AggregateRoot {
  readonly meta = META;
  readonly siteId: string | null;
  parentId: string | null;
  readonly code: string;
  name: string;
  description: string | null;
  status: DepartmentStatus;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: DepartmentState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.parentId = s.parentId;
    this.code = s.code;
    this.name = s.name;
    this.description = s.description;
    this.status = s.status;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(state: DepartmentState): Department {
    return new Department(state);
  }

  static create(input: {
    tenantId: string;
    code: string;
    name: string;
    description?: string | null;
    siteId?: string | null;
    parent: ParentFacts | null;
    now: Date;
    actorId: string;
  }): Department {
    const code = normalizeCode(input.code);
    const name = input.name.trim();
    const errors = new ErrorCollector();
    checkCode(code, errors);
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    errors.throwIfAny('Invalid department');
    const id = uuid7();
    const siteId = input.siteId ?? null;
    checkParent({ id, siteId }, input.parent);
    const d = new Department({
      id,
      tenantId: input.tenantId,
      siteId,
      parentId: input.parent?.id ?? null,
      code,
      name,
      description: clean(input.description),
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    d.markNew();
    d.recordTransition('create', null, d.status, input.now);
    d.recordEvent('created', input.now, d.stateSnapshot(), { siteId });
    return d;
  }

  snapshot(): Snapshot {
    return { name: this.name, description: this.description, parent_id: this.parentId };
  }

  update(
    changes: { name?: string; description?: string | null; parent?: ParentFacts | null },
    now: Date,
    actorId: string,
  ): boolean {
    const before = JSON.stringify(this.snapshot());
    if (changes.name !== undefined) {
      const name = changes.name.trim();
      if (!name) {
        throw new ValidationFailed('Invalid department', {
          violations: [{ field: 'name', message: 'Name is required', code: 'REQUIRED' }],
        });
      }
      this.name = name;
    }
    if (changes.description !== undefined) this.description = clean(changes.description);
    if (changes.parent !== undefined) {
      checkParent({ id: this.id, siteId: this.siteId }, changes.parent);
      this.parentId = changes.parent?.id ?? null;
    }
    if (JSON.stringify(this.snapshot()) === before) return false;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('updated', now, this.stateSnapshot(), { siteId: this.siteId });
    return true;
  }

  apply(action: string, now: Date, reason: string | null, actorId: string): void {
    const previous = this.status;
    this.status = DEPARTMENT_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { department_id: this.id, code: this.code, from: previous, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  get allowedActions(): DepartmentAction[] {
    return DEPARTMENT_LIFECYCLE.allowedActions(this.status);
  }

  override stateSnapshot(): JsonObject {
    return {
      department_id: this.id,
      code: this.code,
      name: this.name,
      site_id: this.siteId,
      parent_id: this.parentId,
      status: this.status,
    };
  }
}
