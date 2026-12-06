/**
 * Material consumption (plan §5.9): one record per production order or maintenance job. The plan
 * comes from reservations or is set explicitly; actuals are read from the ledger (issues and
 * returns referencing the order, reversals included), so they can never disagree with stock.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ConsumptionReturnBody,
  CreateConsumptionBody,
  RecordWastageBody,
  SetConsumptionPlanBody,
  type ConsumptionLine,
  type ConsumptionListQuery,
  type ConsumptionRecord,
  type ConsumptionRecordDetail,
  type ConsumptionWastage,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  decodeCursor,
  encodeCursor,
  type CommandContext,
  type Queryable,
} from '@mom/service-kit';
import { D, fmt } from '../domain/quantities';
import { InventoryRecord } from '../domain/rules';
import { consumptionFigures } from '../domain/valuation';
import { escapeLike, iso, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  canSeeValue,
  conflict,
  getItem,
  invalid,
  itemRefs,
  notFound,
  PERMISSIONS as P,
  requireActiveSite,
  toBaseQuantity,
} from './common';
import { commandEnv } from './events';
import {
  ensureConsumptionRecord,
  insertMovement,
  postMovement,
  type ConsumptionRecordRow,
  type MovementRow,
} from './ledger';
import { checkVersion, prepareLines, requireOrder } from './movements';
import { movementViews } from './queries';

export async function getRecordRow(db: Queryable, id: string, forUpdate = false) {
  const r = await one<ConsumptionRecordRow>(
    db,
    sql`SELECT * FROM inventory.consumption_record WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!r) throw notFound('CONSUMPTION_NOT_FOUND', 'Consumption record not found');
  return r;
}

/** Movements that consume against the record's reference. */
const movementMatch = (r: ConsumptionRecordRow) => sql`(
  ${r.production_order_id ? sql`m.production_order_id = ${r.production_order_id} OR` : sql``}
  (m.reference_type = ${r.reference_type}
   AND COALESCE(m.reference_id::text, m.reference_number) = ${r.reference_id ?? r.reference_number}))`;

export async function consumptionLines(
  db: Queryable,
  r: ConsumptionRecordRow,
  showValue: boolean,
): Promise<ConsumptionLine[]> {
  const plan = await rows<{ item_id: string; planned_quantity: string; uom: string }>(
    db,
    sql`SELECT item_id, planned_quantity::text, uom FROM inventory.consumption_plan_line WHERE record_id = ${r.id}`,
  );
  const actual = await rows<{
    item_id: string;
    issued: string;
    returned: string;
    issued_value: string;
  }>(
    db,
    sql`SELECT e.item_id,
          COALESCE(-SUM(e.quantity) FILTER (WHERE m.movement_type IN ('production_issue', 'material_issue')), 0)::text AS issued,
          COALESCE(SUM(e.quantity) FILTER (WHERE m.movement_type = 'material_return'), 0)::text AS returned,
          COALESCE(-SUM(e.value) FILTER (WHERE m.movement_type IN ('production_issue', 'material_issue')), 0)::text AS issued_value
        FROM inventory.inventory_ledger_entry e JOIN inventory.stock_movement m ON m.id = e.movement_id
        WHERE m.site_id = ${r.site_id} AND m.movement_type IN ('production_issue', 'material_issue', 'material_return')
          AND ${movementMatch(r)}
        GROUP BY e.item_id`,
  );
  const wasted = await rows<{ item_id: string; quantity: string }>(
    db,
    sql`SELECT item_id, SUM(quantity)::text AS quantity FROM inventory.consumption_wastage WHERE record_id = ${r.id} GROUP BY item_id`,
  );
  const ids = [
    ...new Set([
      ...plan.map((p) => p.item_id),
      ...actual.map((a) => a.item_id),
      ...wasted.map((w) => w.item_id),
    ]),
  ];
  const item = await itemRefs(db, ids);
  return ids
    .map((id) => {
      const p = plan.find((x) => x.item_id === id);
      const a = actual.find((x) => x.item_id === id);
      const w = wasted.find((x) => x.item_id === id);
      const f = consumptionFigures(
        p?.planned_quantity ?? 0,
        a?.issued ?? 0,
        a?.returned ?? 0,
        w?.quantity ?? 0,
      );
      const ref = item(id);
      return {
        item: ref,
        uom: ref.base_uom || p?.uom || '',
        planned_quantity: f.planned,
        issued_quantity: f.issued,
        returned_quantity: f.returned,
        net_quantity: f.net,
        wasted_quantity: f.wasted,
        variance_quantity: f.variance,
        variance_pct: f.variance_pct,
        issued_value: showValue ? fmt(a?.issued_value ?? 0) : null,
      };
    })
    .sort((x, y) => x.item.code.localeCompare(y.item.code));
}

