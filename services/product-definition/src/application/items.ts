/** Item commands and the item resource view. */
import { z } from 'zod';
import {
  CreateItemBody,
  ITEM_ACTIONS,
  UpdateItemBody,
  type Item as ItemResource,
} from '@mom/contracts';
import { Conflict } from '@mom/kernel';
import { defineCommand } from '@mom/service-kit';
import { Item } from '../domain/item';
import { ItemRepository } from '../infrastructure/item.repository';

export function itemView(item: Item): ItemResource {
  return {
    id: item.id,
    code: item.code,
    name: item.name,
    description: item.description,
    item_type: item.itemType,
    base_uom: item.baseUom,
    tracking: item.tracking,
    procurement: item.procurement,
    status: item.status,
    shelf_life_days: item.shelfLifeDays,
    attributes: item.attributes,
    allowed_actions: item.allowedActions,
    version: item.version,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  };
}

export const CreateItem = defineCommand({
  type: 'product_definition.CreateItem.v1',
  permission: 'product_definition.item.create',
  schema: CreateItemBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new ItemRepository(ctx.tx);
    const item = Item.create({
      tenantId: ctx.tenantId,
      code: cmd.code,
      name: cmd.name,
      itemType: cmd.item_type,
      baseUom: cmd.base_uom,
      tracking: cmd.tracking,
      procurement: cmd.procurement,
      description: cmd.description,
      shelfLifeDays: cmd.shelf_life_days,
      attributes: cmd.attributes,
      now: ctx.now,
    });
    if (await repo.codeExists(item.code)) {
      throw new Conflict(`Item code ${item.code} already exists`, { code: 'ITEM_CODE_EXISTS' });
    }
    await repo.save(item);
    ctx.track(item);
    return itemView(item);
  },
});

/** Partial update. Fields omitted are unchanged; list fields in `clear` to null them. */
export const UpdateItem = defineCommand({
  type: 'product_definition.UpdateItem.v1',
  permission: 'product_definition.item.update',
  schema: UpdateItemBody.extend({ item_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new ItemRepository(ctx.tx);
    const item = await repo.get(cmd.item_id, { forUpdate: true });
    ctx.requireVersion(item);
    item.updateDetails({
      now: ctx.now,
      name: cmd.name,
      description: cmd.description,
      procurement: cmd.procurement,
      shelfLifeDays: cmd.shelf_life_days,
      attributes: cmd.attributes,
      clear: cmd.clear,
    });
    await repo.save(item);
    ctx.track(item);
    return itemView(item);
  },
});

export const ChangeItemStatus = defineCommand({
  type: 'product_definition.ChangeItemStatus.v1',
  permission: 'product_definition.item.change_status',
  schema: z.strictObject({
    item_id: z.uuid(),
    action: z.enum(ITEM_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new ItemRepository(ctx.tx);
    const item = await repo.get(cmd.item_id, { forUpdate: true });
    ctx.requireVersion(item);
    item.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason);
    await repo.save(item);
    ctx.track(item);
    return itemView(item);
  },
});

export const PRODUCT_DEFINITION_COMMANDS = [CreateItem, UpdateItem, ChangeItemStatus];
