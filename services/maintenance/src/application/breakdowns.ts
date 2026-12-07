/**
 * Breakdowns, defects and root cause analysis (plan §4.3).
 *
 * A breakdown report records the failure with its own timestamps (occurred, detected, reported —
 * the report time is the server's and immutable), detects repeat failures, opens unplanned
 * downtime and a breakdown work order (policy, overridable per report). Milestones move it
 * forward; verification by someone other than the repairer ends the downtime; resolution closes
 * the analysis. Defects are observed problems that become corrective work orders or are deferred.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddCorrectiveActionBody,
  type BreakdownListQuery,
  BreakdownMilestoneBody,
  BreakdownNoteBody,
  CorrectiveActionDecisionBody,
  CreateCorrectiveWorkOrderBody,
  CreateRcaBody,
  DefectDecisionBody,
  type DefectListQuery,
  ReportBreakdownBody,
  ReportDefectBody,
  ResolveBreakdownBody,
  UpdateCorrectiveActionBody,
  UpdateRcaBody,
  VerifyBreakdownBody,
  type Breakdown,
  type BreakdownDetail,
  type CorrectiveAction,
  type Defect,
  type RootCauseAnalysis,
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
  breakdownActions,
  minutesBetween,
  MaintenanceRecord,
  OPEN_BREAKDOWN,
  OPEN_STATUSES,
} from '../domain/rules';
import {
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  codeRefs,
  conflict,
  csv,
  employeeRefs,
  guardedUpdate,
  inList,
  invalid,
  loadPolicy,
  machineRefs,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireCode,
  requireEmployee,
  requireMachine,
} from './common';
import { requireType, typeForCategory } from './catalog';
import {
  downtimeViews,
  endDowntime,
  openDowntime,
  startDowntime,
  type DowntimeRow,
} from './downtime';
import {
  addBreakdownEvent,
  applyMilestone,
  breakdownData,
  breakdownRecord,
  getBreakdownRow,
  type BreakdownRow,
} from './effects';
import { commandEnv, type Env } from './events';
import {
  createWorkOrder,
  getWorkOrderRow,
  transitionWorkOrder,
  type WorkOrderRow,
} from './work-order-core';

const SEVERITY_PRIORITY = { critical: 1, major: 2, minor: 3 } as const;
const STOPPED = new Set(['machine_stopped', 'line_stopped', 'safety_risk']);

// -- breakdown work orders -----------------------------------------------------------------------
async function breakdownWorkOrder(
  env: Env,
  b: BreakdownRow,
  input: z.output<typeof CreateCorrectiveWorkOrderBody>,
  requestedBy: string | null,
  required: boolean,
): Promise<WorkOrderRow | null> {
  const policy = await loadPolicy(env.tx);
  const type = input.work_order_type_id
    ? await requireType(env.tx, input.work_order_type_id)
    : await typeForCategory(env.tx, 'breakdown', policy.default_breakdown_type_id);
  if (!type) {
    if (!required) return null;
    throw invalid(
      'TYPE_NOT_FOUND',
      'No active breakdown work order type; create one or seed the defaults',
      'work_order_type_id',
    );
  }
  const wo = await createWorkOrder(env, {
    site_id: b.site_id,
    machine_id: b.machine_id,
    type,
    title: input.title ?? `Repair: ${b.title}`,
    description:
      input.description ?? ([b.symptoms, b.description].filter(Boolean).join('\n\n') || null),
    priority: input.priority ?? SEVERITY_PRIORITY[b.severity],
    planned_start_at: input.planned_start_at ? new Date(input.planned_start_at) : null,
    planned_end_at: input.planned_end_at ? new Date(input.planned_end_at) : null,
    requires_shutdown: STOPPED.has(b.operational_impact),
    source_type: 'breakdown',
    breakdown_id: b.id,
    status: 'approved',
    requested_by: requestedBy,
  });
  await addBreakdownEvent(env, b, {
    event_type: 'work_order_linked',
    occurred_at: env.now,
    notes: `${wo.wo_number} created`,
    details: { work_order_id: wo.id, wo_number: wo.wo_number },
  });
  return wo;
}

// -- report --------------------------------------------------------------------------------------
export const ReportBreakdown = defineCommand({
  type: 'maintenance.ReportBreakdown.v1',
  permission: P.BREAKDOWN_REPORT,
  schema: ReportBreakdownBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireMachine(ctx.tx, b.machine_id, b.site_id);
    const category = await requireCode(ctx.tx, b.category_code_id, 'category', 'category_code_id');
    const problem = await requireCode(ctx.tx, b.problem_code_id, 'problem', 'problem_code_id');
    const occurred = new Date(b.occurred_at);
    const detected = b.detected_at ? new Date(b.detected_at) : occurred;
    const interrupted = b.production_interrupted_at ? new Date(b.production_interrupted_at) : null;
    if (occurred > ctx.now)
      throw invalid('FUTURE_TIME', 'The failure cannot be in the future', 'occurred_at');
    if (detected < occurred)
      throw invalid('MILESTONE_ORDER', 'Detection cannot be before the failure', 'detected_at');
    if (detected > ctx.now)
      throw invalid('MILESTONE_ORDER', 'Detection cannot be after the report', 'detected_at');
    if (interrupted && (interrupted < occurred || interrupted > ctx.now)) {
      throw invalid(
        'MILESTONE_ORDER',
        'Production interruption must be between the failure and now',
        'production_interrupted_at',
      );
    }
    const policy = await loadPolicy(ctx.tx);
    // Repeat failure: same machine and failure category within the policy window.
    const previous = category
      ? await one<{ id: string }>(
          ctx.tx,
          sql`SELECT id FROM maintenance.breakdown
              WHERE machine_id = ${b.machine_id} AND category_code_id = ${category} AND status <> 'cancelled'
                AND occurred_at <= ${occurred}
                AND occurred_at >= ${new Date(occurred.getTime() - policy.repeat_failure_window_days * 86_400_000)}
              ORDER BY occurred_at DESC LIMIT 1`,
        )
      : null;
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'breakdown', 'BD-');
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.breakdown (id, tenant_id, site_id, breakdown_number, machine_id, title, symptoms,
        description, severity, operational_impact, category_code_id, problem_code_id, occurred_at, detected_at,
        reported_at, production_interrupted_at, immediate_actions, affected_orders, source, reported_by, is_repeat,
        previous_breakdown_id, status, attributes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.machine_id}, ${b.title}, ${b.symptoms ?? null},
        ${b.description ?? null}, ${b.severity}, ${b.operational_impact}, ${category}, ${problem}, ${occurred},
        ${detected}, ${ctx.now}, ${interrupted}, ${b.immediate_actions ?? null},
        ${JSON.stringify(b.affected_orders)}::jsonb, ${b.source}, ${ctx.principal.id}, ${previous !== null},
        ${previous?.id ?? null}, 'reported', ${JSON.stringify(b.attributes)}::jsonb, 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    let row = await getBreakdownRow(ctx.tx, id);
    const env = commandEnv(ctx);
    await addBreakdownEvent(env, row, {
      event_type: 'reported',
      occurred_at: ctx.now,
      notes: b.symptoms ?? null,
    });
    ctx.track(
      breakdownRecord(row, true)
        .event(
          'reported',
          ctx.now,
          breakdownData(row, `Breakdown ${number}: ${row.title}`),
          row.site_id,
        )
        .transition('report', null, 'reported', ctx.now),
    );
    const startDown =
      b.start_downtime ?? (policy.auto_downtime_on_breakdown && STOPPED.has(b.operational_impact));
    if (startDown) {
      await startDowntime(env, {
        site_id: row.site_id,
        machine_id: row.machine_id,
        is_planned: false,
        event_category: 'breakdown',
        phase: 'waiting_technician',
        started_at: interrupted ?? occurred,
        breakdown_id: id,
        reason: row.title,
        source: 'breakdown',
      });
    }
    const createWo = b.create_work_order ?? policy.auto_work_order_on_breakdown;
    if (createWo) {
      row = await getBreakdownRow(ctx.tx, id, true);
      await breakdownWorkOrder(env, row, {}, ctx.principal.id, b.create_work_order === true);
    }
    ctx.audit({ resourceType: 'breakdown', resourceId: id });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

async function lockOpen(ctx: CommandContext, id: string, permission: string) {
  const b = await getBreakdownRow(ctx.tx, id, true);
  authorize(ctx.principal, permission, b.site_id);
  checkVersion(ctx, b.version, `Breakdown ${b.breakdown_number}`);
  return b;
}

export const RecordBreakdownMilestone = defineCommand({
  type: 'maintenance.RecordBreakdownMilestone.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: BreakdownMilestoneBody }),
  async handle({ id, body }, ctx) {
    const b = await lockOpen(ctx, id, P.BREAKDOWN_MANAGE);
    const at = new Date(body.at);
    const env = commandEnv(ctx);
    await applyMilestone(env, b, body.milestone, at, { notes: body.notes });
    if (body.milestone === 'returned_to_operation') {
      for (const d of await openDowntime(ctx.tx, { breakdown_id: id }))
        await endDowntime(env, d, at, body.notes);
    }
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ [body.milestone]: body.at }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

export const AddBreakdownNote = defineCommand({
  type: 'maintenance.AddBreakdownNote.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: BreakdownNoteBody }),
  async handle({ id, body }, ctx) {
    const b = await getBreakdownRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_REPORT, b.site_id);
    await addBreakdownEvent(commandEnv(ctx), b, {
      event_type: 'note',
      occurred_at: ctx.now,
      notes: body.notes,
    });
    ctx.audit({ resourceType: 'breakdown', resourceId: id, changes: changed({ note: true }) });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

/** People who repaired: completers of linked work orders and whoever recorded the restoration. */
async function repairers(db: Queryable, breakdownId: string): Promise<Set<string>> {
  const r = await rows<{ who: string | null }>(
    db,
    sql`SELECT completed_by AS who FROM maintenance.work_order WHERE breakdown_id = ${breakdownId}
        UNION SELECT recorded_by FROM maintenance.breakdown_event WHERE breakdown_id = ${breakdownId} AND milestone = 'restored'`,
  );
  return new Set(r.map((x) => x.who).filter((x): x is string => Boolean(x)));
}

