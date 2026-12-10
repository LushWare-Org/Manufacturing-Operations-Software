/**
 * Supplier deliveries (plan §4.7): advance shipping notices against a purchase order with lines,
 * carrier and tracking data, an append-only event log of milestones (shipped, in transit, customs,
 * arrived, delayed, ETA changes; external event ids make integrations idempotent), delay detection
 * against the original ETA, and discrepancies (short / over shipment, damage, wrong item, late
 * delivery, documents) with their resolution. Goods receipts roll received quantities up here.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateDeliveryBody,
  type DeliveryListQuery,
  type DiscrepancyListQuery,
  RecordDiscrepancyBody,
  RecordMilestoneBody,
  ResolveDiscrepancyBody,
  UpdateDeliveryTrackingBody,
  type DeliveryEvent,
  type DeliveryStatus,
  type Discrepancy,
  type DiscrepancyType,
  type SupplierDelivery,
  type SupplierDeliveryDetail,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import {
  D,
  daysBetween,
  fmtNum,
  fmtNumOrNull,
  outstanding,
  receivableLimit,
} from '../domain/money';
import {
  DELIVERY_RANK,
  guard,
  MILESTONE_STATUS,
  OPEN_DELIVERY,
  PO_FROM,
  ProcurementRecord,
} from '../domain/rules';
import { iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkVersion,
  codeNames,
  conflict,
  guardedUpdate,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  patchSet,
  PERMISSIONS as P,
  reasonRequired,
  siteDay,
  touch,
  withConflicts,
} from './common';
import { commandEnv, type Env } from './events';
import { getPo, pendingReceiptQuantities, poLines, type PoRow } from './orders';

export interface DeliveryRow {
  id: string;
  tenant_id: string;
  site_id: string;
  delivery_number: string;
  purchase_order_id: string;
  supplier_id: string;
  status: DeliveryStatus;
  supplier_reference: string | null;
  carrier: string | null;
  transport_mode: string | null;
  tracking_number: string | null;
  shipment_reference: string | null;
  estimated_ship_date: string | null;
  actual_ship_date: string | null;
  expected_arrival_date: string | null;
  original_expected_arrival_date: string | null;
  actual_arrival_at: unknown;
  is_delayed: boolean;
  delayed_flagged_at: unknown;
  notes: string | null;
  cancel_reason: string | null;
  version: number;
  created_at: unknown;
}
const COLS =
  sql.raw(`id, tenant_id, site_id, delivery_number, purchase_order_id, supplier_id, status,
  supplier_reference, carrier, transport_mode, tracking_number, shipment_reference, estimated_ship_date::text,
  actual_ship_date::text, expected_arrival_date::text, original_expected_arrival_date::text, actual_arrival_at,
  is_delayed, delayed_flagged_at, notes, cancel_reason, version, created_at`);

export const getDelivery = (db: Queryable, id: string, forUpdate = false) =>
  one<DeliveryRow>(
    db,
    forUpdate
      ? sql`SELECT ${COLS} FROM procurement.supplier_delivery WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${COLS} FROM procurement.supplier_delivery WHERE id = ${id}`,
  );

const record = (d: Pick<DeliveryRow, 'id' | 'tenant_id' | 'version'>, created = false) =>
  ProcurementRecord.of('supplier_delivery', 'delivery', d, { created });

const deliveryData = (d: DeliveryRow, poNumber: string, extra: Record<string, unknown> = {}) => ({
  delivery_id: d.id,
  delivery_number: d.delivery_number,
  site_id: d.site_id,
  purchase_order_id: d.purchase_order_id,
  po_number: poNumber,
  supplier_id: d.supplier_id,
  status: d.status,
  carrier: d.carrier,
  tracking_number: d.tracking_number,
  expected_arrival_date: d.expected_arrival_date,
  original_expected_arrival_date: d.original_expected_arrival_date,
  is_delayed: d.is_delayed,
  ...extra,
});

// -- views ---------------------------------------------------------------------------------------
async function views(
  db: Queryable,
  list: DeliveryRow[],
  today: string,
): Promise<SupplierDelivery[]> {
  const pos = list.length
    ? await rows<{ id: string; po_number: string; supplier_code: string; supplier_name: string }>(
        db,
        sql`SELECT id, po_number, supplier_code, supplier_name FROM procurement.purchase_order
            WHERE id = ANY(${uuidArray(list.map((d) => d.purchase_order_id))})`,
      )
    : [];
  const poMap = new Map(pos.map((p) => [p.id, p]));
  return list.map((d) => {
    const p = poMap.get(d.purchase_order_id);
    const eta = d.expected_arrival_date;
    const orig = d.original_expected_arrival_date;
    let delay: number | null = null;
    if (orig && eta && eta > orig) delay = daysBetween(orig, eta);
    if (
      OPEN_DELIVERY.includes(d.status) &&
      d.status !== 'arrived' &&
      d.status !== 'partially_received' &&
      eta &&
      eta < today
    ) {
      delay = Math.max(delay ?? 0, daysBetween(orig ?? eta, today));
    }
    return {
      id: d.id,
      site_id: d.site_id,
      delivery_number: d.delivery_number,
      purchase_order_id: d.purchase_order_id,
      po_number: p?.po_number ?? '?',
      supplier: {
        id: d.supplier_id,
        code: p?.supplier_code ?? '?',
        name: p?.supplier_name ?? '(unknown)',
      },
      status: d.status,
      supplier_reference: d.supplier_reference,
      carrier: d.carrier,
      transport_mode: d.transport_mode,
      tracking_number: d.tracking_number,
      shipment_reference: d.shipment_reference,
      estimated_ship_date: d.estimated_ship_date,
      actual_ship_date: d.actual_ship_date,
      expected_arrival_date: eta,
      original_expected_arrival_date: orig,
      actual_arrival_at: isoOrNull(d.actual_arrival_at),
      is_delayed: d.is_delayed,
      delay_days: delay,
      created_at: iso(d.created_at),
      version: d.version,
    };
  });
}

export async function listDeliveries(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof DeliveryListQuery>,
  now: Date,
) {
  const sites = principal.sitesWith(P.PO_READ);
  const statuses = q.status ? q.status.split(',').filter(Boolean) : [];
  const list = await rows<DeliveryRow>(
    db,
    sql`SELECT ${COLS} FROM procurement.supplier_delivery
        WHERE ${where([
          sites === null ? null : sql`site_id = ANY(${uuidArray([...sites])})`,
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          statuses.length
            ? sql`status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.supplier_id ? sql`supplier_id = ${q.supplier_id}` : null,
          q.purchase_order_id ? sql`purchase_order_id = ${q.purchase_order_id}` : null,
          q.delayed ? sql`is_delayed` : null,
          q.open
            ? sql`status IN ('expected', 'shipped', 'in_transit', 'arrived', 'partially_received')`
            : null,
          q.cursor ? sql`delivery_number < ${q.cursor}` : null,
        ])}
        ORDER BY delivery_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await views(db, page, now.toISOString().slice(0, 10)),
    next_cursor: more ? (page.at(-1)?.delivery_number ?? null) : null,
  };
}

export async function deliveryDetail(
  db: Queryable,
  id: string,
  now: Date,
): Promise<SupplierDeliveryDetail> {
  const d = await getDelivery(db, id);
  if (!d) throw notFound('DELIVERY_NOT_FOUND', 'Delivery not found');
  const today = await siteDay(db, d.site_id, now);
  const [view] = await views(db, [d], today);
  const lines = await rows<{
    id: string;
    po_line_id: string;
    line_no: number;
    item_id: string | null;
    description: string | null;
    uom: string;
    quantity: string;
    received_quantity: string;
  }>(
    db,
    sql`SELECT dl.id, dl.po_line_id, l.line_no, l.item_id, l.description, l.uom, dl.quantity::text, dl.received_quantity::text
        FROM procurement.supplier_delivery_line dl JOIN procurement.purchase_order_line l ON l.id = dl.po_line_id
        WHERE dl.delivery_id = ${id} ORDER BY l.line_no`,
  );
  const items = await codeNames(
    db,
    'item_ref',
    lines.map((l) => l.item_id),
  );
  const events = await rows<{
    id: string;
    event_type: DeliveryEvent['event_type'];
    occurred_at: unknown;
    location: string | null;
    description: string | null;
    expected_arrival_date: string | null;
    external_event_id: string | null;
    recorded_by: string;
  }>(
    db,
    sql`SELECT id, event_type, occurred_at, location, description, expected_arrival_date::text, external_event_id, recorded_by
        FROM procurement.delivery_event WHERE delivery_id = ${id} ORDER BY occurred_at DESC, recorded_at DESC`,
  );
  const receipts = await rows<{
    id: string;
    receipt_number: string;
    status: SupplierDeliveryDetail['receipts'][number]['status'];
  }>(
    db,
    sql`SELECT id, receipt_number, status FROM procurement.goods_receipt WHERE delivery_id = ${id} ORDER BY receipt_number`,
  );
  return {
    ...view!,
    notes: d.notes,
    lines: lines.map((l) => ({
      id: l.id,
      po_line_id: l.po_line_id,
      line_no: l.line_no,
      item: items(l.item_id),
      description: l.description,
      uom: l.uom,
      quantity: fmtNum(l.quantity),
      received_quantity: fmtNum(l.received_quantity),
    })),
    events: events.map((e) => ({ ...e, occurred_at: iso(e.occurred_at) })),
    discrepancies: await discrepancyViews(
      db,
      await rows<DiscrepancyRow>(
        db,
        sql`SELECT ${DSC_COLS} FROM procurement.discrepancy WHERE delivery_id = ${id} ORDER BY created_at`,
      ),
    ),
    receipts,
    allowed_actions: deliveryActions(d),
  };
}

function deliveryActions(d: DeliveryRow): string[] {
  if (d.status === 'cancelled' || d.status === 'received') return [];
  const a = ['update', 'milestone', 'discrepancy', 'receive'];
  if (d.status !== 'partially_received') a.push('cancel');
  return a;
}

// -- commands ------------------------------------------------------------------------------------
export const CreateDelivery = defineCommand({
  type: 'procurement.CreateDelivery.v1',
  permission: null,
  schema: z.object({ purchase_order_id: z.uuid() }).extend(CreateDeliveryBody.shape),
  successStatus: 201,
  async handle({ purchase_order_id, ...b }, ctx) {
    const p = await getPo(ctx.tx, purchase_order_id, true);
    if (!p) throw notFound('PO_NOT_FOUND', 'Purchase order not found');
    authorize(ctx.principal, P.DELIVERY_RECORD, p.site_id);
    guard('purchase_order', 'deliver', p.status, PO_FROM.deliver);
    const policy = await loadPolicy(ctx.tx);
    const lines = await poLines(ctx.tx, [p.id]);
    const byId = new Map(lines.map((l) => [l.id, l]));
    const pending = await pendingReceiptQuantities(
      ctx.tx,
      lines.map((l) => l.id),
    );
    const seen = new Set<string>();
    for (const [i, l] of b.lines.entries()) {
      const pl = byId.get(l.po_line_id);
      if (!pl)
        throw invalid(
          'PO_LINE_NOT_FOUND',
          'The line is not part of the order',
          `lines[${i}].po_line_id`,
        );
      if (seen.has(pl.id))
        throw invalid('LINE_DUPLICATE', 'A PO line is listed twice', `lines[${i}].po_line_id`);
      seen.add(pl.id);
      if (['cancelled', 'closed', 'received'].includes(pl.status))
        throw conflict('LINE_CLOSED', `Line ${pl.line_no} is ${pl.status}`);
      const limit = receivableLimit(
        pl,
        policy.over_delivery_tolerance_percent,
        pending.get(pl.id) ?? 0,
      );
      if (D(l.quantity).greaterThan(limit)) {
        throw invalid(
          'QUANTITY_EXCEEDS_OUTSTANDING',
          `Line ${pl.line_no} has ${fmtNum(outstanding(pl))} outstanding`,
          `lines[${i}].quantity`,
        );
      }
    }
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'delivery', 'DL-');
    const status: DeliveryStatus = b.actual_ship_date ? 'shipped' : 'expected';
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_delivery (id, tenant_id, site_id, delivery_number, purchase_order_id, supplier_id,
          status, supplier_reference, carrier, transport_mode, tracking_number, shipment_reference, estimated_ship_date,
          actual_ship_date, expected_arrival_date, original_expected_arrival_date, notes, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${p.site_id}, ${number}, ${p.id}, ${p.supplier_id}, ${status},
          ${b.supplier_reference ?? null}, ${b.carrier ?? null}, ${b.transport_mode ?? null}, ${b.tracking_number ?? null},
          ${b.shipment_reference ?? null}, ${b.estimated_ship_date ?? null}, ${b.actual_ship_date ?? null},
          ${b.expected_arrival_date ?? p.expected_delivery_date}, ${b.expected_arrival_date ?? p.expected_delivery_date},
          ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    for (const l of b.lines) {
      await ctx.tx.execute(sql`
        INSERT INTO procurement.supplier_delivery_line (id, tenant_id, site_id, delivery_id, po_line_id, quantity)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${p.site_id}, ${id}, ${l.po_line_id}, ${l.quantity})`);
    }
    if (b.actual_ship_date) {
      await insertEvent(ctx, (await getDelivery(ctx.tx, id))!, {
        event_type: 'shipped',
        occurred_at: `${b.actual_ship_date}T00:00:00Z`,
        expected_arrival_date: b.expected_arrival_date ?? null,
      });
    }
    const d = (await getDelivery(ctx.tx, id))!;
    ctx.track(
      record(d, true)
        .event('created', ctx.now, deliveryData(d, p.po_number, { lines: b.lines }), d.site_id)
        .transition('create', null, status, ctx.now),
    );
    ctx.audit({
      resourceType: 'supplier_delivery',
      resourceId: id,
      changes: changed({ purchase_order_id, lines: b.lines.length }),
    });
    return deliveryDetail(ctx.tx, id, ctx.now);
  },
});

async function deliveryFor(ctx: CommandContext, id: string) {
  const d = await getDelivery(ctx.tx, id, true);
  if (!d) throw notFound('DELIVERY_NOT_FOUND', 'Delivery not found');
  authorize(ctx.principal, P.DELIVERY_RECORD, d.site_id);
  checkVersion(ctx, d.version, `Delivery ${d.delivery_number}`);
  if (d.status === 'cancelled' || d.status === 'received') {
    throw conflict('DELIVERY_CLOSED', `Delivery ${d.delivery_number} is ${d.status}`);
  }
  return d;
}

const poNumberOf = async (db: Queryable, poId: string) =>
  (
    await one<{ po_number: string }>(
      db,
      sql`SELECT po_number FROM procurement.purchase_order WHERE id = ${poId}`,
    )
  )?.po_number ?? '?';

async function insertEvent(
  ctx: CommandContext,
  d: DeliveryRow,
  e: {
    event_type: DeliveryEvent['event_type'];
    occurred_at?: string | null;
    location?: string | null;
    description?: string | null;
    expected_arrival_date?: string | null;
    external_event_id?: string | null;
  },
) {
  await withConflicts(() =>
    ctx.tx.execute(sql`
      INSERT INTO procurement.delivery_event (id, tenant_id, site_id, delivery_id, event_type, occurred_at, location,
        description, expected_arrival_date, external_event_id, recorded_by, recorded_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${d.site_id}, ${d.id}, ${e.event_type}, ${e.occurred_at ?? ctx.now},
        ${e.location ?? null}, ${e.description ?? null}, ${e.expected_arrival_date ?? null}, ${e.external_event_id ?? null},
        ${ctx.principal.id}, ${ctx.now})`),
  );
}

export const UpdateDeliveryTracking = defineCommand({
  type: 'procurement.UpdateDeliveryTracking.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateDeliveryTrackingBody }),
  async handle({ id, changes }, ctx) {
    const d = await deliveryFor(ctx, id);
    const set: SQL[] = patchSet(changes, [
      'carrier',
      'transport_mode',
      'tracking_number',
      'shipment_reference',
      'supplier_reference',
      'estimated_ship_date',
      'actual_ship_date',
      'expected_arrival_date',
      'notes',
    ]);
    const etaChanged =
      changes.expected_arrival_date !== undefined &&
      changes.expected_arrival_date !== d.expected_arrival_date;
    const delayed = Boolean(
      etaChanged &&
      changes.expected_arrival_date &&
      d.original_expected_arrival_date &&
      changes.expected_arrival_date > d.original_expected_arrival_date,
    );
    if (etaChanged) {
      if (!d.original_expected_arrival_date)
        set.push(sql`original_expected_arrival_date = ${changes.expected_arrival_date ?? null}`);
      if (delayed && !d.is_delayed)
        set.push(sql`is_delayed = true, delayed_flagged_at = ${ctx.now}`);
      await insertEvent(ctx, d, {
        event_type: 'eta_changed',
        expected_arrival_date: changes.expected_arrival_date ?? null,
      });
    }
    if (set.length) {
      await withConflicts(() =>
        guardedUpdate(
          ctx.tx,
          'supplier_delivery',
          id,
          d.version,
          sql.join([...set, touch(ctx)], sql`, `),
        ),
      );
      const after = (await getDelivery(ctx.tx, id))!;
      const po = await poNumberOf(ctx.tx, d.purchase_order_id);
      const rec = record(d).event(
        'updated',
        ctx.now,
        deliveryData(after, po, { changed: Object.keys(changes) }),
        d.site_id,
      );
      if (delayed && !d.is_delayed)
        rec.event(
          'delayed',
          ctx.now,
          deliveryData(after, po, { reason: 'eta_changed' }),
          d.site_id,
        );
      ctx.track(rec);
    }
    ctx.audit({ resourceType: 'supplier_delivery', resourceId: id, changes: changed(changes) });
    return deliveryDetail(ctx.tx, id, ctx.now);
  },
});

export const RecordMilestone = defineCommand({
  type: 'procurement.RecordDeliveryMilestone.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(RecordMilestoneBody.shape),
  successStatus: 201,
  async handle({ id, ...e }, ctx) {
    const d = await deliveryFor(ctx, id);
    if (e.external_event_id) {
      const dup = await one(
        ctx.tx,
        sql`SELECT 1 FROM procurement.delivery_event WHERE delivery_id = ${id} AND external_event_id = ${e.external_event_id}`,
      );
      if (dup) return deliveryDetail(ctx.tx, id, ctx.now);
    }
    await insertEvent(ctx, d, e);
    const set: SQL[] = [];
    const target = MILESTONE_STATUS[e.event_type];
    let status = d.status;
    if (target && DELIVERY_RANK[target] > DELIVERY_RANK[d.status]) {
      status = target;
      set.push(sql`status = ${target}`);
    }
    if (e.event_type === 'shipped' && !d.actual_ship_date) {
      set.push(sql`actual_ship_date = ${(e.occurred_at ?? ctx.now.toISOString()).slice(0, 10)}`);
    }
    if (e.event_type === 'arrived') set.push(sql`actual_arrival_at = ${e.occurred_at ?? ctx.now}`);
    let delayed = false;
    if (e.expected_arrival_date && e.expected_arrival_date !== d.expected_arrival_date) {
      set.push(sql`expected_arrival_date = ${e.expected_arrival_date}`);
      if (!d.original_expected_arrival_date)
        set.push(sql`original_expected_arrival_date = ${e.expected_arrival_date}`);
      else if (e.expected_arrival_date > d.original_expected_arrival_date) delayed = true;
    }
    if (e.event_type === 'delayed') delayed = true;
    if (delayed && !d.is_delayed) set.push(sql`is_delayed = true, delayed_flagged_at = ${ctx.now}`);
    if (set.length)
      await guardedUpdate(
        ctx.tx,
        'supplier_delivery',
        id,
        d.version,
        sql.join([...set, touch(ctx)], sql`, `),
      );
    else await guardedUpdate(ctx.tx, 'supplier_delivery', id, d.version, touch(ctx));
    const after = (await getDelivery(ctx.tx, id))!;
    const po = await poNumberOf(ctx.tx, d.purchase_order_id);
    const rec = record(d);
    if (status !== d.status)
      rec.transition(e.event_type, d.status, status, ctx.now, e.description ?? null);
    rec.event(
      e.event_type === 'arrived' ? 'arrived' : delayed && !d.is_delayed ? 'delayed' : 'updated',
      ctx.now,
      deliveryData(after, po, {
        milestone: e.event_type,
        location: e.location ?? null,
        description: e.description ?? null,
      }),
      d.site_id,
    );
    ctx.track(rec);
    ctx.audit({
      resourceType: 'supplier_delivery',
      resourceId: id,
      changes: changed({ milestone: e.event_type }),
    });
    return deliveryDetail(ctx.tx, id, ctx.now);
  },
});

export const CancelDelivery = defineCommand({
  type: 'procurement.CancelDelivery.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().trim().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const d = await deliveryFor(ctx, id);
    const why = reasonRequired(reason);
    const receipts = await one(
      ctx.tx,
      sql`SELECT 1 FROM procurement.goods_receipt WHERE delivery_id = ${id} AND status <> 'cancelled'`,
    );
    if (receipts) throw conflict('DELIVERY_RECEIVED', 'Goods were received against this delivery');
    await guardedUpdate(
      ctx.tx,
      'supplier_delivery',
      id,
      d.version,
      sql`status = 'cancelled', cancel_reason = ${why}, ${touch(ctx)}`,
    );
    ctx.track(record(d).transition('cancel', d.status, 'cancelled', ctx.now, why));
    ctx.audit({
      resourceType: 'supplier_delivery',
      resourceId: id,
      changes: { status: { from: d.status, to: 'cancelled' } },
    });
    return deliveryDetail(ctx.tx, id, ctx.now);
  },
});

/** Received quantities of delivery lines from posted receipts; status follows. */
export async function rollUpDelivery(env: Env, deliveryId: string | null) {
  if (!deliveryId) return;
  await env.tx.execute(sql`
    UPDATE procurement.supplier_delivery_line dl SET received_quantity = COALESCE((
      SELECT sum(gl.received_quantity) FROM procurement.goods_receipt_line gl
      JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
      WHERE g.delivery_id = dl.delivery_id AND gl.po_line_id = dl.po_line_id
        AND g.status IN ('posted', 'reversal_pending')), 0)
    WHERE dl.delivery_id = ${deliveryId}`);
  const d = await getDelivery(env.tx, deliveryId, true);
  if (!d || d.status === 'cancelled') return;
  const lines = await rows<{ quantity: string; received_quantity: string }>(
    env.tx,
    sql`SELECT quantity::text, received_quantity::text FROM procurement.supplier_delivery_line WHERE delivery_id = ${deliveryId}`,
  );
  const all =
    lines.length > 0 &&
    lines.every((l) => D(l.received_quantity).greaterThanOrEqualTo(D(l.quantity)));
  const any = lines.some((l) => D(l.received_quantity).greaterThan(0));
  const to: DeliveryStatus = all
    ? 'received'
    : any
      ? 'partially_received'
      : d.actual_arrival_at
        ? 'arrived'
        : d.status === 'received' || d.status === 'partially_received'
          ? 'arrived'
          : d.status;
  const set: SQL[] = [sql`status = ${to}`];
  if (any && !d.actual_arrival_at) set.push(sql`actual_arrival_at = ${env.now}`);
  if (to !== d.status) {
    await guardedUpdate(
      env.tx,
      'supplier_delivery',
      d.id,
      d.version,
      sql.join([...set, touch({ now: env.now, userId: env.userId })], sql`, `),
    );
    const after = (await getDelivery(env.tx, d.id))!;
    const rec = record(d).transition(
      to === 'received' ? 'receive_complete' : 'receive',
      d.status,
      to,
      env.now,
    );
    if (!d.actual_arrival_at && any)
      rec.event(
        'arrived',
        env.now,
        deliveryData(after, await poNumberOf(env.tx, d.purchase_order_id)),
        d.site_id,
      );
    env.sink(rec);
  }
}

