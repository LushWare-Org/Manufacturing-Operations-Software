/**
 * Organization defaults (plan §4.6–4.7), created once per organization the first time anything
 * needs them: separation-of-duties rules, escalation policies and the exception type catalog.
 * Every value can be changed afterwards; nothing here is a fixed rule of the engine.
 */
import { sql } from 'drizzle-orm';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { one } from '../infrastructure/sql';

const SOD_RULES: { type: string; active: boolean; overridable: boolean }[] = [
  { type: 'requester_cannot_approve', active: true, overridable: false },
  { type: 'creator_cannot_approve', active: true, overridable: true },
  { type: 'delegate_cannot_approve_own', active: true, overridable: false },
  { type: 'approver_once_per_request', active: false, overridable: true },
];

interface PolicyDefault {
  code: string;
  name: string;
  applies_to: 'approval' | 'exception';
  response: number;
  reminder: number | null;
  escalation: number;
  expire: boolean;
  levels: { role: string; action: 'notify' | 'add_approver' | 'reassign' }[];
}
export const DEFAULT_POLICIES: PolicyDefault[] = [
  {
    code: 'STANDARD_APPROVAL',
    name: 'Standard approval',
    applies_to: 'approval',
    response: 24 * 60,
    reminder: 8 * 60,
    escalation: 24 * 60,
    expire: false,
    levels: [
      { role: 'department_manager', action: 'notify' },
      { role: 'factory_manager', action: 'add_approver' },
    ],
  },
  {
    code: 'CRITICAL_APPROVAL',
    name: 'Critical approval',
    applies_to: 'approval',
    response: 60,
    reminder: 30,
    escalation: 60,
    expire: false,
    levels: [
      { role: 'factory_manager', action: 'notify' },
      { role: 'factory_manager', action: 'add_approver' },
    ],
  },
  {
    code: 'STANDARD_EXCEPTION',
    name: 'Standard exception response',
    applies_to: 'exception',
    response: 4 * 60,
    reminder: null,
    escalation: 8 * 60,
    expire: false,
    levels: [
      { role: 'supervisor', action: 'notify' },
      { role: 'factory_manager', action: 'notify' },
    ],
  },
  {
    code: 'CRITICAL_EXCEPTION',
    name: 'Critical exception response',
    applies_to: 'exception',
    response: 30,
    reminder: null,
    escalation: 60,
    expire: false,
    levels: [
      { role: 'factory_manager', action: 'notify' },
      { role: 'admin', action: 'notify' },
    ],
  },
];

/** [code, name, category, severity, priority, owner role, policy, resolution hours] */
type TypeDefault = [string, string, string, string, string, string | null, string, number];
export const DEFAULT_EXCEPTION_TYPES: TypeDefault[] = [
  [
    'MACHINE_BREAKDOWN',
    'Machine breakdown',
    'maintenance',
    'critical',
    'urgent',
    'maintenance_manager',
    'CRITICAL_EXCEPTION',
    8,
  ],
  [
    'QUALITY_NCR',
    'Quality non-conformance',
    'quality',
    'high',
    'high',
    'quality_manager',
    'STANDARD_EXCEPTION',
    72,
  ],
  [
    'INSPECTION_FAILED',
    'Failed inspection',
    'quality',
    'high',
    'high',
    'quality_manager',
    'STANDARD_EXCEPTION',
    48,
  ],
  [
    'BATCH_REJECTED',
    'Batch rejected',
    'quality',
    'high',
    'high',
    'quality_manager',
    'STANDARD_EXCEPTION',
    48,
  ],
  [
    'SCHEDULE_DISRUPTION',
    'Schedule disruption',
    'planning',
    'medium',
    'high',
    'scheduling_supervisor',
    'STANDARD_EXCEPTION',
    24,
  ],
  [
    'MATERIAL_SHORTAGE',
    'Material shortage',
    'inventory',
    'high',
    'high',
    'inventory_manager',
    'STANDARD_EXCEPTION',
    24,
  ],
  [
    'INVENTORY_DISCREPANCY',
    'Inventory discrepancy',
    'inventory',
    'medium',
    'normal',
    'inventory_manager',
    'STANDARD_EXCEPTION',
    72,
  ],
  [
    'SUPPLIER_DELAY',
    'Supplier delivery delay',
    'procurement',
    'medium',
    'normal',
    'procurement_manager',
    'STANDARD_EXCEPTION',
    72,
  ],
  [
    'RECEIPT_DISCREPANCY',
    'Goods receipt discrepancy',
    'procurement',
    'medium',
    'normal',
    'procurement_manager',
    'STANDARD_EXCEPTION',
    48,
  ],
  [
    'PRODUCTION_DELAY',
    'Production delay',
    'production',
    'medium',
    'high',
    'supervisor',
    'STANDARD_EXCEPTION',
    24,
  ],
  [
    'EMERGENCY_REVIEW',
    'Emergency approval review',
    'workflow',
    'high',
    'high',
    'factory_manager',
    'STANDARD_EXCEPTION',
    48,
  ],
  [
    'WORKFLOW_FAILURE',
    'Workflow failure',
    'workflow',
    'high',
    'high',
    'workflow_administrator',
    'STANDARD_EXCEPTION',
    24,
  ],
  [
    'OPERATIONAL_OTHER',
    'Other operational exception',
    'manual',
    'medium',
    'normal',
    null,
    'STANDARD_EXCEPTION',
    72,
  ],
];