export const VerifyBreakdown = defineCommand({
  type: 'maintenance.VerifyBreakdown.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: VerifyBreakdownBody }),
  async handle({ id, body }, ctx) {
    const b = await lockOpen(ctx, id, P.BREAKDOWN_MANAGE);
    if (b.status !== 'restored') {
      throw conflict(
        'BREAKDOWN_NOT_RESTORED',
        `Breakdown ${b.breakdown_number} is ${b.status}; it must be restored first`,
      );
    }
    if (b.verified_at) throw conflict('ALREADY_VERIFIED', 'The restoration was already verified');
    if ((await repairers(ctx.tx, id)).has(ctx.principal.id)) {
      throw conflict(
        'VERIFIER_SAME_AS_REPAIRER',
        'The restoration must be verified by someone who did not repair it',
      );
    }
    const verified = body.verified_at ? new Date(body.verified_at) : ctx.now;
    const restored = toDate(b.restored_at);
    if (verified < restored || verified > ctx.now) {
      throw invalid(
        'MILESTONE_ORDER',
        'Verification must be between the restoration and now',
        'verified_at',
      );
    }
    const returned = body.returned_to_operation_at
      ? new Date(body.returned_to_operation_at)
      : verified;
    const env = commandEnv(ctx);
    if (!b.returned_to_operation_at) {
      await applyMilestone(env, b, 'returned_to_operation', returned, {
        notes: body.verification_notes,
      });
    }
    const fresh = await getBreakdownRow(ctx.tx, id, true);
    const r = breakdownRecord(fresh).event(
      'verified',
      verified,
      breakdownData(fresh, `Restoration verified: ${body.verification_notes}`),
      b.site_id,
    );
    await guardedUpdate(
      ctx.tx,
      'breakdown',
      id,
      fresh.version,
      sql`verified_at = ${verified}, verified_by = ${ctx.principal.id}, verification_notes = ${body.verification_notes},
          version = ${r.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(r);
    await addBreakdownEvent(env, b, {
      event_type: 'milestone',
      milestone: 'verified',
      occurred_at: verified,
      notes: body.verification_notes,
    });
    for (const d of await openDowntime(ctx.tx, { breakdown_id: id })) {
      await endDowntime(
        env,
        d,
        returned > toDate(d.started_at) ? returned : ctx.now,
        'Restoration verified',
      );
    }
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ verified_at: verified.toISOString() }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

async function setBreakdownStatus(
  ctx: CommandContext,
  b: BreakdownRow,
  action: string,
  to: Breakdown['status'],
  reason: string | null,
  extra: ReturnType<typeof sql>[] = [],
) {
  const r = breakdownRecord(b);
  const after = { ...b, status: to };
  r.event(
    action === 'resolve' ? 'resolved' : action === 'close' ? 'closed' : 'cancelled',
    ctx.now,
    breakdownData(after, `Breakdown ${to}`, { reason }),
    b.site_id,
  );
  r.transition(action, b.status, to, ctx.now, reason);
  await guardedUpdate(
    ctx.tx,
    'breakdown',
    b.id,
    b.version,
    sql.join(
      [
        sql`status = ${to}`,
        ...extra,
        sql`version = ${r.version}`,
        sql`updated_at = ${ctx.now}`,
        sql`updated_by = ${ctx.principal.id}`,
      ],
      sql`, `,
    ),
  );
  ctx.track(r);
  await addBreakdownEvent(commandEnv(ctx), b, {
    event_type: 'status',
    occurred_at: ctx.now,
    notes: reason,
    details: { from: b.status, to },
  });
}

export const ResolveBreakdown = defineCommand({
  type: 'maintenance.ResolveBreakdown.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: ResolveBreakdownBody }),
  async handle({ id, body }, ctx) {
    const b = await lockOpen(ctx, id, P.BREAKDOWN_MANAGE);
    if (b.status !== 'restored' || !b.verified_at) {
      throw conflict(
        'BREAKDOWN_NOT_VERIFIED',
        'Resolve a breakdown after its restoration was verified',
      );
    }
    const cause = await requireCode(
      ctx.tx,
      body.cause_code_id ?? b.cause_code_id,
      'cause',
      'cause_code_id',
    );
    const problem = await requireCode(
      ctx.tx,
      body.problem_code_id ?? b.problem_code_id,
      'problem',
      'problem_code_id',
    );
    await setBreakdownStatus(ctx, b, 'resolve', 'resolved', null, [
      sql`resolution = ${body.resolution}`,
      sql`cause_code_id = ${cause}`,
      sql`problem_code_id = ${problem}`,
    ]);
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ status: 'resolved' }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

export const CloseBreakdown = defineCommand({
  type: 'maintenance.CloseBreakdown.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const b = await lockOpen(ctx, id, P.BREAKDOWN_MANAGE);
    if (b.status !== 'resolved')
      throw conflict('BREAKDOWN_NOT_RESOLVED', `Breakdown ${b.breakdown_number} is ${b.status}`);
    const open = await one<{ wo_number: string }>(
      ctx.tx,
      sql`SELECT wo_number FROM maintenance.work_order WHERE breakdown_id = ${id} AND status NOT IN ('closed', 'cancelled') LIMIT 1`,
    );
    if (open) throw conflict('WORK_ORDERS_OPEN', `Work order ${open.wo_number} is not closed yet`);
    await setBreakdownStatus(ctx, b, 'close', 'closed', null);
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ status: 'closed' }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

/** Reported in error: linked work not yet started is cancelled and open downtime ends now. */
export const CancelBreakdown = defineCommand({
  type: 'maintenance.CancelBreakdown.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const b = await lockOpen(ctx, id, P.BREAKDOWN_MANAGE);
    const why = reasonRequired(reason);
    if (b.status !== 'reported') {
      throw conflict(
        'BREAKDOWN_IN_PROGRESS',
        'Only a breakdown on which no work has started can be cancelled',
      );
    }
    const env = commandEnv(ctx);
    const wos = await rows<WorkOrderRow>(
      ctx.tx,
      sql`SELECT * FROM maintenance.work_order WHERE breakdown_id = ${id} AND status NOT IN ('closed', 'cancelled') FOR UPDATE`,
    );
    for (const wo of wos) {
      await transitionWorkOrder(env, wo, 'cancel', {
        reason: `Breakdown cancelled: ${why}`,
        set: [sql`cancel_reason = ${why}`],
      });
    }
    for (const d of await openDowntime(ctx.tx, { breakdown_id: id })) {
      if (ctx.now > toDate(d.started_at))
        await endDowntime(env, d, ctx.now, `Breakdown cancelled: ${why}`);
    }
    const fresh = await getBreakdownRow(ctx.tx, id, true);
    await setBreakdownStatus(ctx, fresh, 'cancel', 'cancelled', why, [sql`cancel_reason = ${why}`]);
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ status: 'cancelled', reason: why }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

export const CreateBreakdownWorkOrder = defineCommand({
  type: 'maintenance.CreateBreakdownWorkOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CreateCorrectiveWorkOrderBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const b = await getBreakdownRow(ctx.tx, id, true);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, b.site_id);
    if (!OPEN_BREAKDOWN.includes(b.status)) {
      throw conflict('BREAKDOWN_NOT_OPEN', `Breakdown ${b.breakdown_number} is ${b.status}`);
    }
    const wo = await breakdownWorkOrder(commandEnv(ctx), b, body, ctx.principal.id, true);
    ctx.audit({
      resourceType: 'breakdown',
      resourceId: id,
      changes: changed({ work_order: wo!.wo_number }),
    });
    return breakdownDetail(ctx.tx, id, ctx.now);
  },
});

// -- breakdown views -----------------------------------------------------------------------------
async function breakdownViews(
  db: Queryable,
  list: BreakdownRow[],
  now: Date,
): Promise<Breakdown[]> {
  if (list.length === 0) return [];
  const ids = list.map((b) => b.id);
  const machines = await machineRefs(
    db,
    list.map((b) => b.machine_id),
  );
  const codes = await codeRefs(
    db,
    list.map((b) => b.category_code_id),
  );
  const counts = await rows<{ breakdown_id: string; n: number }>(
    db,
    sql`SELECT breakdown_id, count(*)::int AS n FROM maintenance.work_order
        WHERE breakdown_id = ANY(${uuidArray(ids)}) GROUP BY breakdown_id`,
  );
  const down = await rows<{ breakdown_id: string; minutes: number }>(
    db,
    sql`SELECT e.breakdown_id,
               COALESCE(sum(EXTRACT(EPOCH FROM (COALESCE(i.ended_at, ${now}) - i.started_at)) / 60), 0)::int AS minutes
        FROM maintenance.downtime_interval i JOIN maintenance.downtime_event e ON e.id = i.downtime_event_id
        WHERE e.breakdown_id = ANY(${uuidArray(ids)}) GROUP BY e.breakdown_id`,
  );
  return list.map((b) => ({
    id: b.id,
    site_id: b.site_id,
    breakdown_number: b.breakdown_number,
    machine: machines(b.machine_id, b.site_id),
    title: b.title,
    severity: b.severity,
    operational_impact: b.operational_impact as Breakdown['operational_impact'],
    category_code: codes(b.category_code_id),
    status: b.status,
    occurred_at: iso(b.occurred_at),
    reported_at: iso(b.reported_at),
    response_at: isoOrNull(b.response_at),
    restored_at: isoOrNull(b.restored_at),
    returned_to_operation_at: isoOrNull(b.returned_to_operation_at),
    is_repeat: b.is_repeat,
    work_order_count: counts.find((c) => c.breakdown_id === b.id)?.n ?? 0,
    downtime_minutes: down.find((d) => d.breakdown_id === b.id)?.minutes ?? 0,
    version: b.version,
  }));
}

export async function listBreakdowns(
  db: Queryable,
  q: z.output<typeof BreakdownListQuery>,
  now: Date,
) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<BreakdownRow>(
    db,
    sql`SELECT * FROM maintenance.breakdown WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.severity ? sql`severity = ${q.severity}` : null,
      q.open ? inList(sql`status`, OPEN_BREAKDOWN) : null,
      q.from ? sql`occurred_at >= ${q.from}::date` : null,
      q.to ? sql`occurred_at < ${q.to}::date + 1` : null,
      term ? sql`(breakdown_number ILIKE ${term} OR title ILIKE ${term})` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await breakdownViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function recentBreakdowns(db: Queryable, siteId: string | null, now: Date, limit = 8) {
  const list = await rows<BreakdownRow>(
    db,
    sql`SELECT * FROM maintenance.breakdown WHERE ${where([siteId ? sql`site_id = ${siteId}` : null])}
        ORDER BY occurred_at DESC LIMIT ${limit}`,
  );
  return breakdownViews(db, list, now);
}

export async function breakdownDetail(
  db: Queryable,
  id: string,
  now: Date,
): Promise<BreakdownDetail> {
  const b = await getBreakdownRow(db, id);
  const [base] = await breakdownViews(db, [b], now);
  const codes = await codeRefs(db, [b.problem_code_id, b.cause_code_id]);
  const events = await rows<{
    id: string;
    event_type: BreakdownDetail['events'][number]['event_type'];
    milestone: string | null;
    occurred_at: unknown;
    notes: string | null;
    details: Record<string, unknown>;
    recorded_by: string | null;
    recorded_at: unknown;
  }>(
    db,
    sql`SELECT * FROM maintenance.breakdown_event WHERE breakdown_id = ${id} ORDER BY occurred_at, recorded_at`,
  );
  const wos = await rows<{
    id: string;
    wo_number: string;
    title: string;
    status: WorkOrderRow['status'];
    category: WorkOrderRow['category'];
  }>(
    db,
    sql`SELECT id, wo_number, title, status, category FROM maintenance.work_order WHERE breakdown_id = ${id} ORDER BY created_at`,
  );
  const down = await rows<DowntimeRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_event WHERE breakdown_id = ${id} ORDER BY started_at`,
  );
  const prev = b.previous_breakdown_id
    ? await one<{ id: string; breakdown_number: string }>(
        db,
        sql`SELECT id, breakdown_number FROM maintenance.breakdown WHERE id = ${b.previous_breakdown_id}`,
      )
    : null;
  const t = (v: unknown) => toDateOrNull(v);
  const openWos = wos.filter(
    (w) => OPEN_STATUSES.includes(w.status) || w.status === 'draft' || w.status === 'completed',
  ).length;
  return {
    ...base!,
    symptoms: b.symptoms,
    description: b.description,
    problem_code: codes(b.problem_code_id),
    cause_code: codes(b.cause_code_id),
    detected_at: isoOrNull(b.detected_at),
    production_interrupted_at: isoOrNull(b.production_interrupted_at),
    repair_started_at: isoOrNull(b.repair_started_at),
    verified_at: isoOrNull(b.verified_at),
    verified_by: b.verified_by,
    verification_notes: b.verification_notes,
    immediate_actions: b.immediate_actions,
    resolution: b.resolution,
    affected_orders: (b.affected_orders ?? []).map((o) => ({
      production_order_id: o.production_order_id ?? null,
      order_number: o.order_number,
    })),
    source: b.source as BreakdownDetail['source'],
    reported_by: b.reported_by,
    previous_breakdown: prev,
    cancel_reason: b.cancel_reason,
    attributes: b.attributes ?? {},
    events: events.map((e) => ({
      ...e,
      occurred_at: iso(e.occurred_at),
      recorded_at: iso(e.recorded_at),
      details: e.details ?? {},
    })),
    work_orders: wos,
    downtime: await downtimeViews(db, down, now),
    analyses: await rcaViews(db, sql`breakdown_id = ${id}`),
    durations: {
      response_minutes: minutesBetween(t(b.reported_at), t(b.response_at)),
      repair_minutes: minutesBetween(t(b.repair_started_at), t(b.restored_at)),
      total_minutes: minutesBetween(
        t(b.occurred_at),
        t(b.returned_to_operation_at) ?? t(b.restored_at),
      ),
    },
    actions: breakdownActions({
      status: b.status,
      verified_at: b.verified_at,
      open_work_orders: openWos,
    }),
  };
}

// -- defects -------------------------------------------------------------------------------------
interface DefectRow {
  id: string;
  tenant_id: string;
  site_id: string;
  defect_number: string;
  machine_id: string;
  title: string;
  description: string | null;
  observations: string | null;
  suspected_cause: string | null;
  severity: Defect['severity'];
  operational_impact: Defect['operational_impact'];
  category_code_id: string | null;
  problem_code_id: string | null;
  detected_at: unknown;
  reported_by: string | null;
  source: Defect['source'];
  status: Defect['status'];
  work_order_id: string | null;
  decision_note: string | null;
  version: number;
  created_at: unknown;
}

async function defectRow(db: Queryable, id: string, forUpdate = false) {
  const d = await one<DefectRow>(
    db,
    sql`SELECT * FROM maintenance.defect WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!d) throw notFound('DEFECT_NOT_FOUND', 'Defect not found');
  return d;
}

async function defectViews(db: Queryable, list: DefectRow[]): Promise<Defect[]> {
  const machines = await machineRefs(
    db,
    list.map((d) => d.machine_id),
  );
  const codes = await codeRefs(
    db,
    list.flatMap((d) => [d.category_code_id, d.problem_code_id]),
  );
  const wos = await rows<{
    id: string;
    wo_number: string;
    title: string;
    status: WorkOrderRow['status'];
    category: WorkOrderRow['category'];
  }>(
    db,
    sql`SELECT id, wo_number, title, status, category FROM maintenance.work_order
        WHERE id = ANY(${uuidArray(list.map((d) => d.work_order_id).filter((x): x is string => Boolean(x)))})`,
  );
  return list.map((d) => ({
    id: d.id,
    site_id: d.site_id,
    defect_number: d.defect_number,
    machine: machines(d.machine_id, d.site_id),
    title: d.title,
    description: d.description,
    observations: d.observations,
    suspected_cause: d.suspected_cause,
    severity: d.severity,
    operational_impact: d.operational_impact,
    category_code: codes(d.category_code_id),
    problem_code: codes(d.problem_code_id),
    detected_at: iso(d.detected_at),
    source: d.source,
    reported_by: d.reported_by,
    status: d.status,
    work_order: wos.find((w) => w.id === d.work_order_id) ?? null,
    decision_note: d.decision_note,
    version: d.version,
    created_at: iso(d.created_at),
  }));
}

export async function listDefects(db: Queryable, q: z.output<typeof DefectListQuery>) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const list = await rows<DefectRow>(
    db,
    sql`SELECT * FROM maintenance.defect WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await defectViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function defectDetail(db: Queryable, id: string) {
  return (await defectViews(db, [await defectRow(db, id)]))[0]!;
}

const defectData = (d: DefectRow, summary: string, extra: Record<string, unknown> = {}) => ({
  defect_id: d.id,
  site_id: d.site_id,
  machine_id: d.machine_id,
  number: d.defect_number,
  title: d.title,
  summary,
  status: d.status,
  severity: d.severity,
  ...extra,
});

export const ReportDefect = defineCommand({
  type: 'maintenance.ReportDefect.v1',
  permission: P.BREAKDOWN_REPORT,
  schema: ReportDefectBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireMachine(ctx.tx, b.machine_id, b.site_id);
    const category = await requireCode(ctx.tx, b.category_code_id, 'category', 'category_code_id');
    const problem = await requireCode(ctx.tx, b.problem_code_id, 'problem', 'problem_code_id');
    const detected = b.detected_at ? new Date(b.detected_at) : ctx.now;
    if (detected > ctx.now)
      throw invalid('FUTURE_TIME', 'Detection cannot be in the future', 'detected_at');
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'defect', 'DF-');
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.defect (id, tenant_id, site_id, defect_number, machine_id, title, description, observations,
        suspected_cause, severity, operational_impact, category_code_id, problem_code_id, detected_at, reported_by, source,
        status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.machine_id}, ${b.title}, ${b.description ?? null},
        ${b.observations ?? null}, ${b.suspected_cause ?? null}, ${b.severity}, ${b.operational_impact}, ${category},
        ${problem}, ${detected}, ${ctx.principal.id}, ${b.source}, 'open', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
        ${ctx.principal.id})`);
    const d = await defectRow(ctx.tx, id);
    ctx.track(
      MaintenanceRecord.of('Defect', 'defect', d, { created: true })
        .event('reported', ctx.now, defectData(d, `Defect ${number}: ${d.title}`), d.site_id)
        .transition('report', null, 'open', ctx.now),
    );
    ctx.audit({ resourceType: 'defect', resourceId: id });
    return defectDetail(ctx.tx, id);
  },
});

