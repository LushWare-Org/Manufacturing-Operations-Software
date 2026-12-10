/**
 * Decision authorization (plan §6.4), evaluated on the server for every decision and to explain
 * the actions offered to a viewer:
 *   1. actor kind — AI agents never approve, reject, return, abstain, delegate or reassign;
 *   2. permission — workflow.task.decide in the request's plant (+ the step's required permission);
 *   3. assignment — the assignee, a current holder of the task's role (live, from the directory),
 *      or a delegate acting on behalf of either within an active delegation;
 *   4. separation of duties — the organization's active rules, overridable ones only with
 *      workflow.sod.override and a reason;
 *   5. authority limits — the largest active limit of the (represented) approver's user or roles
 *      for the category and currency must cover the amount; a delegation's cap applies too.
 */
import { sql } from 'drizzle-orm';
import type { WfAuthorizationCheck, WfSodRuleType } from '@mom/contracts';
import type { Principal, Queryable } from '@mom/service-kit';
import { ACTIVE_REQUEST } from '../domain/record';
import { one, rows, textArray, uuidArray } from '../infrastructure/sql';
import { PERMISSIONS as P } from './common';
import { holdsRole, roleMatches, rolesOf } from './directory';
import type { RequestRow, TaskRow } from './types';

export interface DelegationRow {
  id: string;
  delegator_id: string;
  delegate_id: string;
  category: string | null;
  site_id: string | null;
  starts_at: unknown;
  ends_at: unknown;
  max_amount: string | null;
}

/** Active delegations covering a request's category and plant at `at`. */
export async function activeDelegations(
  db: Queryable,
  filter: { delegatorIds?: readonly string[]; delegateId?: string },
  scope: { category: string; siteId: string },
  at: Date,
): Promise<DelegationRow[]> {
  if (filter.delegatorIds && filter.delegatorIds.length === 0) return [];
  return rows<DelegationRow>(
    db,
    sql`SELECT id, delegator_id, delegate_id, category, site_id, starts_at, ends_at, max_amount
        FROM workflow.delegation
        WHERE status = 'active' AND starts_at <= ${at} AND ends_at > ${at}
          AND (category IS NULL OR category = ${scope.category})
          AND (site_id IS NULL OR site_id = ${scope.siteId})
          ${filter.delegatorIds ? sql`AND delegator_id = ANY(${uuidArray(filter.delegatorIds)})` : sql``}
          ${filter.delegateId ? sql`AND delegate_id = ${filter.delegateId}` : sql``}
        ORDER BY starts_at`,
  );
}

/** Delegates (by delegator) of the given users for a request, to put tasks in their inboxes. */
export async function delegatesOf(
  db: Queryable,
  userIds: readonly string[],
  request: Pick<RequestRow, 'category' | 'site_id'>,
  at: Date,
): Promise<Map<string, string[]>> {
  const list = await activeDelegations(
    db,
    { delegatorIds: userIds },
    { category: request.category, siteId: request.site_id },
    at,
  );
  const map = new Map<string, string[]>();
  for (const d of list)
    map.set(d.delegator_id, [...(map.get(d.delegator_id) ?? []), d.delegate_id]);
  return map;
}

export type DecisionKind = 'approve' | 'reject' | 'return' | 'abstain';

export interface Verdict {
  allowed: boolean;
  codes: string[];
  reasons: string[];
  /** The person whose authority is used (the delegator when acting on behalf). */
  actingAs: string;
  onBehalfOf: string | null;
  delegation: DelegationRow | null;
  authority: Record<string, unknown> | null;
  sodOverride: { rules: string[]; reason: string } | null;
}

interface Assignment {
  ok: boolean;
  onBehalfOf: string | null;
  delegation: DelegationRow | null;
}

