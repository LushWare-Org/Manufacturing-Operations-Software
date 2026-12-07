/**
 * Defects (plan §4.4): registration with the taxonomy, links to inspection / lot / order /
 * machine / supplier, disposition and cancellation.
 *
 * Automation (policy): a critical defect raises an NCR; the `repeat_defect_threshold`-th defect
 * with the same code and item within the window opens one draft CAPA (source trend) per (code,
 * item) while it is open.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateDefectBody,
  DefectDispositionBody,
  DEVIATION_DISPOSITIONS,
  LinkMaintenanceBody,
  QUALITY_EVENTS,
  UpdateDefectBody,
  type DefectSource,
  type Disposition,
  type QualityDefect,
  type QualityDefectListQuery,
  type QualitySeverity,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type CommandContext,
  type Queryable,
} from '@mom/service-kit';
import { QualityRecord } from '../domain/rules';
import { escapeLike, iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import { createCapa } from './capa';
import {
  authorize,
  changed,
  checkVersion,
  codeRefs,
  conflict,
  csv,
  decOrNull,
  trimDec,
  findItems,
  findLots,
  findMachines,
  findOrders,
  guardedUpdate,
  inList,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  optionalEmployee,
  PERMISSIONS as P,
  personRefs,
  requireActiveSite,
  requireCode,
  requireItem,
  requireLot,
  requireMachine,
} from './common';
import { commandEnv, type Env } from './events';
import { createNcr } from './ncrs';

export interface DefectRow {
  id: string;
  tenant_id: string;
  site_id: string;
  defect_number: string;
  source: DefectSource;
  inspection_id: string | null;
  checkpoint_result_id: string | null;
  item_id: string | null;
  lot_id: string | null;
  production_order_id: string | null;
  operation_code: string | null;
  machine_id: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  category_code_id: string | null;
  defect_code_id: string | null;
  location_code_id: string | null;
  location_detail: string | null;
  severity: QualitySeverity;
  title: string;
  description: string | null;
  quantity: string;
  uom: string | null;
  detected_at: unknown;
  detected_by: string | null;
  detected_by_employee_id: string | null;
  status: QualityDefect['status'];
  disposition: Disposition | null;
  disposition_quantity: string | null;
  disposition_notes: string | null;
  dispositioned_by: string | null;
  dispositioned_at: unknown;
  ncr_id: string | null;
  maintenance_reference: string | null;
  cancel_reason: string | null;
  version: number;
}

export const defectRow = (db: Queryable, id: string) =>
  one<DefectRow>(db, sql`SELECT * FROM quality.defect WHERE id = ${id}`);

const record = (d: Pick<DefectRow, 'id' | 'tenant_id' | 'version'>) =>
  QualityRecord.of('defect', 'defect', d);

const defectData = (d: DefectRow, extra: Record<string, unknown> = {}) => ({
  defect_id: d.id,
  defect_number: d.defect_number,
  site_id: d.site_id,
  source: d.source,
  severity: d.severity,
  title: d.title,
  defect_code_id: d.defect_code_id,
  category_code_id: d.category_code_id,
  inspection_id: d.inspection_id,
  item_id: d.item_id,
  lot_id: d.lot_id,
  production_order_id: d.production_order_id,
  operation_code: d.operation_code,
  machine_id: d.machine_id,
  supplier_code: d.supplier_code,
  quantity: decOrNull(d.quantity),
  uom: d.uom,
  disposition: d.disposition,
  ncr_id: d.ncr_id,
  ...extra,
});

export const CreateDefect = defineCommand({
  type: 'quality.CreateDefect.v1',
  permission: P.DEFECT_REPORT,
  schema: CreateDefectBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    // Context from the inspection when the defect was found by one.
    const inspection = b.inspection_id
      ? await one<{
          id: string;
          site_id: string;
          item_id: string;
          lot_id: string | null;
          production_order_id: string | null;
          operation_code: string | null;
          machine_id: string | null;
          supplier_code: string | null;
          supplier_name: string | null;
          uom: string | null;
        }>(ctx.tx, sql`SELECT * FROM quality.inspection WHERE id = ${b.inspection_id}`)
      : null;
    if (b.inspection_id && !inspection)
      throw invalid('INSPECTION_NOT_FOUND', 'Inspection not found', 'inspection_id');
    if (inspection && inspection.site_id !== b.site_id) {
      throw invalid('WRONG_PLANT', 'The inspection is of another plant', 'inspection_id');
    }
    if (b.checkpoint_result_id) {
      const r = await one<{ inspection_id: string }>(
        ctx.tx,
        sql`SELECT inspection_id FROM quality.checkpoint_result WHERE id = ${b.checkpoint_result_id}`,
      );
      if (!r || r.inspection_id !== b.inspection_id) {
        throw invalid(
          'RESULT_NOT_FOUND',
          'The result does not belong to the inspection',
          'checkpoint_result_id',
        );
      }
    }
    const itemId = b.item_id ?? inspection?.item_id ?? null;
    if (itemId) await requireItem(ctx.tx, itemId);
    const lotId = b.lot_id ?? inspection?.lot_id ?? null;
    const lot = lotId ? await requireLot(ctx.tx, lotId, itemId) : null;
    const machineId = b.machine_id ?? inspection?.machine_id ?? null;
    if (machineId) await requireMachine(ctx.tx, machineId, b.site_id);
    const category = await requireCode(
      ctx.tx,
      b.category_code_id,
      'defect_category',
      'category_code_id',
    );
    const code = await requireCode(ctx.tx, b.defect_code_id, 'defect', 'defect_code_id');
    const location = await requireCode(
      ctx.tx,
      b.location_code_id,
      'defect_location',
      'location_code_id',
    );
    const detectedBy = await optionalEmployee(
      ctx.tx,
      b.detected_by_employee_id,
      b.site_id,
      'detected_by_employee_id',
    );
    const detectedAt = b.detected_at ? new Date(b.detected_at) : ctx.now;
    if (detectedAt > ctx.now)
      throw invalid('FUTURE_TIME', 'Detection cannot be in the future', 'detected_at');
    const env = commandEnv(ctx);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'defect', 'DEF-');
    await ctx.tx.execute(sql`
      INSERT INTO quality.defect (id, tenant_id, site_id, defect_number, source, inspection_id, checkpoint_result_id,
        item_id, lot_id, production_order_id, operation_code, machine_id, supplier_code, supplier_name,
        category_code_id, defect_code_id, location_code_id, location_detail, severity, title, description, quantity,
        uom, detected_at, detected_by, detected_by_employee_id, status, attributes, version, created_at, updated_at,
        created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.source}, ${b.inspection_id ?? null},
        ${b.checkpoint_result_id ?? null}, ${itemId}, ${lotId}, ${b.production_order_id ?? inspection?.production_order_id ?? null},
        ${b.operation_code ?? inspection?.operation_code ?? null}, ${machineId},
        ${b.supplier_code ?? inspection?.supplier_code ?? lot?.supplier_code ?? null},
        ${b.supplier_name ?? inspection?.supplier_name ?? lot?.supplier_name ?? null},
        ${category?.id ?? (code ? await parentOf(ctx.tx, code.id) : null)}, ${code?.id ?? null}, ${location?.id ?? null},
        ${b.location_detail ?? null}, ${b.severity}, ${b.title}, ${b.description ?? null}, ${b.quantity},
        ${b.uom ?? inspection?.uom ?? null}, ${detectedAt}, ${ctx.principal.id}, ${detectedBy}, 'open',
        ${JSON.stringify(b.attributes)}::jsonb, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    let d = (await defectRow(ctx.tx, id))!;
    ctx.track(
      record(d)
        .transition('report', null, 'open', ctx.now)
        .event(QUALITY_EVENTS.DEFECT_DETECTED, ctx.now, defectData(d), d.site_id),
    );
    await defectAutomation(env, d);
    d = (await defectRow(ctx.tx, id))!;
    ctx.audit({
      resourceType: 'defect',
      resourceId: id,
      changes: changed({ defect_number: number, severity: b.severity }),
    });
    return (await defectViews(ctx.tx, [d]))[0]!;
  },
});

async function parentOf(db: Queryable, codeId: string) {
  return (
    (
      await one<{ parent_id: string | null }>(
        db,
        sql`SELECT parent_id FROM quality.quality_code WHERE id = ${codeId}`,
      )
    )?.parent_id ?? null
  );
}

/** Critical defect → NCR; repeat defects → draft CAPA (policy). */
async function defectAutomation(env: Env, d: DefectRow) {
  const policy = await loadPolicy(env.tx);
  if (d.severity === 'critical' && policy.ncr_on_critical_defect && !d.ncr_id) {
    await createNcr(env, {
      site_id: d.site_id,
      title: `Critical defect ${d.defect_number}: ${d.title}`.slice(0, 300),
      description: d.description,
      source_type: 'defect',
      inspection_id: d.inspection_id,
      defect_ids: [d.id],
      item_id: d.item_id,
      lot_id: d.lot_id,
      production_order_id: d.production_order_id,
      operation_code: d.operation_code,
      machine_id: d.machine_id,
      supplier_code: d.supplier_code,
      supplier_name: d.supplier_name,
      severity: 'critical',
      affected_quantity: decOrNull(d.quantity),
      uom: d.uom,
      submit: true,
    });
  }
  if (policy.capa_on_repeat_defects && d.defect_code_id && d.item_id) {
    const since = new Date(env.now.getTime() - policy.repeat_defect_window_days * 86_400_000);
    const count = await one<{ n: number }>(
      env.tx,
      sql`SELECT count(*)::int AS n FROM quality.defect WHERE defect_code_id = ${d.defect_code_id}
          AND item_id = ${d.item_id} AND status <> 'cancelled' AND detected_at >= ${since}`,
    );
    if ((count?.n ?? 0) >= policy.repeat_defect_threshold) {
      const key = `repeat:${d.defect_code_id}:${d.item_id}`;
      const open = await one(
        env.tx,
        sql`SELECT 1 FROM quality.capa WHERE trigger_key = ${key} AND status NOT IN ('closed', 'cancelled')`,
      );
      if (!open) {
        const code = (await codeRefs(env.tx, [d.defect_code_id]))(d.defect_code_id);
        const item = (await findItems(env.tx, [d.item_id])).get(d.item_id);
        await createCapa(env, {
          site_id: d.site_id,
          capa_type: 'corrective',
          source: 'trend',
          title: `Repeat defect ${code?.code ?? ''} on ${item?.code ?? 'item'}`.trim(),
          problem_statement:
            `${count!.n} defects with code ${code?.code} (${code?.name}) on ${item?.code ?? 'the item'} within ` +
            `${policy.repeat_defect_window_days} days (threshold ${policy.repeat_defect_threshold}).`,
          priority: 2,
          item_id: d.item_id,
          supplier_code: d.supplier_code,
          machine_id: d.machine_id,
          defect_code_id: d.defect_code_id,
          trigger_key: key,
          submit: false,
        });
      }
    }
  }
}