/**
 * Create the defaults once per organization (a marker row in number_sequence makes it cheap and
 * race-free: only the transaction that inserts the marker seeds).
 */
export async function ensureDefaults(tx: Queryable, tenantId: string, now: Date): Promise<void> {
  const marker = await one(
    tx,
    sql`INSERT INTO workflow.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, '__defaults', 1) ON CONFLICT DO NOTHING RETURNING 1`,
  );
  if (!marker) return;
  const audit = sql`1, ${now}, ${now}, NULL, NULL`;
  for (const r of SOD_RULES) {
    await tx.execute(sql`
      INSERT INTO workflow.sod_rule (id, tenant_id, rule_type, category, overridable, active,
        version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${tenantId}, ${r.type}, NULL, ${r.overridable}, ${r.active}, ${audit})
      ON CONFLICT DO NOTHING`);
  }
  for (const p of DEFAULT_POLICIES) {
    const id = uuid7();
    const inserted = await one(
      tx,
      sql`INSERT INTO workflow.escalation_policy (id, tenant_id, code, name, applies_to, response_minutes,
            reminder_minutes, escalation_minutes, max_levels, expire_on_final, use_business_hours, calendar, active,
            version, created_at, updated_at, created_by, updated_by)
          VALUES (${id}, ${tenantId}, ${p.code}, ${p.name}, ${p.applies_to}, ${p.response}, ${p.reminder},
            ${p.escalation}, ${p.levels.length}, ${p.expire}, false,
            ${JSON.stringify({ days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', holidays: [] })}::jsonb, true, ${audit})
          ON CONFLICT DO NOTHING RETURNING 1`,
    );
    if (!inserted) continue;
    for (const [i, l] of p.levels.entries()) {
      await tx.execute(sql`
        INSERT INTO workflow.escalation_policy_level (id, tenant_id, policy_id, level, recipient_type, role_code, user_id, action)
        VALUES (${uuid7()}, ${tenantId}, ${id}, ${i + 1}, 'role', ${l.role}, NULL, ${l.action})`);
    }
  }
  for (const [
    code,
    name,
    category,
    severity,
    priority,
    owner,
    policy,
    hours,
  ] of DEFAULT_EXCEPTION_TYPES) {
    await tx.execute(sql`
      INSERT INTO workflow.exception_type (id, tenant_id, code, name, category, default_severity, default_priority,
        default_owner_role, escalation_policy_code, resolution_hours, active,
        version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${tenantId}, ${code}, ${name}, ${category}, ${severity}, ${priority}, ${owner}, ${policy},
        ${hours}, true, ${audit})
      ON CONFLICT DO NOTHING`);
  }
}
