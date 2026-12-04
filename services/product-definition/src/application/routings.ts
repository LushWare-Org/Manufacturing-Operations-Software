/**
 * Routing commands and views (docs/DEV_SECTIONS/B §2.3 W2, §5.2). Same lifecycle as
 * BOMs; operations reference work centers and workstations through the local
 * projections of resources-service.
 */
import { z } from 'zod';
import {
  CreateRoutingBody,
  DEFINITION_ACTIONS,
  DuplicateRoutingBody,
  RoutingOperationInput,
  SetDependenciesBody,
  UpdateRoutingBody,
  UpdateRoutingOperationBody,
  type Routing as RoutingResource,
} from '@mom/contracts';
import { Conflict, PermissionDenied } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { ACTION_PERMISSION, DEFINITION_LIFECYCLE } from '../domain/definition';
import { Routing, type RoutingOperationData } from '../domain/routing';
import { ReferenceRepository } from '../infrastructure/reference.repository';
import { RoutingRepository } from '../infrastructure/routing.repository';
import { itemSummary } from './boms';
import {
  checkOperations,
  fail,
  operationData,
  requireManufacturable,
  requireSite,
  routingProblems,
} from './validation';

export const ROUTING_PERMISSIONS = {
  READ: 'product_definition.routing.read',
  CREATE: 'product_definition.routing.create',
  UPDATE: 'product_definition.routing.update',
  APPROVE: 'product_definition.routing.approve',
} as const;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export async function routingView(
  db: Queryable,
  routing: Routing,
  operationCount?: number,
): Promise<RoutingResource> {
  const ref = new ReferenceRepository(db);
  const withOperations = operationCount === undefined;
  const items = await ref.items([routing.itemId]);
  const centers = await ref.workCenters(routing.operations.map((o) => o.workCenterId));
  const stations = await ref.workstations(
    routing.operations.flatMap((o) => (o.workstationId ? [o.workstationId] : [])),
  );
  const summary = (
    id: string,
    facts: { code: string; name: string; status: string } | undefined,
  ) => ({
    id,
    code: facts?.code ?? '?',
    name: facts?.name ?? 'Unknown',
    status: facts?.status ?? 'unknown',
  });
  return {
    id: routing.id,
    item: itemSummary(routing.itemId, items),
    site_id: routing.siteId,
    routing_number: routing.routingNumber,
    revision: routing.revision,
    name: routing.name,
    description: routing.description,
    sequencing: routing.sequencing,
    status: routing.status,
    effective_from: routing.effectiveFrom,
    effective_to: routing.effectiveTo,
    approved_at: iso(routing.approvedAt),
    approved_by: routing.approvedBy,
    activated_at: iso(routing.activatedAt),
    operation_count: operationCount ?? routing.operations.length,
    ...(withOperations
      ? {
          operations: routing.operations.map((o) => ({
            id: o.id,
            operation_code: o.operationCode,
            sequence: o.sequence,
            name: o.name,
            description: o.description,
            instructions: o.instructions,
            work_center: summary(o.workCenterId, centers.get(o.workCenterId)),
            workstation: o.workstationId
              ? summary(o.workstationId, stations.get(o.workstationId))
              : null,
            setup_minutes: o.setupMinutes,
            run_minutes_per_unit: o.runMinutesPerUnit,
            is_mandatory: o.isMandatory,
            document_id: o.documentId,
            predecessor_ids: routing.predecessorsOf(o.id),
          })),
        }
      : {}),
    allowed_actions: routing.allowedActions,
    version: routing.version,
    created_at: routing.createdAt.toISOString(),
    updated_at: routing.updatedAt.toISOString(),
    created_by: routing.createdBy,
  };
}

function authorize(ctx: CommandContext, permission: string): void {
  if (!ctx.principal.can(permission, null)) {
    throw new PermissionDenied(`Missing permission ${permission}`, { details: { permission } });
  }
}

