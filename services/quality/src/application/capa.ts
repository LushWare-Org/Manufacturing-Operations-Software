/**
 * CAPA (plan §4.6): corrective and preventive actions with their lifecycle, linked NCRs, action
 * items (containment, correction, corrective, preventive), root cause analyses and effectiveness
 * checks.
 *
 * The CAPA moves to pending verification when every action is done or cancelled (at least one
 * done). An effective verification by someone other than the owner (policy) closes it and moves
 * linked NCRs waiting for it to verification; a not effective one returns it to actions in
 * progress (reopen count + 1).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CapaActionBody,
  CapaActionCompleteBody,
  CapaLinksBody,
  CapaVerifyBody,
  CreateCapaBody,
  NcrTransitionBody,
  QUALITY_EVENTS,
  UpdateCapaActionBody,
  UpdateCapaBody,
  type Capa,
  type CapaActionView,
  type CapaDetail,
  type CapaListQuery,
  type CapaStatus,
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
  CAPA_FROM,
  CAPA_TARGET,
  capaActions,
  guard,
  OPEN_CAPA,
  QualityRecord,
  type CapaStep,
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
import {
  authorize,
  changed,
  checkVersion,
  codeRefs,
  conflict,
  csv,
  employeeOfUser,
  findItems,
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
  requireMachine,
  withConflicts,
} from './common';
import { commandEnv, type Env } from './events';
import { capaClosed } from './ncrs';
import { rcaViews } from './rca';

export interface CapaRow {
  id: string;
  tenant_id: string;
  site_id: string;
  capa_number: string;
  capa_type: Capa['capa_type'];
  source: Capa['source'];
  title: string;
  problem_statement: string | null;
  priority: number;
  owner_employee_id: string | null;
  item_id: string | null;
  supplier_code: string | null;
  machine_id: string | null;
  defect_code_id: string | null;
  trigger_key: string | null;
  status: CapaStatus;
  investigation_due_on: unknown;
  implementation_due_on: unknown;
  verification_due_on: unknown;
  effectiveness_criteria: string | null;
  closed_at: unknown;
  reopen_count: number;
  cancel_reason: string | null;
  created_at: unknown;
  version: number;
}

interface ActionRow {
  id: string;
  capa_id: string;
  site_id: string;
  action_type: CapaActionView['action_type'];
  description: string;
  owner_employee_id: string | null;
  due_on: unknown;
  status: CapaActionView['status'];
  progress_percent: number;
  completion_notes: string | null;
  evidence_document_ids: string[];
  completed_by: string | null;
  completed_at: unknown;
  version: number;
}

export const capaRow = (db: Queryable, id: string) =>
  one<CapaRow>(db, sql`SELECT * FROM quality.capa WHERE id = ${id}`);

const record = (c: Pick<CapaRow, 'id' | 'tenant_id' | 'version'>) =>
  QualityRecord.of('capa', 'capa', c);

const capaData = (c: CapaRow, extra: Record<string, unknown> = {}) => ({
  capa_id: c.id,
  capa_number: c.capa_number,
  site_id: c.site_id,
  capa_type: c.capa_type,
  source: c.source,
  title: c.title,
  status: c.status,
  item_id: c.item_id,
  supplier_code: c.supplier_code,
  machine_id: c.machine_id,
  defect_code_id: c.defect_code_id,
  ...extra,
});

// -- creation ------------------------------------------------------------------------------------
export type NewCapa = Omit<z.input<typeof CreateCapaBody>, 'attributes'> & {
  trigger_key?: string | null;
  attributes?: Record<string, unknown>;
};

export async function createCapa(env: Env, c: NewCapa): Promise<CapaRow> {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'capa', 'CAPA-');
  const status: CapaStatus = c.submit === false ? 'draft' : 'open';
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO quality.capa (id, tenant_id, site_id, capa_number, capa_type, source, title, problem_statement,
        priority, owner_employee_id, item_id, supplier_code, machine_id, defect_code_id, trigger_key, status,
        investigation_due_on, implementation_due_on, verification_due_on, effectiveness_criteria, attributes, version,
        created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${env.tenantId}, ${c.site_id}, ${number}, ${c.capa_type}, ${c.source ?? 'other'}, ${c.title},
        ${c.problem_statement ?? null}, ${c.priority ?? 3}, ${c.owner_employee_id ?? null}, ${c.item_id ?? null},
        ${c.supplier_code ?? null}, ${c.machine_id ?? null}, ${c.defect_code_id ?? null}, ${c.trigger_key ?? null},
        ${status}, ${c.investigation_due_on ?? null}, ${c.implementation_due_on ?? null},
        ${c.verification_due_on ?? null}, ${c.effectiveness_criteria ?? null},
        ${JSON.stringify(c.attributes ?? {})}::jsonb, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`),
  );
  await linkNcrs(env, id, c.site_id, c.ncr_ids ?? []);
  const row = (await capaRow(env.tx, id))!;
  env.sink(
    record(row)
      .transition('create', null, status, env.now)
      .event(
        QUALITY_EVENTS.CAPA_CREATED,
        env.now,
        capaData(row, { ncr_ids: c.ncr_ids ?? [] }),
        row.site_id,
      ),
  );
  return row;
}

async function linkNcrs(env: Env, capaId: string, siteId: string, ncrIds: readonly string[]) {
  if (ncrIds.length === 0) return;
  const found = await rows<{ id: string; site_id: string; ncr_number: string }>(
    env.tx,
    sql`SELECT id, site_id, ncr_number FROM quality.non_conformance WHERE id = ANY(${uuidArray([...ncrIds])})`,
  );
  for (const id of new Set(ncrIds)) {
    const n = found.find((x) => x.id === id);
    if (!n) throw invalid('NCR_NOT_FOUND', 'Non-conformance not found', 'ncr_ids');
    if (n.site_id !== siteId)
      throw invalid('WRONG_PLANT', `NCR ${n.ncr_number} is of another plant`, 'ncr_ids');
    await withConflicts(() =>
      env.tx.execute(sql`
        INSERT INTO quality.capa_link (id, tenant_id, site_id, capa_id, ncr_id, created_at, created_by)
        VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${capaId}, ${id}, ${env.now}, ${env.userId})`),
    );
  }
}

export const CreateCapa = defineCommand({
  type: 'quality.CreateCapa.v1',
  permission: P.CAPA_MANAGE,
  schema: CreateCapaBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.item_id) await requireItem(ctx.tx, b.item_id);
    if (b.machine_id) await requireMachine(ctx.tx, b.machine_id, b.site_id);
    await requireCode(ctx.tx, b.defect_code_id, 'defect', 'defect_code_id');
    const owner = await optionalEmployee(
      ctx.tx,
      b.owner_employee_id,
      b.site_id,
      'owner_employee_id',
    );
    const c = await createCapa(commandEnv(ctx), { ...b, owner_employee_id: owner });
    ctx.audit({
      resourceType: 'capa',
      resourceId: c.id,
      changes: changed({ capa_number: c.capa_number }),
    });
    return capaDetail(ctx.tx, c.id, ctx.now);
  },
});

async function lockCapa(ctx: CommandContext, id: string, permission: string): Promise<CapaRow> {
  const c = await one<CapaRow>(ctx.tx, sql`SELECT * FROM quality.capa WHERE id = ${id} FOR UPDATE`);
  if (!c) throw notFound('CAPA_NOT_FOUND', 'CAPA not found');
  authorize(ctx.principal, permission, c.site_id);
  checkVersion(ctx, c.version, `CAPA ${c.capa_number}`);
  return c;
}

export const UpdateCapa = defineCommand({
  type: 'quality.UpdateCapa.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCapaBody }),
  async handle({ id, changes }, ctx) {
    const c = await lockCapa(ctx, id, P.CAPA_MANAGE);
    if (!OPEN_CAPA.includes(c.status))
      throw conflict('CAPA_CLOSED', `CAPA ${c.capa_number} is ${c.status}`);
    if (changes.owner_employee_id)
      await optionalEmployee(ctx.tx, changes.owner_employee_id, c.site_id, 'owner_employee_id');
    const cols = [
      'title',
      'problem_statement',
      'priority',
      'owner_employee_id',
      'investigation_due_on',
      'implementation_due_on',
      'verification_due_on',
      'effectiveness_criteria',
    ] as const;
    const set = cols
      .filter((k) => changes[k] !== undefined)
      .map((k) => sql`${sql.raw(k)} = ${(changes[k] as never) ?? null}`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'capa',
        id,
        c.version,
        sql.join(
          [
            ...set,
            sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
          ],
          sql`, `,
        ),
      );
    }
    ctx.audit({ resourceType: 'capa', resourceId: id, changes: changed(changes) });
    return capaDetail(ctx.tx, id, ctx.now);
  },
});

async function moveCapa(
  env: Env,
  c: CapaRow,
  step: CapaStep,
  set: ReturnType<typeof sql> | null,
  reason: string | null,
) {
  guard('CAPA', step, c.status, CAPA_FROM[step]);
  const to = CAPA_TARGET[step];
  await env.tx.execute(sql`
    UPDATE quality.capa SET status = ${to}, ${set ? sql`${set},` : sql``} version = version + 1,
      updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${c.id}`);
  const next = (await capaRow(env.tx, c.id))!;
  const r = record(c)
    .transition(step, c.status, to, env.now, reason)
    .event(
      QUALITY_EVENTS.CAPA_STATUS_CHANGED,
      env.now,
      capaData(next, { from: c.status, to, reason }),
      c.site_id,
    );
  env.sink(r);
  if (to === 'closed') await capaClosed(env, c.id);
  return next;
}

function capaStep(step: 'submit' | 'start_investigation' | 'plan_actions' | 'cancel' | 'reopen') {
  return defineCommand({
    type: `quality.CapaStep.${step}.v1`,
    permission: null,
    schema: z.object({ id: z.uuid(), body: NcrTransitionBody }),
    async handle({ id, body }, ctx) {
      const c = await lockCapa(ctx, id, step === 'reopen' ? P.CAPA_VERIFY : P.CAPA_MANAGE);
      const reason = body.reason?.trim() || null;
      let set: ReturnType<typeof sql> | null = null;
      if (step === 'cancel' || step === 'reopen') {
        if (!reason) throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
      }
      if (step === 'cancel') set = sql`cancel_reason = ${reason}`;
      if (step === 'reopen')
        set = sql`reopen_count = reopen_count + 1, closed_at = NULL, closed_by = NULL`;
      if (step === 'plan_actions' && c.capa_type === 'corrective') {
        const rca = await one(
          ctx.tx,
          sql`SELECT 1 FROM quality.root_cause_analysis r
              WHERE r.status = 'completed' AND (r.capa_id = ${id}
                OR r.ncr_id IN (SELECT ncr_id FROM quality.capa_link WHERE capa_id = ${id}))
              LIMIT 1`,
        );
        const ncrCause = await one(
          ctx.tx,
          sql`SELECT 1 FROM quality.non_conformance n JOIN quality.capa_link l ON l.ncr_id = n.id
              WHERE l.capa_id = ${id} AND n.root_cause IS NOT NULL LIMIT 1`,
        );
        if (!rca && !ncrCause) {
          throw conflict(
            'RCA_REQUIRED',
            'A corrective CAPA needs a completed root cause analysis first',
          );
        }
      }
      await moveCapa(commandEnv(ctx), c, step, set, reason);
      ctx.audit({ resourceType: 'capa', resourceId: id, changes: changed({ step, reason }) });
      return capaDetail(ctx.tx, id, ctx.now);
    },
  });
}

export const SubmitCapa = capaStep('submit');
export const StartCapaInvestigation = capaStep('start_investigation');
export const PlanCapaActions = capaStep('plan_actions');
export const CancelCapa = capaStep('cancel');
export const ReopenCapa = capaStep('reopen');

export const LinkCapaNcrs = defineCommand({
  type: 'quality.LinkCapaNcrs.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CapaLinksBody }),
  async handle({ id, body }, ctx) {
    const c = await lockCapa(ctx, id, P.CAPA_MANAGE);
    if (!OPEN_CAPA.includes(c.status))
      throw conflict('CAPA_CLOSED', `CAPA ${c.capa_number} is ${c.status}`);
    await linkNcrs(commandEnv(ctx), id, c.site_id, body.ncr_ids);
    ctx.audit({
      resourceType: 'capa',
      resourceId: id,
      changes: changed({ ncr_ids: body.ncr_ids }),
    });
    return capaDetail(ctx.tx, id, ctx.now);
  },
});

// -- actions -------------------------------------------------------------------------------------
export const AddCapaAction = defineCommand({
  type: 'quality.AddCapaAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CapaActionBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const c = await lockCapa(ctx, id, P.CAPA_MANAGE);
    if (!OPEN_CAPA.includes(c.status) || c.status === 'pending_verification') {
      throw conflict(
        'CAPA_CLOSED',
        `Actions cannot be added to a CAPA that is ${c.status.replace('_', ' ')}`,
      );
    }
    const owner = await optionalEmployee(
      ctx.tx,
      body.owner_employee_id,
      c.site_id,
      'owner_employee_id',
    );
    const aid = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO quality.capa_action (id, tenant_id, site_id, capa_id, action_type, description, owner_employee_id,
        due_on, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${aid}, ${ctx.tenantId}, ${c.site_id}, ${id}, ${body.action_type}, ${body.description}, ${owner},
        ${body.due_on ?? null}, 'open', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({ resourceType: 'capa_action', resourceId: aid, changes: changed(body) });
    return capaDetail(ctx.tx, id, ctx.now);
  },
});

async function lockAction(ctx: CommandContext, id: string) {
  const a = await one<ActionRow>(
    ctx.tx,
    sql`SELECT * FROM quality.capa_action WHERE id = ${id} FOR UPDATE`,
  );
  if (!a) throw notFound('ACTION_NOT_FOUND', 'Action not found');
  checkVersion(ctx, a.version, 'The action');
  return a;
}

/** Managers act on every action; the action owner completes their own (complete_action). */
async function authorizeAction(ctx: CommandContext, a: ActionRow) {
  if (ctx.principal.can(P.CAPA_MANAGE, a.site_id)) return;
  authorize(ctx.principal, P.CAPA_COMPLETE_ACTION, a.site_id);
  const me = await employeeOfUser(ctx.tx, ctx.principal.id);
  if (!me || me.id !== a.owner_employee_id) {
    authorize(ctx.principal, P.CAPA_MANAGE, a.site_id);
  }
}

