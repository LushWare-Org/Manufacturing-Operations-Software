/**
 * Approval engine (plan §4.5). One approval request per submitted document (requisition, supplier,
 * sourcing decision, purchase order, PO amendment, PO cancellation). The number of levels comes
 * from the best matching approval rule (or the policy default); 0 levels approves at once. Each
 * level is decided by a different person who
 *
 * - holds the subject's approve permission at the plant, or decides on behalf of a delegator
 *   through an active delegation (and holds procurement.approval.decide);
 * - is not the requester / owner of the document when segregation of duties is on;
 * - has an approval authority covering the amount, when authorities are configured for them.
 *
 * Final approval, rejection and "changes requested" call the subject's effect handler, registered
 * by the owning module, in the same transaction.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  ProcurementApprovalDecisionBody,
  type ProcurementApprovalListQuery,
  ProcurementApprovalRejectBody,
  type ProcurementApproval,
  type ProcurementApprovalDecision,
  type ProcurementApprovalStatus,
  type ProcurementApprovalSubject,
  type PurchaseType,
  type SupplierRisk,
} from '@mom/contracts';
import { PermissionDenied, uuid7, VersionConflict } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { D } from '../domain/money';
import { ProcurementRecord } from '../domain/rules';
import { iso, isoOrNull, one, rows, uuidArray, where } from '../infrastructure/sql';
import { authorityLimit, delegatorsOf, resolveApproval } from './catalog';
import {
  conflict,
  guardedUpdate,
  loadPolicy,
  mapDbError,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
} from './common';
import { commandEnv, type Env } from './events';

export interface ApprovalRow {
  id: string;
  tenant_id: string;
  site_id: string | null;
  request_number: string;
  subject_type: ProcurementApprovalSubject;
  subject_id: string;
  subject_number: string;
  summary: string;
  amount: string;
  currency_code: string;
  amount_base: string;
  rule_id: string | null;
  required_levels: number;
  current_level: number;
  status: ProcurementApprovalStatus;
  requested_by: string;
  owner_user_id: string | null;
  requested_at: unknown;
  due_at: unknown;
  escalated_at: unknown;
  escalation_count: number;
  completed_at: unknown;
  payload: Record<string, unknown>;
  version: number;
}

const COLUMNS =
  sql.raw(`id, tenant_id, site_id, request_number, subject_type, subject_id, subject_number,
  summary, amount::text, currency_code, amount_base::text, rule_id, required_levels, current_level, status,
  requested_by, owner_user_id, requested_at, due_at, escalated_at, escalation_count, completed_at, payload,
  version`);

// -- subject registry ----------------------------------------------------------------------------
export interface ApprovalEffects {
  /** Permission that lets a user decide requests of this subject. */
  permission: string;
  approved(env: Env, request: ApprovalRow): Promise<void>;
  rejected(env: Env, request: ApprovalRow, comments: string): Promise<void>;
  /** Defaults to `rejected`. */
  changesRequested?(env: Env, request: ApprovalRow, comments: string): Promise<void>;
}
const EFFECTS = new Map<ProcurementApprovalSubject, ApprovalEffects>();
export function registerApprovalSubject(
  subject: ProcurementApprovalSubject,
  effects: ApprovalEffects,
) {
  EFFECTS.set(subject, effects);
}
const PERMISSION_OF: Record<ProcurementApprovalSubject, string> = {
  requisition: P.REQUISITION_APPROVE,
  supplier: P.SUPPLIER_APPROVE,
  sourcing_decision: P.RFQ_AWARD,
  purchase_order: P.PO_APPROVE,
  po_amendment: P.PO_APPROVE,
  po_cancellation: P.PO_APPROVE,
};
function effectsOf(subject: ProcurementApprovalSubject): ApprovalEffects {
  const e = EFFECTS.get(subject);
  if (!e) throw new Error(`No approval effects registered for ${subject}`);
  return e;
}

const record = (r: Pick<ApprovalRow, 'id' | 'tenant_id' | 'version'>) =>
  ProcurementRecord.of('procurement_approval', 'approval', r);

