/**
 * Built-in workflow templates (plan §4.8, prompt §9 workflows A–E). "Create from template" copies
 * one into a new draft definition, where every role, amount and step can be changed: nothing here
 * is a hard-coded rule of the engine. Role codes are the platform's system roles; tenant-defined
 * roles (e.g. finance_manager) show as warnings until somebody holds them.
 */
import type { WfAssignee, WfCategory, WfGraphBody, WfTemplate } from '@mom/contracts';

const role = (role_code: string, scope: 'site' | 'organization' = 'site'): WfAssignee => ({
  type: 'role',
  role_code,
  scope,
});
const approval = (
  key: string,
  name: string,
  assignees: WfAssignee[],
  extra: Record<string, unknown> = {},
) => ({
  key,
  type: 'approval' as const,
  name,
  config: {
    mode: 'any',
    assignees,
    due_hours: 24,
    escalation_policy: 'STANDARD_APPROVAL',
    ...extra,
  },
});
const end = (key: string, outcome: 'approved' | 'rejected') => ({
  key,
  type: 'end' as const,
  name: outcome === 'approved' ? 'Approved' : 'Rejected',
  config: { outcome },
});
const t = (from: string, to: string, on?: 'approved' | 'rejected' | 'returned' | 'default') => ({
  from,
  to,
  ...(on ? { on } : {}),
  priority: 100,
});

const tpl = (
  code: string,
  name: string,
  category: WfCategory,
  description: string,
  graph: WfGraphBody,
): WfTemplate => ({ code, name, category, description, graph });

