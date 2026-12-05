/**
 * resources-service commands. Plant-scoped permissions: creation is checked against
 * the payload's site_id by the bus; changes to existing records are checked against
 * the loaded record's plant (`authorize`).
 */
import { z } from 'zod';
import {
  CreateProductionLineBody,
  CreateWorkCenterBody,
  CreateWorkstationBody,
  RESOURCE_ACTIONS,
  SetAvailabilityBody,
  UpdateProductionLineBody,
  UpdateWorkCenterBody,
  UpdateWorkstationBody,
  WORKSTATION_ACTIONS,
  type ProductionLine as ProductionLineView,
  type WorkCenter as WorkCenterView,
  type Workstation as WorkstationView,
} from '@mom/contracts';
import { Conflict, NotFound, PermissionDenied, ValidationFailed } from '@mom/kernel';
import { defineCommand, type CommandContext } from '@mom/service-kit';
import { ProductionLine, WorkCenter, Workstation } from '../domain/resources';
import {
  ProductionLineRepository,
  SiteRefRepository,
  WorkCenterRepository,
  WorkstationRepository,
} from '../infrastructure/repositories';

export const PERMISSIONS = {
  WORK_CENTER_READ: 'resources.work_center.read',
  WORK_CENTER_MANAGE: 'resources.work_center.manage',
  WORKSTATION_READ: 'resources.workstation.read',
  WORKSTATION_MANAGE: 'resources.workstation.manage',
  WORKSTATION_AVAILABILITY: 'resources.workstation.set_availability',
} as const;

export function authorize(ctx: CommandContext, permission: string, siteId: string): void {
  if (!ctx.principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

export async function requireActiveSite(ctx: CommandContext, siteId: string): Promise<void> {
  const site = await new SiteRefRepository(ctx.tx).get(siteId);
  if (!site) throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
  if (site.status !== 'active') {
    throw new ValidationFailed('The plant is inactive', {
      code: 'SITE_INACTIVE',
      violations: [{ field: 'site_id', message: 'The plant is inactive', code: 'INACTIVE' }],
    });
  }
}

const iso = (d: Date) => d.toISOString();

export function productionLineView(l: ProductionLine): ProductionLineView {
  return {
    id: l.id,
    site_id: l.siteId,
    code: l.code,
    name: l.name,
    description: l.description,
    status: l.status,
    allowed_actions: l.allowedActions,
    version: l.version,
    created_at: iso(l.createdAt),
    updated_at: iso(l.updatedAt),
  };
}

export function workCenterView(w: WorkCenter, workstationCount?: number): WorkCenterView {
  return {
    id: w.id,
    site_id: w.siteId,
    code: w.code,
    name: w.name,
    description: w.description,
    work_center_type: w.workCenterType,
    capacity_units: w.capacityUnits,
    efficiency_pct: w.efficiencyPct,
    status: w.status,
    ...(workstationCount !== undefined ? { workstation_count: workstationCount } : {}),
    allowed_actions: w.allowedActions,
    version: w.version,
    created_at: iso(w.createdAt),
    updated_at: iso(w.updatedAt),
  };
}

export function workstationView(w: Workstation): WorkstationView {
  return {
    id: w.id,
    site_id: w.siteId,
    work_center_id: w.workCenterId,
    production_line_id: w.productionLineId,
    code: w.code,
    name: w.name,
    description: w.description,
    workstation_type: w.workstationType,
    capacity_units: w.capacityUnits,
    status: w.status,
    availability: w.availability,
    availability_reason: w.availabilityReason,
    allowed_actions: w.allowedActions,
    version: w.version,
    created_at: iso(w.createdAt),
    updated_at: iso(w.updatedAt),
  };
}

// -- production lines --------------------------------------------------------------------------------
export const CreateProductionLine = defineCommand({
  type: 'resources.CreateProductionLine.v1',
  permission: PERMISSIONS.WORK_CENTER_MANAGE,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: CreateProductionLineBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new ProductionLineRepository(ctx.tx);
    const line = ProductionLine.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      code: cmd.code,
      name: cmd.name,
      description: cmd.description,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.codeExists(line.code)) {
      throw new Conflict(`Production line code ${line.code} already exists`, {
        code: 'CODE_EXISTS',
      });
    }
    await repo.save(line);
    ctx.track(line);
    return productionLineView(line);
  },
});

