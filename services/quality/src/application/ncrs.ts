/**
 * Non-conformance reports (plan §4.5): lifecycle, affected lots, containment and correction
 * actions, root cause, disposition (with approval levels by severity; deviations by the deviation
 * levels), verification by someone other than the owner and closure with completeness checks.
 *
 * A decided disposition creates the matching batch decision for the affected lots (reject,
 * rework, conditional acceptance) and, when a CAPA is required, a draft CAPA linked to the NCR.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  ActionCompleteBody,
  CreateNcrBody,
  DEVIATION_DISPOSITIONS,
  LinkMaintenanceBody,
  NcrActionBody,
  NcrCloseBody,
  NcrDefectsBody,
  NcrDispositionBody,
  NcrLotsBody,
  NcrRootCauseBody,
  NcrTransitionBody,
  NcrVerifyBody,
  QUALITY_EVENTS,
  UpdateNcrActionBody,
  UpdateNcrBody,
  type Disposition,
  type NcrDetail,
  type NcrListQuery,
  type NcrSource,
  type NcrStatus,
  type NonConformance,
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
import {
  BATCH_DECISIONS,
  DISPOSITION_DECISION,
  guard,
  NCR_FROM,
  NCR_TARGET,
  ncrActions,
  ncrAfterDisposition,
  OPEN_NCR,
  QualityRecord,
  type NcrStep,
} from '../domain/rules';
import {
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  uuidArray,
  where,
} from '../infrastructure/sql';
import { levelsFor, requestApproval } from './approvals';
import { decide, ensureBatch } from './batches';
import { createCapa } from './capa';
import {
  addDays,
  authorize,
  changed,
  checkVersion,
  codeRefs,
  conflict,
  csv,
  trimDec,
  employeeOfUser,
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
  siteDay,
  withConflicts,
} from './common';
import { defectsById } from './defects';
import { commandEnv, type Env } from './events';
import { rcaViews } from './rca';

export interface NcrRow {
  id: string;
  tenant_id: string;
  site_id: string;
  ncr_number: string;
  title: string;
  description: string | null;
  source_type: NcrSource;
  inspection_id: string | null;
  item_id: string | null;
  lot_id: string | null;
  production_order_id: string | null;
  operation_code: string | null;
  machine_id: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  purchase_order_reference: string | null;
  severity: QualitySeverity;
  priority: number;
  affected_quantity: string | null;
  uom: string | null;
  department_name: string | null;
  owner_employee_id: string | null;
  due_on: unknown;
  status: NcrStatus;
  containment_summary: string | null;
  root_cause: string | null;
  root_cause_code_id: string | null;
  disposition: Disposition | null;
  disposition_quantity: string | null;
  disposition_notes: string | null;
  disposition_status: NonConformance['disposition_status'];
  disposition_by: string | null;
  disposition_at: unknown;
  requires_capa: boolean;
  cost_amount: string | null;
  resolution: string | null;
  verification_notes: string | null;
  verified_by: string | null;
  verified_at: unknown;
  resolved_at: unknown;
  closed_at: unknown;
  rejection_reason: string | null;
  reopen_count: number;
  maintenance_reference: string | null;
  created_by: string | null;
  created_at: unknown;
  version: number;
}

interface ActionRow {
  id: string;
  ncr_id: string;
  site_id: string;
  action_type: 'containment' | 'correction';
  description: string;
  owner_employee_id: string | null;
  due_on: unknown;
  status: 'open' | 'done' | 'cancelled';
  result_notes: string | null;
  completed_by: string | null;
  completed_at: unknown;
  version: number;
}

export const ncrRow = (db: Queryable, id: string) =>
  one<NcrRow>(db, sql`SELECT * FROM quality.non_conformance WHERE id = ${id}`);

const record = (n: Pick<NcrRow, 'id' | 'tenant_id' | 'version'>) =>
  QualityRecord.of('non_conformance', 'non_conformance', n);

export const ncrData = (n: NcrRow, extra: Record<string, unknown> = {}) => ({
  ncr_id: n.id,
  ncr_number: n.ncr_number,
  site_id: n.site_id,
  title: n.title,
  severity: n.severity,
  status: n.status,
  source_type: n.source_type,
  inspection_id: n.inspection_id,
  item_id: n.item_id,
  lot_id: n.lot_id,
  production_order_id: n.production_order_id,
  machine_id: n.machine_id,
  supplier_code: n.supplier_code,
  ...extra,
});

const PRIORITY: Record<QualitySeverity, number> = { critical: 1, major: 2, minor: 3, cosmetic: 4 };

// -- creation ------------------------------------------------------------------------------------
export type NewNcr = Omit<
  z.input<typeof CreateNcrBody>,
  'lots' | 'defect_ids' | 'attributes' | 'submit' | 'affected_quantity'
> & {
  affected_quantity?: string | null;
  lots?: { lot_id: string; quantity?: string | null }[];
  defect_ids?: string[];
  attributes?: Record<string, unknown>;
  submit?: boolean;
};

/** Create an NCR (draft, or reported when submitted) with its lots and linked defects. */
export async function createNcr(env: Env, n: NewNcr): Promise<NcrRow> {
  const policy = await loadPolicy(env.tx);
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'ncr', 'NCR-');
  const status: NcrStatus = n.submit === false ? 'draft' : 'reported';
  const dueOn =
    n.due_on ??
    addDays(await siteDay(env.tx, n.site_id, env.now), policy.ncr_due_days[n.severity] ?? 30);
  await env.tx.execute(sql`
    INSERT INTO quality.non_conformance (id, tenant_id, site_id, ncr_number, title, description, source_type,
      inspection_id, item_id, lot_id, production_order_id, operation_code, machine_id, supplier_code, supplier_name,
      purchase_order_reference, severity, priority, affected_quantity, uom, department_name, owner_employee_id,
      due_on, status, disposition_status, attributes, version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${n.site_id}, ${number}, ${n.title}, ${n.description ?? null},
      ${n.source_type ?? 'other'}, ${n.inspection_id ?? null}, ${n.item_id ?? null}, ${n.lot_id ?? null},
      ${n.production_order_id ?? null}, ${n.operation_code ?? null}, ${n.machine_id ?? null},
      ${n.supplier_code ?? null}, ${n.supplier_name ?? null}, ${n.purchase_order_reference ?? null}, ${n.severity},
      ${n.priority ?? PRIORITY[n.severity]}, ${n.affected_quantity ?? null}, ${n.uom ?? null},
      ${n.department_name ?? null}, ${n.owner_employee_id ?? null}, ${dueOn}, ${status}, 'not_decided',
      ${JSON.stringify(n.attributes ?? {})}::jsonb, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`);
  const lots = [...(n.lots ?? [])];
  if (n.lot_id && !lots.some((l) => l.lot_id === n.lot_id)) {
    lots.unshift({ lot_id: n.lot_id, quantity: n.affected_quantity ?? null });
  }
  await addLots(env, id, n.site_id, lots);
  if (n.defect_ids?.length) await linkDefects(env, id, n.site_id, n.defect_ids);
  const row = (await ncrRow(env.tx, id))!;
  const r = record(row)
    .transition('create', null, status, env.now)
    .event(QUALITY_EVENTS.NCR_CREATED, env.now, ncrData(row), row.site_id);
  if (status === 'reported') {
    r.event(
      QUALITY_EVENTS.NCR_STATUS_CHANGED,
      env.now,
      ncrData(row, { from: 'draft', to: 'reported' }),
      row.site_id,
    );
  }
  env.sink(r);
  return row;
}