async function finish(ctx: CommandContext, repo: RoutingRepository, routing: Routing) {
  await repo.save(routing);
  ctx.track(routing);
  return routingView(ctx.tx, routing);
}

export const CreateRouting = defineCommand({
  type: 'product_definition.CreateRouting.v1',
  permission: ROUTING_PERMISSIONS.CREATE,
  schema: CreateRoutingBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new RoutingRepository(ctx.tx);
    await requireManufacturable(ref, cmd.item_id);
    await requireSite(ref, cmd.site_id);
    const routing = Routing.create({
      tenantId: ctx.tenantId,
      itemId: cmd.item_id,
      siteId: cmd.site_id ?? null,
      routingNumber: cmd.routing_number,
      name: cmd.name,
      description: cmd.description,
      sequencing: cmd.sequencing,
      effectiveFrom: cmd.effective_from,
      effectiveTo: cmd.effective_to,
      operations: cmd.operations.map(operationData),
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.numberExists(routing.routingNumber)) {
      throw new Conflict(
        `Routing number ${routing.routingNumber} already exists; create a new revision instead`,
        { code: 'ROUTING_NUMBER_EXISTS' },
      );
    }
    await checkOperations(ref, routing, routing.operations);
    return finish(ctx, repo, routing);
  },
});

export const UpdateRouting = defineCommand({
  type: 'product_definition.UpdateRouting.v1',
  permission: ROUTING_PERMISSIONS.UPDATE,
  schema: UpdateRoutingBody.extend({ routing_id: z.uuid() }),
  siteId: () => null,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    if (cmd.site_id) await requireSite(ref, cmd.site_id);
    const changes = routing.updateHeader(
      {
        name: cmd.name,
        description: cmd.description,
        siteId: cmd.site_id,
        sequencing: cmd.sequencing,
        effectiveFrom: cmd.effective_from,
        effectiveTo: cmd.effective_to,
      },
      ctx.now,
      ctx.principal.id,
    );
    // Moving to a plant: every operation must still be performable there.
    if (changes.site_id) await checkOperations(ref, routing, routing.operations);
    return finish(ctx, repo, routing);
  },
});