const approvalData = (r: ApprovalRow, extra: Record<string, unknown> = {}) => ({
  approval_request_id: r.id,
  request_number: r.request_number,
  site_id: r.site_id,
  subject_type: r.subject_type,
  subject_id: r.subject_id,
  subject_number: r.subject_number,
  summary: r.summary,
  amount: D(r.amount).toFixed(2),
  currency_code: r.currency_code,
  amount_base: D(r.amount_base).toFixed(2),
  required_levels: r.required_levels,
  current_level: r.current_level,
  status: r.status,
  requested_by: r.requested_by,
  ...extra,
});

export const getApprovalRow = (db: Queryable, id: string, forUpdate = false) =>
  one<ApprovalRow>(
    db,
    forUpdate
      ? sql`SELECT ${COLUMNS} FROM procurement.approval_request WHERE id = ${id} FOR UPDATE`
      : sql`SELECT ${COLUMNS} FROM procurement.approval_request WHERE id = ${id}`,
  );

// -- requesting ----------------------------------------------------------------------------------
export interface ApprovalInput {
  subject_type: ProcurementApprovalSubject;
  subject_id: string;
  subject_number: string;
  site_id: string | null;
  summary: string;
  amount: string;
  currency_code: string;
  amount_base: string;
  owner_user_id: string | null;
  department_id?: string | null;
  category_ids?: readonly string[];
  procurement_type?: PurchaseType | null;
  is_emergency?: boolean;
  supplier_risk?: SupplierRisk | null;
  payload?: Record<string, unknown>;
}

/**
 * Opens an approval request. Returns null when no approval is needed (0 levels): the caller
 * applies the approved state itself.
 */
export async function requestApproval(env: Env, input: ApprovalInput): Promise<ApprovalRow | null> {
  const { rule, levels } = await resolveApproval(env.tx, {
    subject_type: input.subject_type,
    amount_base: input.amount_base,
    site_id: input.site_id,
    department_id: input.department_id ?? null,
    category_ids: input.category_ids ?? [],
    procurement_type: input.procurement_type ?? null,
    is_emergency: input.is_emergency ?? false,
    supplier_risk: input.supplier_risk ?? null,
  });
  if (levels <= 0) return null;
  const policy = await loadPolicy(env.tx);
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'approval', 'PA-');
  const due = new Date(env.now.getTime() + policy.approval_due_hours * 3_600_000);
  try {
    await env.tx.execute(sql`
      INSERT INTO procurement.approval_request (id, tenant_id, site_id, request_number, subject_type, subject_id,
        subject_number, summary, amount, currency_code, amount_base, rule_id, required_levels, current_level,
        status, requested_by, owner_user_id, requested_at, due_at, payload, version)
      VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${input.subject_type}, ${input.subject_id},
        ${input.subject_number}, ${input.summary.slice(0, 500)}, ${input.amount}, ${input.currency_code},
        ${input.amount_base}, ${rule?.id ?? null}, ${levels}, 0, 'pending', ${env.userId}, ${input.owner_user_id},
        ${env.now}, ${due}, ${JSON.stringify(input.payload ?? {})}::jsonb, 1)`);
  } catch (error) {
    throw mapDbError(error);
  }
  const row = (await getApprovalRow(env.tx, id))!;
  env.sink(
    ProcurementRecord.of('procurement_approval', 'approval', row, { created: true })
      .event(
        'requested',
        env.now,
        approvalData(row, { rule_id: rule?.id ?? null, due_at: due.toISOString() }),
        row.site_id,
      )
      .transition('request', null, 'pending', env.now),
  );
  return row;
}

/** Cancels the pending request of a subject (withdrawn, cancelled document). */
export async function cancelPendingApproval(env: Env, subjectId: string, reason: string) {
  const r = await one<ApprovalRow>(
    env.tx,
    sql`SELECT ${COLUMNS} FROM procurement.approval_request
        WHERE subject_id = ${subjectId} AND status = 'pending' FOR UPDATE`,
  );
  if (!r) return;
  await env.tx.execute(sql`
    UPDATE procurement.approval_request SET status = 'cancelled', completed_at = ${env.now}, version = version + 1
    WHERE id = ${r.id}`);
  env.sink(
    record(r)
      .event(
        'completed',
        env.now,
        approvalData({ ...r, status: 'cancelled' }, { outcome: 'cancelled', reason }),
        r.site_id,
      )
      .transition('cancel', 'pending', 'cancelled', env.now, reason),
  );
}

