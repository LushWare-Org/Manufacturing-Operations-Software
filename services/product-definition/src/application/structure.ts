/**
 * Multi-level BOM explosion and where-used (docs/DEV_SECTIONS/B §4.2).
 *
 *   requirement = line quantity (base unit) / base quantity × parent quantity × (1 + scrap % / 100)
 *
 * A component is exploded further with its effective BOM on the given date for the
 * BOM's plant (active, effective, plant-specific preferred over all-plants), so scrap
 * compounds down the tree. Optional lines are listed but neither exploded nor totalled.
 */
import Decimal from 'decimal.js';
import type { BomExplosion, DefinitionStatus, ExplosionLine, WhereUsedEntry } from '@mom/contracts';
import { Conflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Bom, baseQuantity } from '../domain/bom';
import { BomRepository } from '../infrastructure/bom.repository';
import { MAX_DEPTH, ReferenceRepository } from '../infrastructure/reference.repository';
import { itemSummary } from './boms';

interface RawLine {
  level: number;
  path: string[];
  parentItemId: string;
  itemId: string;
  quantityPer: string;
  scrap: string;
  required: Decimal;
  uom: string;
  optional: boolean;
  child: Bom | null;
}

export async function explode(
  db: Queryable,
  root: Bom,
  quantity: string,
  day: string,
): Promise<BomExplosion> {
  const boms = new BomRepository(db);
  const effective = new Map<string, Promise<Bom | null>>();
  const bomOf = (itemId: string) => {
    if (!effective.has(itemId)) effective.set(itemId, boms.effective(itemId, root.siteId, day));
    return effective.get(itemId)!;
  };

  const raw: RawLine[] = [];
  const walk = async (bom: Bom, qty: Decimal, level: number, path: string[]): Promise<void> => {
    if (level > MAX_DEPTH) {
      throw new Conflict('BOM structure deeper than 50 levels (corrupted data?)', {
        code: 'BOM_CYCLE',
      });
    }
    for (const line of bom.lines) {
      const required = Bom.requirement(line, bom.baseQuantity, qty);
      const child = path.includes(line.componentItemId) ? null : await bomOf(line.componentItemId);
      raw.push({
        level,
        path,
        parentItemId: bom.itemId,
        itemId: line.componentItemId,
        // In the component's base unit, so totals across lines and levels add up.
        quantityPer: baseQuantity(line),
        scrap: line.scrapPercentage,
        required,
        uom: line.baseUom,
        optional: line.isOptional,
        child,
      });
      if (child && !line.isOptional) {
        await walk(child, required, level + 1, [...path, line.componentItemId]);
      }
    }
  };
  await walk(root, new Decimal(quantity), 1, [root.itemId]);

  const items = await new ReferenceRepository(db).items([root.itemId, ...raw.map((r) => r.itemId)]);
  const code = (id: string) => items.get(id)?.code ?? id;

  const totals = new Map<string, { required: Decimal; uom: string; make: boolean }>();
  for (const r of raw) {
    if (r.optional) continue;
    const total = totals.get(r.itemId) ?? { required: new Decimal(0), uom: r.uom, make: false };
    total.required = total.required.plus(r.required);
    total.make ||= r.child !== null;
    totals.set(r.itemId, total);
  }

  const lines: ExplosionLine[] = raw.map((r) => ({
    level: r.level,
    path: r.path.map(code),
    parent_item_id: r.parentItemId,
    item: itemSummary(r.itemId, items),
    quantity_per: r.quantityPer,
    scrap_percentage: r.scrap,
    required_quantity: r.required.toDecimalPlaces(6).toFixed(),
    uom: r.uom,
    is_optional: r.optional,
    make: r.child !== null,
    bom_id: r.child?.id ?? null,
    bom_revision: r.child?.revision ?? null,
  }));
  return {
    bom_id: root.id,
    item: itemSummary(root.itemId, items),
    quantity: new Decimal(quantity).toFixed(),
    date: day,
    lines,
    totals: [...totals].map(([itemId, t]) => ({
      item: itemSummary(itemId, items),
      uom: t.uom,
      required_quantity: t.required.toDecimalPlaces(6).toFixed(),
      make: t.make,
    })),
  };
}

export async function whereUsed(
  db: Queryable,
  itemId: string,
  statuses: DefinitionStatus[],
): Promise<WhereUsedEntry[]> {
  const ref = new ReferenceRepository(db);
  const rows = await ref.whereUsed(itemId, statuses);
  const items = await ref.items(rows.flatMap((r) => [r.parent_item_id, r.component_item_id]));
  return rows.map((r) => ({
    level: r.level,
    bom_id: r.bom_id,
    bom_number: r.bom_number,
    revision: r.revision,
    status: r.status,
    parent: itemSummary(r.parent_item_id, items),
    component: itemSummary(r.component_item_id, items),
    quantity: new Decimal(r.quantity).toFixed(),
    uom: r.uom,
  }));
}