export const CreateDefectWorkOrder = defineCommand({
  type: 'maintenance.CreateDefectWorkOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CreateCorrectiveWorkOrderBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const d = await defectRow(ctx.tx, id, true);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, d.site_id);
    checkVersion(ctx, d.version, `Defect ${d.defect_number}`);
    if (d.status !== 'open' && d.status !== 'deferred') {
      throw conflict('DEFECT_NOT_OPEN', `Defect ${d.defect_number} is ${d.status}`);
    }
    const type = body.work_order_type_id
      ? await requireType(ctx.tx, body.work_order_type_id)
      : await typeForCategory(ctx.tx, 'corrective');
    if (!type) {
      throw invalid(
        'TYPE_NOT_FOUND',
        'No active corrective work order type; create one or seed the defaults',
        'work_order_type_id',
      );
    }
    const env = commandEnv(ctx);
    const wo = await createWorkOrder(env, {
      site_id: d.site_id,
      machine_id: d.machine_id,
      type,
      title: body.title ?? `Correct: ${d.title}`,
      description:
        body.description ??
        ([
          d.description,
          d.observations,
          d.suspected_cause && `Suspected cause: ${d.suspected_cause}`,
        ]
          .filter(Boolean)
          .join('\n\n') ||
          null),
      priority: body.priority ?? { critical: 1, high: 2, medium: 3, low: 4 }[d.severity],
      planned_start_at: body.planned_start_at ? new Date(body.planned_start_at) : null,
      planned_end_at: body.planned_end_at ? new Date(body.planned_end_at) : null,
      source_type: 'defect',
      defect_id: d.id,
      // Converting a defect is the decision to do the work.
      status: 'approved',
      requested_by: d.reported_by,
    });
    const r = MaintenanceRecord.of('Defect', 'defect', d)
      .event(
        'work_order_created',
        ctx.now,
        defectData(d, `${wo.wo_number} created`, { work_order_id: wo.id }),
        d.site_id,
      )
      .transition('create_work_order', d.status, 'work_order_created', ctx.now);
    await guardedUpdate(
      ctx.tx,
      'defect',
      id,
      d.version,
      sql`status = 'work_order_created', work_order_id = ${wo.id}, version = ${r.version}, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(r);
    ctx.audit({
      resourceType: 'defect',
      resourceId: id,
      changes: changed({ work_order: wo.wo_number }),
    });
    return defectDetail(ctx.tx, id);
  },
});

export const DecideDefect = defineCommand({
  type: 'maintenance.DecideDefect.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(['defer', 'reject']), body: DefectDecisionBody }),
  async handle({ id, action, body }, ctx) {
    const d = await defectRow(ctx.tx, id, true);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, d.site_id);
    checkVersion(ctx, d.version, `Defect ${d.defect_number}`);
    const allowed = action === 'defer' ? ['open'] : ['open', 'deferred'];
    if (!allowed.includes(d.status))
      throw conflict('DEFECT_NOT_OPEN', `Defect ${d.defect_number} is ${d.status}`);
    const to = action === 'defer' ? 'deferred' : 'rejected';
    const r = MaintenanceRecord.of('Defect', 'defect', d)
      .event(to, ctx.now, defectData(d, `Defect ${to}: ${body.reason}`), d.site_id)
      .transition(action, d.status, to, ctx.now, body.reason);
    await guardedUpdate(
      ctx.tx,
      'defect',
      id,
      d.version,
      sql`status = ${to}, decision_note = ${body.reason}, version = ${r.version}, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.track(r);
    ctx.audit({
      resourceType: 'defect',
      resourceId: id,
      changes: changed({ status: to, reason: body.reason }),
    });
    return defectDetail(ctx.tx, id);
  },
});