export const UpdateProductionLine = defineCommand({
  type: 'resources.UpdateProductionLine.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: z.object({ production_line_id: z.uuid(), changes: UpdateProductionLineBody }),
  async handle(cmd, ctx) {
    const repo = new ProductionLineRepository(ctx.tx);
    const line = await repo.get(cmd.production_line_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORK_CENTER_MANAGE, line.siteId);
    ctx.requireVersion(line);
    const changes = line.update(cmd.changes, ctx.now, ctx.principal.id);
    if (Object.keys(changes).length) {
      await repo.save(line);
      ctx.track(line);
    }
    ctx.audit({ resourceType: 'ProductionLine', resourceId: line.id, changes });
    return productionLineView(line);
  },
});

export const ChangeProductionLineStatus = defineCommand({
  type: 'resources.ChangeProductionLineStatus.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: z.object({
    production_line_id: z.uuid(),
    action: z.enum(RESOURCE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new ProductionLineRepository(ctx.tx);
    const line = await repo.get(cmd.production_line_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORK_CENTER_MANAGE, line.siteId);
    ctx.requireVersion(line);
    line.apply(cmd.action, ctx.now, ctx.principal.id, cmd.reason ?? ctx.meta.reason);
    await repo.save(line);
    ctx.track(line);
    return productionLineView(line);
  },
});

// -- work centers ------------------------------------------------------------------------------------
export const CreateWorkCenter = defineCommand({
  type: 'resources.CreateWorkCenter.v1',
  permission: PERMISSIONS.WORK_CENTER_MANAGE,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: CreateWorkCenterBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new WorkCenterRepository(ctx.tx);
    const wc = WorkCenter.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      code: cmd.code,
      name: cmd.name,
      description: cmd.description,
      workCenterType: cmd.work_center_type,
      capacityUnits: cmd.capacity_units,
      efficiencyPct: cmd.efficiency_pct,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.codeExists(wc.code)) {
      throw new Conflict(`Work center code ${wc.code} already exists`, { code: 'CODE_EXISTS' });
    }
    await repo.save(wc);
    ctx.track(wc);
    return workCenterView(wc, 0);
  },
});

export const UpdateWorkCenter = defineCommand({
  type: 'resources.UpdateWorkCenter.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: z.object({ work_center_id: z.uuid(), changes: UpdateWorkCenterBody }),
  async handle(cmd, ctx) {
    const repo = new WorkCenterRepository(ctx.tx);
    const wc = await repo.get(cmd.work_center_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORK_CENTER_MANAGE, wc.siteId);
    ctx.requireVersion(wc);
    const changes = wc.update(
      {
        name: cmd.changes.name,
        description: cmd.changes.description,
        workCenterType: cmd.changes.work_center_type,
        capacityUnits: cmd.changes.capacity_units,
        efficiencyPct: cmd.changes.efficiency_pct,
      },
      ctx.now,
      ctx.principal.id,
    );
    if (Object.keys(changes).length) {
      await repo.save(wc);
      ctx.track(wc);
    }
    ctx.audit({ resourceType: 'WorkCenter', resourceId: wc.id, changes });
    return workCenterView(wc);
  },
});

export const ChangeWorkCenterStatus = defineCommand({
  type: 'resources.ChangeWorkCenterStatus.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORK_CENTER_READ,
  schema: z.object({
    work_center_id: z.uuid(),
    action: z.enum(RESOURCE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new WorkCenterRepository(ctx.tx);
    const wc = await repo.get(cmd.work_center_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORK_CENTER_MANAGE, wc.siteId);
    ctx.requireVersion(wc);
    if (cmd.action === 'deactivate' && (await repo.activeWorkstationCount(wc.id)) > 0) {
      throw new Conflict('Deactivate or move its active workstations first', {
        code: 'WORK_CENTER_IN_USE',
      });
    }
    wc.apply(cmd.action, ctx.now, ctx.principal.id, cmd.reason ?? ctx.meta.reason);
    await repo.save(wc);
    ctx.track(wc);
    return workCenterView(wc);
  },
});

// -- workstations ------------------------------------------------------------------------------------
export const CreateWorkstation = defineCommand({
  type: 'resources.CreateWorkstation.v1',
  permission: PERMISSIONS.WORKSTATION_MANAGE,
  scopePermission: PERMISSIONS.WORKSTATION_READ,
  schema: CreateWorkstationBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new WorkstationRepository(ctx.tx);
    const ws = Workstation.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      workCenter: await new WorkCenterRepository(ctx.tx).facts(cmd.work_center_id),
      productionLine: cmd.production_line_id
        ? await new ProductionLineRepository(ctx.tx).facts(cmd.production_line_id)
        : null,
      code: cmd.code,
      name: cmd.name,
      description: cmd.description,
      workstationType: cmd.workstation_type,
      capacityUnits: cmd.capacity_units,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.codeExists(ws.code)) {
      throw new Conflict(`Workstation code ${ws.code} already exists`, { code: 'CODE_EXISTS' });
    }
    await repo.save(ws);
    ctx.track(ws);
    return workstationView(ws);
  },
});