export const UpdateCapaAction = defineCommand({
  type: 'quality.UpdateCapaAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCapaActionBody }),
  async handle({ id, changes }, ctx) {
    const a = await lockAction(ctx, id);
    await authorizeAction(ctx, a);
    if (a.status === 'done' || a.status === 'cancelled')
      throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    if (changes.owner_employee_id)
      await optionalEmployee(ctx.tx, changes.owner_employee_id, a.site_id, 'owner_employee_id');
    const set = (
      ['description', 'owner_employee_id', 'due_on', 'progress_percent', 'status'] as const
    )
      .filter((k) => changes[k] !== undefined)
      .map((k) => sql`${sql.raw(k)} = ${(changes[k] as never) ?? null}`);
    if (set.length > 0) {
      await guardedUpdate(
        ctx.tx,
        'capa_action',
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
    ctx.audit({ resourceType: 'capa_action', resourceId: id, changes: changed(changes) });
    return capaDetail(ctx.tx, a.capa_id, ctx.now);
  },
});

/** All actions done or cancelled (≥ 1 done) → pending verification. */
async function afterActionChange(env: Env, capaId: string) {
  const c = await one<CapaRow>(
    env.tx,
    sql`SELECT * FROM quality.capa WHERE id = ${capaId} FOR UPDATE`,
  );
  if (!c || c.status !== 'actions_in_progress') return;
  const s = await one<{ open: number; done: number }>(
    env.tx,
    sql`SELECT count(*) FILTER (WHERE status IN ('open', 'in_progress'))::int AS open,
               count(*) FILTER (WHERE status = 'done')::int AS done
        FROM quality.capa_action WHERE capa_id = ${capaId}`,
  );
  if (s && s.open === 0 && s.done > 0)
    await moveCapa(env, c, 'actions_done', null, 'All actions completed');
}

export const CompleteCapaAction = defineCommand({
  type: 'quality.CompleteCapaAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CapaActionCompleteBody }),
  async handle({ id, body }, ctx) {
    const a = await lockAction(ctx, id);
    await authorizeAction(ctx, a);
    if (a.status === 'done' || a.status === 'cancelled')
      throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    const c = (await capaRow(ctx.tx, a.capa_id))!;
    if (c.status !== 'actions_in_progress') {
      throw conflict(
        'INVALID_STATE_TRANSITION',
        `Actions are completed while the CAPA is in progress (now ${c.status})`,
      );
    }
    await guardedUpdate(
      ctx.tx,
      'capa_action',
      id,
      a.version,
      sql`status = 'done', progress_percent = 100, completion_notes = ${body.notes},
          evidence_document_ids = ${`{${body.evidence_document_ids.join(',')}}`}::uuid[],
          completed_by = ${ctx.principal.id}, completed_at = ${ctx.now}, version = version + 1,
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    const env = commandEnv(ctx);
    env.sink(
      record(c).event(
        QUALITY_EVENTS.CAPA_ACTION_COMPLETED,
        ctx.now,
        capaData(c, { action_id: id, action_type: a.action_type, description: a.description }),
        c.site_id,
      ),
    );
    await afterActionChange(env, a.capa_id);
    ctx.audit({
      resourceType: 'capa_action',
      resourceId: id,
      changes: changed({ status: 'done' }),
    });
    return capaDetail(ctx.tx, a.capa_id, ctx.now);
  },
});

export const CancelCapaAction = defineCommand({
  type: 'quality.CancelCapaAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    body: z.object({ reason: z.string().trim().min(1).max(1000) }),
  }),
  async handle({ id, body }, ctx) {
    const a = await lockAction(ctx, id);
    authorize(ctx.principal, P.CAPA_MANAGE, a.site_id);
    if (a.status === 'done' || a.status === 'cancelled')
      throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    await guardedUpdate(
      ctx.tx,
      'capa_action',
      id,
      a.version,
      sql`status = 'cancelled', completion_notes = ${body.reason}, completed_by = ${ctx.principal.id},
          completed_at = ${ctx.now}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    await afterActionChange(commandEnv(ctx), a.capa_id);
    ctx.audit({
      resourceType: 'capa_action',
      resourceId: id,
      changes: changed({ status: 'cancelled', reason: body.reason }),
    });
    return capaDetail(ctx.tx, a.capa_id, ctx.now);
  },
});

// -- effectiveness -------------------------------------------------------------------------------
export const VerifyCapaEffectiveness = defineCommand({
  type: 'quality.VerifyCapaEffectiveness.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CapaVerifyBody }),
  async handle({ id, body }, ctx) {
    const c = await lockCapa(ctx, id, P.CAPA_VERIFY);
    guard('CAPA', 'verify_effective', c.status, CAPA_FROM.verify_effective);
    const policy = await loadPolicy(ctx.tx);
    if (policy.sod_capa_owner_cannot_verify && c.owner_employee_id) {
      const me = await employeeOfUser(ctx.tx, ctx.principal.id);
      if (me?.id === c.owner_employee_id)
        throw conflict('VERIFIER_IS_OWNER', 'The CAPA owner cannot verify its effectiveness');
    }
    const no = await one<{ n: number }>(
      ctx.tx,
      sql`SELECT coalesce(max(check_no), 0)::int + 1 AS n FROM quality.effectiveness_check WHERE capa_id = ${id}`,
    );
    await ctx.tx.execute(sql`
      INSERT INTO quality.effectiveness_check (id, tenant_id, site_id, capa_id, check_no, method, criteria, result,
        evidence, data, verified_by, verified_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${c.site_id}, ${id}, ${no!.n}, ${body.method ?? null},
        ${body.criteria ?? c.effectiveness_criteria ?? null}, ${body.result}, ${body.evidence},
        ${JSON.stringify(body.data)}::jsonb, ${ctx.principal.id}, ${ctx.now})`);
    const env = commandEnv(ctx);
    env.sink(
      record(c).event(
        QUALITY_EVENTS.CAPA_EFFECTIVENESS_VERIFIED,
        ctx.now,
        capaData(c, { check_no: no!.n, result: body.result }),
        c.site_id,
      ),
    );
    if (body.result === 'effective') {
      await moveCapa(
        env,
        c,
        'verify_effective',
        sql`closed_at = ${ctx.now}, closed_by = ${ctx.principal.id}`,
        body.evidence,
      );
    } else {
      await moveCapa(
        env,
        c,
        'verify_not_effective',
        sql`reopen_count = reopen_count + 1`,
        body.evidence,
      );
    }
    ctx.audit({
      resourceType: 'capa',
      resourceId: id,
      changes: changed({ effectiveness: body.result }),
    });
    return capaDetail(ctx.tx, id, ctx.now);
  },
});

// -- views ---------------------------------------------------------------------------------------
export async function capaViews(db: Queryable, list: CapaRow[], now: Date): Promise<Capa[]> {
  if (list.length === 0) return [];
  const items = await findItems(
    db,
    list.map((c) => c.item_id),
  );
  const people = await personRefs(
    db,
    list.map((c) => c.owner_employee_id),
  );
  const codes = await codeRefs(
    db,
    list.map((c) => c.defect_code_id),
  );
  const today = now.toISOString().slice(0, 10);
  const counts = await rows<{ capa_id: string; open: number; overdue: number }>(
    db,
    sql`SELECT capa_id, count(*) FILTER (WHERE status IN ('open', 'in_progress'))::int AS open,
               count(*) FILTER (WHERE status IN ('open', 'in_progress') AND due_on < ${today}::date)::int AS overdue
        FROM quality.capa_action WHERE capa_id = ANY(${uuidArray(list.map((c) => c.id))}) GROUP BY capa_id`,
  );
  return list.map((c) => {
    const n = counts.find((x) => x.capa_id === c.id);
    return {
      id: c.id,
      site_id: c.site_id,
      capa_number: c.capa_number,
      capa_type: c.capa_type,
      source: c.source,
      title: c.title,
      problem_statement: c.problem_statement,
      priority: c.priority,
      owner: people(c.owner_employee_id),
      item_id: c.item_id,
      item_code: c.item_id ? (items.get(c.item_id)?.code ?? null) : null,
      supplier_code: c.supplier_code,
      machine_id: c.machine_id,
      defect_code: codes(c.defect_code_id),
      status: c.status,
      investigation_due_on: dayOrNull(c.investigation_due_on),
      implementation_due_on: dayOrNull(c.implementation_due_on),
      verification_due_on: dayOrNull(c.verification_due_on),
      effectiveness_criteria: c.effectiveness_criteria,
      open_actions: n?.open ?? 0,
      overdue_actions: n?.overdue ?? 0,
      closed_at: isoOrNull(c.closed_at),
      reopen_count: c.reopen_count,
      cancel_reason: c.cancel_reason,
      created_at: iso(c.created_at),
      version: c.version,
    };
  });
}

export async function capaDetail(db: Queryable, id: string, now: Date): Promise<CapaDetail> {
  const c = await capaRow(db, id);
  if (!c) throw notFound('CAPA_NOT_FOUND', 'CAPA not found');
  const [base] = await capaViews(db, [c], now);
  const actions = await rows<ActionRow>(
    db,
    sql`SELECT * FROM quality.capa_action WHERE capa_id = ${id} ORDER BY created_at`,
  );
  const people = await personRefs(
    db,
    actions.map((a) => a.owner_employee_id),
  );
  const today = now.toISOString().slice(0, 10);
  const checks = await rows<{
    id: string;
    check_no: number;
    method: string | null;
    criteria: string | null;
    result: CapaDetail['checks'][number]['result'];
    evidence: string;
    data: Record<string, unknown>;
    verified_by: string;
    verified_at: unknown;
  }>(db, sql`SELECT * FROM quality.effectiveness_check WHERE capa_id = ${id} ORDER BY check_no`);
  const ncrs = await rows<{
    id: string;
    ncr_number: string;
    status: CapaDetail['ncrs'][number]['status'];
    title: string;
  }>(
    db,
    sql`SELECT n.id, n.ncr_number, n.status, n.title FROM quality.non_conformance n
        JOIN quality.capa_link l ON l.ncr_id = n.id WHERE l.capa_id = ${id} ORDER BY n.ncr_number`,
  );
  return {
    ...base!,
    actions: actions.map((a) => {
      const due = dayOrNull(a.due_on);
      return {
        id: a.id,
        action_type: a.action_type,
        description: a.description,
        owner: people(a.owner_employee_id),
        due_on: due,
        is_overdue: Boolean(
          due && due < today && (a.status === 'open' || a.status === 'in_progress'),
        ),
        status: a.status,
        progress_percent: a.progress_percent,
        completion_notes: a.completion_notes,
        evidence_document_ids: a.evidence_document_ids ?? [],
        completed_by: a.completed_by,
        completed_at: isoOrNull(a.completed_at),
        version: a.version,
      };
    }),
    analyses: await rcaViews(db, sql`capa_id = ${id}`),
    checks: checks.map((k) => ({
      id: k.id,
      check_no: k.check_no,
      method: k.method,
      criteria: k.criteria,
      result: k.result,
      evidence: k.evidence,
      data: k.data ?? {},
      verified_by: k.verified_by,
      verified_at: iso(k.verified_at),
    })),
    ncrs,
    allowed_actions: capaActions(c.status),
  };
}

export async function listCapa(db: Queryable, q: z.output<typeof CapaListQuery>, now: Date) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const today = now.toISOString().slice(0, 10);
  const list = await rows<CapaRow>(
    db,
    sql`SELECT * FROM quality.capa c WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.open ? inList(sql`status`, OPEN_CAPA) : null,
      q.capa_type ? sql`capa_type = ${q.capa_type}` : null,
      q.overdue
        ? sql`EXISTS (SELECT 1 FROM quality.capa_action a WHERE a.capa_id = c.id
                AND a.status IN ('open', 'in_progress') AND a.due_on < ${today}::date)`
        : null,
      term ? sql`(capa_number ILIKE ${term} OR title ILIKE ${term})` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await capaViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export const CAPA_COMMANDS = [
  CreateCapa,
  UpdateCapa,
  SubmitCapa,
  StartCapaInvestigation,
  PlanCapaActions,
  CancelCapa,
  ReopenCapa,
  LinkCapaNcrs,
  AddCapaAction,
  UpdateCapaAction,
  CompleteCapaAction,
  CancelCapaAction,
  VerifyCapaEffectiveness,
];