async function addLots(
  env: Env,
  ncrId: string,
  siteId: string,
  lots: { lot_id: string; quantity?: string | null }[],
) {
  if (lots.length === 0) return;
  const found = await findLots(
    env.tx,
    lots.map((l) => l.lot_id),
  );
  for (const [k, l] of lots.entries()) {
    const lot = found.get(l.lot_id);
    if (!lot) throw invalid('LOT_NOT_FOUND', 'Lot not found', `lots.${k}.lot_id`);
    const item = (await findItems(env.tx, [lot.item_id])).get(lot.item_id);
    await withConflicts(() =>
      env.tx.execute(sql`
        INSERT INTO quality.ncr_lot (id, tenant_id, site_id, ncr_id, lot_id, item_id, lot_number, quantity, uom,
          created_at, created_by)
        VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${ncrId}, ${lot.id}, ${lot.item_id}, ${lot.lot_number},
          ${l.quantity ?? null}, ${item?.base_uom ?? null}, ${env.now}, ${env.userId})`),
    );
  }
}

async function linkDefects(env: Env, ncrId: string, siteId: string, ids: readonly string[]) {
  const defects = await rows<{
    id: string;
    site_id: string;
    ncr_id: string | null;
    defect_number: string;
  }>(
    env.tx,
    sql`SELECT id, site_id, ncr_id, defect_number FROM quality.defect WHERE id = ANY(${uuidArray([...ids])}) FOR UPDATE`,
  );
  for (const id of ids) {
    const d = defects.find((x) => x.id === id);
    if (!d) throw invalid('DEFECT_NOT_FOUND', 'Defect not found', 'defect_ids');
    if (d.site_id !== siteId)
      throw invalid('WRONG_PLANT', `Defect ${d.defect_number} is of another plant`, 'defect_ids');
    if (d.ncr_id && d.ncr_id !== ncrId) {
      throw conflict('DEFECT_LINKED', `Defect ${d.defect_number} is already linked to another NCR`);
    }
  }
  await env.tx.execute(sql`
    UPDATE quality.defect SET ncr_id = ${ncrId}, version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ANY(${uuidArray([...ids])}) AND ncr_id IS NULL`);
}

