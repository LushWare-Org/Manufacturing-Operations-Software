/** Escalation policy access (plan §4.7): loaded by the engine (due dates) and by escalation jobs. */
import { sql } from 'drizzle-orm';
import type { WfCalendar, WfEscalationAction, WfEscalationPolicy } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { one, rows } from '../infrastructure/sql';

export interface PolicyRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  applies_to: 'approval' | 'exception';
  response_minutes: number;
  reminder_minutes: number | null;
  escalation_minutes: number;
  max_levels: number;
  expire_on_final: boolean;
  use_business_hours: boolean;
  calendar: WfCalendar;
  active: boolean;
  version: number;
}
export interface PolicyLevel {
  level: number;
  recipient_type: 'role' | 'user';
  role_code: string | null;
  user_id: string | null;
  action: WfEscalationAction;
}
export type Policy = PolicyRow & { levels: PolicyLevel[] };

export async function loadPolicy(
  db: Queryable,
  code: string | null | undefined,
  options: { activeOnly?: boolean } = { activeOnly: true },
): Promise<Policy | null> {
  if (!code) return null;
  const p = await one<PolicyRow>(
    db,
    sql`SELECT * FROM workflow.escalation_policy WHERE code = ${code}
        ${options.activeOnly ? sql`AND active` : sql``}`,
  );
  if (!p) return null;
  const levels = await rows<PolicyLevel>(
    db,
    sql`SELECT level, recipient_type, role_code, user_id, action FROM workflow.escalation_policy_level
        WHERE policy_id = ${p.id} ORDER BY level`,
  );
  return { ...p, levels };
}

export const policyView = (p: Policy): WfEscalationPolicy => ({
  id: p.id,
  code: p.code,
  name: p.name,
  applies_to: p.applies_to,
  response_minutes: p.response_minutes,
  reminder_minutes: p.reminder_minutes,
  escalation_minutes: p.escalation_minutes,
  max_levels: p.max_levels,
  expire_on_final: p.expire_on_final,
  use_business_hours: p.use_business_hours,
  calendar: p.calendar,
  levels: p.levels,
  active: p.active,
  version: p.version,
});

export async function listPolicies(db: Queryable): Promise<WfEscalationPolicy[]> {
  const list = await rows<PolicyRow>(
    db,
    sql`SELECT * FROM workflow.escalation_policy ORDER BY code`,
  );
  const levels = await rows<PolicyLevel & { policy_id: string }>(
    db,
    sql`SELECT policy_id, level, recipient_type, role_code, user_id, action FROM workflow.escalation_policy_level ORDER BY level`,
  );
  return list.map((p) =>
    policyView({
      ...p,
      levels: levels.filter((l) => l.policy_id === p.id).map(({ policy_id: _, ...l }) => l),
    }),
  );
}

export async function policyCodes(db: Queryable): Promise<Set<string>> {
  const list = await rows<{ code: string }>(db, sql`SELECT code FROM workflow.escalation_policy`);
  return new Set(list.map((p) => p.code));
}