// -- root cause analysis -------------------------------------------------------------------------
interface RcaRow {
  id: string;
  site_id: string;
  breakdown_id: string | null;
  work_order_id: string | null;
  method: RootCauseAnalysis['method'];
  problem_statement: string;
  root_cause: string | null;
  cause_code_id: string | null;
  contributing_factors: string | null;
  analysis: Record<string, unknown>;
  status: RootCauseAnalysis['status'];
  completed_by: string | null;
  completed_at: unknown;
  version: number;
}

interface ActionRow {
  id: string;
  site_id: string;
  rca_id: string;
  description: string;
  action_type: CorrectiveAction['action_type'];
  owner_employee_id: string | null;
  due_on: unknown;
  status: CorrectiveAction['status'];
  completed_at: unknown;
  verification_notes: string | null;
  version: number;
}

async function rcaViews(
  db: Queryable,
  filter: ReturnType<typeof sql>,
): Promise<RootCauseAnalysis[]> {
  const list = await rows<RcaRow>(
    db,
    sql`SELECT * FROM maintenance.root_cause_analysis WHERE ${filter} ORDER BY created_at`,
  );
  if (list.length === 0) return [];
  const actions = await rows<ActionRow>(
    db,
    sql`SELECT * FROM maintenance.corrective_action WHERE rca_id = ANY(${uuidArray(list.map((r) => r.id))}) ORDER BY created_at`,
  );
  const codes = await codeRefs(
    db,
    list.map((r) => r.cause_code_id),
  );
  const emp = await employeeRefs(
    db,
    actions.map((a) => a.owner_employee_id),
  );
  return list.map((r) => ({
    id: r.id,
    breakdown_id: r.breakdown_id,
    work_order_id: r.work_order_id,
    method: r.method,
    problem_statement: r.problem_statement,
    root_cause: r.root_cause,
    cause_code: codes(r.cause_code_id),
    contributing_factors: r.contributing_factors,
    analysis: r.analysis ?? {},
    status: r.status,
    completed_by: r.completed_by,
    completed_at: isoOrNull(r.completed_at),
    actions: actions
      .filter((a) => a.rca_id === r.id)
      .map((a) => ({
        id: a.id,
        rca_id: a.rca_id,
        description: a.description,
        action_type: a.action_type,
        owner: a.owner_employee_id ? emp(a.owner_employee_id) : null,
        due_on: dayOrNull(a.due_on),
        status: a.status,
        completed_at: isoOrNull(a.completed_at),
        verification_notes: a.verification_notes,
        version: a.version,
      })),
    version: r.version,
  }));
}

