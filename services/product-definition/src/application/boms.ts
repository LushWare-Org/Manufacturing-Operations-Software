/**
 * BOM commands and views (docs/DEV_SECTIONS/B §2.3 W1, §5.2).
 *
 * BOMs are organization-level master data: permissions are organization-wide.
 * Every line change takes the organization's BOM-structure lock and re-checks the
 * changed lines (items, units, cycles); submit / approve / activate re-validate the
 * whole revision. Activation supersedes the previous active revision in the same
 * transaction.
 */
import { z } from 'zod';
import {
  BomLineInput,
  CreateBomBody,
  DEFINITION_ACTIONS,
  DuplicateBomBody,
  UpdateBomBody,
  UpdateBomLineBody,
  type Bom as BomResource,
  type ItemSummary,
} from '@mom/contracts';
import { Conflict, PermissionDenied, type Violation } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { Bom, baseQuantity, type BomLineData } from '../domain/bom';
import { ACTION_PERMISSION, DEFINITION_LIFECYCLE, LIVE_STATUSES } from '../domain/definition';
import { BomRepository } from '../infrastructure/bom.repository';
import { ReferenceRepository, type ItemFacts } from '../infrastructure/reference.repository';
import {
  bomLineProblems,
  bomProblems,
  applyConversions,
  checkBomLines,
  fail,
  requireManufacturable,
  requireSite,
  resolveAlternatives,
  resolveLines,
} from './validation';

export const BOM_PERMISSIONS = {
  READ: 'product_definition.bom.read',
  CREATE: 'product_definition.bom.create',
  UPDATE: 'product_definition.bom.update',
  APPROVE: 'product_definition.bom.approve',
} as const;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function itemSummary(id: string, items: Map<string, ItemFacts>): ItemSummary {
  const item = items.get(id);
  return item
    ? { id, code: item.code, name: item.name, base_uom: item.baseUom, item_type: item.itemType }
    : { id, code: '?', name: 'Unknown item', base_uom: '?' };
}

/** Resource view; `lineCount` given = header-only (list) view. */
export async function bomView(db: Queryable, bom: Bom, lineCount?: number): Promise<BomResource> {
  const ref = new ReferenceRepository(db);
  const withLines = lineCount === undefined;
  const items = await ref.items(withLines ? bom.referencedItemIds() : [bom.itemId]);
  const hasBom = withLines
    ? await new BomRepository(db).itemsWithBom(
        bom.lines.map((l) => l.componentItemId),
        LIVE_STATUSES,
      )
    : new Set<string>();
  return {
    id: bom.id,
    item: itemSummary(bom.itemId, items),
    site_id: bom.siteId,
    bom_number: bom.bomNumber,
    revision: bom.revision,
    name: bom.name,
    description: bom.description,
    bom_type: bom.bomType,
    base_quantity: bom.baseQuantity,
    status: bom.status,
    effective_from: bom.effectiveFrom,
    effective_to: bom.effectiveTo,
    approved_at: iso(bom.approvedAt),
    approved_by: bom.approvedBy,
    activated_at: iso(bom.activatedAt),
    line_count: lineCount ?? bom.lines.length,
    ...(withLines
      ? {
          lines: bom.lines.map((l) => ({
            id: l.id,
            line_no: l.lineNo,
            component: itemSummary(l.componentItemId, items),
            quantity: l.quantity,
            uom: l.uom,
            base_quantity: baseQuantity(l),
            base_uom: l.baseUom,
            conversion_factor: l.conversionFactor,
            scrap_percentage: l.scrapPercentage,
            is_optional: l.isOptional,
            consume_at_operation: l.consumeAtOperation,
            issue_method: l.issueMethod,
            notes: l.notes,
            has_bom: hasBom.has(l.componentItemId),
            alternatives: l.alternatives.map((a) => ({
              id: a.id,
              item: itemSummary(a.itemId, items),
              quantity: a.quantity,
              uom: a.uom,
              base_quantity: baseQuantity(a),
              base_uom: a.baseUom,
              conversion_factor: a.conversionFactor,
              priority: a.priority,
              notes: a.notes,
            })),
          })),
        }
      : {}),
    allowed_actions: bom.allowedActions,
    version: bom.version,
    created_at: bom.createdAt.toISOString(),
    updated_at: bom.updatedAt.toISOString(),
    created_by: bom.createdBy,
  };
}

