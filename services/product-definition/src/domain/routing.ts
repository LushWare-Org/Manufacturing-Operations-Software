/**
 * Routing revision (docs/DEV_SECTIONS/B §2.3 W2, §3.2, §4.3).
 *
 * Operations are performed at a work center (optionally a default workstation of it).
 * `sequential` routings run operations in sequence order; `network` routings declare
 * finish-to-start dependencies, so branches can run in parallel. The graph must be
 * acyclic. Work-center checks need the resources projection and run in the
 * application layer.
 */
import type { DefinitionStatus, RoutingStateData, Sequencing } from '@mom/contracts';
import {
  ErrorCollector,
  NotFound,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import {
  DefinitionHeader,
  checkEffectivity,
  decimal,
  nonNegative,
  normalizeNumber,
  throwIfAny,
  type ChangeSet,
  type HeaderState,
} from './definition';

const META: AggregateMeta = {
  aggregateType: 'Routing',
  eventPrefix: 'mom.product_definition.routing',
  publishesState: true,
};

const OPERATION_CODE = /^[A-Za-z0-9._/-]{1,20}$/;

export interface RoutingOperationState {
  id: string;
  operationCode: string;
  sequence: number;
  name: string;
  description: string | null;
  instructions: string | null;
  workCenterId: string;
  workstationId: string | null;
  setupMinutes: string;
  runMinutesPerUnit: string;
  isMandatory: boolean;
  documentId: string | null;
}

export type RoutingOperationData = Omit<RoutingOperationState, 'id'>;

export interface Dependency {
  predecessorId: string;
  successorId: string;
}

export interface RoutingState extends HeaderState {
  sequencing: Sequencing;
  operations: RoutingOperationState[];
  dependencies: Dependency[];
}

/**
 * Topological order of `ids` under `edges`, or null when the graph has a cycle
 * (Kahn's algorithm; ties broken by the order of `ids`).
 */
export function topologicalOrder(ids: string[], edges: Dependency[]): string[] | null {
  const incoming = new Map(ids.map((id) => [id, 0]));
  for (const e of edges) incoming.set(e.successorId, (incoming.get(e.successorId) ?? 0) + 1);
  const ready = ids.filter((id) => incoming.get(id) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const e of edges) {
      if (e.predecessorId !== id) continue;
      const n = incoming.get(e.successorId)! - 1;
      incoming.set(e.successorId, n);
      if (n === 0) ready.push(e.successorId);
    }
  }
  return order.length === ids.length ? order : null;
}

export class Routing extends DefinitionHeader {
  readonly meta = META;
  protected readonly label = 'Routing';
  protected readonly notEditableCode = 'ROUTING_NOT_EDITABLE';
  sequencing: Sequencing;
  operations: RoutingOperationState[];
  dependencies: Dependency[];
  linesDirty = false;

  private constructor(s: RoutingState) {
    super(s);
    this.sequencing = s.sequencing;
    this.operations = s.operations;
    this.dependencies = s.dependencies;
  }

  static rehydrate(state: RoutingState): Routing {
    return new Routing(state);
  }

  get routingNumber(): string {
    return this.number;
  }