const hasVariance = (l: ConsumptionLine) =>
  l.variance_pct === null
    ? D(l.net_quantity).greaterThan(0)
    : D(l.variance_pct).abs().greaterThan(5);

async function recordViews(
  db: Queryable,
  list: ConsumptionRecordRow[],
): Promise<ConsumptionRecord[]> {
  const out: ConsumptionRecord[] = [];
  for (const r of list) {
    const lines = await consumptionLines(db, r, false);
    out.push({
      id: r.id,
      site_id: r.site_id,
      record_number: r.record_number,
      reference_type: r.reference_type,
      reference_id: r.reference_id,
      reference_number: r.reference_number,
      production_order_id: r.production_order_id,
      status: r.status,
      closed_at: isoOrNull(r.closed_at),
      notes: r.notes,
      planned_lines: lines.filter((l) => D(l.planned_quantity).greaterThan(0)).length,
      lines_with_variance: lines.filter(hasVariance).length,
      version: r.version,
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    });
  }
  return out;
}

export async function listConsumption(db: Queryable, q: z.output<typeof ConsumptionListQuery>) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeCursor(q.cursor);
  const list = await rows<ConsumptionRecordRow>(
    db,
    sql`SELECT * FROM inventory.consumption_record WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.status ? sql`status = ${q.status}` : null,
      q.reference_type ? sql`reference_type = ${q.reference_type}` : null,
      term ? sql`(record_number ILIKE ${term} OR reference_number ILIKE ${term})` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await recordViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function consumptionDetail(
  db: Queryable,
  id: string,
  showValue: (siteId: string) => boolean,
): Promise<ConsumptionRecordDetail> {
  const r = await getRecordRow(db, id);
  const [view] = await recordViews(db, [r]);
  const wastage = await rows<{
    id: string;
    item_id: string;
    quantity: string;
    reason_code: ConsumptionWastage['reason_code'];
    notes: string | null;
    recorded_by: string;
    recorded_at: unknown;
  }>(
    db,
    sql`SELECT * FROM inventory.consumption_wastage WHERE record_id = ${id} ORDER BY recorded_at, id`,
  );
  const item = await itemRefs(
    db,
    wastage.map((w) => w.item_id),
  );
  const movements = await rows<MovementRow>(
    db,
    sql`SELECT m.* FROM inventory.stock_movement m
        WHERE m.site_id = ${r.site_id} AND m.status = 'posted'
          AND m.movement_type IN ('production_issue', 'material_issue', 'material_return') AND ${movementMatch(r)}
        ORDER BY m.id DESC LIMIT 200`,
  );
  return {
    ...view!,
    lines: await consumptionLines(db, r, showValue(r.site_id)),
    wastage: wastage.map((w) => ({
      id: w.id,
      item: item(w.item_id),
      quantity: fmt(w.quantity),
      reason_code: w.reason_code,
      notes: w.notes,
      recorded_by: w.recorded_by,
      recorded_at: iso(w.recorded_at),
    })),
    movements: await movementViews(db, movements),
  };
}

// -- commands ------------------------------------------------------------------------------------
async function writePlan(
  ctx: CommandContext,
  r: ConsumptionRecordRow,
  lines: { item_id: string; planned_quantity: string | number; uom?: string | null }[],
  source: 'production_order' | 'manual' | 'reservation',
) {
  const seen = new Set<string>();
  for (const [i, l] of lines.entries()) {
    if (seen.has(l.item_id))
      throw invalid('DUPLICATE_ITEM', 'Each item appears once in the plan', `lines.${i}.item_id`);
    seen.add(l.item_id);
  }
  await ctx.tx.execute(sql`DELETE FROM inventory.consumption_plan_line WHERE record_id = ${r.id}`);
  for (const [i, l] of lines.entries()) {
    const item = await getItem(ctx.tx, l.item_id, `lines.${i}.item_id`);
    const qty = await toBaseQuantity(
      ctx.tx,
      item,
      String(l.planned_quantity),
      l.uom,
      `lines.${i}.planned_quantity`,
    );
    await ctx.tx.execute(sql`
      INSERT INTO inventory.consumption_plan_line (id, tenant_id, site_id, record_id, item_id, planned_quantity, uom,
        source, updated_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${r.site_id}, ${r.id}, ${item.id}, ${fmt(qty.base)}, ${item.base_uom},
        ${source}, ${ctx.now})`);
  }
}

const requireOpen = (r: ConsumptionRecordRow) => {
  if (r.status !== 'open')
    throw conflict('CONSUMPTION_CLOSED', `Consumption record ${r.record_number} is closed`);
};

const record = (r: ConsumptionRecordRow, created = false) =>
  InventoryRecord.of('ConsumptionRecord', 'consumption', r, { created });

export const CreateConsumption = defineCommand({
  type: 'inventory.CreateConsumption.v1',
  permission: P.CONSUMPTION_RECORD,
  schema: CreateConsumptionBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.reference_type === 'production_order' && !b.production_order_id) {
      throw invalid(
        'REFERENCE_REQUIRED',
        'A production order record needs production_order_id',
        'production_order_id',
      );
    }
    if (!b.production_order_id && !b.reference_id && !b.reference_number) {
      throw invalid('REFERENCE_REQUIRED', 'Give the reference id or number', 'reference_number');
    }
    let number = b.reference_number ?? null;
    if (b.production_order_id)
      number ??= (await requireOrder(ctx.tx, b.production_order_id, b.site_id)).order_number;
    const env = commandEnv(ctx);
    const r = await ensureConsumptionRecord(
      env,
      b.site_id,
      {
        reference_type: b.reference_type,
        reference_id: b.production_order_id ?? b.reference_id ?? null,
        reference_number: number,
        production_order_id: b.production_order_id ?? null,
      },
      b.notes ?? null,
    );
    if (!r.created) {
      throw conflict(
        'CONSUMPTION_EXISTS',
        `Consumption record ${r.record_number} already exists for this reference`,
        {
          id: r.id,
        },
      );
    }
    if (b.plan.length > 0)
      await writePlan(ctx, r, b.plan, b.production_order_id ? 'production_order' : 'manual');
    ctx.track(record(r, true).transition('create', null, 'open', ctx.now));
    ctx.audit({ resourceType: 'consumption_record', resourceId: r.id });
    return consumptionDetail(ctx.tx, r.id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const SetConsumptionPlan = defineCommand({
  type: 'inventory.SetConsumptionPlan.v1',
  permission: null,
  schema: SetConsumptionPlanBody.extend({ id: z.uuid() }),
  async handle({ id, lines, source }, ctx) {
    const r = await getRecordRow(ctx.tx, id, true);
    authorize(ctx.principal, P.CONSUMPTION_RECORD, r.site_id);
    checkVersion(ctx, r.version, `Consumption record ${r.record_number}`);
    requireOpen(r);
    await writePlan(ctx, r, lines, source);
    await ctx.tx.execute(sql`
      UPDATE inventory.consumption_record SET version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.audit({ resourceType: 'consumption_record', resourceId: id });
    return consumptionDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const RecordWastage = defineCommand({
  type: 'inventory.RecordWastage.v1',
  permission: null,
  schema: RecordWastageBody.extend({ id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const r = await getRecordRow(ctx.tx, b.id, true);
    authorize(ctx.principal, P.CONSUMPTION_RECORD, r.site_id);
    requireOpen(r);
    const item = await getItem(ctx.tx, b.item_id);
    const qty = await toBaseQuantity(ctx.tx, item, String(b.quantity), b.uom);
    const lines = await consumptionLines(ctx.tx, r, false);
    const line = lines.find((l) => l.item.id === item.id);
    const net = D(line?.net_quantity ?? 0);
    const wasted = D(line?.wasted_quantity ?? 0);
    if (wasted.plus(qty.base).greaterThan(net)) {
      // Wastage is part of what was consumed; it cannot exceed the net issued quantity.
      throw invalid(
        'WASTAGE_EXCEEDS_CONSUMPTION',
        `Wastage ${fmt(wasted.plus(qty.base))} would exceed the net consumed ${fmt(net)} ${item.base_uom}`,
        'quantity',
      );
    }
    const wid = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO inventory.consumption_wastage (id, tenant_id, site_id, record_id, item_id, quantity, reason_code, notes,
        recorded_by, recorded_at)
      VALUES (${wid}, ${ctx.tenantId}, ${r.site_id}, ${r.id}, ${item.id}, ${fmt(qty.base)}, ${b.reason_code},
        ${b.notes ?? null}, ${ctx.principal.id}, ${ctx.now})`);
    const rec = record(r).event(
      'wastage_recorded',
      ctx.now,
      {
        record_id: r.id,
        record_number: r.record_number,
        production_order_id: r.production_order_id,
        item_id: item.id,
        item_code: item.code,
        quantity: fmt(qty.base),
        uom: item.base_uom,
        reason_code: b.reason_code,
      },
      r.site_id,
    );
    await ctx.tx.execute(sql`
      UPDATE inventory.consumption_record SET version = ${rec.version}, updated_at = ${ctx.now} WHERE id = ${r.id}`);
    ctx.track(rec);
    ctx.audit({ resourceType: 'consumption_wastage', resourceId: wid });
    return consumptionDetail(ctx.tx, r.id, (s) => canSeeValue(ctx.principal, s));
  },
});

/** Return unused material to stock (material_return referencing the order or job). */
export const ReturnMaterial = defineCommand({
  type: 'inventory.ReturnMaterial.v1',
  permission: null,
  schema: ConsumptionReturnBody.extend({ id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const r = await getRecordRow(ctx.tx, b.id, true);
    authorize(ctx.principal, P.CONSUMPTION_RECORD, r.site_id);
    authorize(ctx.principal, P.MOVEMENT_POST, r.site_id);
    requireOpen(r);
    const lines = await prepareLines(
      ctx,
      'material_return',
      r.site_id,
      b.lines.map((l) => ({
        item_id: l.item_id,
        quantity: l.quantity,
        uom: l.uom,
        to_location_id: l.to_location_id,
        lot_id: l.lot_id,
        serial_numbers: l.serial_numbers,
      })),
    );
    const current = await consumptionLines(ctx.tx, r, false);
    const byItem = new Map<string, ReturnType<typeof D>>();
    for (const [i, l] of lines.entries()) {
      const total = (byItem.get(l.item_id) ?? D(0)).plus(D(l.base_quantity));
      byItem.set(l.item_id, total);
      const net = D(current.find((c) => c.item.id === l.item_id)?.net_quantity ?? 0);
      if (total.greaterThan(net)) {
        throw invalid(
          'RETURN_EXCEEDS_ISSUE',
          `Only ${fmt(net)} ${l.base_uom} of this item is consumed against ${r.record_number}`,
          `lines.${i}.quantity`,
        );
      }
    }
    const env = commandEnv(ctx);
    const movementId = await insertMovement(
      env,
      {
        site_id: r.site_id,
        movement_type: 'material_return',
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        reference_number: r.reference_number,
        production_order_id: r.production_order_id,
        occurred_at: b.occurred_at ? new Date(b.occurred_at) : ctx.now,
        notes: b.notes ?? null,
      },
      lines,
    );
    await postMovement(env, movementId, { created: true });
    ctx.audit({ resourceType: 'consumption_record', resourceId: r.id });
    return consumptionDetail(ctx.tx, r.id, (s) => canSeeValue(ctx.principal, s));
  },
});

export async function closeRecord(
  env: ReturnType<typeof commandEnv>,
  r: ConsumptionRecordRow,
  reason: string | null,
): Promise<InventoryRecord> {
  const lines = await consumptionLines(env.tx, r, false);
  const rec = record(r)
    .transition('close', 'open', 'closed', env.now, reason)
    .event(
      'closed',
      env.now,
      {
        record_id: r.id,
        record_number: r.record_number,
        production_order_id: r.production_order_id,
        reference_type: r.reference_type,
        reference_number: r.reference_number,
        lines: lines.map((l) => ({
          item_id: l.item.id,
          planned: l.planned_quantity,
          net: l.net_quantity,
          wasted: l.wasted_quantity,
          variance: l.variance_quantity,
          variance_pct: l.variance_pct,
          uom: l.uom,
        })),
      },
      r.site_id,
    );
  await env.tx.execute(sql`
    UPDATE inventory.consumption_record SET status = 'closed', closed_at = ${env.now}, closed_by = ${env.userId},
      version = ${rec.version}, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${r.id}`);
  env.sink(rec);
  return rec;
}

export const ConsumptionAction = defineCommand({
  type: 'inventory.ConsumptionAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['close', 'reopen']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const r = await getRecordRow(ctx.tx, id, true);
    authorize(ctx.principal, P.CONSUMPTION_RECORD, r.site_id);
    checkVersion(ctx, r.version, `Consumption record ${r.record_number}`);
    if (action === 'close') {
      requireOpen(r);
      await closeRecord(commandEnv(ctx), r, reason ?? null);
    } else {
      if (r.status !== 'closed')
        throw conflict('INVALID_STATE_TRANSITION', 'The record is already open');
      if (!reason?.trim()) throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
      const rec = record(r).transition('reopen', 'closed', 'open', ctx.now, reason);
      await ctx.tx.execute(sql`
        UPDATE inventory.consumption_record SET status = 'open', closed_at = NULL, closed_by = NULL,
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${id}`);
      ctx.track(rec);
    }
    ctx.audit({ resourceType: 'consumption_record', resourceId: id });
    return consumptionDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const CONSUMPTION_COMMANDS = [
  CreateConsumption,
  SetConsumptionPlan,
  RecordWastage,
  ReturnMaterial,
  ConsumptionAction,
];
