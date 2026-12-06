/**
 * Stock adjustments (plan §5.10): physical counts and signed deltas, an approval rule from the
 * policy with separation of duties (the approver is neither creator nor submitter), and posting
 * through the ledger. Posting a count recomputes the delta against the stock at that moment and
 * records any drift since submission.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AdjustmentDecisionBody,
  CreateAdjustmentBody,
  UpdateAdjustmentBody,
  type StockAdjustment,
  type StockAdjustmentDetail,
  type StockAdjustmentListQuery,
  type StockStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  decodeCursor,
  encodeCursor,
  type CommandContext,
  type Queryable,
} from '@mom/service-kit';
import { D, type Decimal, fmt, fmtOrNull, money } from '../domain/quantities';
import { ADJUSTMENT_LIFECYCLE, adjustmentActions, InventoryRecord } from '../domain/rules';
import { adjustmentApproval } from '../domain/valuation';
import { csv, iso, isoOrNull, one, rows, textArray, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  canSeeValue,
  conflict,
  findItems,
  findLocations,
  findLots,
  getItem,
  invalid,
  itemRefs,
  loadPolicy,
  locationRefs,
  lotRefs,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  requireActiveSite,
  requireUsableLocation,
  toBaseQuantity,
} from './common';
import { commandEnv } from './events';
import { insertMovement, postMovement, type NewLine } from './ledger';
import { checkVersion } from './movements';

interface AdjustmentRow {
  id: string;
  tenant_id: string;
  site_id: string;
  adjustment_number: string;
  adjustment_type: 'count' | 'delta';
  reason_code: StockAdjustment['reason_code'];
  warehouse_id: string | null;
  status: StockAdjustment['status'];
  requires_approval: boolean;
  approval_rule: string | null;
  total_quantity_delta: string | null;
  total_value: string | null;
  submitted_by: string | null;
  submitted_at: unknown;
  decided_by: string | null;
  decided_at: unknown;
  decision_note: string | null;
  posted_by: string | null;
  posted_at: unknown;
  movement_id: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
  created_by: string | null;
}

interface AdjLineRow {
  id: string;
  adjustment_id: string;
  line_no: number;
  item_id: string;
  location_id: string;
  lot_id: string | null;
  lot_number: string | null;
  stock_status: StockStatus;
  expected_quantity: string | null;
  counted_quantity: string | null;
  quantity_delta: string | null;
  posted_delta: string | null;
  unit_cost: string | null;
  value: string | null;
  serial_numbers: string[];
  notes: string | null;
}

async function getRow(db: Queryable, id: string, forUpdate = false) {
  const a = await one<AdjustmentRow>(
    db,
    sql`SELECT * FROM inventory.stock_adjustment WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!a) throw notFound('ADJUSTMENT_NOT_FOUND', 'Stock adjustment not found');
  return a;
}

const linesOf = (db: Queryable, ids: readonly string[]) =>
  ids.length === 0
    ? Promise.resolve([] as AdjLineRow[])
    : rows<AdjLineRow>(
        db,
        sql`SELECT * FROM inventory.stock_adjustment_line WHERE adjustment_id = ANY(${uuidArray([...ids])})
            ORDER BY adjustment_id, line_no`,
      );

function summary(a: AdjustmentRow, lineCount: number, showValue: boolean): StockAdjustment {
  return {
    id: a.id,
    site_id: a.site_id,
    adjustment_number: a.adjustment_number,
    adjustment_type: a.adjustment_type,
    reason_code: a.reason_code,
    warehouse_id: a.warehouse_id,
    status: a.status,
    requires_approval: a.requires_approval,
    approval_rule: a.approval_rule,
    total_quantity_delta: fmtOrNull(a.total_quantity_delta),
    total_value: showValue ? fmtOrNull(a.total_value) : null,
    submitted_by: a.submitted_by,
    submitted_at: isoOrNull(a.submitted_at),
    decided_by: a.decided_by,
    decided_at: isoOrNull(a.decided_at),
    decision_note: a.decision_note,
    posted_by: a.posted_by,
    posted_at: isoOrNull(a.posted_at),
    movement_id: a.movement_id,
    notes: a.notes,
    line_count: lineCount,
    allowed_actions: adjustmentActions(a.status),
    version: a.version,
    created_at: iso(a.created_at),
    created_by: a.created_by,
    updated_at: iso(a.updated_at),
  };
}

export async function listAdjustments(
  db: Queryable,
  q: z.output<typeof StockAdjustmentListQuery>,
  showValue: (siteId: string) => boolean,
) {
  const statuses = csv(q.status);
  const after = decodeCursor(q.cursor);
  const list = await rows<AdjustmentRow & { line_count: number }>(
    db,
    sql`SELECT a.*, (SELECT COUNT(*)::int FROM inventory.stock_adjustment_line l WHERE l.adjustment_id = a.id) AS line_count
        FROM inventory.stock_adjustment a WHERE ${where([
          q.site_id ? sql`a.site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`a.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.reason_code ? sql`a.reason_code = ${q.reason_code}` : null,
          after ? sql`a.id < ${after}` : null,
        ])} ORDER BY a.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: page.map((a) => summary(a, a.line_count, showValue(a.site_id))),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function adjustmentDetail(
  db: Queryable,
  id: string,
  showValue: (siteId: string) => boolean,
): Promise<StockAdjustmentDetail> {
  const a = await getRow(db, id);
  const lines = await linesOf(db, [id]);
  const item = await itemRefs(
    db,
    lines.map((l) => l.item_id),
  );
  const location = await locationRefs(
    db,
    lines.map((l) => l.location_id),
  );
  const lot = await lotRefs(
    db,
    lines.map((l) => l.lot_id),
  );
  const show = showValue(a.site_id);
  return {
    ...summary(a, lines.length, show),
    lines: lines.map((l) => ({
      id: l.id,
      line_no: l.line_no,
      item: item(l.item_id),
      location: location(l.location_id),
      lot: lot(l.lot_id),
      lot_number: l.lot_number,
      stock_status: l.stock_status,
      expected_quantity: fmtOrNull(l.expected_quantity),
      counted_quantity: fmtOrNull(l.counted_quantity),
      quantity_delta: fmtOrNull(l.quantity_delta),
      posted_delta: fmtOrNull(l.posted_delta),
      unit_cost: show ? fmtOrNull(l.unit_cost) : null,
      value: show ? fmtOrNull(l.value) : null,
      serial_numbers: l.serial_numbers ?? [],
      notes: l.notes,
    })),
  };
}

// -- line handling -------------------------------------------------------------------------------
async function bucketOnHand(
  db: Queryable,
  l: { item_id: string; location_id: string; lot_id: string | null; stock_status: string },
  lock = false,
): Promise<Decimal> {
  const r = await one<{ on_hand: string }>(
    db,
    sql`SELECT on_hand::text FROM inventory.inventory_balance WHERE item_id = ${l.item_id}
        AND location_id = ${l.location_id} AND lot_key = COALESCE(${l.lot_id}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        AND stock_status = ${l.stock_status} ${lock ? sql`FOR UPDATE` : sql``}`,
  );
  return D(r?.on_hand ?? 0);
}

async function writeLines(
  ctx: CommandContext,
  a: { id: string; site_id: string; adjustment_type: 'count' | 'delta' },
  input: z.output<typeof CreateAdjustmentBody>['lines'],
) {
  const items = await findItems(
    ctx.tx,
    input.map((l) => l.item_id),
  );
  const locations = await findLocations(
    ctx.tx,
    input.map((l) => l.location_id),
  );
  const lots = await findLots(
    ctx.tx,
    input.map((l) => l.lot_id ?? null),
  );
  const keys = new Set<string>();
  await ctx.tx.execute(
    sql`DELETE FROM inventory.stock_adjustment_line WHERE adjustment_id = ${a.id}`,
  );
  for (const [i, l] of input.entries()) {
    const f = `lines.${i}`;
    const item = items.get(l.item_id) ?? (await getItem(ctx.tx, l.item_id, `${f}.item_id`));
    requireUsableLocation(locations.get(l.location_id), a.site_id, `${f}.location_id`);
    if (item.tracking !== 'lot' && (l.lot_id || l.lot_number)) {
      throw invalid('LOT_NOT_ALLOWED', `Item ${item.code} is not lot-tracked`, `${f}.lot_id`);
    }
    if (l.lot_id && lots.get(l.lot_id)?.item_id !== item.id) {
      throw invalid('LOT_ITEM_MISMATCH', 'The lot belongs to another item', `${f}.lot_id`);
    }
    const key = `${item.id}|${l.location_id}|${l.lot_id ?? l.lot_number ?? '-'}|${l.stock_status}`;
    if (keys.has(key)) throw invalid('DUPLICATE_LINE', 'The same stock appears twice', f);
    keys.add(key);
    let counted: string | null = null;
    let delta: string | null = null;
    if (a.adjustment_type === 'count') {
      if (l.quantity_delta !== undefined && l.quantity_delta !== null) {
        throw invalid(
          'INVALID_ADJUSTMENT',
          'A count line takes counted_quantity',
          `${f}.quantity_delta`,
        );
      }
      if (l.counted_quantity !== undefined && l.counted_quantity !== null) {
        counted = fmt(
          (
            await toBaseQuantity(
              ctx.tx,
              item,
              String(l.counted_quantity),
              l.uom,
              `${f}.counted_quantity`,
            )
          ).base,
        );
      }
    } else {
      if (
        l.quantity_delta === undefined ||
        l.quantity_delta === null ||
        D(l.quantity_delta).isZero()
      ) {
        throw invalid(
          'INVALID_ADJUSTMENT',
          'A delta line needs a non-zero quantity_delta',
          `${f}.quantity_delta`,
        );
      }
      const abs = D(l.quantity_delta).abs();
      const base = (await toBaseQuantity(ctx.tx, item, fmt(abs), l.uom, `${f}.quantity_delta`))
        .base;
      delta = fmt(D(l.quantity_delta).isNegative() ? base.negated() : base);
      if (D(delta).isPositive() && item.tracking === 'lot' && !l.lot_id && !l.lot_number) {
        throw invalid('LOT_REQUIRED', `Item ${item.code} needs a lot`, `${f}.lot_number`);
      }
    }
    const expected = await bucketOnHand(ctx.tx, { ...l, lot_id: l.lot_id ?? null });
    await ctx.tx.execute(sql`
      INSERT INTO inventory.stock_adjustment_line (id, tenant_id, site_id, adjustment_id, line_no, item_id, location_id,
        lot_id, lot_number, stock_status, expected_quantity, counted_quantity, quantity_delta, unit_cost, serial_numbers, notes)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${a.site_id}, ${a.id}, ${i + 1}, ${item.id}, ${l.location_id},
        ${l.lot_id ?? null}, ${l.lot_number ?? (l.lot_id ? (lots.get(l.lot_id)?.lot_number ?? null) : null)},
        ${l.stock_status}, ${fmt(expected)}, ${counted}, ${delta},
        ${l.unit_cost == null ? null : String(l.unit_cost)}, ${textArray(l.serial_numbers ?? [])}, ${l.notes ?? null})`);
  }
}

/** Count sheet: one line per balance in scope with its expected quantity. */
async function populate(
  ctx: CommandContext,
  siteId: string,
  scope: NonNullable<z.output<typeof CreateAdjustmentBody>['populate']>,
) {
  const w = await one<{ site_id: string }>(
    ctx.tx,
    sql`SELECT site_id FROM inventory.warehouse WHERE id = ${scope.warehouse_id}`,
  );
  if (!w || w.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The warehouse belongs to another plant', 'populate.warehouse_id');
  const list = await rows<{
    item_id: string;
    location_id: string;
    lot_id: string | null;
    stock_status: StockStatus;
  }>(
    ctx.tx,
    sql`SELECT b.item_id, b.location_id, b.lot_id, b.stock_status
        FROM inventory.inventory_balance b JOIN inventory.item_ref i ON i.id = b.item_id
        JOIN inventory.storage_location l ON l.id = b.location_id
        WHERE b.warehouse_id = ${scope.warehouse_id} AND b.on_hand > 0
          ${
            scope.location_id
              ? sql`AND b.location_id IN (WITH RECURSIVE sub AS (
                SELECT id FROM inventory.storage_location WHERE id = ${scope.location_id}
                UNION ALL SELECT c.id FROM inventory.storage_location c JOIN sub ON c.parent_id = sub.id) SELECT id FROM sub)`
              : sql``
          }
          ${scope.item_type ? sql`AND i.item_type = ${scope.item_type}` : sql``}
          ${scope.item_id ? sql`AND b.item_id = ${scope.item_id}` : sql``}
        ORDER BY l.full_code, i.code, b.lot_id NULLS FIRST, b.stock_status LIMIT 500`,
  );
  return list.map((b) => ({
    item_id: b.item_id,
    location_id: b.location_id,
    lot_id: b.lot_id,
    stock_status: b.stock_status,
    serial_numbers: [] as string[],
  }));
}

const record = (a: AdjustmentRow, created = false) =>
  InventoryRecord.of('StockAdjustment', 'adjustment', a, { created });

// -- commands ------------------------------------------------------------------------------------
export const CreateAdjustment = defineCommand({
  type: 'inventory.CreateAdjustment.v1',
  permission: P.ADJUSTMENT_CREATE,
  schema: CreateAdjustmentBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.warehouse_id) {
      const w = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM inventory.warehouse WHERE id = ${b.warehouse_id}`,
      );
      if (!w || w.site_id !== b.site_id)
        throw invalid('WRONG_PLANT', 'The warehouse belongs to another plant', 'warehouse_id');
    }
    if (b.populate && b.adjustment_type !== 'count') {
      throw invalid('INVALID_ADJUSTMENT', 'Only counts can be populated from stock', 'populate');
    }
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'adjustment', 'ADJ-');
    await ctx.tx.execute(sql`
      INSERT INTO inventory.stock_adjustment (id, tenant_id, site_id, adjustment_number, adjustment_type, reason_code,
        warehouse_id, status, notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.adjustment_type}, ${b.reason_code},
        ${b.warehouse_id ?? b.populate?.warehouse_id ?? null}, 'draft', ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    const lines = [...b.lines, ...(b.populate ? await populate(ctx, b.site_id, b.populate) : [])];
    await writeLines(
      ctx,
      { id, site_id: b.site_id, adjustment_type: b.adjustment_type },
      lines as typeof b.lines,
    );
    const a = await getRow(ctx.tx, id);
    ctx.track(record(a, true).transition('create', null, 'draft', ctx.now));
    ctx.audit({ resourceType: 'stock_adjustment', resourceId: id });
    return adjustmentDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const UpdateAdjustment = defineCommand({
  type: 'inventory.UpdateAdjustment.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateAdjustmentBody }),
  async handle({ id, changes }, ctx) {
    const a = await getRow(ctx.tx, id, true);
    authorize(ctx.principal, P.ADJUSTMENT_CREATE, a.site_id);
    checkVersion(ctx, a.version, `Adjustment ${a.adjustment_number}`);
    if (a.status !== 'draft')
      throw conflict('ADJUSTMENT_NOT_DRAFT', `Adjustment ${a.adjustment_number} is ${a.status}`);
    if (changes.lines) await writeLines(ctx, a, changes.lines);
    await ctx.tx.execute(sql`
      UPDATE inventory.stock_adjustment SET reason_code = ${changes.reason_code ?? a.reason_code},
        notes = ${changes.notes === undefined ? a.notes : changes.notes}, version = version + 1, updated_at = ${ctx.now},
        updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.audit({ resourceType: 'stock_adjustment', resourceId: id });
    return adjustmentDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

async function averageCosts(db: Queryable, siteId: string, itemIds: string[]) {
  const r = await rows<{ item_id: string; average_unit_cost: string }>(
    db,
    sql`SELECT item_id, average_unit_cost::text FROM inventory.item_valuation
        WHERE site_id = ${siteId} AND item_id = ANY(${uuidArray([...new Set(itemIds), '00000000-0000-0000-0000-000000000000'])})`,
  );
  return new Map(r.map((x) => [x.item_id, D(x.average_unit_cost)]));
}

/** Snapshot expected quantities, compute deltas and value, decide whether approval is needed. */
async function submit(ctx: CommandContext, a: AdjustmentRow) {
  const lines = await linesOf(ctx.tx, [a.id]);
  if (lines.length === 0) throw invalid('ADJUSTMENT_EMPTY', 'Add at least one line', 'lines');
  const items = await findItems(
    ctx.tx,
    lines.map((l) => l.item_id),
  );
  const costs = await averageCosts(
    ctx.tx,
    a.site_id,
    lines.map((l) => l.item_id),
  );
  let totalDelta = D(0);
  let totalValue = D(0);
  const approvalLines = [];
  for (const l of lines) {
    let delta: Decimal;
    const expected = await bucketOnHand(ctx.tx, l);
    if (a.adjustment_type === 'count') {
      if (l.counted_quantity === null) {
        throw invalid(
          'COUNT_INCOMPLETE',
          `Line ${l.line_no} has no counted quantity`,
          `lines.${l.line_no - 1}.counted_quantity`,
        );
      }
      delta = D(l.counted_quantity).minus(expected);
    } else {
      delta = D(l.quantity_delta);
    }
    const item = items.get(l.item_id)!;
    const cost =
      delta.isPositive() && l.unit_cost !== null
        ? D(l.unit_cost)
        : (costs.get(l.item_id) ?? D(item.standard_cost ?? 0));
    const value = money(delta.times(cost));
    totalDelta = totalDelta.plus(delta);
    totalValue = totalValue.plus(value);
    approvalLines.push({ delta, value, item_type: item.item_type });
    await ctx.tx.execute(sql`
      UPDATE inventory.stock_adjustment_line SET expected_quantity = ${fmt(expected)}, quantity_delta = ${fmt(delta)},
        value = ${fmt(value)} WHERE id = ${l.id}`);
  }
  const policy = await loadPolicy(ctx.tx);
  const decision = adjustmentApproval(policy, approvalLines);
  const to = ADJUSTMENT_LIFECYCLE.target(
    a.status,
    decision.required ? 'request_approval' : 'submit',
  );
  await ctx.tx.execute(sql`
    UPDATE inventory.stock_adjustment SET status = ${to}, requires_approval = ${decision.required},
      approval_rule = ${decision.rule}, total_quantity_delta = ${fmt(totalDelta)}, total_value = ${fmt(totalValue)},
      submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now}, version = version + 1, updated_at = ${ctx.now},
      updated_by = ${ctx.principal.id}
    WHERE id = ${a.id}`);
  return { to, decision };
}

/** Post the approved adjustment through the ledger (plan §5.10). */
async function post(ctx: CommandContext, a: AdjustmentRow, rec: InventoryRecord) {
  const lines = await linesOf(ctx.tx, [a.id]);
  const items = await findItems(
    ctx.tx,
    lines.map((l) => l.item_id),
  );
  const costs = await averageCosts(
    ctx.tx,
    a.site_id,
    lines.map((l) => l.item_id),
  );
  const movementLines: NewLine[] = [];
  const drift: { line_no: number; submitted_delta: string; posted_delta: string }[] = [];
  const discrepancies: {
    item_id: string;
    location_id: string;
    lot_id: string | null;
    delta: string;
  }[] = [];
  for (const l of lines) {
    const item = items.get(l.item_id)!;
    let posted = D(l.quantity_delta);
    if (a.adjustment_type === 'count') {
      posted = D(l.counted_quantity).minus(await bucketOnHand(ctx.tx, l, true));
      if (!posted.equals(D(l.quantity_delta))) {
        drift.push({
          line_no: l.line_no,
          submitted_delta: fmt(l.quantity_delta ?? 0),
          posted_delta: fmt(posted),
        });
      }
    }
    const cost =
      posted.isPositive() && l.unit_cost !== null
        ? D(l.unit_cost)
        : (costs.get(l.item_id) ?? D(item.standard_cost ?? 0));
    await ctx.tx.execute(sql`
      UPDATE inventory.stock_adjustment_line SET posted_delta = ${fmt(posted)}, value = ${fmt(money(posted.times(cost)))}
      WHERE id = ${l.id}`);
    if (posted.isZero()) continue;
    if (a.adjustment_type === 'count') {
      discrepancies.push({
        item_id: l.item_id,
        location_id: l.location_id,
        lot_id: l.lot_id,
        delta: fmt(posted),
      });
    }
    const qty = fmt(posted.abs());
    const serials = l.serial_numbers ?? [];
    if (item.tracking === 'serial' && serials.length !== posted.abs().toNumber()) {
      throw invalid(
        'SERIAL_COUNT_MISMATCH',
        `Line ${l.line_no}: give ${qty} serial numbers for the ${posted.isPositive() ? 'found' : 'missing'} units`,
        `lines.${l.line_no - 1}.serial_numbers`,
      );
    }
    const inbound = posted.isPositive();
    movementLines.push({
      item_id: item.id,
      quantity: qty,
      uom: item.base_uom,
      conversion_factor: '1',
      base_quantity: qty,
      base_uom: item.base_uom,
      from_location_id: inbound ? null : l.location_id,
      to_location_id: inbound ? l.location_id : null,
      from_status: inbound ? null : l.stock_status,
      to_status: inbound ? l.stock_status : null,
      lot_id: l.lot_id,
      lot_number: l.lot_number,
      serial_numbers: serials,
      unit_cost: inbound && l.unit_cost !== null ? fmt(l.unit_cost) : null,
      reason_code: a.reason_code,
      notes: l.notes,
    });
  }
  const env = commandEnv(ctx);
  const movementId = await insertMovement(
    env,
    {
      site_id: a.site_id,
      movement_type: 'adjustment',
      reference_type: 'adjustment',
      reference_id: a.id,
      reference_number: a.adjustment_number,
      adjustment_id: a.id,
      occurred_at: ctx.now,
      reason: a.reason_code,
      notes: a.notes,
    },
    movementLines,
  );
  await postMovement(env, movementId, { created: true });
  const totals = await one<{ delta: string; value: string }>(
    ctx.tx,
    sql`SELECT COALESCE(SUM(posted_delta), 0)::text AS delta, COALESCE(SUM(value), 0)::text AS value
        FROM inventory.stock_adjustment_line WHERE adjustment_id = ${a.id}`,
  );
  await ctx.tx.execute(sql`
    UPDATE inventory.stock_adjustment SET status = 'posted', posted_by = ${ctx.principal.id}, posted_at = ${ctx.now},
      movement_id = ${movementId}, total_quantity_delta = ${totals!.delta}, total_value = ${totals!.value},
      version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
    WHERE id = ${a.id}`);
  rec.event(
    'posted',
    ctx.now,
    {
      adjustment_id: a.id,
      adjustment_number: a.adjustment_number,
      adjustment_type: a.adjustment_type,
      reason_code: a.reason_code,
      movement_id: movementId,
      total_quantity_delta: totals!.delta,
      drift,
    },
    a.site_id,
  );
  if (discrepancies.length > 0) {
    ctx.track(
      InventoryRecord.of('StockAdjustment', 'stock', a).event(
        'discrepancy_detected',
        ctx.now,
        {
          adjustment_id: a.id,
          adjustment_number: a.adjustment_number,
          reason_code: a.reason_code,
          site_id: a.site_id,
          lines: discrepancies,
        },
        a.site_id,
      ),
    );
  }
  return { movementId, drift };
}

type Action = 'submit' | 'approve' | 'reject' | 'post' | 'cancel';
const ACTION_PERMISSION: Record<Action, string> = {
  submit: P.ADJUSTMENT_CREATE,
  approve: P.ADJUSTMENT_APPROVE,
  reject: P.ADJUSTMENT_APPROVE,
  post: P.ADJUSTMENT_POST,
  cancel: P.ADJUSTMENT_CREATE,
};

export const AdjustmentAction = defineCommand({
  type: 'inventory.AdjustmentAction.v1',
  permission: null,
  schema: AdjustmentDecisionBody.extend({
    id: z.uuid(),
    action: z.enum(['submit', 'approve', 'reject', 'post', 'cancel']),
  }),
  async handle({ id, action, note }, ctx) {
    const a = await getRow(ctx.tx, id, true);
    authorize(ctx.principal, ACTION_PERMISSION[action], a.site_id);
    checkVersion(ctx, a.version, `Adjustment ${a.adjustment_number}`);
    const rec = record(a);
    const reason = note?.trim() || null;
    let extra: Record<string, unknown> = {};
    switch (action) {
      case 'submit': {
        const { to } = await submit(ctx, a);
        rec.transition('submit', a.status, to, ctx.now, reason);
        break;
      }
      case 'approve':
      case 'reject': {
        if (a.created_by === ctx.principal.id || a.submitted_by === ctx.principal.id) {
          throw conflict(
            'SELF_APPROVAL',
            'An adjustment cannot be decided by its creator or submitter',
          );
        }
        if (action === 'reject' && !reason)
          throw invalid('REASON_REQUIRED', 'A reason is required', 'note');
        const to = ADJUSTMENT_LIFECYCLE.target(a.status, action);
        rec.transition(action, a.status, to, ctx.now, reason);
        await ctx.tx.execute(sql`
          UPDATE inventory.stock_adjustment SET status = ${to}, decided_by = ${ctx.principal.id}, decided_at = ${ctx.now},
            decision_note = ${reason}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
          WHERE id = ${id}`);
        break;
      }
      case 'post': {
        ADJUSTMENT_LIFECYCLE.target(a.status, 'post');
        rec.transition('post', a.status, 'posted', ctx.now, reason);
        extra = await post(ctx, a, rec);
        break;
      }
      case 'cancel': {
        const to = ADJUSTMENT_LIFECYCLE.target(a.status, 'cancel');
        rec.transition('cancel', a.status, to, ctx.now, reason);
        await ctx.tx.execute(sql`
          UPDATE inventory.stock_adjustment SET status = ${to}, version = version + 1, updated_at = ${ctx.now},
            updated_by = ${ctx.principal.id}
          WHERE id = ${id}`);
        break;
      }
    }
    ctx.track(rec);
    ctx.audit({ resourceType: 'stock_adjustment', resourceId: id });
    const detail = await adjustmentDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
    return action === 'post' ? { ...detail, drift: (extra as { drift: unknown[] }).drift } : detail;
  },
});

export const ADJUSTMENT_COMMANDS = [CreateAdjustment, UpdateAdjustment, AdjustmentAction];