function authorize(ctx: CommandContext, permission: string): void {
  if (!ctx.principal.can(permission, null)) {
    throw new PermissionDenied(`Missing permission ${permission}`, { details: { permission } });
  }
}

/** Copies (new revision, duplicate) may carry obsolete components to be fixed in draft; never cycles. */
async function checkCopyForCycles(ref: ReferenceRepository, bom: Bom): Promise<void> {
  await ref.lockBomStructure(bom.tenantId);
  const cycles = (await bomLineProblems(ref, bom)).filter((p) => p.code === 'BOM_CYCLE');
  if (cycles.length > 0) fail('BOM_CYCLE', cycles[0]!.message, cycles);
}

async function finish(ctx: CommandContext, repo: BomRepository, bom: Bom): Promise<BomResource> {
  await repo.save(bom);
  ctx.track(bom);
  return bomView(ctx.tx, bom);
}

export const CreateBom = defineCommand({
  type: 'product_definition.CreateBom.v1',
  permission: BOM_PERMISSIONS.CREATE,
  schema: CreateBomBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    await requireManufacturable(ref, cmd.item_id);
    await requireSite(ref, cmd.site_id);
    const bom = Bom.create({
      tenantId: ctx.tenantId,
      itemId: cmd.item_id,
      siteId: cmd.site_id ?? null,
      bomNumber: cmd.bom_number,
      name: cmd.name,
      description: cmd.description,
      bomType: cmd.bom_type,
      baseQuantity: cmd.base_quantity,
      effectiveFrom: cmd.effective_from,
      effectiveTo: cmd.effective_to,
      lines: await resolveLines(ref, cmd.lines),
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.numberExists(bom.bomNumber)) {
      throw new Conflict(
        `BOM number ${bom.bomNumber} already exists; create a new revision instead`,
        {
          code: 'BOM_NUMBER_EXISTS',
        },
      );
    }
    if (bom.lines.length > 0) await checkBomLines(ref, bom, bom.lines);
    return finish(ctx, repo, bom);
  },
});

export const UpdateBom = defineCommand({
  type: 'product_definition.UpdateBom.v1',
  permission: BOM_PERMISSIONS.UPDATE,
  schema: UpdateBomBody.extend({ bom_id: z.uuid() }),
  siteId: () => null,
  async handle(cmd, ctx) {
    const repo = new BomRepository(ctx.tx);
    const bom = await repo.get(cmd.bom_id, { forUpdate: true });
    ctx.requireVersion(bom);
    if (cmd.site_id) await requireSite(new ReferenceRepository(ctx.tx), cmd.site_id);
    bom.updateHeader(
      {
        name: cmd.name,
        description: cmd.description,
        siteId: cmd.site_id,
        bomType: cmd.bom_type,
        baseQuantity: cmd.base_quantity,
        effectiveFrom: cmd.effective_from,
        effectiveTo: cmd.effective_to,
      },
      ctx.now,
      ctx.principal.id,
    );
    return finish(ctx, repo, bom);
  },
});

export const AddBomLine = defineCommand({
  type: 'product_definition.AddBomLine.v1',
  permission: BOM_PERMISSIONS.UPDATE,
  schema: BomLineInput.extend({ bom_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    const bom = await repo.get(cmd.bom_id, { forUpdate: true });
    ctx.requireVersion(bom);
    const { bom_id: _, ...input } = cmd;
    const [data] = await resolveLines(ref, [input]);
    const line = bom.addLine(data!, ctx.now, ctx.principal.id);
    await checkBomLines(ref, bom, [line]);
    return finish(ctx, repo, bom);
  },
});

export const UpdateBomLine = defineCommand({
  type: 'product_definition.UpdateBomLine.v1',
  permission: BOM_PERMISSIONS.UPDATE,
  schema: UpdateBomLineBody.extend({ bom_id: z.uuid(), line_id: z.uuid() }),
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    const bom = await repo.get(cmd.bom_id, { forUpdate: true });
    ctx.requireVersion(bom);
    const patch: Partial<BomLineData> = {
      quantity: cmd.quantity,
      uom: cmd.uom,
      scrapPercentage: cmd.scrap_percentage,
      isOptional: cmd.is_optional,
      consumeAtOperation: cmd.consume_at_operation,
      issueMethod: cmd.issue_method,
      notes: cmd.notes,
      lineNo: cmd.line_no,
      alternatives: cmd.alternatives ? await resolveAlternatives(ref, cmd.alternatives) : undefined,
    };
    const line = bom.updateLine(cmd.line_id, patch, ctx.now, ctx.principal.id);
    await checkBomLines(ref, bom, [line]);
    return finish(ctx, repo, bom);
  },
});