  static create(input: {
    tenantId: string;
    itemId: string;
    siteId: string | null;
    routingNumber: string;
    revision?: number;
    name: string;
    description?: string | null;
    sequencing: Sequencing;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
    operations: (RoutingOperationData & { id?: string })[];
    dependencies?: Dependency[];
    now: Date;
    actorId: string | null;
    origin?: Record<string, unknown>;
  }): Routing {
    const errors = new ErrorCollector();
    const number = normalizeNumber(errors, 'routing_number', input.routingNumber);
    if (!input.name.trim()) errors.add('name', 'Name is required', 'REQUIRED');
    checkEffectivity(errors, input.effectiveFrom ?? null, input.effectiveTo ?? null);
    throwIfAny(errors, 'Invalid routing', 'ROUTING_INVALID');

    const routing = new Routing({
      id: uuid7(),
      tenantId: input.tenantId,
      itemId: input.itemId,
      siteId: input.siteId,
      number,
      revision: input.revision ?? 1,
      name: input.name.trim(),
      description: input.description ?? null,
      status: 'draft',
      effectiveFrom: input.effectiveFrom ?? null,
      effectiveTo: input.effectiveTo ?? null,
      approvedAt: null,
      approvedBy: null,
      activatedAt: null,
      activatedBy: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
      sequencing: input.sequencing,
      operations: [],
      dependencies: [],
    });
    // Copies keep their graph: map old operation ids to the new ones.
    const ids = new Map<string, string>();
    for (const op of input.operations) {
      const created = routing.pushOperation(op);
      if (op.id) ids.set(op.id, created.id);
    }
    routing.validateOperations();
    if (input.dependencies?.length) {
      routing.dependencies = input.dependencies.map((d) => ({
        predecessorId: ids.get(d.predecessorId) ?? d.predecessorId,
        successorId: ids.get(d.successorId) ?? d.successorId,
      }));
      routing.validateDependencies(routing.dependencies);
    }
    routing.markNew();
    routing.linesDirty = true;
    routing.recordTransition('create', null, 'draft', input.now);
    routing.recordEvent(
      'created',
      input.now,
      {
        ...routing.reference(),
        operation_count: routing.operations.length,
        ...(input.origin ?? {}),
      },
      { siteId: routing.siteId },
    );
    return routing;
  }

  copy(input: {
    routingNumber?: string;
    revision: number;
    itemId?: string;
    name?: string | null;
    now: Date;
    actorId: string | null;
  }): Routing {
    return Routing.create({
      tenantId: this.tenantId,
      itemId: input.itemId ?? this.itemId,
      siteId: this.siteId,
      routingNumber: input.routingNumber ?? this.number,
      revision: input.revision,
      name: input.name ?? this.name,
      description: this.description,
      sequencing: this.sequencing,
      effectiveFrom: input.routingNumber ? this.effectiveFrom : null,
      effectiveTo: input.routingNumber ? this.effectiveTo : null,
      operations: this.operations,
      dependencies: this.dependencies,
      now: input.now,
      actorId: input.actorId,
      origin: { copied_from: this.id, copied_from_revision: this.revision },
    });
  }

  updateHeader(
    input: {
      name?: string;
      description?: string | null;
      siteId?: string | null;
      sequencing?: Sequencing;
      effectiveFrom?: string | null;
      effectiveTo?: string | null;
    },
    now: Date,
    actorId: string | null,
  ): ChangeSet {
    this.requireDraft();
    const changes = this.applyHeader(
      {
        name: input.name?.trim(),
        description: input.description,
        siteId: input.siteId,
        sequencing: input.sequencing,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
      },
      { siteId: 'site_id', effectiveFrom: 'effective_from', effectiveTo: 'effective_to' },
    );
    const errors = new ErrorCollector();
    this.validateHeader(errors);
    throwIfAny(errors, 'Invalid routing', 'ROUTING_INVALID');
    // Sequential routings derive their chain from the sequence numbers.
    if (changes.sequencing && this.sequencing === 'sequential' && this.dependencies.length > 0) {
      this.dependencies = [];
      this.linesDirty = true;
    }
    if (Object.keys(changes).length > 0) {
      this.touchBy(now, actorId);
      this.recordEvent('updated', now, { ...this.reference(), changes }, { siteId: this.siteId });
    }
    return changes;
  }

  // -- operations --------------------------------------------------------------------------

  private buildOperation(
    errors: ErrorCollector,
    id: string,
    data: RoutingOperationData,
  ): RoutingOperationState {
    const operationCode = data.operationCode.trim();
    if (!OPERATION_CODE.test(operationCode)) {
      errors.add(
        'operation_code',
        'Operation code: 1-20 characters A-Z, 0-9, . _ / -',
        'INVALID_CODE',
      );
    }
    if (!data.name.trim()) errors.add('name', 'Name is required', 'REQUIRED');
    if (!Number.isInteger(data.sequence) || data.sequence < 1) {
      errors.add('sequence', 'Sequence must be a positive integer', 'OUT_OF_RANGE');
    }
    return {
      ...data,
      id,
      operationCode,
      name: data.name.trim(),
      setupMinutes: decimal(errors, 'setup_minutes', data.setupMinutes, nonNegative),
      runMinutesPerUnit: decimal(
        errors,
        'run_minutes_per_unit',
        data.runMinutesPerUnit,
        nonNegative,
      ),
    };
  }