export const AddRoutingOperation = defineCommand({
  type: 'product_definition.AddRoutingOperation.v1',
  permission: ROUTING_PERMISSIONS.UPDATE,
  schema: RoutingOperationInput.extend({ routing_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    const { routing_id: _, ...input } = cmd;
    const op = routing.addOperation(operationData(input), ctx.now, ctx.principal.id);
    await checkOperations(new ReferenceRepository(ctx.tx), routing, [op]);
    return finish(ctx, repo, routing);
  },
});

export const UpdateRoutingOperation = defineCommand({
  type: 'product_definition.UpdateRoutingOperation.v1',
  permission: ROUTING_PERMISSIONS.UPDATE,
  schema: UpdateRoutingOperationBody.extend({ routing_id: z.uuid(), operation_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    const patch: Partial<RoutingOperationData> = {
      operationCode: cmd.operation_code,
      sequence: cmd.sequence,
      name: cmd.name,
      description: cmd.description,
      instructions: cmd.instructions,
      workCenterId: cmd.work_center_id,
      workstationId: cmd.workstation_id,
      setupMinutes: cmd.setup_minutes,
      runMinutesPerUnit: cmd.run_minutes_per_unit,
      isMandatory: cmd.is_mandatory,
      documentId: cmd.document_id,
    };
    const op = routing.updateOperation(cmd.operation_id, patch, ctx.now, ctx.principal.id);
    await checkOperations(new ReferenceRepository(ctx.tx), routing, [op]);
    return finish(ctx, repo, routing);
  },
});

export const RemoveRoutingOperation = defineCommand({
  type: 'product_definition.RemoveRoutingOperation.v1',
  permission: ROUTING_PERMISSIONS.UPDATE,
  schema: z.strictObject({ routing_id: z.uuid(), operation_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    routing.removeOperation(cmd.operation_id, ctx.now, ctx.principal.id);
    return finish(ctx, repo, routing);
  },
});

/** Replace the dependency graph of a network routing (PUT /routings/{id}/dependencies). */
export const SetRoutingDependencies = defineCommand({
  type: 'product_definition.SetRoutingDependencies.v1',
  permission: ROUTING_PERMISSIONS.UPDATE,
  schema: SetDependenciesBody.extend({ routing_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    routing.setDependencies(
      cmd.dependencies.map((d) => ({
        predecessorId: d.predecessor_id,
        successorId: d.successor_id,
      })),
      ctx.now,
      ctx.principal.id,
    );
    return finish(ctx, repo, routing);
  },
});

export const ChangeRoutingStatus = defineCommand({
  type: 'product_definition.ChangeRoutingStatus.v1',
  permission: null,
  schema: z.strictObject({
    routing_id: z.uuid(),
    action: z.enum(DEFINITION_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    authorize(ctx, `product_definition.routing.${ACTION_PERMISSION[cmd.action]}`);
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new RoutingRepository(ctx.tx);
    const routing = await repo.get(cmd.routing_id, { forUpdate: true });
    ctx.requireVersion(routing);
    if (cmd.action === 'submit' || cmd.action === 'approve' || cmd.action === 'activate') {
      DEFINITION_LIFECYCLE.target(routing.status, cmd.action);
      const problems = await routingProblems(ref, routing);
      if (problems.length > 0) {
        fail(
          'ROUTING_INVALID',
          `The routing cannot be ${cmd.action}d: ${problems[0]!.message}`,
          problems,
        );
      }
    }
    if (cmd.action === 'activate') {
      const current = await repo.findActive(routing.routingNumber, { forUpdate: true });
      if (current && current.id !== routing.id) {
        current.supersede(ctx.now, ctx.principal.id, routing.id);
        await repo.save(current);
        ctx.track(current);
      }
    }
    routing.apply(cmd.action, ctx.now, ctx.principal.id, cmd.reason ?? ctx.meta.reason);
    return finish(ctx, repo, routing);
  },
});

export const CreateRoutingRevision = defineCommand({
  type: 'product_definition.CreateRoutingRevision.v1',
  permission: ROUTING_PERMISSIONS.CREATE,
  schema: z.strictObject({ routing_id: z.uuid() }),
  siteId: () => null,
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const source = await repo.get(cmd.routing_id);
    await requireManufacturable(new ReferenceRepository(ctx.tx), source.itemId);
    const routing = source.copy({
      revision: (await repo.maxRevision(source.routingNumber)) + 1,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    return finish(ctx, repo, routing);
  },
});

export const DuplicateRouting = defineCommand({
  type: 'product_definition.DuplicateRouting.v1',
  permission: ROUTING_PERMISSIONS.CREATE,
  schema: DuplicateRoutingBody.extend({ routing_id: z.uuid() }),
  siteId: () => null,
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new RoutingRepository(ctx.tx);
    const source = await repo.get(cmd.routing_id);
    const itemId = cmd.item_id ?? source.itemId;
    await requireManufacturable(new ReferenceRepository(ctx.tx), itemId);
    const routing = source.copy({
      routingNumber: cmd.routing_number,
      revision: 1,
      itemId,
      name: cmd.name,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.numberExists(routing.routingNumber)) {
      throw new Conflict(`Routing number ${routing.routingNumber} already exists`, {
        code: 'ROUTING_NUMBER_EXISTS',
      });
    }
    return finish(ctx, repo, routing);
  },
});

export const ROUTING_COMMANDS = [
  CreateRouting,
  UpdateRouting,
  AddRoutingOperation,
  UpdateRoutingOperation,
  RemoveRoutingOperation,
  SetRoutingDependencies,
  ChangeRoutingStatus,
  CreateRoutingRevision,
  DuplicateRouting,
];