export async function rcaDetail(db: Queryable, id: string) {
  const [r] = await rcaViews(db, sql`id = ${id}`);
  if (!r) throw notFound('RCA_NOT_FOUND', 'Root cause analysis not found');
  return r;
}

async function rcaRow(db: Queryable, id: string) {
  const r = await one<RcaRow>(
    db,
    sql`SELECT * FROM maintenance.root_cause_analysis WHERE id = ${id} FOR UPDATE`,
  );
  if (!r) throw notFound('RCA_NOT_FOUND', 'Root cause analysis not found');
  return r;
}

export const CreateRca = defineCommand({
  type: 'maintenance.CreateRca.v1',
  permission: null,
  schema: CreateRcaBody,
  successStatus: 201,
  async handle(b, ctx) {
    let siteId: string;
    if (b.breakdown_id) {
      const bd = await getBreakdownRow(ctx.tx, b.breakdown_id);
      siteId = bd.site_id;
      if (b.work_order_id) {
        const wo = await getWorkOrderRow(ctx.tx, b.work_order_id);
        if (wo.breakdown_id !== bd.id)
          throw invalid(
            'WORK_ORDER_NOT_LINKED',
            'The work order belongs to another breakdown',
            'work_order_id',
          );
      }
    } else {
      siteId = (await getWorkOrderRow(ctx.tx, b.work_order_id!)).site_id;
    }
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, siteId);
    const cause = await requireCode(ctx.tx, b.cause_code_id, 'cause', 'cause_code_id');
    const id = uuid7();
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.root_cause_analysis (id, tenant_id, site_id, breakdown_id, work_order_id, method,
        problem_statement, root_cause, cause_code_id, contributing_factors, analysis, status, version, created_at,
        updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${siteId}, ${b.breakdown_id ?? null}, ${b.work_order_id ?? null}, ${b.method},
        ${b.problem_statement}, ${b.root_cause ?? null}, ${cause}, ${b.contributing_factors ?? null},
        ${JSON.stringify(b.analysis)}::jsonb, 'draft', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.audit({ resourceType: 'root_cause_analysis', resourceId: id });
    return rcaDetail(ctx.tx, id);
  },
});