  private pushOperation(data: RoutingOperationData): RoutingOperationState {
    const errors = new ErrorCollector();
    const op = this.buildOperation(errors, uuid7(), data);
    throwIfAny(errors, 'Invalid operation', 'ROUTING_INVALID');
    this.operations.push(op);
    return op;
  }

  private validateOperations(): void {
    const errors = new ErrorCollector();
    const codes = new Set<string>();
    const sequences = new Set<number>();
    for (const op of this.operations) {
      if (codes.has(op.operationCode)) {
        errors.add(
          'operation_code',
          `Operation code ${op.operationCode} is used twice`,
          'DUPLICATE_OPERATION_CODE',
        );
      }
      if (sequences.has(op.sequence)) {
        errors.add('sequence', `Sequence ${op.sequence} is used twice`, 'DUPLICATE_SEQUENCE');
      }
      codes.add(op.operationCode);
      sequences.add(op.sequence);
    }
    throwIfAny(errors, 'Invalid operations', 'ROUTING_INVALID');
    this.operations.sort((a, b) => a.sequence - b.sequence);
  }

  operation(operationId: string): RoutingOperationState {
    const op = this.operations.find((o) => o.id === operationId);
    if (!op) {
      throw new NotFound(`Routing operation ${operationId} not found`, {
        code: 'OPERATION_NOT_FOUND',
      });
    }
    return op;
  }

  addOperation(
    data: RoutingOperationData,
    now: Date,
    actorId: string | null,
  ): RoutingOperationState {
    this.requireDraft();
    const op = this.pushOperation(data);
    this.validateOperations();
    this.changed(
      'operation_added',
      { operation_id: op.id, operation_code: op.operationCode },
      now,
      actorId,
    );
    return op;
  }