/** Open deliveries past their ETA are flagged delayed once (job). */
export async function flagDelayedDeliveries(env: Env) {
  const due = await rows<DeliveryRow & { time_zone: string }>(
    env.tx,
    // COLS are unqualified: select them from the delivery alone, then add the plant's time zone.
    sql`SELECT x.*, s.time_zone FROM (
          SELECT ${COLS} FROM procurement.supplier_delivery d
          WHERE d.status IN ('expected', 'shipped', 'in_transit') AND NOT d.is_delayed
            AND d.expected_arrival_date IS NOT NULL AND d.expected_arrival_date < ${env.now.toISOString().slice(0, 10)}::date
          ORDER BY d.expected_arrival_date LIMIT 200 FOR UPDATE OF d SKIP LOCKED
        ) x JOIN procurement.site_ref s ON s.id = x.site_id
        ORDER BY x.expected_arrival_date`,
  );
  for (const d of due) {
    await env.tx
      .execute(sql`UPDATE procurement.supplier_delivery SET is_delayed = true, delayed_flagged_at = ${env.now},
      version = version + 1 WHERE id = ${d.id}`);
    env.sink(
      record(d).event(
        'delayed',
        env.now,
        deliveryData({ ...d, is_delayed: true }, await poNumberOf(env.tx, d.purchase_order_id), {
          reason: 'eta_passed',
        }),
        d.site_id,
      ),
    );
  }
  return due.length;
}