/** Is the principal the task's approver, directly or as a delegate? */
export async function assignmentOf(
  db: Queryable,
  userId: string,
  task: TaskRow,
  request: RequestRow,
  at: Date,
): Promise<Assignment> {
  if (task.assignee_type === 'user') {
    if (task.assignee_user_id === userId) return { ok: true, onBehalfOf: null, delegation: null };
    const d = await activeDelegations(
      db,
      { delegatorIds: [task.assignee_user_id!], delegateId: userId },
      { category: request.category, siteId: request.site_id },
      at,
    );
    return d[0]
      ? { ok: true, onBehalfOf: task.assignee_user_id, delegation: d[0] }
      : { ok: false, onBehalfOf: null, delegation: null };
  }
  const role = task.assignee_role_code!;
  if (
    (await holdsRole(db, userId, role, task.site_id)) ||
    (task.candidate_user_ids.includes(userId) &&
      (await holdsRole(db, userId, role, null, 'organization')))
  ) {
    return { ok: true, onBehalfOf: null, delegation: null };
  }
  const holders = (
    await rows<{ user_id: string }>(
      db,
      sql`SELECT DISTINCT r.user_id FROM workflow.member_role r
          JOIN workflow.member_directory m ON m.id = r.member_id AND m.status = 'active'
          WHERE ${roleMatches(sql.raw('r.role_code'), role)} AND (r.site_id IS NULL OR r.site_id = ${task.site_id}
                OR r.user_id = ANY(${uuidArray(task.candidate_user_ids)}))`,
    )
  ).map((r) => r.user_id);
  const d = await activeDelegations(
    db,
    { delegatorIds: holders.filter((h) => h !== userId), delegateId: userId },
    { category: request.category, siteId: request.site_id },
    at,
  );
  return d[0]
    ? { ok: true, onBehalfOf: d[0].delegator_id, delegation: d[0] }
    : { ok: false, onBehalfOf: null, delegation: null };
}

const MESSAGES: Record<string, string> = {
  AGENT_CANNOT_DECIDE: 'AI agents cannot record approval decisions',
  MISSING_PERMISSION: 'You do not hold workflow.task.decide in this plant',
  MISSING_REQUIRED_PERMISSION: 'This step requires a permission you do not hold',
  TASK_NOT_PENDING: 'The task is not awaiting a decision',
  REQUEST_NOT_ACTIVE: 'The request is not in approval',
  ABSTAIN_NOT_ALLOWED: 'This step does not allow abstaining',
  NOT_ASSIGNED: 'You are not an approver of this task (nor a delegate of one)',
  SOD_REQUESTER: 'Separation of duties: the requester cannot approve their own request',
  SOD_CREATOR: 'Separation of duties: whoever created the request cannot approve it',
  SOD_APPROVER_ONCE: 'Separation of duties: you already approved another step of this request',
  SOD_DELEGATE_OWN: 'Separation of duties: a delegate cannot approve a request of their own',
  AUTHORITY_EXCEEDED: 'The amount exceeds the approval authority limit',
  NO_AUTHORITY_LIMIT: 'No approval authority limit covers this category for you',
  DELEGATION_LIMIT_EXCEEDED: 'The amount exceeds the delegation limit',
};
export const reasonMessage = (code: string) => MESSAGES[code] ?? code;

const SOD_CODE: Record<WfSodRuleType, string> = {
  requester_cannot_approve: 'SOD_REQUESTER',
  creator_cannot_approve: 'SOD_CREATOR',
  approver_once_per_request: 'SOD_APPROVER_ONCE',
  delegate_cannot_approve_own: 'SOD_DELEGATE_OWN',
};