export const CreateNcr = defineCommand({
  type: 'quality.CreateNcr.v1',
  permission: P.NCR_CREATE,
  schema: CreateNcrBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.item_id) await requireItem(ctx.tx, b.item_id);
    const lot = b.lot_id ? await requireLot(ctx.tx, b.lot_id, b.item_id ?? null) : null;
    if (b.machine_id) await requireMachine(ctx.tx, b.machine_id, b.site_id);
    const owner = await optionalEmployee(
      ctx.tx,
      b.owner_employee_id,
      b.site_id,
      'owner_employee_id',
    );
    if (b.inspection_id) {
      const i = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM quality.inspection WHERE id = ${b.inspection_id}`,
      );
      if (!i) throw invalid('INSPECTION_NOT_FOUND', 'Inspection not found', 'inspection_id');
      if (i.site_id !== b.site_id)
        throw invalid('WRONG_PLANT', 'The inspection is of another plant', 'inspection_id');
    }
    if (
      b.production_order_id &&
      !(await findOrders(ctx.tx, [b.production_order_id])).has(b.production_order_id)
    ) {
      throw invalid('ORDER_NOT_FOUND', 'Production order not found', 'production_order_id');
    }
    const env = commandEnv(ctx);
    const n = await createNcr(env, {
      ...b,
      item_id: b.item_id ?? lot?.item_id ?? null,
      supplier_code: b.supplier_code ?? lot?.supplier_code ?? null,
      supplier_name: b.supplier_name ?? lot?.supplier_name ?? null,
      owner_employee_id: owner,
    });
    ctx.audit({
      resourceType: 'non_conformance',
      resourceId: n.id,
      changes: changed({ ncr_number: n.ncr_number }),
    });
    return ncrDetail(ctx.tx, n.id, ctx);
  },
});

async function lockNcr(ctx: CommandContext, id: string, permission: string): Promise<NcrRow> {
  const n = await one<NcrRow>(
    ctx.tx,
    sql`SELECT * FROM quality.non_conformance WHERE id = ${id} FOR UPDATE`,
  );
  if (!n) throw notFound('NCR_NOT_FOUND', 'Non-conformance not found');
  authorize(ctx.principal, permission, n.site_id);
  checkVersion(ctx, n.version, `NCR ${n.ncr_number}`);
  return n;
}

export const UpdateNcr = defineCommand({
  type: 'quality.UpdateNcr.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateNcrBody }),
  async handle({ id, changes }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    if (!OPEN_NCR.includes(n.status)) {
      throw conflict('NCR_CLOSED', `NCR ${n.ncr_number} is ${n.status}; reopen it to change it`);
    }
    if (changes.owner_employee_id) {
      await optionalEmployee(ctx.tx, changes.owner_employee_id, n.site_id, 'owner_employee_id');
    }
    if (changes.machine_id) await requireMachine(ctx.tx, changes.machine_id, n.site_id);
    const cols = [
      'title',
      'description',
      'severity',
      'priority',
      'affected_quantity',
      'department_name',
      'owner_employee_id',
      'due_on',
      'containment_summary',
      'requires_capa',
      'cost_amount',
      'machine_id',
    ] as const;
    const set = cols
      .filter((c) => changes[c] !== undefined)
      .map((c) => sql`${sql.raw(c)} = ${(changes[c] as never) ?? null}`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'non_conformance',
        id,
        n.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'non_conformance', resourceId: id, changes: changed(changes) });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

// -- transitions ---------------------------------------------------------------------------------
async function moveNcr(
  env: Env,
  n: NcrRow,
  step: NcrStep | 'disposition_decided',
  to: NcrStatus,
  set: SQL | null,
  reason: string | null,
  sinkRecord?: QualityRecord,
) {
  await guardedUpdate(
    env.tx,
    'non_conformance',
    n.id,
    n.version,
    sql`status = ${to}, ${set ? sql`${set},` : sql``} version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}`,
  );
  const next = (await ncrRow(env.tx, n.id))!;
  const r = (sinkRecord ?? record(n)).transition(step, n.status, to, env.now, reason);
  if (to !== n.status) {
    r.event(
      QUALITY_EVENTS.NCR_STATUS_CHANGED,
      env.now,
      ncrData(next, { from: n.status, to, reason }),
      n.site_id,
    );
  }
  if (to === 'containment_required') {
    r.event(QUALITY_EVENTS.NCR_CONTAINMENT_REQUIRED, env.now, ncrData(next), n.site_id);
  }
  if (to === 'resolved') r.event(QUALITY_EVENTS.NCR_RESOLVED, env.now, ncrData(next), n.site_id);
  if (to === 'closed') {
    r.event(QUALITY_EVENTS.NCR_CLOSED, env.now, ncrData(next), n.site_id);
    // The NCR's dispositioned defects are closed with it.
    await env.tx.execute(sql`
      UPDATE quality.defect SET status = 'closed', version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
      WHERE ncr_id = ${n.id} AND status = 'dispositioned'`);
  }
  if (!sinkRecord) env.sink(r);
  return next;
}

async function openActions(db: Queryable, ncrId: string, type?: 'containment') {
  const r = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM quality.ncr_action WHERE ncr_id = ${ncrId} AND status = 'open'
        ${type ? sql`AND action_type = ${type}` : sql``}`,
  );
  return r?.n ?? 0;
}