export const UpdateRca = defineCommand({
  type: 'maintenance.UpdateRca.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateRcaBody }),
  async handle({ id, changes }, ctx) {
    const r = await rcaRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, r.site_id);
    checkVersion(ctx, r.version, 'The analysis');
    if (r.status === 'completed')
      throw conflict('RCA_COMPLETED', 'A completed analysis cannot change');
    if (changes.cause_code_id)
      await requireCode(ctx.tx, changes.cause_code_id, 'cause', 'cause_code_id');
    const sets = (
      [
        'method',
        'problem_statement',
        'root_cause',
        'cause_code_id',
        'contributing_factors',
      ] as const
    )
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    if (changes.analysis !== undefined)
      sets.push(sql`analysis = ${JSON.stringify(changes.analysis)}::jsonb`);
    sets.push(
      sql`version = ${r.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'root_cause_analysis', id, r.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'root_cause_analysis', resourceId: id, changes: changed(changes) });
    return rcaDetail(ctx.tx, id);
  },
});

export const CompleteRca = defineCommand({
  type: 'maintenance.CompleteRca.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await rcaRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, r.site_id);
    checkVersion(ctx, r.version, 'The analysis');
    if (r.status === 'completed')
      throw conflict('RCA_COMPLETED', 'The analysis is already completed');
    if (!r.root_cause?.trim())
      throw invalid('ROOT_CAUSE_REQUIRED', 'Record the root cause first', 'root_cause');
    await guardedUpdate(
      ctx.tx,
      'root_cause_analysis',
      id,
      r.version,
      sql`status = 'completed', completed_by = ${ctx.principal.id}, completed_at = ${ctx.now}, version = ${r.version + 1},
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    if (r.breakdown_id && r.cause_code_id) {
      // The analysed cause becomes the breakdown's cause code when none was set.
      await ctx.tx.execute(sql`
        UPDATE maintenance.breakdown SET cause_code_id = ${r.cause_code_id}, version = version + 1, updated_at = ${ctx.now}
        WHERE id = ${r.breakdown_id} AND cause_code_id IS NULL`);
    }
    ctx.audit({
      resourceType: 'root_cause_analysis',
      resourceId: id,
      changes: changed({ status: 'completed' }),
    });
    return rcaDetail(ctx.tx, id);
  },
});

