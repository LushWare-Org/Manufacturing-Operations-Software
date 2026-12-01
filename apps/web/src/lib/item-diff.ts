import type { Item, ProcurementType, UpdateItemBody } from '@mom/contracts';

export interface ItemEdit {
  name: string;
  description: string;
  procurement: ProcurementType;
  shelf_life_days: number | null;
}

/** Only send what changed; emptied optional fields go to `clear`. */
export function diffItem(item: Item, values: ItemEdit): UpdateItemBody {
  const changes: UpdateItemBody = { clear: [] };
  if (values.name.trim() !== item.name) changes.name = values.name.trim();
  if (values.procurement !== item.procurement) changes.procurement = values.procurement;
  const description = values.description.trim();
  if (description !== (item.description ?? '')) {
    if (description) changes.description = description;
    else changes.clear!.push('description');
  }
  if (values.shelf_life_days !== item.shelf_life_days) {
    if (values.shelf_life_days === null) changes.clear!.push('shelf_life_days');
    else changes.shelf_life_days = values.shelf_life_days;
  }
  return changes;
}
