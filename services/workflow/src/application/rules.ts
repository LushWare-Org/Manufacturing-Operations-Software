/**
 * Approval rules (plan §4.6): authority limits by role or user, separation-of-duties rules and
 * delegations. Rule changes are audited and logged on the timeline; decisions read them live.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WfAuthorityLimitBody,
  WfDelegationBody,
  WfSodRulesBody,
  WfUpdateAuthorityLimitBody,
  type WfAuthorityLimit,
  type WfDelegation,
  type WfSodRule,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { iso, isoOrNull, one, rows, toDate } from '../infrastructure/sql';
import { WorkflowRecord } from '../domain/record';
import {
  authorize,
  checkVersion,
  conflict,
  denied,
  invalid,
  logActivity,
  notFound,
  PERMISSIONS as P,
  userRefs,
  withConflicts,
} from './common';
import { ensureDefaults } from './defaults';
import { isActiveMember } from './directory';
import { commandEnv } from './events';
import { notify } from './notifications';

// -- authority limits ----------------------------------------------------------------------------
interface LimitRow {
  id: string;
  tenant_id: string;
  role_code: string | null;
  user_id: string | null;
  site_id: string | null;
  category: string;
  max_amount: string;
  currency: string;
  valid_from: unknown;
  valid_to: unknown;
  status: 'active' | 'inactive';
  version: number;
}

export async function listAuthorityLimits(db: Queryable): Promise<WfAuthorityLimit[]> {
  const list = await rows<LimitRow>(
    db,
    sql`SELECT * FROM workflow.approval_authority_limit ORDER BY category, currency, max_amount DESC`,
  );
  const refs = await userRefs(
    db,
    list.map((l) => l.user_id),
  );
  return list.map((l) => ({
    id: l.id,
    role_code: l.role_code,
    user: refs(l.user_id),
    site_id: l.site_id,
    category: l.category,
    max_amount: l.max_amount,
    currency: l.currency,
    valid_from: isoOrNull(l.valid_from),
    valid_to: isoOrNull(l.valid_to),
    status: l.status,
    version: l.version,
  }));
}

const ruleLog = (summary: string, id: string) => ({
  site_id: null,
  subject_kind: 'rule' as const,
  subject_id: id,
  activity_type: 'rule.changed',
  summary,
});

export const CreateAuthorityLimit = defineCommand({
  type: 'workflow.CreateAuthorityLimit.v1',
  successStatus: 201,
  permission: null,
  schema: WfAuthorityLimitBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.RULE_MANAGE, null);
    if (b.user_id && !(await isActiveMember(ctx.tx, b.user_id))) {
      throw invalid('USER_NOT_FOUND', 'The user is not an active member', 'user_id');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO workflow.approval_authority_limit (id, tenant_id, site_id, role_code, user_id, category, max_amount,
          currency, valid_from, valid_to, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id ?? null}, ${b.role_code ?? null}, ${b.user_id ?? null}, ${b.category},
          ${b.max_amount}, ${b.currency.toUpperCase()}, ${b.valid_from ? new Date(b.valid_from) : null},
          ${b.valid_to ? new Date(b.valid_to) : null}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await logActivity(
      commandEnv(ctx),
      ruleLog(
        `Authority limit ${b.category} ${b.max_amount} ${b.currency} for ${b.role_code ? `role ${b.role_code}` : 'a user'}`,
        id,
      ),
    );
    ctx.track(
      WorkflowRecord.of(
        'AuthorityLimit',
        'rule',
        { id, tenant_id: ctx.tenantId },
        { created: true },
      ),
    );
    ctx.audit({ resourceType: 'workflow_authority_limit', resourceId: id });
    return (await listAuthorityLimits(ctx.tx)).find((l) => l.id === id)!;
  },
});

export const UpdateAuthorityLimit = defineCommand({
  type: 'workflow.UpdateAuthorityLimit.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfUpdateAuthorityLimitBody.shape),
  async handle({ id, max_amount, valid_to, status }, ctx) {
    authorize(ctx.principal, P.RULE_MANAGE, null);
    const l = await one<LimitRow>(
      ctx.tx,
      sql`SELECT * FROM workflow.approval_authority_limit WHERE id = ${id} FOR UPDATE`,
    );
    if (!l) throw notFound('LIMIT_NOT_FOUND', 'Authority limit not found');
    checkVersion(ctx, l.version, 'The authority limit');
    await withConflicts(() =>
      ctx.tx.execute(sql`
        UPDATE workflow.approval_authority_limit SET max_amount = ${max_amount ?? l.max_amount},
          valid_to = ${valid_to === undefined ? l.valid_to : valid_to ? new Date(valid_to) : null},
          status = ${status ?? l.status}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${id}`),
    );
    await logActivity(commandEnv(ctx), ruleLog(`Authority limit ${l.category} changed`, id));
    ctx.audit({
      resourceType: 'workflow_authority_limit',
      resourceId: id,
      changes: {
        max_amount: { from: l.max_amount, to: max_amount ?? l.max_amount },
        status: { from: l.status, to: status ?? l.status },
      },
    });
    return (await listAuthorityLimits(ctx.tx)).find((x) => x.id === id)!;
  },
});

// -- separation of duties ------------------------------------------------------------------------
export async function listSodRules(db: Queryable): Promise<WfSodRule[]> {
  return rows<WfSodRule>(
    db,
    sql`SELECT id, rule_type, category, active, overridable FROM workflow.sod_rule ORDER BY rule_type, category NULLS FIRST`,
  );
}

export const PutSodRules = defineCommand({
  type: 'workflow.PutSodRules.v1',
  permission: null,
  schema: WfSodRulesBody,
  async handle({ rules }, ctx) {
    authorize(ctx.principal, P.RULE_MANAGE, null);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    const before = await listSodRules(ctx.tx);
    for (const r of rules) {
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO workflow.sod_rule (id, tenant_id, rule_type, category, overridable, active, version, created_at,
            updated_at, created_by, updated_by)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${r.rule_type}, ${r.category ?? null}, ${r.overridable}, ${r.active}, 1,
            ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
          ON CONFLICT (tenant_id, rule_type, category) DO UPDATE SET overridable = excluded.overridable,
            active = excluded.active, version = workflow.sod_rule.version + 1, updated_at = excluded.updated_at,
            updated_by = excluded.updated_by`),
      );
    }
    const after = await listSodRules(ctx.tx);
    await logActivity(
      commandEnv(ctx),
      ruleLog(`Separation-of-duties rules updated (${rules.length})`, uuid7()),
    );
    ctx.audit({
      resourceType: 'workflow_sod_rule',
      resourceId: null,
      changes: { rules: { from: before, to: after } },
    });
    return after;
  },
});

// -- delegations ---------------------------------------------------------------------------------
interface DelegationRow {
  id: string;
  tenant_id: string;
  delegator_id: string;
  delegate_id: string;
  category: string | null;
  site_id: string | null;
  starts_at: unknown;
  ends_at: unknown;
  max_amount: string | null;
  reason: string | null;
  status: 'active' | 'revoked';
  version: number;
  created_at: unknown;
}

async function delegationViews(
  db: Queryable,
  list: DelegationRow[],
  now: Date,
): Promise<WfDelegation[]> {
  const refs = await userRefs(
    db,
    list.flatMap((d) => [d.delegator_id, d.delegate_id]),
  );
  return list.map((d) => ({
    id: d.id,
    delegator: refs(d.delegator_id)!,
    delegate: refs(d.delegate_id)!,
    category: d.category,
    site_id: d.site_id,
    starts_at: iso(d.starts_at),
    ends_at: iso(d.ends_at),
    max_amount: d.max_amount,
    reason: d.reason,
    status: d.status,
    effective:
      d.status === 'revoked'
        ? 'revoked'
        : toDate(d.ends_at) <= now
          ? 'expired'
          : toDate(d.starts_at) > now
            ? 'scheduled'
            : 'active',
    version: d.version,
    created_at: iso(d.created_at),
  }));
}

export async function listDelegations(
  db: Queryable,
  principal: Principal,
  scope: 'mine' | 'all',
  now: Date,
) {
  const list = await rows<DelegationRow>(
    db,
    sql`SELECT * FROM workflow.delegation
        ${scope === 'mine' ? sql`WHERE delegator_id = ${principal.id} OR delegate_id = ${principal.id}` : sql``}
        ORDER BY starts_at DESC LIMIT 500`,
  );
  return delegationViews(db, list, now);
}

export const CreateDelegation = defineCommand({
  type: 'workflow.CreateDelegation.v1',
  successStatus: 201,
  permission: null,
  schema: WfDelegationBody,
  async handle(b, ctx) {
    const delegator = b.delegator_id ?? ctx.principal.id;
    if (ctx.principal.kind === 'agent')
      throw denied('AGENT_CANNOT_DELEGATE', 'AI agents cannot hold or grant approval delegations');
    if (delegator === ctx.principal.id)
      authorize(ctx.principal, P.DELEGATION_MANAGE, b.site_id ?? null);
    else authorize(ctx.principal, P.DELEGATION_ADMIN, null);
    if (delegator === b.delegate_id)
      throw invalid('SELF_DELEGATION', 'You cannot delegate to yourself', 'delegate_id');
    if (!(await isActiveMember(ctx.tx, b.delegate_id))) {
      throw invalid('USER_NOT_FOUND', 'The delegate is not an active member', 'delegate_id');
    }
    const ends = new Date(b.ends_at);
    if (ends <= ctx.now)
      throw invalid('PERIOD_PAST', 'The delegation must end in the future', 'ends_at');
    // no chains: a delegate who has delegated their own authority away for the period cannot receive more
    const chain = await one(
      ctx.tx,
      sql`SELECT 1 FROM workflow.delegation WHERE status = 'active' AND delegator_id = ${b.delegate_id}
          AND delegate_id = ${delegator} AND starts_at < ${ends} AND ends_at > ${new Date(b.starts_at)} LIMIT 1`,
    );
    if (chain)
      throw conflict(
        'CIRCULAR_DELEGATION',
        'The delegate already delegates to you for an overlapping period',
      );
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO workflow.delegation (id, tenant_id, delegator_id, delegate_id, category, site_id, starts_at, ends_at,
          max_amount, reason, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${delegator}, ${b.delegate_id}, ${b.category ?? null}, ${b.site_id ?? null},
          ${new Date(b.starts_at)}, ${ends}, ${b.max_amount ?? null}, ${b.reason ?? null}, 'active', 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    // open tasks of the delegator show up in the delegate's inbox during the period
    await ctx.tx.execute(sql`
      UPDATE workflow.approval_task SET candidate_user_ids = array_append(candidate_user_ids, ${b.delegate_id}::uuid)
      WHERE status IN ('pending', 'waiting') AND (assignee_user_id = ${delegator} OR ${delegator} = ANY(candidate_user_ids))
        AND NOT (${b.delegate_id}::uuid = ANY(candidate_user_ids))
        ${b.site_id ? sql`AND site_id = ${b.site_id}` : sql``}`);
    const env = commandEnv(ctx);
    const refs = await userRefs(ctx.tx, [delegator, b.delegate_id]);
    await logActivity(env, {
      site_id: b.site_id ?? null,
      subject_kind: 'delegation',
      subject_id: id,
      activity_type: 'delegation.created',
      summary: `${refs(delegator)?.name} delegated approvals to ${refs(b.delegate_id)?.name} until ${ends.toISOString().slice(0, 10)}`,
      details: { category: b.category ?? null, max_amount: b.max_amount ?? null },
    });
    await notify(env, {
      recipients: [b.delegate_id, delegator],
      type: 'workflow.delegation.created',
      title: `${refs(delegator)?.name} delegated approval authority to ${refs(b.delegate_id)?.name}`,
      body: b.reason ?? null,
      subject_kind: 'delegation',
      subject_id: id,
    });
    ctx.track(
      WorkflowRecord.of('Delegation', 'rule', { id, tenant_id: ctx.tenantId }, { created: true }),
    );
    ctx.audit({ resourceType: 'workflow_delegation', resourceId: id });
    const [view] = await delegationViews(
      ctx.tx,
      await rows<DelegationRow>(ctx.tx, sql`SELECT * FROM workflow.delegation WHERE id = ${id}`),
      ctx.now,
    );
    return view!;
  },
});

export const RevokeDelegation = defineCommand({
  type: 'workflow.RevokeDelegation.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().trim().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const d = await one<DelegationRow>(
      ctx.tx,
      sql`SELECT * FROM workflow.delegation WHERE id = ${id} FOR UPDATE`,
    );
    if (!d) throw notFound('DELEGATION_NOT_FOUND', 'Delegation not found');
    if (d.delegator_id === ctx.principal.id)
      authorize(ctx.principal, P.DELEGATION_MANAGE, d.site_id);
    else authorize(ctx.principal, P.DELEGATION_ADMIN, null);
    checkVersion(ctx, d.version, 'The delegation');
    if (d.status === 'revoked')
      throw conflict('DELEGATION_REVOKED', 'The delegation is already revoked');
    await ctx.tx.execute(sql`
      UPDATE workflow.delegation SET status = 'revoked', revoked_at = ${ctx.now}, revoked_by = ${ctx.principal.id},
        version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    // the delegate loses the delegator's open tasks (unless they are approvers in their own right)
    await ctx.tx.execute(sql`
      UPDATE workflow.approval_task SET candidate_user_ids = array_remove(candidate_user_ids, ${d.delegate_id}::uuid)
      WHERE status IN ('pending', 'waiting') AND (assignee_user_id = ${d.delegator_id} OR ${d.delegator_id} = ANY(candidate_user_ids))
        AND assignee_user_id IS DISTINCT FROM ${d.delegate_id}::uuid`);
    await logActivity(commandEnv(ctx), {
      site_id: d.site_id,
      subject_kind: 'delegation',
      subject_id: id,
      activity_type: 'delegation.revoked',
      summary: `Delegation revoked${reason ? `: ${reason}` : ''}`,
    });
    ctx.track(WorkflowRecord.of('Delegation', 'rule', d));
    ctx.audit({
      resourceType: 'workflow_delegation',
      resourceId: id,
      changes: { status: { from: 'active', to: 'revoked' } },
    });
    const [view] = await delegationViews(
      ctx.tx,
      await rows<DelegationRow>(ctx.tx, sql`SELECT * FROM workflow.delegation WHERE id = ${id}`),
      ctx.now,
    );
    return view!;
  },
});