// -- discrepancies -------------------------------------------------------------------------------
export interface DiscrepancyRow {
  id: string;
  site_id: string;
  discrepancy_number: string;
  source: 'delivery' | 'goods_receipt';
  purchase_order_id: string;
  po_line_id: string | null;
  delivery_id: string | null;
  goods_receipt_id: string | null;
  goods_receipt_line_id: string | null;
  supplier_id: string;
  discrepancy_type: DiscrepancyType;
  quantity: string | null;
  description: string;
  status: Discrepancy['status'];
  resolution: Discrepancy['resolution'];
  resolution_notes: string | null;
  resolved_by: string | null;
  resolved_at: unknown;
  created_at: unknown;
  version: number;
}
export const DSC_COLS =
  sql.raw(`id, site_id, discrepancy_number, source, purchase_order_id, po_line_id, delivery_id,
  goods_receipt_id, goods_receipt_line_id, supplier_id, discrepancy_type, quantity::text, description, status,
  resolution, resolution_notes, resolved_by, resolved_at, created_at, version`);

export async function discrepancyViews(
  db: Queryable,
  list: DiscrepancyRow[],
): Promise<Discrepancy[]> {
  if (list.length === 0) return [];
  const pos = await rows<{
    id: string;
    po_number: string;
    supplier_code: string;
    supplier_name: string;
  }>(
    db,
    sql`SELECT id, po_number, supplier_code, supplier_name FROM procurement.purchase_order
        WHERE id = ANY(${uuidArray(list.map((d) => d.purchase_order_id))})`,
  );
  const poMap = new Map(pos.map((p) => [p.id, p]));
  return list.map((d) => {
    const p = poMap.get(d.purchase_order_id);
    return {
      id: d.id,
      site_id: d.site_id,
      discrepancy_number: d.discrepancy_number,
      source: d.source,
      purchase_order_id: d.purchase_order_id,
      po_number: p?.po_number ?? '?',
      po_line_id: d.po_line_id,
      delivery_id: d.delivery_id,
      goods_receipt_id: d.goods_receipt_id,
      goods_receipt_line_id: d.goods_receipt_line_id,
      supplier: {
        id: d.supplier_id,
        code: p?.supplier_code ?? '?',
        name: p?.supplier_name ?? '(unknown)',
      },
      discrepancy_type: d.discrepancy_type,
      quantity: fmtNumOrNull(d.quantity),
      description: d.description,
      status: d.status,
      resolution: d.resolution,
      resolution_notes: d.resolution_notes,
      resolved_by: d.resolved_by,
      resolved_at: isoOrNull(d.resolved_at),
      created_at: iso(d.created_at),
      version: d.version,
    };
  });
}