// -- deciding ------------------------------------------------------------------------------------
interface DecisionRow {
  id: string;
  level: number;
  decision: 'approved' | 'rejected' | 'changes_requested';
  decided_by: string;
  on_behalf_of: string | null;
  comments: string | null;
  decided_at: unknown;
  request_id: string;
}

async function decisionsOf(db: Queryable, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, DecisionRow[]>();
  const r = await rows<DecisionRow>(
    db,
    sql`SELECT id, request_id, level, decision, decided_by, on_behalf_of, comments, decided_at
        FROM procurement.approval_decision WHERE request_id = ANY(${uuidArray(ids)})
        ORDER BY decided_at, level`,
  );
  const map = new Map<string, DecisionRow[]>();
  for (const d of r) map.set(d.request_id, [...(map.get(d.request_id) ?? []), d]);
  return map;
}

export interface DecideCheck {
  ok: boolean;
  reason: string | null;
  code: string | null;
  onBehalfOf: string | null;
}

/** Whether `principal` may decide the next level of `r` now. */
export async function checkDecider(
  db: Queryable,
  principal: Principal,
  r: ApprovalRow,
  decisions: readonly DecisionRow[],
  now: Date,
): Promise<DecideCheck> {
  const no = (code: string, reason: string): DecideCheck => ({
    ok: false,
    code,
    reason,
    onBehalfOf: null,
  });
  if (r.status !== 'pending')
    return no('APPROVAL_NOT_PENDING', `The request is ${r.status.replace('_', ' ')}`);
  const policy = await loadPolicy(db);
  const poSubject = ['purchase_order', 'po_amendment', 'po_cancellation'].includes(r.subject_type);
  const sod = poSubject ? policy.sod_buyer_cannot_approve : policy.sod_requester_cannot_approve;
  if (sod && (principal.id === r.requested_by || principal.id === r.owner_user_id)) {
    return no(
      'SEGREGATION_OF_DUTIES',
      poSubject
        ? 'The buyer of a purchase order cannot approve it'
        : 'The requester cannot approve their own request',
    );
  }
  if (
    decisions.some(
      (d) =>
        d.decision === 'approved' &&
        (d.decided_by === principal.id || d.on_behalf_of === principal.id),
    )
  ) {
    return no('ALREADY_APPROVED_LEVEL', 'You already approved an earlier level');
  }
  let onBehalfOf: string | null = null;
  if (!principal.can(PERMISSION_OF[r.subject_type], r.site_id)) {
    const delegators = (
      await delegatorsOf(db, principal.id, r.subject_type, r.site_id, now)
    ).filter(
      (d) =>
        d !== r.requested_by &&
        d !== r.owner_user_id &&
        !decisions.some((x) => x.decided_by === d || x.on_behalf_of === d),
    );
    if (delegators.length === 0 || !principal.hasAnyPermission(P.APPROVAL_DECIDE)) {
      return no('PERMISSION_DENIED', `Missing permission ${PERMISSION_OF[r.subject_type]}`);
    }
    onBehalfOf = delegators[0]!;
  }
  const limit = await authorityLimit(db, onBehalfOf ?? principal.id, r.subject_type, r.site_id);
  if (limit.configured && D(r.amount_base).greaterThan(D(limit.max))) {
    return no(
      'AUTHORITY_EXCEEDED',
      `The amount ${D(r.amount_base).toFixed(2)} exceeds the approval authority (${D(limit.max).toFixed(2)})`,
    );
  }
  return { ok: true, code: null, reason: null, onBehalfOf };
}

