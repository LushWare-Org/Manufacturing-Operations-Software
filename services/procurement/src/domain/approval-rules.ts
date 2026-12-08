/**
 * Approval rule resolution (plan §4.5): a rule applies when every condition it sets matches the
 * request context and the base amount is in [min, max). Among the candidates the lowest priority
 * number wins, then the rule with the most conditions (most specific), then the code. No candidate
 * → the policy default for the subject.
 */
import type { ProcurementApprovalSubject, PurchaseType, SupplierRisk } from '@mom/contracts';
import { D } from './money';

export interface RuleRow {
  id: string;
  code: string;
  subject_type: ProcurementApprovalSubject;
  site_id: string | null;
  department_id: string | null;
  category_id: string | null;
  procurement_type: PurchaseType | null;
  is_emergency: boolean | null;
  supplier_risk: SupplierRisk | null;
  min_amount: string;
  max_amount: string | null;
  required_levels: number;
  priority: number;
  status: string;
}

export interface ApprovalContext {
  subject_type: ProcurementApprovalSubject;
  amount_base: string;
  site_id: string | null;
  department_id: string | null;
  /** Categories on the document's lines: a category rule matches when any line has it. */
  category_ids: readonly string[];
  procurement_type: PurchaseType | null;
  is_emergency: boolean;
  supplier_risk: SupplierRisk | null;
}

export function ruleMatches(r: RuleRow, c: ApprovalContext): boolean {
  if (r.status !== 'active' || r.subject_type !== c.subject_type) return false;
  if (r.site_id && r.site_id !== c.site_id) return false;
  if (r.department_id && r.department_id !== c.department_id) return false;
  if (r.category_id && !c.category_ids.includes(r.category_id)) return false;
  if (r.procurement_type && r.procurement_type !== c.procurement_type) return false;
  if (r.is_emergency !== null && r.is_emergency !== c.is_emergency) return false;
  if (r.supplier_risk && r.supplier_risk !== c.supplier_risk) return false;
  const amount = D(c.amount_base);
  if (amount.lessThan(D(r.min_amount))) return false;
  if (r.max_amount !== null && amount.greaterThanOrEqualTo(D(r.max_amount))) return false;
  return true;
}

const specificity = (r: RuleRow) =>
  [r.site_id, r.department_id, r.category_id, r.procurement_type, r.supplier_risk].filter(Boolean)
    .length + (r.is_emergency !== null ? 1 : 0);

export function resolveRule(rules: readonly RuleRow[], c: ApprovalContext): RuleRow | null {
  const candidates = rules.filter((r) => ruleMatches(r, c));
  candidates.sort(
    (a, b) =>
      a.priority - b.priority || specificity(b) - specificity(a) || a.code.localeCompare(b.code),
  );
  return candidates[0] ?? null;
}