async function lockDefect(ctx: CommandContext, id: string, permission: string): Promise<DefectRow> {
  const d = await one<DefectRow>(
    ctx.tx,
    sql`SELECT * FROM quality.defect WHERE id = ${id} FOR UPDATE`,
  );
  if (!d) throw notFound('DEFECT_NOT_FOUND', 'Defect not found');
  authorize(ctx.principal, permission, d.site_id);
  checkVersion(ctx, d.version, `Defect ${d.defect_number}`);
  return d;
}

const requireOpen = (d: DefectRow) => {
  if (d.status !== 'open') {
    throw conflict('INVALID_STATE_TRANSITION', `Defect ${d.defect_number} is ${d.status}`, {
      from: d.status,
    });
  }
};

export const UpdateDefect = defineCommand({
  type: 'quality.UpdateDefect.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateDefectBody }),
  async handle({ id, changes }, ctx) {
    const d = await lockDefect(ctx, id, P.DEFECT_REPORT);
    requireOpen(d);
    await requireCode(ctx.tx, changes.category_code_id, 'defect_category', 'category_code_id');
    await requireCode(ctx.tx, changes.defect_code_id, 'defect', 'defect_code_id');
    await requireCode(ctx.tx, changes.location_code_id, 'defect_location', 'location_code_id');
    if (changes.machine_id) await requireMachine(ctx.tx, changes.machine_id, d.site_id);
    const cols = [
      'category_code_id',
      'defect_code_id',
      'location_code_id',
      'location_detail',
      'severity',
      'title',
      'description',
      'quantity',
      'machine_id',
    ] as const;
    const set = cols
      .filter((c) => changes[c] !== undefined)
      .map((c) => sql`${sql.raw(c)} = ${(changes[c] as never) ?? null}`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'defect',
        id,
        d.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'defect', resourceId: id, changes: changed(changes) });
    return defectDetail(ctx.tx, id);
  },
});