export const AddCorrectiveAction = defineCommand({
  type: 'maintenance.AddCorrectiveAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddCorrectiveActionBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const r = await rcaRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, r.site_id);
    if (body.owner_employee_id)
      await requireEmployee(ctx.tx, body.owner_employee_id, r.site_id, 'owner_employee_id');
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.corrective_action (id, tenant_id, site_id, rca_id, description, action_type,
        owner_employee_id, due_on, status, version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${r.site_id}, ${id}, ${body.description}, ${body.action_type},
        ${body.owner_employee_id ?? null}, ${body.due_on ?? null}, 'open', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
        ${ctx.principal.id})`);
    ctx.audit({
      resourceType: 'root_cause_analysis',
      resourceId: id,
      changes: changed({ action_added: body.description }),
    });
    return rcaDetail(ctx.tx, id);
  },
});

async function actionRow(db: Queryable, id: string) {
  const a = await one<ActionRow>(
    db,
    sql`SELECT * FROM maintenance.corrective_action WHERE id = ${id} FOR UPDATE`,
  );
  if (!a) throw notFound('ACTION_NOT_FOUND', 'Corrective action not found');
  return a;
}

export const UpdateCorrectiveAction = defineCommand({
  type: 'maintenance.UpdateCorrectiveAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCorrectiveActionBody }),
  async handle({ id, changes }, ctx) {
    const a = await actionRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, a.site_id);
    checkVersion(ctx, a.version, 'The corrective action');
    if (a.status !== 'open') throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    if (changes.owner_employee_id)
      await requireEmployee(ctx.tx, changes.owner_employee_id, a.site_id, 'owner_employee_id');
    const sets = (['description', 'owner_employee_id', 'due_on'] as const)
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${a.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'corrective_action', id, a.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'corrective_action', resourceId: id, changes: changed(changes) });
    return rcaDetail(ctx.tx, a.rca_id);
  },
});

export const DecideCorrectiveAction = defineCommand({
  type: 'maintenance.DecideCorrectiveAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['complete', 'cancel']),
    body: CorrectiveActionDecisionBody,
  }),
  async handle({ id, action, body }, ctx) {
    const a = await actionRow(ctx.tx, id);
    authorize(ctx.principal, P.BREAKDOWN_MANAGE, a.site_id);
    checkVersion(ctx, a.version, 'The corrective action');
    if (a.status !== 'open') throw conflict('ACTION_CLOSED', `The action is ${a.status}`);
    const reason = action === 'cancel' ? reasonRequired(body.reason) : null;
    await guardedUpdate(
      ctx.tx,
      'corrective_action',
      id,
      a.version,
      sql`status = ${action === 'complete' ? 'done' : 'cancelled'},
          completed_at = ${action === 'complete' ? ctx.now : null}, completed_by = ${action === 'complete' ? ctx.principal.id : null},
          verification_notes = ${body.verification_notes ?? reason}, version = ${a.version + 1}, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'corrective_action', resourceId: id, changes: changed({ action }) });
    return rcaDetail(ctx.tx, a.rca_id);
  },
});

export const BREAKDOWN_COMMANDS = [
  ReportBreakdown,
  RecordBreakdownMilestone,
  AddBreakdownNote,
  VerifyBreakdown,
  ResolveBreakdown,
  CloseBreakdown,
  CancelBreakdown,
  CreateBreakdownWorkOrder,
  ReportDefect,
  CreateDefectWorkOrder,
  DecideDefect,
  CreateRca,
  UpdateRca,
  CompleteRca,
  AddCorrectiveAction,
  UpdateCorrectiveAction,
  DecideCorrectiveAction,
];