export async function evaluateDecision(
  db: Queryable,
  principal: Principal,
  task: TaskRow,
  request: RequestRow,
  decision: DecisionKind,
  at: Date,
  options: { sodOverrideReason?: string | null; stageType?: string } = {},
): Promise<Verdict> {
  const codes: string[] = [];
  const v: Verdict = {
    allowed: false,
    codes,
    reasons: [],
    actingAs: principal.id,
    onBehalfOf: null,
    delegation: null,
    authority: null,
    sodOverride: null,
  };
  const done = () => {
    v.allowed = codes.length === 0;
    v.reasons = codes.map(reasonMessage);
    return v;
  };
  if (principal.kind === 'agent') codes.push('AGENT_CANNOT_DECIDE');
  if (!principal.can(P.TASK_DECIDE, task.site_id)) codes.push('MISSING_PERMISSION');
  if (task.status !== 'pending') codes.push('TASK_NOT_PENDING');
  if (!ACTIVE_REQUEST.includes(request.status)) codes.push('REQUEST_NOT_ACTIVE');
  if (decision === 'abstain' && !task.allow_abstain) codes.push('ABSTAIN_NOT_ALLOWED');
  if (task.required_permission && !principal.can(task.required_permission, task.site_id)) {
    codes.push('MISSING_REQUIRED_PERMISSION');
  }
  const a = await assignmentOf(db, principal.id, task, request, at);
  if (!a.ok) {
    codes.push('NOT_ASSIGNED');
    return done();
  }
  v.onBehalfOf = a.onBehalfOf;
  v.delegation = a.delegation;
  v.actingAs = a.onBehalfOf ?? principal.id;

  // -- separation of duties ----------------------------------------------------------------------
  if (decision === 'approve' || decision === 'reject') {
    const rules = await rows<{ rule_type: WfSodRuleType; overridable: boolean }>(
      db,
      sql`SELECT rule_type, overridable FROM workflow.sod_rule
          WHERE active AND (category IS NULL OR category = ${request.category})`,
    );
    const violated: { type: WfSodRuleType; overridable: boolean }[] = [];
    const me = principal.id;
    for (const r of rules) {
      let hit = false;
      switch (r.rule_type) {
        case 'requester_cannot_approve':
          hit =
            options.stageType !== 'review' &&
            (me === request.requester_id || v.onBehalfOf === request.requester_id);
          break;
        case 'creator_cannot_approve':
          hit =
            Boolean(request.created_by) &&
            request.created_by !== request.requester_id &&
            request.created_by === me;
          break;
        case 'approver_once_per_request':
          hit = Boolean(
            await one(
              db,
              sql`SELECT 1 FROM workflow.approval_decision
                  WHERE request_id = ${request.id} AND decision_type = 'approve' AND task_id <> ${task.id}
                    AND (decided_by = ${me} OR on_behalf_of = ${v.actingAs}) LIMIT 1`,
            ),
          );
          break;
        case 'delegate_cannot_approve_own':
          hit = v.onBehalfOf !== null && (me === request.requester_id || request.created_by === me);
          break;
      }
      if (hit) violated.push({ type: r.rule_type, overridable: r.overridable });
    }
    const reason = options.sodOverrideReason?.trim();
    const canOverride = Boolean(reason) && principal.can(P.SOD_OVERRIDE, task.site_id);
    const overridden: string[] = [];
    for (const x of violated) {
      if (x.overridable && canOverride) overridden.push(x.type);
      else codes.push(SOD_CODE[x.type]);
    }
    if (overridden.length > 0) v.sodOverride = { rules: overridden, reason: reason! };
  }

  // -- authority limits ---------------------------------------------------------------------------
  if (decision === 'approve' && request.amount !== null) {
    const amount = Number(request.amount);
    const category = task.authority_category ?? request.category;
    const holder = v.actingAs;
    const roles = await rolesOf(db, holder, task.site_id);
    const limits = await rows<{ max_amount: string; currency: string; id: string }>(
      db,
      sql`SELECT id, max_amount, currency FROM workflow.approval_authority_limit
          WHERE status = 'active' AND category = ${category}
            AND (valid_from IS NULL OR valid_from <= ${at}) AND (valid_to IS NULL OR valid_to > ${at})
            AND (site_id IS NULL OR site_id = ${task.site_id})
            ${request.currency ? sql`AND currency = ${request.currency}` : sql``}
            AND (user_id = ${holder} ${roles.length ? sql`OR role_code = ANY(${textArray(roles)})` : sql``})`,
    );
    if (limits.length > 0) {
      const max = Math.max(...limits.map((l) => Number(l.max_amount)));
      v.authority = {
        category,
        amount: request.amount,
        currency: request.currency,
        limit: String(max),
        limit_ids: limits.map((l) => l.id),
        holder,
      };
      if (amount > max) codes.push('AUTHORITY_EXCEEDED');
    } else if (task.authority_category) {
      codes.push('NO_AUTHORITY_LIMIT');
    }
    if (v.delegation?.max_amount != null && amount > Number(v.delegation.max_amount)) {
      codes.push('DELEGATION_LIMIT_EXCEEDED');
    }
  }
  return done();
}

export const checkView = async (
  db: Queryable,
  v: Verdict,
  name: (id: string) => { id: string; name: string } | null,
): Promise<WfAuthorizationCheck> => ({
  allowed: v.allowed,
  reasons: v.reasons,
  acting_as: v.onBehalfOf ? name(v.onBehalfOf) : null,
  authority: v.authority,
});