export const DispositionDefect = defineCommand({
  type: 'quality.DispositionDefect.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: DefectDispositionBody }),
  async handle({ id, body }, ctx) {
    const d = await lockDefect(ctx, id, P.DEFECT_DISPOSITION);
    requireOpen(d);
    if (body.quantity && Number(body.quantity) > Number(d.quantity)) {
      throw invalid(
        'QUANTITY_EXCEEDED',
        'The disposition quantity exceeds the defective quantity',
        'quantity',
      );
    }
    if (d.severity === 'critical' && DEVIATION_DISPOSITIONS.includes(body.disposition)) {
      const ncr = d.ncr_id
        ? await one<{ disposition_status: string; disposition: string | null }>(
            ctx.tx,
            sql`SELECT disposition_status, disposition FROM quality.non_conformance WHERE id = ${d.ncr_id}`,
          )
        : null;
      if (
        !ncr ||
        ncr.disposition_status !== 'decided' ||
        !DEVIATION_DISPOSITIONS.includes(ncr.disposition as Disposition)
      ) {
        throw conflict(
          'DEVIATION_REQUIRED',
          'Accepting a critical defect needs an NCR with an approved deviation',
        );
      }
    }
    await guardedUpdate(
      ctx.tx,
      'defect',
      id,
      d.version,
      sql`status = 'dispositioned', disposition = ${body.disposition}, disposition_quantity = ${body.quantity ?? d.quantity},
          disposition_notes = ${body.notes}, dispositioned_by = ${ctx.principal.id}, dispositioned_at = ${ctx.now},
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    const next = (await defectRow(ctx.tx, id))!;
    ctx.track(
      record(d)
        .transition('disposition', 'open', 'dispositioned', ctx.now, body.notes)
        .event(
          QUALITY_EVENTS.DEFECT_DISPOSITIONED,
          ctx.now,
          defectData(next, { notes: body.notes }),
          d.site_id,
        ),
    );
    ctx.audit({ resourceType: 'defect', resourceId: id, changes: changed(body) });
    return defectDetail(ctx.tx, id);
  },
});

export const CancelDefect = defineCommand({
  type: 'quality.CancelDefect.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    body: z.object({ reason: z.string().trim().min(1).max(1000) }),
  }),
  async handle({ id, body }, ctx) {
    const d = await lockDefect(ctx, id, P.DEFECT_REPORT);
    requireOpen(d);
    await guardedUpdate(
      ctx.tx,
      'defect',
      id,
      d.version,
      sql`status = 'cancelled', cancel_reason = ${body.reason}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record(d).transition('cancel', 'open', 'cancelled', ctx.now, body.reason));
    ctx.audit({
      resourceType: 'defect',
      resourceId: id,
      changes: changed({ status: 'cancelled', reason: body.reason }),
    });
    return defectDetail(ctx.tx, id);
  },
});