export const UpdateWorkstation = defineCommand({
  type: 'resources.UpdateWorkstation.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORKSTATION_READ,
  schema: z.object({ workstation_id: z.uuid(), changes: UpdateWorkstationBody }),
  async handle(cmd, ctx) {
    const repo = new WorkstationRepository(ctx.tx);
    const ws = await repo.get(cmd.workstation_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORKSTATION_MANAGE, ws.siteId);
    ctx.requireVersion(ws);
    const lineId = cmd.changes.production_line_id;
    const changes = ws.update(
      {
        name: cmd.changes.name,
        description: cmd.changes.description,
        workstationType: cmd.changes.workstation_type,
        capacityUnits: cmd.changes.capacity_units,
        workCenter: cmd.changes.work_center_id
          ? await new WorkCenterRepository(ctx.tx).facts(cmd.changes.work_center_id)
          : undefined,
        productionLine:
          lineId === undefined
            ? undefined
            : lineId === null
              ? null
              : await new ProductionLineRepository(ctx.tx).facts(lineId),
      },
      ctx.now,
      ctx.principal.id,
    );
    if (Object.keys(changes).length) {
      await repo.save(ws);
      ctx.track(ws);
    }
    ctx.audit({ resourceType: 'Workstation', resourceId: ws.id, changes });
    return workstationView(ws);
  },
});

export const ChangeWorkstationStatus = defineCommand({
  type: 'resources.ChangeWorkstationStatus.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORKSTATION_READ,
  schema: z.object({
    workstation_id: z.uuid(),
    action: z.enum(WORKSTATION_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new WorkstationRepository(ctx.tx);
    const ws = await repo.get(cmd.workstation_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORKSTATION_MANAGE, ws.siteId);
    ctx.requireVersion(ws);
    if (cmd.action === 'activate') {
      const wc = await new WorkCenterRepository(ctx.tx).facts(ws.workCenterId);
      if (wc.status !== 'active') {
        throw new Conflict('Activate the work center first', { code: 'WORK_CENTER_INACTIVE' });
      }
    }
    ws.apply(cmd.action, ctx.now, ctx.principal.id, cmd.reason ?? ctx.meta.reason);
    await repo.save(ws);
    ctx.track(ws);
    return workstationView(ws);
  },
});

export const SetWorkstationAvailability = defineCommand({
  type: 'resources.SetWorkstationAvailability.v1',
  permission: null,
  scopePermission: PERMISSIONS.WORKSTATION_READ,
  schema: SetAvailabilityBody.extend({ workstation_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new WorkstationRepository(ctx.tx);
    const ws = await repo.get(cmd.workstation_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.WORKSTATION_AVAILABILITY, ws.siteId);
    ctx.requireVersion(ws);
    const reason = cmd.reason ?? ctx.meta.reason ?? null;
    if (ws.setAvailability(cmd.availability, reason, ctx.now, ctx.principal.id)) {
      await repo.save(ws);
      ctx.track(ws);
    }
    return workstationView(ws);
  },
});

export const RESOURCES_COMMANDS = [
  CreateProductionLine,
  UpdateProductionLine,
  ChangeProductionLineStatus,
  CreateWorkCenter,
  UpdateWorkCenter,
  ChangeWorkCenterStatus,
  CreateWorkstation,
  UpdateWorkstation,
  ChangeWorkstationStatus,
  SetWorkstationAvailability,
];