async function decide(
  ctxEnv: Env,
  principal: Principal,
  id: string,
  decision: 'approved' | 'rejected' | 'changes_requested',
  comments: string | null,
  expectedVersion: number | null,
) {
  const r = await getApprovalRow(ctxEnv.tx, id, true);
  if (!r) throw notFound('APPROVAL_NOT_FOUND', 'Approval request not found');
  if (expectedVersion !== null && expectedVersion !== r.version) {
    throw new VersionConflict(`Approval ${r.request_number} was modified`, {
      details: { expected_version: expectedVersion, current_version: r.version },
    });
  }
  if (r.status !== 'pending') {
    throw conflict('APPROVAL_NOT_PENDING', `Approval ${r.request_number} is ${r.status}`);
  }
  const decisions = (await decisionsOf(ctxEnv.tx, [r.id])).get(r.id) ?? [];
  const check = await checkDecider(ctxEnv.tx, principal, r, decisions, ctxEnv.now);
  if (!check.ok) {
    if (check.code === 'PERMISSION_DENIED') {
      throw new PermissionDenied(check.reason!, {
        details: { permission: PERMISSION_OF[r.subject_type] },
      });
    }
    throw conflict(check.code!, check.reason!);
  }
  const level = r.current_level + 1;
  await ctxEnv.tx.execute(sql`
    INSERT INTO procurement.approval_decision (id, tenant_id, site_id, request_id, level, decision, decided_by,
      on_behalf_of, comments, decided_at)
    VALUES (${uuid7()}, ${ctxEnv.tenantId}, ${r.site_id}, ${r.id}, ${level}, ${decision}, ${principal.id},
      ${check.onBehalfOf}, ${comments}, ${ctxEnv.now})`);

  const final = decision !== 'approved' || level >= r.required_levels;
  const status: ProcurementApprovalStatus =
    decision === 'approved' ? (final ? 'approved' : 'pending') : decision;
  const nextLevel = decision === 'approved' ? level : r.current_level;
  await guardedUpdate(
    ctxEnv.tx,
    'approval_request',
    r.id,
    r.version,
    sql`status = ${status}, current_level = ${nextLevel}, completed_at = ${final ? ctxEnv.now : null},
        version = version + 1`,
  );
  const after: ApprovalRow = { ...r, status, current_level: nextLevel, version: r.version + 1 };
  const rec = record(r).transition(
    decision === 'approved'
      ? final
        ? 'approve'
        : 'approve_level'
      : decision === 'rejected'
        ? 'reject'
        : 'request_changes',
    'pending',
    status,
    ctxEnv.now,
    comments,
  );
  if (final) {
    rec.event(
      'completed',
      ctxEnv.now,
      approvalData(after, { outcome: status, decided_by: principal.id, comments }),
      r.site_id,
    );
  }
  ctxEnv.sink(rec);

  if (final) {
    const effects = effectsOf(r.subject_type);
    if (status === 'approved') await effects.approved(ctxEnv, after);
    else if (status === 'rejected') await effects.rejected(ctxEnv, after, comments ?? '');
    else await (effects.changesRequested ?? effects.rejected)(ctxEnv, after, comments ?? '');
  }
  return after;
}

export const ApproveRequest = defineCommand({
  type: 'procurement.ApproveRequest.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ProcurementApprovalDecisionBody.shape),
  async handle(b, ctx) {
    await decide(
      commandEnv(ctx),
      ctx.principal,
      b.id,
      'approved',
      b.comments?.trim() || null,
      ctx.meta.expectedVersion,
    );
    ctx.audit({
      resourceType: 'approval_request',
      resourceId: b.id,
      changes: { decision: { from: null, to: 'approved' } },
    });
    return approvalDetail(ctx.tx, ctx.principal, b.id, ctx.now);
  },
});

export const RejectRequest = defineCommand({
  type: 'procurement.RejectRequest.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ProcurementApprovalRejectBody.shape),
  async handle(b, ctx) {
    const comments = reasonRequired(b.comments, 'comments');
    await decide(
      commandEnv(ctx),
      ctx.principal,
      b.id,
      'rejected',
      comments,
      ctx.meta.expectedVersion,
    );
    ctx.audit({
      resourceType: 'approval_request',
      resourceId: b.id,
      changes: { decision: { from: null, to: 'rejected' } },
    });
    return approvalDetail(ctx.tx, ctx.principal, b.id, ctx.now);
  },
});