export const LinkDefectMaintenance = defineCommand({
  type: 'quality.LinkDefectMaintenance.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: LinkMaintenanceBody }),
  async handle({ id, body }, ctx) {
    const d = await lockDefect(ctx, id, P.DEFECT_REPORT);
    await guardedUpdate(
      ctx.tx,
      'defect',
      id,
      d.version,
      sql`maintenance_reference = ${body.maintenance_reference}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'defect', resourceId: id, changes: changed(body) });
    return defectDetail(ctx.tx, id);
  },
});

// -- views ---------------------------------------------------------------------------------------
export async function defectViews(db: Queryable, list: DefectRow[]): Promise<QualityDefect[]> {
  if (list.length === 0) return [];
  const items = await findItems(
    db,
    list.map((d) => d.item_id),
  );
  const lots = await findLots(
    db,
    list.map((d) => d.lot_id),
  );
  const orders = await findOrders(
    db,
    list.map((d) => d.production_order_id),
  );
  const machines = await findMachines(
    db,
    list.map((d) => d.machine_id),
  );
  const people = await personRefs(
    db,
    list.map((d) => d.detected_by_employee_id),
  );
  const codes = await codeRefs(
    db,
    list.flatMap((d) => [d.category_code_id, d.defect_code_id, d.location_code_id]),
  );
  const refs = await rows<{ id: string; number: string; kind: string }>(
    db,
    sql`SELECT id, inspection_number AS number, 'i' AS kind FROM quality.inspection
          WHERE id = ANY(${uuidArray(list.map((d) => d.inspection_id).filter((x): x is string => Boolean(x)))})
        UNION ALL
        SELECT id, ncr_number, 'n' FROM quality.non_conformance
          WHERE id = ANY(${uuidArray(list.map((d) => d.ncr_id).filter((x): x is string => Boolean(x)))})`,
  );
  const num = (id: string | null) => (id ? (refs.find((r) => r.id === id)?.number ?? null) : null);
  return list.map((d) => ({
    id: d.id,
    site_id: d.site_id,
    defect_number: d.defect_number,
    source: d.source,
    inspection_id: d.inspection_id,
    inspection_number: num(d.inspection_id),
    checkpoint_result_id: d.checkpoint_result_id,
    item_id: d.item_id,
    item_code: d.item_id ? (items.get(d.item_id)?.code ?? null) : null,
    lot_id: d.lot_id,
    lot_number: d.lot_id ? (lots.get(d.lot_id)?.lot_number ?? null) : null,
    production_order_id: d.production_order_id,
    order_number: d.production_order_id
      ? (orders.get(d.production_order_id)?.order_number ?? null)
      : null,
    operation_code: d.operation_code,
    machine_id: d.machine_id,
    machine_code: d.machine_id ? (machines.get(d.machine_id)?.machine_code ?? null) : null,
    supplier_code: d.supplier_code,
    supplier_name: d.supplier_name,
    category: codes(d.category_code_id),
    defect_code: codes(d.defect_code_id),
    location_code: codes(d.location_code_id),
    location_detail: d.location_detail,
    severity: d.severity,
    title: d.title,
    description: d.description,
    quantity: trimDec(d.quantity)!,
    uom: d.uom,
    detected_at: iso(d.detected_at),
    detected_by: d.detected_by,
    detected_by_employee: people(d.detected_by_employee_id),
    status: d.status,
    disposition: d.disposition,
    disposition_quantity: trimDec(d.disposition_quantity),
    disposition_notes: d.disposition_notes,
    dispositioned_by: d.dispositioned_by,
    dispositioned_at: isoOrNull(d.dispositioned_at),
    ncr_id: d.ncr_id,
    ncr_number: num(d.ncr_id),
    maintenance_reference: d.maintenance_reference,
    cancel_reason: d.cancel_reason,
    version: d.version,
  }));
}

export async function defectsById(db: Queryable, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const list = await rows<DefectRow>(
    db,
    sql`SELECT * FROM quality.defect WHERE id = ANY(${uuidArray([...ids])}) ORDER BY id DESC`,
  );
  return defectViews(db, list);
}

export async function defectDetail(db: Queryable, id: string) {
  const d = await defectRow(db, id);
  if (!d) throw notFound('DEFECT_NOT_FOUND', 'Defect not found');
  return (await defectViews(db, [d]))[0]!;
}

export async function listDefects(db: Queryable, q: z.output<typeof QualityDefectListQuery>) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<DefectRow>(
    db,
    sql`SELECT * FROM quality.defect WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.open ? sql`status = 'open'` : null,
      q.severity ? sql`severity = ${q.severity}` : null,
      q.inspection_id ? sql`inspection_id = ${q.inspection_id}` : null,
      q.lot_id ? sql`lot_id = ${q.lot_id}` : null,
      q.item_id ? sql`item_id = ${q.item_id}` : null,
      q.ncr_id ? sql`ncr_id = ${q.ncr_id}` : null,
      q.defect_code_id ? sql`defect_code_id = ${q.defect_code_id}` : null,
      q.supplier_code ? sql`supplier_code = ${q.supplier_code}` : null,
      term ? sql`(defect_number ILIKE ${term} OR title ILIKE ${term})` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await defectViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export const DEFECT_COMMANDS = [
  CreateDefect,
  UpdateDefect,
  DispositionDefect,
  CancelDefect,
  LinkDefectMaintenance,
];