/** Simple lifecycle steps (submit, review, reject, require containment, investigate, ready, reopen). */
function step(
  action:
    | 'submit'
    | 'review'
    | 'reject'
    | 'require_containment'
    | 'investigate'
    | 'ready_for_verification'
    | 'reopen',
  permission: string,
) {
  return defineCommand({
    type: `quality.NcrStep.${action}.v1`,
    permission: null,
    schema: z.object({ id: z.uuid(), body: NcrTransitionBody }),
    async handle({ id, body }, ctx) {
      const n = await lockNcr(ctx, id, permission);
      guard('non-conformance', action, n.status, NCR_FROM[action]);
      const env = commandEnv(ctx);
      const reason = body.reason?.trim() || null;
      let to = NCR_TARGET[action];
      let set: SQL | null = null;
      if (action === 'reject' || action === 'reopen') {
        if (!reason) throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
      }
      if (action === 'reject')
        set = sql`rejection_reason = ${reason}, closed_at = ${ctx.now}, closed_by = ${ctx.principal.id}`;
      if (action === 'review') {
        const policy = await loadPolicy(ctx.tx);
        if (policy.containment_required_severities.includes(n.severity))
          to = 'containment_required';
      }
      if (action === 'investigate' && n.status === 'containment_required') {
        const open = await openActions(ctx.tx, id, 'containment');
        const any = await one<{ n: number }>(
          ctx.tx,
          sql`SELECT count(*)::int AS n FROM quality.ncr_action WHERE ncr_id = ${id} AND action_type = 'containment'
              AND status = 'done'`,
        );
        if (open > 0 || (any?.n ?? 0) === 0) {
          throw conflict(
            'CONTAINMENT_INCOMPLETE',
            'Containment needs at least one completed action and none open',
          );
        }
      }
      if (action === 'ready_for_verification') {
        const capas = await one<{ n: number }>(
          ctx.tx,
          sql`SELECT count(*)::int AS n FROM quality.capa_link l JOIN quality.capa c ON c.id = l.capa_id
              WHERE l.ncr_id = ${id} AND c.status NOT IN ('closed', 'cancelled')`,
        );
        if ((capas?.n ?? 0) > 0) throw conflict('ACTIONS_OPEN', 'A linked CAPA is still open');
      }
      if (action === 'reopen')
        set = sql`reopen_count = reopen_count + 1, closed_at = NULL, closed_by = NULL`;
      await moveNcr(env, n, action, to, set, reason);
      ctx.audit({
        resourceType: 'non_conformance',
        resourceId: id,
        changes: changed({ status: to, reason }),
      });
      return ncrDetail(ctx.tx, id, ctx);
    },
  });
}

export const SubmitNcr = step('submit', P.NCR_CREATE);
export const ReviewNcr = step('review', P.NCR_MANAGE);
export const RejectNcr = step('reject', P.NCR_MANAGE);
export const RequireContainment = step('require_containment', P.NCR_MANAGE);
export const InvestigateNcr = step('investigate', P.NCR_MANAGE);
export const NcrReadyForVerification = step('ready_for_verification', P.NCR_MANAGE);
export const ReopenNcr = step('reopen', P.NCR_CLOSE);