export const RequestChanges = defineCommand({
  type: 'procurement.RequestApprovalChanges.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ProcurementApprovalRejectBody.shape),
  async handle(b, ctx) {
    const comments = reasonRequired(b.comments, 'comments');
    await decide(
      commandEnv(ctx),
      ctx.principal,
      b.id,
      'changes_requested',
      comments,
      ctx.meta.expectedVersion,
    );
    ctx.audit({
      resourceType: 'approval_request',
      resourceId: b.id,
      changes: { decision: { from: null, to: 'changes_requested' } },
    });
    return approvalDetail(ctx.tx, ctx.principal, b.id, ctx.now);
  },
});

// -- reads ---------------------------------------------------------------------------------------
const decisionView = (d: DecisionRow): ProcurementApprovalDecision => ({
  id: d.id,
  level: d.level,
  decision: d.decision,
  decided_by: d.decided_by,
  on_behalf_of: d.on_behalf_of,
  comments: d.comments,
  decided_at: iso(d.decided_at),
});

export async function approvalViews(
  db: Queryable,
  principal: Principal,
  list: readonly ApprovalRow[],
  now: Date,
): Promise<ProcurementApproval[]> {
  const decisions = await decisionsOf(
    db,
    list.map((r) => r.id),
  );
  const ruleIds = [...new Set(list.map((r) => r.rule_id).filter((x): x is string => Boolean(x)))];
  const rules = ruleIds.length
    ? await rows<{ id: string; code: string; name: string }>(
        db,
        sql`SELECT id, code, name FROM procurement.approval_rule WHERE id = ANY(${uuidArray(ruleIds)})`,
      )
    : [];
  const ruleMap = new Map(rules.map((r) => [r.id, r]));
  const out: ProcurementApproval[] = [];
  for (const r of list) {
    const ds = decisions.get(r.id) ?? [];
    const check =
      r.status === 'pending'
        ? await checkDecider(db, principal, r, ds, now)
        : { ok: false, reason: null, code: null, onBehalfOf: null };
    const due = r.due_at ? new Date(iso(r.due_at)) : null;
    out.push({
      id: r.id,
      site_id: r.site_id,
      request_number: r.request_number,
      subject_type: r.subject_type,
      subject_id: r.subject_id,
      subject_number: r.subject_number,
      summary: r.summary,
      amount: D(r.amount).toFixed(2),
      currency_code: r.currency_code,
      amount_base: D(r.amount_base).toFixed(2),
      rule: r.rule_id ? (ruleMap.get(r.rule_id) ?? null) : null,
      required_levels: r.required_levels,
      current_level: r.current_level,
      status: r.status,
      display_status:
        r.status === 'pending' && r.current_level > 0 ? 'partially_approved' : r.status,
      requested_by: r.requested_by,
      requested_at: iso(r.requested_at),
      due_at: isoOrNull(r.due_at),
      is_overdue: r.status === 'pending' && due !== null && due.getTime() < now.getTime(),
      escalation_count: r.escalation_count,
      completed_at: isoOrNull(r.completed_at),
      decisions: ds.map(decisionView),
      can_decide: check.ok,
      blocked_reason: r.status === 'pending' ? check.reason : null,
      version: r.version,
    });
  }
  return out;
}

/** Plant-level approvals are visible with the subject's read or approve permission. */
function visibility(principal: Principal): SQL {
  const parts: SQL[] = [];
  const subjects: [ProcurementApprovalSubject[], string[]][] = [
    [['requisition'], [P.REQUISITION_READ, P.REQUISITION_APPROVE]],
    [['sourcing_decision'], [P.RFQ_READ, P.RFQ_AWARD]],
    [
      ['purchase_order', 'po_amendment', 'po_cancellation'],
      [P.PO_READ, P.PO_APPROVE],
    ],
  ];
  for (const [types, perms] of subjects) {
    let all = false;
    const sites = new Set<string>();
    for (const p of perms) {
      const s = principal.sitesWith(p);
      if (s === null) all = true;
      else s.forEach((x) => sites.add(x));
    }
    const typeList = sql.join(
      types.map((t) => sql`${t}`),
      sql`, `,
    );
    if (all) parts.push(sql`subject_type IN (${typeList})`);
    else if (sites.size > 0) {
      parts.push(sql`(subject_type IN (${typeList}) AND site_id = ANY(${uuidArray([...sites])}))`);
    }
  }
  if (
    principal.hasAnyPermission(P.SUPPLIER_READ) ||
    principal.hasAnyPermission(P.SUPPLIER_APPROVE)
  ) {
    parts.push(sql`subject_type = 'supplier'`);
  }
  parts.push(sql`requested_by = ${principal.id}`);
  return sql`(${sql.join(parts, sql` OR `)})`;
}