export async function listDiscrepancies(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof DiscrepancyListQuery>,
) {
  const sites = principal.sitesWith(P.RECEIPT_READ);
  const list = await rows<DiscrepancyRow>(
    db,
    sql`SELECT ${DSC_COLS} FROM procurement.discrepancy
        WHERE ${where([
          sites === null ? null : sql`site_id = ANY(${uuidArray([...sites])})`,
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.status ? sql`status = ${q.status}` : null,
          q.supplier_id ? sql`supplier_id = ${q.supplier_id}` : null,
          q.purchase_order_id ? sql`purchase_order_id = ${q.purchase_order_id}` : null,
          q.cursor ? sql`discrepancy_number < ${q.cursor}` : null,
        ])}
        ORDER BY discrepancy_number DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return {
    items: await discrepancyViews(db, page),
    next_cursor: more ? (page.at(-1)?.discrepancy_number ?? null) : null,
  };
}

export interface NewDiscrepancy {
  source: 'delivery' | 'goods_receipt';
  po: Pick<PoRow, 'id' | 'site_id' | 'supplier_id'>;
  po_line_id: string | null;
  delivery_id: string | null;
  goods_receipt_id: string | null;
  goods_receipt_line_id: string | null;
  discrepancy_type: DiscrepancyType;
  quantity: string | null;
  description: string;
}

export async function insertDiscrepancy(env: Env, n: NewDiscrepancy) {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'discrepancy', 'DSC-');
  await env.tx.execute(sql`
    INSERT INTO procurement.discrepancy (id, tenant_id, site_id, discrepancy_number, source, purchase_order_id, po_line_id,
      delivery_id, goods_receipt_id, goods_receipt_line_id, supplier_id, discrepancy_type, quantity, description, status,
      version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${n.po.site_id}, ${number}, ${n.source}, ${n.po.id}, ${n.po_line_id}, ${n.delivery_id},
      ${n.goods_receipt_id}, ${n.goods_receipt_line_id}, ${n.po.supplier_id}, ${n.discrepancy_type}, ${n.quantity},
      ${n.description}, 'open', 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`);
  return { id, number };
}

export const RecordDeliveryDiscrepancy = defineCommand({
  type: 'procurement.RecordDeliveryDiscrepancy.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(RecordDiscrepancyBody.shape),
  successStatus: 201,
  async handle({ id, ...b }, ctx) {
    const d = await getDelivery(ctx.tx, id);
    if (!d) throw notFound('DELIVERY_NOT_FOUND', 'Delivery not found');
    authorize(ctx.principal, P.DELIVERY_RECORD, d.site_id);
    if (b.po_line_id) {
      const l = await one(
        ctx.tx,
        sql`SELECT 1 FROM procurement.purchase_order_line WHERE id = ${b.po_line_id} AND purchase_order_id = ${d.purchase_order_id}`,
      );
      if (!l) throw invalid('PO_LINE_NOT_FOUND', 'The line is not part of the order', 'po_line_id');
    }
    const env = commandEnv(ctx);
    const r = await insertDiscrepancy(env, {
      source: 'delivery',
      po: { id: d.purchase_order_id, site_id: d.site_id, supplier_id: d.supplier_id },
      po_line_id: b.po_line_id ?? null,
      delivery_id: d.id,
      goods_receipt_id: null,
      goods_receipt_line_id: null,
      discrepancy_type: b.discrepancy_type,
      quantity: b.quantity ?? null,
      description: b.description,
    });
    ctx.track(
      record(d).event(
        'updated',
        ctx.now,
        deliveryData(d, await poNumberOf(ctx.tx, d.purchase_order_id), {
          discrepancy_id: r.id,
          discrepancy_number: r.number,
          discrepancy_type: b.discrepancy_type,
        }),
        d.site_id,
      ),
    );
    ctx.audit({ resourceType: 'discrepancy', resourceId: r.id, changes: changed(b) });
    return deliveryDetail(ctx.tx, id, ctx.now);
  },
});

export const ResolveDiscrepancy = defineCommand({
  type: 'procurement.ResolveDiscrepancy.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(['resolve', 'cancel']) })
    .extend(ResolveDiscrepancyBody.partial().shape),
  async handle({ id, action, resolution, resolution_notes }, ctx) {
    const d = await one<DiscrepancyRow>(
      ctx.tx,
      sql`SELECT ${DSC_COLS} FROM procurement.discrepancy WHERE id = ${id} FOR UPDATE`,
    );
    if (!d) throw notFound('DISCREPANCY_NOT_FOUND', 'Discrepancy not found');
    if (!ctx.principal.can(P.DELIVERY_RECORD, d.site_id))
      authorize(ctx.principal, P.RECEIPT_VALIDATE, d.site_id);
    checkVersion(ctx, d.version, `Discrepancy ${d.discrepancy_number}`);
    if (d.status !== 'open')
      throw conflict('DISCREPANCY_CLOSED', `Discrepancy ${d.discrepancy_number} is ${d.status}`);
    if (action === 'resolve') {
      if (!resolution) throw invalid('RESOLUTION_REQUIRED', 'Choose a resolution', 'resolution');
      await guardedUpdate(
        ctx.tx,
        'discrepancy',
        id,
        d.version,
        sql`status = 'resolved', resolution = ${resolution},
        resolution_notes = ${resolution_notes ?? null}, resolved_by = ${ctx.principal.id}, resolved_at = ${ctx.now}, ${touch(ctx)}`,
      );
    } else {
      const why = reasonRequired(resolution_notes, 'resolution_notes');
      await guardedUpdate(
        ctx.tx,
        'discrepancy',
        id,
        d.version,
        sql`status = 'cancelled', resolution_notes = ${why},
        resolved_by = ${ctx.principal.id}, resolved_at = ${ctx.now}, ${touch(ctx)}`,
      );
    }
    ctx.audit({
      resourceType: 'discrepancy',
      resourceId: id,
      changes: { status: { from: 'open', to: action === 'resolve' ? 'resolved' : 'cancelled' } },
    });
    const after = await one<DiscrepancyRow>(
      ctx.tx,
      sql`SELECT ${DSC_COLS} FROM procurement.discrepancy WHERE id = ${id}`,
    );
    return (await discrepancyViews(ctx.tx, [after!]))[0]!;
  },
});