export const RecordNcrRootCause = defineCommand({
  type: 'quality.RecordNcrRootCause.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrRootCauseBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    guard('non-conformance', 'root_cause', n.status, NCR_FROM.root_cause);
    const code = await requireCode(
      ctx.tx,
      body.root_cause_code_id,
      'root_cause',
      'root_cause_code_id',
    );
    await moveNcr(
      commandEnv(ctx),
      n,
      'root_cause',
      'awaiting_disposition',
      sql`root_cause = ${body.root_cause}, root_cause_code_id = ${code?.id ?? null}`,
      null,
    );
    ctx.audit({ resourceType: 'non_conformance', resourceId: id, changes: changed(body) });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

export const DecideNcrDisposition = defineCommand({
  type: 'quality.DecideNcrDisposition.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrDispositionBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_DISPOSITION);
    guard('non-conformance', 'disposition', n.status, NCR_FROM.disposition);
    if (n.disposition_status === 'pending_approval') {
      throw conflict('APPROVAL_PENDING', 'The disposition is waiting for approval');
    }
    const policy = await loadPolicy(ctx.tx);
    const deviation = DEVIATION_DISPOSITIONS.includes(body.disposition);
    const subject = deviation ? 'deviation' : 'ncr_disposition';
    const levels = levelsFor(policy, subject, n.severity);
    const env = commandEnv(ctx);
    if (levels > 0) {
      await guardedUpdate(
        ctx.tx,
        'non_conformance',
        id,
        n.version,
        sql`disposition = ${body.disposition}, disposition_quantity = ${body.quantity ?? null},
            disposition_notes = ${body.notes}, requires_capa = ${body.requires_capa},
            disposition_status = 'pending_approval', version = version + 1, updated_at = ${ctx.now},
            updated_by = ${ctx.principal.id}`,
      );
      await requestApproval(env, {
        site_id: n.site_id,
        subject_type: subject,
        subject_id: n.id,
        lot_id: n.lot_id,
        inspection_id: n.inspection_id,
        levels,
        summary: `${body.disposition.replace(/_/g, ' ')} for ${n.ncr_number}: ${body.notes}`.slice(
          0,
          500,
        ),
        payload: {
          target: 'ncr',
          ncr_id: n.id,
          disposition: body.disposition,
          quantity: body.quantity ?? null,
          notes: body.notes,
          requires_capa: body.requires_capa,
        },
      });
    } else {
      await applyDisposition(env, n, {
        disposition: body.disposition,
        quantity: body.quantity ?? null,
        notes: body.notes,
        requires_capa: body.requires_capa,
        approval_request_id: null,
        decided_by: ctx.principal.id,
      });
    }
    ctx.audit({
      resourceType: 'non_conformance',
      resourceId: id,
      changes: changed({ disposition: body.disposition, levels }),
    });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

interface DispositionInput {
  disposition: Disposition;
  quantity: string | null;
  notes: string;
  requires_capa: boolean;
  approval_request_id: string | null;
  decided_by: string;
}

/** Final approval of a pending disposition (called by approvals). */
export async function applyApprovedDisposition(env: Env, ncrId: string, input: DispositionInput) {
  const n = await one<NcrRow>(
    env.tx,
    sql`SELECT * FROM quality.non_conformance WHERE id = ${ncrId} FOR UPDATE`,
  );
  if (!n) throw notFound('NCR_NOT_FOUND', 'Non-conformance not found');
  guard('non-conformance', 'disposition', n.status, NCR_FROM.disposition);
  await applyDisposition(env, n, input);
}

/** A disposition approval was rejected, cancelled or sent back: the NCR waits for a new one. */
export async function dispositionNotApproved(env: Env, ncrId: string, reason: string) {
  await env.tx.execute(sql`
    UPDATE quality.non_conformance SET disposition_status = 'not_decided', disposition = NULL,
      disposition_quantity = NULL, version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${ncrId} AND disposition_status = 'pending_approval'`);
  const n = await ncrRow(env.tx, ncrId);
  if (n)
    env.sink(record(n).transition('disposition_not_approved', n.status, n.status, env.now, reason));
}

async function applyDisposition(env: Env, n: NcrRow, input: DispositionInput) {
  const to = ncrAfterDisposition(input.requires_capa);
  const next = await moveNcr(
    env,
    n,
    'disposition',
    to,
    sql`disposition = ${input.disposition}, disposition_quantity = ${input.quantity},
        disposition_notes = ${input.notes}, requires_capa = ${input.requires_capa}, disposition_status = 'decided',
        disposition_by = ${input.decided_by}, disposition_at = ${env.now}`,
    input.notes,
  );
  // Batch decisions for the affected lots.
  const decision = DISPOSITION_DECISION[input.disposition];
  if (decision) {
    const lots = await rows<{ lot_id: string }>(
      env.tx,
      sql`SELECT lot_id FROM quality.ncr_lot WHERE ncr_id = ${n.id}`,
    );
    const found = await findLots(
      env.tx,
      lots.map((l) => l.lot_id),
    );
    for (const l of lots) {
      const lot = found.get(l.lot_id);
      if (!lot) continue;
      const batch = await ensureBatch(env, n.site_id, lot);
      const rule = BATCH_DECISIONS[decision];
      if (!rule.from.includes(batch.quality_status) || batch.quality_status === rule.to) continue;
      await decide(env, batch.id, decision, {
        reason: `${n.ncr_number}: ${input.disposition.replace(/_/g, ' ')} — ${input.notes}`,
        ncr_id: n.id,
        approval_request_id: input.approval_request_id,
      });
    }
  }
  // Open defects of the NCR take the disposition.
  await env.tx.execute(sql`
    UPDATE quality.defect SET status = 'dispositioned', disposition = ${input.disposition},
      disposition_notes = ${`${n.ncr_number}: ${input.notes}`}, dispositioned_by = ${input.decided_by},
      dispositioned_at = ${env.now}, version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE ncr_id = ${n.id} AND status = 'open'`);
  if (input.requires_capa) {
    const linked = await one(
      env.tx,
      sql`SELECT 1 FROM quality.capa_link WHERE ncr_id = ${n.id} LIMIT 1`,
    );
    if (!linked) {
      await createCapa(env, {
        site_id: n.site_id,
        capa_type: 'corrective',
        source: 'ncr',
        title: `Corrective action for ${n.ncr_number}: ${n.title}`.slice(0, 300),
        problem_statement:
          [n.description, n.root_cause ? `Root cause: ${n.root_cause}` : null]
            .filter(Boolean)
            .join('\n\n') || null,
        priority: Math.min(n.priority, 5),
        owner_employee_id: n.owner_employee_id,
        item_id: n.item_id,
        supplier_code: n.supplier_code,
        machine_id: n.machine_id,
        ncr_ids: [n.id],
        submit: true,
      });
    }
  }
  return next;
}

/** The CAPA of an NCR closed: NCRs waiting for it move to verification. */
export async function capaClosed(env: Env, capaId: string) {
  const list = await rows<NcrRow>(
    env.tx,
    sql`SELECT n.* FROM quality.non_conformance n JOIN quality.capa_link l ON l.ncr_id = n.id
        WHERE l.capa_id = ${capaId} AND n.status = 'corrective_action_required' FOR UPDATE OF n`,
  );
  for (const n of list) {
    const open = await one<{ n: number }>(
      env.tx,
      sql`SELECT count(*)::int AS n FROM quality.capa_link l JOIN quality.capa c ON c.id = l.capa_id
          WHERE l.ncr_id = ${n.id} AND c.status NOT IN ('closed', 'cancelled')`,
    );
    if ((open?.n ?? 0) === 0) {
      await moveNcr(env, n, 'ready_for_verification', 'pending_verification', null, 'CAPA closed');
    }
  }
}

async function isOwner(db: Queryable, n: NcrRow, userId: string) {
  if (!n.owner_employee_id) return false;
  const e = await employeeOfUser(db, userId);
  return e?.id === n.owner_employee_id;
}

export const VerifyNcr = defineCommand({
  type: 'quality.VerifyNcr.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrVerifyBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_CLOSE);
    guard('non-conformance', 'verify', n.status, NCR_FROM.verify);
    if (await isOwner(ctx.tx, n, ctx.principal.id)) {
      throw conflict('VERIFIER_IS_OWNER', 'The NCR owner cannot verify it');
    }
    const env = commandEnv(ctx);
    if (body.effective) {
      await moveNcr(
        env,
        n,
        'verify',
        'resolved',
        sql`verification_notes = ${body.notes}, verified_by = ${ctx.principal.id}, verified_at = ${ctx.now},
            resolved_at = ${ctx.now}`,
        body.notes,
      );
    } else {
      await moveNcr(
        env,
        n,
        'verify_failed',
        'under_investigation',
        sql`verification_notes = ${body.notes}, disposition_status = 'not_decided'`,
        body.notes,
      );
    }
    ctx.audit({ resourceType: 'non_conformance', resourceId: id, changes: changed(body) });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

export const CloseNcr = defineCommand({
  type: 'quality.CloseNcr.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrCloseBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_CLOSE);
    guard('non-conformance', 'close', n.status, NCR_FROM.close);
    const gaps: string[] = [];
    if (n.disposition_status !== 'decided') gaps.push('a decided disposition');
    if (!n.verified_at) gaps.push('verification');
    if ((await openActions(ctx.tx, id)) > 0) gaps.push('completed or cancelled actions');
    if (gaps.length > 0) {
      throw conflict('CLOSURE_INCOMPLETE', `Closing needs ${gaps.join(', ')}`, { missing: gaps });
    }
    await moveNcr(
      commandEnv(ctx),
      n,
      'close',
      'closed',
      sql`resolution = ${body.resolution}, closed_at = ${ctx.now}, closed_by = ${ctx.principal.id}`,
      null,
    );
    ctx.audit({
      resourceType: 'non_conformance',
      resourceId: id,
      changes: changed({ status: 'closed' }),
    });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

// -- actions, lots, defects, maintenance ---------------------------------------------------------
export const AddNcrAction = defineCommand({
  type: 'quality.AddNcrAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrActionBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    if (!OPEN_NCR.includes(n.status))
      throw conflict('NCR_CLOSED', `NCR ${n.ncr_number} is ${n.status}`);
    const owner = await optionalEmployee(
      ctx.tx,
      body.owner_employee_id,
      n.site_id,
      'owner_employee_id',
    );
    const aid = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO quality.ncr_action (id, tenant_id, site_id, ncr_id, action_type, description, owner_employee_id,
        due_on, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${aid}, ${ctx.tenantId}, ${n.site_id}, ${id}, ${body.action_type}, ${body.description}, ${owner},
        ${body.due_on ?? null}, 'open', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({ resourceType: 'ncr_action', resourceId: aid, changes: changed(body) });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

async function lockAction(ctx: CommandContext, id: string) {
  const a = await one<ActionRow>(
    ctx.tx,
    sql`SELECT * FROM quality.ncr_action WHERE id = ${id} FOR UPDATE`,
  );
  if (!a) throw notFound('ACTION_NOT_FOUND', 'Action not found');
  authorize(ctx.principal, P.NCR_MANAGE, a.site_id);
  checkVersion(ctx, a.version, 'The action');
  return a;
}

export const UpdateNcrAction = defineCommand({
  type: 'quality.UpdateNcrAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateNcrActionBody }),
  async handle({ id, changes }, ctx) {
    const a = await lockAction(ctx, id);
    if (a.status !== 'open') throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    if (changes.owner_employee_id)
      await optionalEmployee(ctx.tx, changes.owner_employee_id, a.site_id, 'owner_employee_id');
    const set = (['description', 'owner_employee_id', 'due_on'] as const)
      .filter((c) => changes[c] !== undefined)
      .map((c) => sql`${sql.raw(c)} = ${(changes[c] as never) ?? null}`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'ncr_action',
        id,
        a.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'ncr_action', resourceId: id, changes: changed(changes) });
    return ncrDetail(ctx.tx, a.ncr_id, ctx);
  },
});

function closeAction(to: 'done' | 'cancelled') {
  return defineCommand({
    type: to === 'done' ? 'quality.CompleteNcrAction.v1' : 'quality.CancelNcrAction.v1',
    permission: null,
    schema: z.object({ id: z.uuid(), body: ActionCompleteBody }),
    async handle({ id, body }, ctx) {
      const a = await lockAction(ctx, id);
      if (a.status !== 'open') throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
      if (to === 'cancelled' && !body.notes?.trim())
        throw invalid('REASON_REQUIRED', 'A reason is required', 'notes');
      await guardedUpdate(
        ctx.tx,
        'ncr_action',
        id,
        a.version,
        sql`status = ${to}, result_notes = ${body.notes ?? null}, completed_by = ${ctx.principal.id},
            completed_at = ${ctx.now}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      );
      ctx.audit({ resourceType: 'ncr_action', resourceId: id, changes: changed({ status: to }) });
      return ncrDetail(ctx.tx, a.ncr_id, ctx);
    },
  });
}

export const CompleteNcrAction = closeAction('done');
export const CancelNcrAction = closeAction('cancelled');

export const AddNcrLots = defineCommand({
  type: 'quality.AddNcrLots.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrLotsBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    if (!OPEN_NCR.includes(n.status))
      throw conflict('NCR_CLOSED', `NCR ${n.ncr_number} is ${n.status}`);
    await addLots(commandEnv(ctx), id, n.site_id, body.lots);
    ctx.audit({
      resourceType: 'non_conformance',
      resourceId: id,
      changes: changed({ lots: body.lots }),
    });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

export const LinkNcrDefects = defineCommand({
  type: 'quality.LinkNcrDefects.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: NcrDefectsBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    if (!OPEN_NCR.includes(n.status))
      throw conflict('NCR_CLOSED', `NCR ${n.ncr_number} is ${n.status}`);
    await linkDefects(commandEnv(ctx), id, n.site_id, body.defect_ids);
    ctx.audit({
      resourceType: 'non_conformance',
      resourceId: id,
      changes: changed({ defects: body.defect_ids }),
    });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

export const LinkNcrMaintenance = defineCommand({
  type: 'quality.LinkNcrMaintenance.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: LinkMaintenanceBody }),
  async handle({ id, body }, ctx) {
    const n = await lockNcr(ctx, id, P.NCR_MANAGE);
    await guardedUpdate(
      ctx.tx,
      'non_conformance',
      id,
      n.version,
      sql`maintenance_reference = ${body.maintenance_reference}, version = version + 1, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'non_conformance', resourceId: id, changes: changed(body) });
    return ncrDetail(ctx.tx, id, ctx);
  },
});

// -- views ---------------------------------------------------------------------------------------
export async function ncrViews(
  db: Queryable,
  list: NcrRow[],
  now: Date,
): Promise<NonConformance[]> {
  if (list.length === 0) return [];
  const items = await findItems(
    db,
    list.map((n) => n.item_id),
  );
  const lots = await findLots(
    db,
    list.map((n) => n.lot_id),
  );
  const orders = await findOrders(
    db,
    list.map((n) => n.production_order_id),
  );
  const machines = await findMachines(
    db,
    list.map((n) => n.machine_id),
  );
  const people = await personRefs(
    db,
    list.map((n) => n.owner_employee_id),
  );
  const codes = await codeRefs(
    db,
    list.map((n) => n.root_cause_code_id),
  );
  const inspections = await rows<{ id: string; inspection_number: string }>(
    db,
    sql`SELECT id, inspection_number FROM quality.inspection
        WHERE id = ANY(${uuidArray(list.map((n) => n.inspection_id).filter((x): x is string => Boolean(x)))})`,
  );
  const today = now.toISOString().slice(0, 10);
  return list.map((n) => {
    const due = dayOrNull(n.due_on);
    return {
      id: n.id,
      site_id: n.site_id,
      ncr_number: n.ncr_number,
      title: n.title,
      description: n.description,
      source_type: n.source_type,
      inspection_id: n.inspection_id,
      inspection_number:
        inspections.find((i) => i.id === n.inspection_id)?.inspection_number ?? null,
      item_id: n.item_id,
      item_code: n.item_id ? (items.get(n.item_id)?.code ?? null) : null,
      lot_id: n.lot_id,
      lot_number: n.lot_id ? (lots.get(n.lot_id)?.lot_number ?? null) : null,
      production_order_id: n.production_order_id,
      order_number: n.production_order_id
        ? (orders.get(n.production_order_id)?.order_number ?? null)
        : null,
      operation_code: n.operation_code,
      machine_id: n.machine_id,
      machine_code: n.machine_id ? (machines.get(n.machine_id)?.machine_code ?? null) : null,
      supplier_code: n.supplier_code,
      supplier_name: n.supplier_name,
      purchase_order_reference: n.purchase_order_reference,
      severity: n.severity,
      priority: n.priority,
      affected_quantity: trimDec(n.affected_quantity),
      uom: n.uom,
      department_name: n.department_name,
      owner: people(n.owner_employee_id),
      due_on: due,
      is_overdue: Boolean(due && due < today && OPEN_NCR.includes(n.status)),
      status: n.status,
      containment_summary: n.containment_summary,
      root_cause: n.root_cause,
      root_cause_code: codes(n.root_cause_code_id),
      disposition: n.disposition,
      disposition_quantity: trimDec(n.disposition_quantity),
      disposition_notes: n.disposition_notes,
      disposition_status: n.disposition_status,
      disposition_by: n.disposition_by,
      disposition_at: isoOrNull(n.disposition_at),
      requires_capa: n.requires_capa,
      cost_amount: trimDec(n.cost_amount),
      resolution: n.resolution,
      verification_notes: n.verification_notes,
      verified_by: n.verified_by,
      verified_at: isoOrNull(n.verified_at),
      closed_at: isoOrNull(n.closed_at),
      rejection_reason: n.rejection_reason,
      reopen_count: n.reopen_count,
      maintenance_reference: n.maintenance_reference,
      created_by: n.created_by,
      created_at: iso(n.created_at),
      version: n.version,
    };
  });
}

export async function ncrsById(db: Queryable, ids: readonly string[], now: Date) {
  if (ids.length === 0) return [];
  const list = await rows<NcrRow>(
    db,
    sql`SELECT * FROM quality.non_conformance WHERE id = ANY(${uuidArray([...ids])}) ORDER BY id DESC`,
  );
  return ncrViews(db, list, now);
}

export async function ncrDetail(
  db: Queryable,
  id: string,
  ctx: { now: Date; principal?: CommandContext['principal'] },
): Promise<NcrDetail> {
  const n = await ncrRow(db, id);
  if (!n) throw notFound('NCR_NOT_FOUND', 'Non-conformance not found');
  const [base] = await ncrViews(db, [n], ctx.now);
  const lots = await rows<{
    id: string;
    lot_id: string;
    item_id: string;
    lot_number: string;
    quantity: string | null;
    uom: string | null;
    quality_status: string | null;
  }>(
    db,
    sql`SELECT l.*, b.quality_status FROM quality.ncr_lot l
        LEFT JOIN quality.batch_quality b ON b.lot_id = l.lot_id AND b.site_id = l.site_id
        WHERE l.ncr_id = ${id} ORDER BY l.created_at`,
  );
  const items = await findItems(
    db,
    lots.map((l) => l.item_id),
  );
  const actions = await rows<ActionRow>(
    db,
    sql`SELECT * FROM quality.ncr_action WHERE ncr_id = ${id} ORDER BY created_at`,
  );
  const people = await personRefs(
    db,
    actions.map((a) => a.owner_employee_id),
  );
  const defectIds = (
    await rows<{ id: string }>(
      db,
      sql`SELECT id FROM quality.defect WHERE ncr_id = ${id} ORDER BY id`,
    )
  ).map((d) => d.id);
  const capas = await rows<{
    id: string;
    capa_number: string;
    status: NcrDetail['capas'][number]['status'];
    title: string;
  }>(
    db,
    sql`SELECT c.id, c.capa_number, c.status, c.title FROM quality.capa c JOIN quality.capa_link l ON l.capa_id = c.id
        WHERE l.ncr_id = ${id} ORDER BY c.capa_number`,
  );
  const approvals = await rows<{
    id: string;
    request_number: string;
    status: NcrDetail['approvals'][number]['status'];
  }>(
    db,
    sql`SELECT id, request_number, status FROM quality.approval_request WHERE subject_id = ${id} ORDER BY id DESC`,
  );
  return {
    ...base!,
    lots: lots.map((l) => ({
      id: l.id,
      lot_id: l.lot_id,
      item_id: l.item_id,
      item_code: items.get(l.item_id)?.code ?? '?',
      lot_number: l.lot_number,
      quantity: trimDec(l.quantity),
      uom: l.uom,
      quality_status: (l.quality_status as NcrDetail['lots'][number]['quality_status']) ?? null,
    })),
    actions: actions.map((a) => ({
      id: a.id,
      action_type: a.action_type,
      description: a.description,
      owner: people(a.owner_employee_id),
      due_on: dayOrNull(a.due_on),
      status: a.status,
      result_notes: a.result_notes,
      completed_by: a.completed_by,
      completed_at: isoOrNull(a.completed_at),
      version: a.version,
    })),
    defects: await defectsById(db, defectIds),
    analyses: await rcaViews(db, sql`ncr_id = ${id}`),
    capas,
    approvals,
    allowed_actions: ncrActions(n.status),
  };
}

export async function listNcrs(db: Queryable, q: z.output<typeof NcrListQuery>, now: Date) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const today = now.toISOString().slice(0, 10);
  const list = await rows<NcrRow>(
    db,
    sql`SELECT * FROM quality.non_conformance n WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.open ? inList(sql`status`, OPEN_NCR) : null,
      q.overdue ? sql`due_on < ${today}::date AND ${inList(sql`status`, OPEN_NCR)}` : null,
      q.severity ? sql`severity = ${q.severity}` : null,
      q.lot_id
        ? sql`(lot_id = ${q.lot_id} OR EXISTS (SELECT 1 FROM quality.ncr_lot l WHERE l.ncr_id = n.id AND l.lot_id = ${q.lot_id}))`
        : null,
      q.item_id ? sql`item_id = ${q.item_id}` : null,
      q.inspection_id ? sql`inspection_id = ${q.inspection_id}` : null,
      q.supplier_code ? sql`supplier_code = ${q.supplier_code}` : null,
      term ? sql`(ncr_number ILIKE ${term} OR title ILIKE ${term})` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await ncrViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export const NCR_COMMANDS = [
  CreateNcr,
  UpdateNcr,
  SubmitNcr,
  ReviewNcr,
  RejectNcr,
  RequireContainment,
  InvestigateNcr,
  NcrReadyForVerification,
  ReopenNcr,
  RecordNcrRootCause,
  DecideNcrDisposition,
  VerifyNcr,
  CloseNcr,
  AddNcrAction,
  UpdateNcrAction,
  CompleteNcrAction,
  CancelNcrAction,
  AddNcrLots,
  LinkNcrDefects,
  LinkNcrMaintenance,
];