export async function listApprovals(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof ProcurementApprovalListQuery>,
  now: Date,
) {
  const list = await rows<ApprovalRow>(
    db,
    sql`SELECT ${COLUMNS} FROM procurement.approval_request
        WHERE ${where([
          visibility(principal),
          q.status ? sql`status = ${q.status}` : null,
          q.subject_type ? sql`subject_type = ${q.subject_type}` : null,
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.cursor ? sql`request_number < ${q.cursor}` : null,
        ])}
        ORDER BY (status = 'pending') DESC, requested_at DESC, request_number DESC
        LIMIT ${q.mine ? 500 : q.limit + 1}`,
  );
  let views = await approvalViews(db, principal, list, now);
  if (q.mine) views = views.filter((v) => v.can_decide).slice(0, q.limit + 1);
  const more = views.length > q.limit;
  const items = views.slice(0, q.limit);
  return { items, next_cursor: more ? (items.at(-1)?.request_number ?? null) : null };
}

export async function approvalDetail(db: Queryable, principal: Principal, id: string, now: Date) {
  const r = await getApprovalRow(db, id);
  if (!r) throw notFound('APPROVAL_NOT_FOUND', 'Approval request not found');
  const [v] = await approvalViews(db, principal, [r], now);
  return v!;
}

/** Approvals of a subject (newest first), and the pending one. */
export async function approvalsOfSubject(
  db: Queryable,
  principal: Principal,
  subjectIds: readonly string[],
  now: Date,
) {
  if (subjectIds.length === 0) return [];
  const list = await rows<ApprovalRow>(
    db,
    sql`SELECT ${COLUMNS} FROM procurement.approval_request
        WHERE subject_id = ANY(${uuidArray(subjectIds)}) ORDER BY requested_at DESC`,
  );
  return approvalViews(db, principal, list, now);
}

export async function latestApproval(
  db: Queryable,
  principal: Principal,
  subjectId: string,
  now: Date,
): Promise<ProcurementApproval | null> {
  return (await approvalsOfSubject(db, principal, [subjectId], now))[0] ?? null;
}

// -- escalation (job) ----------------------------------------------------------------------------
/** Pending requests past their due time: escalate once per due period. */
export async function escalateOverdue(env: Env): Promise<number> {
  const policy = await loadPolicy(env.tx);
  const due = await rows<ApprovalRow>(
    env.tx,
    sql`SELECT ${COLUMNS} FROM procurement.approval_request
        WHERE status = 'pending' AND due_at IS NOT NULL AND due_at < ${env.now}
        ORDER BY due_at LIMIT 200 FOR UPDATE SKIP LOCKED`,
  );
  for (const r of due) {
    const nextDue = new Date(env.now.getTime() + policy.approval_due_hours * 3_600_000);
    await env.tx.execute(sql`
      UPDATE procurement.approval_request SET escalated_at = ${env.now}, escalation_count = escalation_count + 1,
        due_at = ${nextDue}, version = version + 1
      WHERE id = ${r.id}`);
    env.sink(
      record(r).event(
        'escalated',
        env.now,
        approvalData(r, {
          escalation_count: r.escalation_count + 1,
          overdue_since: iso(r.due_at),
          next_due_at: nextDue.toISOString(),
        }),
        r.site_id,
      ),
    );
  }
  return due.length;
}

/** Throws when a pending approval exists (documents locked while approval is pending). */
export async function assertNoPendingApproval(db: Queryable, subjectId: string, label: string) {
  const p = await one(
    db,
    sql`SELECT 1 FROM procurement.approval_request WHERE subject_id = ${subjectId} AND status = 'pending'`,
  );
  if (p) throw conflict('APPROVAL_PENDING', `${label} has a pending approval`);
}