export const TEMPLATES: readonly WfTemplate[] = [
  tpl(
    'PRODUCTION_ORDER_APPROVAL',
    'Production order approval',
    'production',
    'Production supervisor approves; the operations manager also approves large or high-risk orders.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('production', 'Production manager', [role('supervisor')]),
        { key: 'large', type: 'condition', name: 'Large or risky?', config: {} },
        approval('operations', 'Operations manager', [role('factory_manager')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'production'),
        t('production', 'large', 'approved'),
        t('production', 'rejected', 'rejected'),
        {
          from: 'large',
          to: 'operations',
          condition: {
            any: [
              { field: 'amount', op: 'gt', value: 50000 },
              { field: 'context.risk', op: 'in', value: ['high', 'critical'] },
            ],
          },
          priority: 1,
        },
        t('large', 'approved', 'default'),
        t('operations', 'approved', 'approved'),
        t('operations', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 24, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'PURCHASE_APPROVAL',
    'Purchase approval',
    'procurement',
    'Department manager, then procurement (authority limits), finance from 10 000 and an executive from 100 000.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('department', 'Department manager', [role('department_manager')]),
        approval('procurement', 'Procurement manager', [role('procurement_manager')], {
          authority_category: 'procurement',
        }),
        { key: 'finance_needed', type: 'condition', name: 'Amount ≥ 10 000?', config: {} },
        approval('finance', 'Finance manager', [role('finance_manager', 'organization')], {
          authority_category: 'procurement',
        }),
        { key: 'executive_needed', type: 'condition', name: 'Amount ≥ 100 000?', config: {} },
        approval('executive', 'Executive', [role('factory_manager', 'organization')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'department'),
        t('department', 'procurement', 'approved'),
        t('department', 'rejected', 'rejected'),
        t('procurement', 'finance_needed', 'approved'),
        t('procurement', 'rejected', 'rejected'),
        {
          from: 'finance_needed',
          to: 'finance',
          condition: { field: 'amount', op: 'gte', value: 10000 },
          priority: 1,
        },
        t('finance_needed', 'approved', 'default'),
        t('finance', 'executive_needed', 'approved'),
        t('finance', 'rejected', 'rejected'),
        {
          from: 'executive_needed',
          to: 'executive',
          condition: { field: 'amount', op: 'gte', value: 100000 },
          priority: 1,
        },
        t('executive_needed', 'approved', 'default'),
        t('executive', 'approved', 'approved'),
        t('executive', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 48, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'MAINTENANCE_APPROVAL',
    'Maintenance approval',
    'maintenance',
    'Maintenance manager approves; operations approves when production impact is high. Emergencies get a one-hour single approval and a mandatory post-review.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'is_emergency', type: 'condition', name: 'Emergency?', config: {} },
        approval(
          'emergency',
          'Emergency authorization',
          [role('maintenance_manager'), role('maintenance_planner')],
          { due_hours: 1, escalation_policy: 'CRITICAL_APPROVAL' },
        ),
        {
          key: 'post_review',
          type: 'exception',
          name: 'Post-review of emergency',
          config: {
            type_code: 'EMERGENCY_REVIEW',
            severity: 'high',
            title: 'Review emergency maintenance authorization',
          },
        },
        approval('maintenance', 'Maintenance manager', [role('maintenance_manager')], {
          authority_category: 'maintenance',
        }),
        { key: 'impact', type: 'condition', name: 'High production impact?', config: {} },
        approval('operations', 'Operations manager', [role('factory_manager')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'is_emergency'),
        {
          from: 'is_emergency',
          to: 'emergency',
          condition: { field: 'emergency', op: 'eq', value: true },
          priority: 1,
        },
        t('is_emergency', 'maintenance', 'default'),
        t('emergency', 'post_review', 'approved'),
        t('emergency', 'rejected', 'rejected'),
        t('post_review', 'approved'),
        t('maintenance', 'impact', 'approved'),
        t('maintenance', 'rejected', 'rejected'),
        {
          from: 'impact',
          to: 'operations',
          condition: { field: 'context.production_impact', op: 'in', value: ['high', 'critical'] },
          priority: 1,
        },
        t('impact', 'approved', 'default'),
        t('operations', 'approved', 'approved'),
        t('operations', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 24, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'QUALITY_DISPOSITION',
    'Quality deviation / disposition',
    'quality',
    'Quality approves while production reviews in parallel; critical deviations also need the plant manager.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        { key: 'split', type: 'parallel_split', name: 'Quality and production', config: {} },
        approval('quality', 'Quality manager', [role('quality_manager')]),
        {
          key: 'production',
          type: 'review',
          name: 'Production review',
          config: {
            mode: 'any',
            assignees: [role('supervisor')],
            due_hours: 24,
            escalation_policy: 'STANDARD_APPROVAL',
          },
        },
        { key: 'join', type: 'parallel_join', name: 'Both done', config: {} },
        { key: 'critical', type: 'condition', name: 'Critical?', config: {} },
        approval('plant', 'Plant manager', [role('factory_manager')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'split'),
        t('split', 'quality'),
        t('split', 'production'),
        t('quality', 'join', 'approved'),
        t('quality', 'rejected', 'rejected'),
        t('production', 'join', 'approved'),
        t('production', 'rejected', 'rejected'),
        t('join', 'critical'),
        {
          from: 'critical',
          to: 'plant',
          condition: { field: 'context.severity', op: 'eq', value: 'critical' },
          priority: 1,
        },
        t('critical', 'approved', 'default'),
        t('plant', 'approved', 'approved'),
        t('plant', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 24, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'PLAN_APPROVAL',
    'Production plan / schedule revision approval',
    'planning',
    'The scheduling supervisor approves plans and schedule revisions; urgent revisions and changes touching many orders also need the plant manager.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('scheduling', 'Scheduling supervisor', [role('scheduling_supervisor')], {
          due_hours: 8,
        }),
        { key: 'major', type: 'condition', name: 'Urgent or wide?', config: {} },
        approval('plant', 'Plant manager', [role('plant_manager')], { due_hours: 8 }),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'scheduling'),
        t('scheduling', 'major', 'approved'),
        t('scheduling', 'rejected', 'rejected'),
        {
          from: 'major',
          to: 'plant',
          condition: {
            any: [
              {
                field: 'context.revision_type',
                op: 'in',
                value: ['urgent_order', 'priority_change'],
              },
              { field: 'context.affected_orders', op: 'gte', value: 10 },
            ],
          },
          priority: 1,
        },
        t('major', 'approved', 'default'),
        t('plant', 'approved', 'approved'),
        t('plant', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 8, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'PRODUCTION_CHANGE',
    'Production change request',
    'production_change',
    'Production (scheduling supervisor) approves; high-risk changes also need the operations manager.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('production', 'Production manager', [role('scheduling_supervisor')]),
        { key: 'risky', type: 'condition', name: 'High risk?', config: {} },
        approval('operations', 'Operations manager', [role('factory_manager')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'production'),
        t('production', 'risky', 'approved'),
        t('production', 'rejected', 'rejected'),
        {
          from: 'risky',
          to: 'operations',
          condition: { field: 'context.risk', op: 'in', value: ['high', 'critical'] },
          priority: 1,
        },
        t('risky', 'approved', 'default'),
        t('operations', 'approved', 'approved'),
        t('operations', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 24, require_execution: true, allow_withdraw: true },
    },
  ),
  tpl(
    'EXCEPTION_RESPONSE',
    'Exception response approval',
    'exception',
    'Approval of the response to an operational exception (scrap, rework, deviation, extra cost): the operations manager approves; critical exceptions also need the plant manager.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('operations', 'Operations manager', [role('factory_manager')], {
          escalation_policy: 'CRITICAL_APPROVAL',
          due_hours: 8,
        }),
        { key: 'critical', type: 'condition', name: 'Critical?', config: {} },
        approval('plant', 'Plant manager', [role('plant_manager')], {
          escalation_policy: 'CRITICAL_APPROVAL',
          due_hours: 8,
        }),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'operations'),
        t('operations', 'critical', 'approved'),
        t('operations', 'rejected', 'rejected'),
        {
          from: 'critical',
          to: 'plant',
          condition: { field: 'context.severity', op: 'eq', value: 'critical' },
          priority: 1,
        },
        t('critical', 'approved', 'default'),
        t('plant', 'approved', 'approved'),
        t('plant', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 8, require_execution: false, allow_withdraw: true },
    },
  ),
  tpl(
    'GENERAL_APPROVAL',
    'General single approval',
    'general',
    'One approval by the department manager of the plant.',
    {
      nodes: [
        { key: 'start', type: 'start', config: {} },
        approval('manager', 'Department manager', [role('department_manager')]),
        end('approved', 'approved'),
        end('rejected', 'rejected'),
      ],
      transitions: [
        t('start', 'manager'),
        t('manager', 'approved', 'approved'),
        t('manager', 'rejected', 'rejected'),
      ],
      settings: { default_due_hours: 48, require_execution: false, allow_withdraw: true },
    },
  ),
];

export const templateOf = (code: string) => TEMPLATES.find((x) => x.code === code) ?? null;