  updateOperation(
    operationId: string,
    patch: Partial<RoutingOperationData>,
    now: Date,
    actorId: string | null,
  ): RoutingOperationState {
    this.requireDraft();
    const current = this.operation(operationId);
    const errors = new ErrorCollector();
    const merged = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
    }
    const next = this.buildOperation(errors, current.id, merged);
    throwIfAny(errors, 'Invalid operation', 'ROUTING_INVALID');
    this.operations = this.operations.map((o) => (o.id === operationId ? next : o));
    this.validateOperations();
    this.changed(
      'operation_updated',
      { operation_id: next.id, operation_code: next.operationCode },
      now,
      actorId,
    );
    return next;
  }

  removeOperation(operationId: string, now: Date, actorId: string | null): void {
    this.requireDraft();
    const op = this.operation(operationId);
    this.operations = this.operations.filter((o) => o.id !== operationId);
    this.dependencies = this.dependencies.filter(
      (d) => d.predecessorId !== operationId && d.successorId !== operationId,
    );
    this.changed(
      'operation_removed',
      { operation_id: op.id, operation_code: op.operationCode },
      now,
      actorId,
    );
  }

  // -- dependencies ------------------------------------------------------------------------

  private validateDependencies(edges: Dependency[]): void {
    const errors = new ErrorCollector();
    const ids = new Set(this.operations.map((o) => o.id));
    const seen = new Set<string>();
    for (const e of edges) {
      if (!ids.has(e.predecessorId) || !ids.has(e.successorId)) {
        errors.add(
          'dependencies',
          'Both operations must belong to this routing',
          'OPERATION_NOT_FOUND',
        );
      }
      if (e.predecessorId === e.successorId) {
        errors.add('dependencies', 'An operation cannot depend on itself', 'ROUTING_CYCLE');
      }
      const key = `${e.predecessorId}>${e.successorId}`;
      if (seen.has(key)) errors.add('dependencies', 'Duplicate dependency', 'DUPLICATE');
      seen.add(key);
    }
    throwIfAny(errors, 'Invalid dependencies', 'ROUTING_INVALID');
    if (!topologicalOrder([...ids], edges)) {
      throw new ValidationFailed('The dependencies form a cycle', {
        code: 'ROUTING_CYCLE',
        violations: [
          {
            field: 'dependencies',
            message: 'The dependencies form a cycle',
            code: 'ROUTING_CYCLE',
          },
        ],
      });
    }
  }

  /** Replace the dependency graph (network routings only). */
  setDependencies(edges: Dependency[], now: Date, actorId: string | null): void {
    this.requireDraft();
    if (this.sequencing !== 'network' && edges.length > 0) {
      throw new ValidationFailed(
        'Sequential routings follow the sequence; switch to network first',
        {
          code: 'ROUTING_INVALID',
          violations: [
            {
              field: 'dependencies',
              message: 'Only network routings have dependencies',
              code: 'NOT_NETWORK',
            },
          ],
        },
      );
    }
    this.validateDependencies(edges);
    this.dependencies = edges.map((e) => ({ ...e }));
    this.changed('dependencies_set', { dependency_count: edges.length }, now, actorId);
  }

  /** Finish-to-start edges in force: the declared graph, or the sequence chain. */
  effectiveDependencies(): Dependency[] {
    if (this.sequencing === 'network') return this.dependencies;
    const ordered = [...this.operations].sort((a, b) => a.sequence - b.sequence);
    return ordered.slice(1).map((op, i) => ({ predecessorId: ordered[i]!.id, successorId: op.id }));
  }

  predecessorsOf(operationId: string): string[] {
    return this.effectiveDependencies()
      .filter((d) => d.successorId === operationId)
      .map((d) => d.predecessorId);
  }

  private changed(
    change: string,
    data: Record<string, unknown>,
    now: Date,
    actorId: string | null,
  ): void {
    this.linesDirty = true;
    this.touchBy(now, actorId);
    this.recordEvent(
      'updated',
      now,
      { ...this.reference(), change, ...data },
      { siteId: this.siteId },
    );
  }

  structureProblems(): { field: string; message: string; code: string }[] {
    if (this.operations.length === 0) {
      return [
        {
          field: 'operations',
          message: 'A routing needs at least one operation',
          code: 'ROUTING_EMPTY',
        },
      ];
    }
    const order = topologicalOrder(
      this.operations.map((o) => o.id),
      this.effectiveDependencies(),
    );
    return order
      ? []
      : [
          {
            field: 'dependencies',
            message: 'The dependencies form a cycle',
            code: 'ROUTING_CYCLE',
          },
        ];
  }

  protected reference(): Record<string, unknown> {
    return {
      routing_id: this.id,
      item_id: this.itemId,
      routing_number: this.number,
      revision: this.revision,
    };
  }

  override stateSnapshot(): JsonObject {
    const data: RoutingStateData = {
      routing_id: this.id,
      item_id: this.itemId,
      site_id: this.siteId,
      routing_number: this.number,
      revision: this.revision,
      name: this.name,
      sequencing: this.sequencing,
      status: this.status as DefinitionStatus,
      effective_from: this.effectiveFrom,
      effective_to: this.effectiveTo,
      operations: this.operations.map((o) => ({
        id: o.id,
        operation_code: o.operationCode,
        sequence: o.sequence,
        name: o.name,
        description: o.description,
        instructions: o.instructions,
        work_center_id: o.workCenterId,
        workstation_id: o.workstationId,
        setup_minutes: o.setupMinutes,
        run_minutes_per_unit: o.runMinutesPerUnit,
        is_mandatory: o.isMandatory,
        document_id: o.documentId,
      })),
      // The graph in force, so consumers need not re-derive sequential chains.
      dependencies: this.effectiveDependencies().map((d) => ({
        predecessor_id: d.predecessorId,
        successor_id: d.successorId,
      })),
    };
    return data as unknown as JsonObject;
  }
}