export const RemoveBomLine = defineCommand({
  type: 'product_definition.RemoveBomLine.v1',
  permission: BOM_PERMISSIONS.UPDATE,
  schema: z.strictObject({ bom_id: z.uuid(), line_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new BomRepository(ctx.tx);
    const bom = await repo.get(cmd.bom_id, { forUpdate: true });
    ctx.requireVersion(bom);
    bom.removeLine(cmd.line_id, ctx.now, ctx.principal.id);
    return finish(ctx, repo, bom);
  },
});

/** submit | return | approve | activate | archive (POST /boms/{id}/{action}). */
export const ChangeBomStatus = defineCommand({
  type: 'product_definition.ChangeBomStatus.v1',
  permission: null,
  schema: z.strictObject({
    bom_id: z.uuid(),
    action: z.enum(DEFINITION_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    authorize(ctx, `product_definition.bom.${ACTION_PERMISSION[cmd.action]}`);
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    const bom = await repo.get(cmd.bom_id, { forUpdate: true });
    ctx.requireVersion(bom);
    const reason = cmd.reason ?? ctx.meta.reason;

    if (cmd.action === 'submit' || cmd.action === 'approve' || cmd.action === 'activate') {
      // Fail on the state first: validating a revision that cannot move is noise.
      DEFINITION_LIFECYCLE.target(bom.status, cmd.action);
      const problems: Violation[] = await bomProblems(ref, bom);
      if (problems.length > 0)
        fail('BOM_INVALID', `The BOM cannot be ${cmd.action}d: ${problems[0]!.message}`, problems);
    }
    if (cmd.action === 'activate') {
      const current = await repo.findActive(bom.bomNumber, { forUpdate: true });
      if (current && current.id !== bom.id) {
        current.supersede(ctx.now, ctx.principal.id, bom.id);
        await repo.save(current);
        ctx.track(current);
      }
    }
    bom.apply(cmd.action, ctx.now, ctx.principal.id, reason);
    return finish(ctx, repo, bom);
  },
});

/** A new draft revision (max + 1) with the content of this one. */
export const CreateBomRevision = defineCommand({
  type: 'product_definition.CreateBomRevision.v1',
  permission: BOM_PERMISSIONS.CREATE,
  schema: z.strictObject({ bom_id: z.uuid() }),
  siteId: () => null,
  successStatus: 201,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    const source = await repo.get(cmd.bom_id);
    await requireManufacturable(ref, source.itemId);
    const bom = source.copy({
      revision: (await repo.maxRevision(source.bomNumber)) + 1,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    // A new draft takes today's conversions; submit reports a unit that no longer converts.
    await applyConversions(ref, bom.lines);
    await checkCopyForCycles(ref, bom);
    return finish(ctx, repo, bom);
  },
});

/** A new BOM number (revision 1), optionally for another item. */
export const DuplicateBom = defineCommand({
  type: 'product_definition.DuplicateBom.v1',
  permission: BOM_PERMISSIONS.CREATE,
  schema: DuplicateBomBody.extend({ bom_id: z.uuid() }),
  siteId: () => null,
  successStatus: 201,
  async handle(cmd, ctx) {
    const ref = new ReferenceRepository(ctx.tx);
    const repo = new BomRepository(ctx.tx);
    const source = await repo.get(cmd.bom_id);
    const itemId = cmd.item_id ?? source.itemId;
    await requireManufacturable(ref, itemId);
    const bom = source.copy({
      bomNumber: cmd.bom_number,
      revision: 1,
      itemId,
      name: cmd.name,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.numberExists(bom.bomNumber)) {
      throw new Conflict(`BOM number ${bom.bomNumber} already exists`, {
        code: 'BOM_NUMBER_EXISTS',
      });
    }
    // A new draft takes today's conversions; submit reports a unit that no longer converts.
    await applyConversions(ref, bom.lines);
    await checkCopyForCycles(ref, bom);
    return finish(ctx, repo, bom);
  },
});

export const BOM_COMMANDS = [
  CreateBom,
  UpdateBom,
  AddBomLine,
  UpdateBomLine,
  RemoveBomLine,
  ChangeBomStatus,
  CreateBomRevision,
  DuplicateBom,
];
