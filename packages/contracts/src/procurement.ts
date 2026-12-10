/**
 * Procurement Management contract (docs/DEV_SECTIONS/H-procurement-management.md): supplier master,
 * purchase requisitions and demand signals, RFQs and quotations with comparison and awards,
 * rule-based approvals, purchase orders with amendments and confirmations, supplier deliveries,
 * goods receipts with the inventory posting contract, history and reports. Served by
 * procurement-service under /api/v1/procurement.
 *
 * Request bodies, list queries and event payloads are Zod schemas; response views are TypeScript
 * interfaces (the service builds them, the web reads them). Quantities, prices, rates and money are
 * exact decimals: accepted as JSON numbers or strings, always returned as strings.
 */
import { z } from 'zod';
import { ApprovalEngine, Decimal, IsoDate, IsoDateTime, Uuid } from './common';

const Code = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Letters, digits, dot, dash and underscore');
const Name = z.string().trim().min(1).max(200);
const Title = z.string().trim().min(1).max(300);
const Text = z.string().max(8000);
const Reason = z.string().trim().max(1000);
const RequiredReason = z.string().trim().min(1, 'A reason is required').max(1000);
const Positive = Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero');
const NonNegative = Decimal.refine((v) => Number(v) >= 0, 'Must not be negative');
const Percent = Decimal.refine((v) => Number(v) >= 0 && Number(v) <= 100, 'Between 0 and 100');
const Currency = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. USD');
const Limit = (max = 200, def = 50) => z.coerce.number().int().min(1).max(max).default(def);
const Bool = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => v === true || v === 'true');
const Attributes = z.record(z.string(), z.unknown());
const Email = z.email().max(200);

/** Exchange rate to the base currency: up to 10 integer digits and 10 decimals. */
export const Rate = z
  .union([z.number().finite(), z.string().trim()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,10}(\.\d{1,10})?$/, 'A positive number with at most 10 decimals')
      .refine((v) => Number(v) > 0, 'Must be greater than zero'),
  );

// -- enums ---------------------------------------------------------------------------------------
export const SupplierStatus = z.enum([
  'prospect',
  'under_evaluation',
  'pending_approval',
  'approved',
  'active',
  'on_hold',
  'suspended',
  'inactive',
]);
export type SupplierStatus = z.infer<typeof SupplierStatus>;
/** Suppliers that may receive awards and purchase orders. */
export const ORDERABLE_SUPPLIER: readonly SupplierStatus[] = ['approved', 'active'];
export const SupplierRisk = z.enum(['low', 'medium', 'high']);
export type SupplierRisk = z.infer<typeof SupplierRisk>;
export const SUPPLIER_ACTIONS = [
  'start-evaluation',
  'submit',
  'activate',
  'hold',
  'release-hold',
  'suspend',
  'requalify',
  'deactivate',
  'reactivate',
] as const;
export type SupplierAction = (typeof SUPPLIER_ACTIONS)[number];

export const PurchaseType = z.enum(['standard', 'emergency', 'capital', 'service', 'spare_parts']);
export type PurchaseType = z.infer<typeof PurchaseType>;
export const ProcurementPriority = z.enum(['low', 'normal', 'high', 'urgent']);
export type ProcurementPriority = z.infer<typeof ProcurementPriority>;
export const RequisitionStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'returned',
  'partially_ordered',
  'fully_ordered',
  'cancelled',
  'closed',
]);
export type RequisitionStatus = z.infer<typeof RequisitionStatus>;
export const RequisitionSource = z.enum([
  'manual',
  'inventory_reorder',
  'production_shortage',
  'maintenance_shortage',
  'operational_request',
]);
export type RequisitionSource = z.infer<typeof RequisitionSource>;
export const RequisitionLineStatus = z.enum([
  'open',
  'partially_ordered',
  'ordered',
  'cancelled',
  'closed',
]);
export type RequisitionLineStatus = z.infer<typeof RequisitionLineStatus>;
export const DemandSource = z.enum([
  'inventory_reorder',
  'production_shortage',
  'maintenance_shortage',
  'other_shortage',
]);
export type DemandSource = z.infer<typeof DemandSource>;
export const DemandStatus = z.enum(['open', 'converted', 'dismissed']);
export type DemandStatus = z.infer<typeof DemandStatus>;

export const RfqStatus = z.enum(['draft', 'sent', 'closed', 'awarded', 'cancelled']);
export type RfqStatus = z.infer<typeof RfqStatus>;
export const RfqSupplierStatus = z.enum([
  'invited',
  'sent',
  'responded',
  'declined',
  'no_response',
]);
export type RfqSupplierStatus = z.infer<typeof RfqSupplierStatus>;
export const QuotationStatus = z.enum([
  'received',
  'evaluated',
  'selected',
  'not_selected',
  'superseded',
  'withdrawn',
]);
export type QuotationStatus = z.infer<typeof QuotationStatus>;
export const QuotationSource = z.enum(['manual_entry', 'document', 'portal']);
export const QuoteCompliance = z.enum(['compliant', 'partial', 'non_compliant']);
export type QuoteCompliance = z.infer<typeof QuoteCompliance>;
export const ChargeType = z.enum([
  'freight',
  'insurance',
  'packaging',
  'customs',
  'handling',
  'other',
]);
export type ChargeType = z.infer<typeof ChargeType>;
export const SelectionBasis = z.enum([
  'best_value',
  'lowest_price',
  'technical',
  'single_source',
  'emergency',
  'other',
]);
export type SelectionBasis = z.infer<typeof SelectionBasis>;
export const SourcingDecisionStatus = z.enum([
  'pending_approval',
  'approved',
  'rejected',
  'cancelled',
]);
export type SourcingDecisionStatus = z.infer<typeof SourcingDecisionStatus>;
export const Recommendation = z.enum(['recommended', 'acceptable', 'not_recommended']);
/** Comparison criteria; weights are configured in the policy. */
export const ComparisonCriterion = z.enum([
  'price',
  'lead_time',
  'delivery_performance',
  'quality',
  'payment_terms',
  'warranty',
  'compliance',
]);
export type ComparisonCriterion = z.infer<typeof ComparisonCriterion>;

export const ProcurementApprovalSubject = z.enum([
  'requisition',
  'supplier',
  'sourcing_decision',
  'purchase_order',
  'po_amendment',
  'po_cancellation',
]);
export type ProcurementApprovalSubject = z.infer<typeof ProcurementApprovalSubject>;
export const ProcurementApprovalStatus = z.enum([
  'pending',
  'approved',
  'rejected',
  'changes_requested',
  'cancelled',
]);
export type ProcurementApprovalStatus = z.infer<typeof ProcurementApprovalStatus>;

export const PurchaseOrderStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'issued',
  'acknowledged',
  'partially_confirmed',
  'confirmed',
  'partially_received',
  'received',
  'on_hold',
  'cancelled',
  'closed',
]);
export type PurchaseOrderStatus = z.infer<typeof PurchaseOrderStatus>;
export const PoLineStatus = z.enum([
  'open',
  'partially_received',
  'received',
  'cancelled',
  'closed',
]);
export type PoLineStatus = z.infer<typeof PoLineStatus>;
export const PoSource = z.enum(['requisition', 'sourcing_decision', 'manual']);
export type PoSource = z.infer<typeof PoSource>;
export const SourcingException = z.enum(['single_source', 'emergency', 'framework', 'other']);
export type SourcingException = z.infer<typeof SourcingException>;
export const RevisionStatus = z.enum(['pending_approval', 'applied', 'rejected', 'cancelled']);
export type RevisionStatus = z.infer<typeof RevisionStatus>;
export const ConfirmationKind = z.enum(['acknowledgement', 'confirmation', 'rejection']);
export type ConfirmationKind = z.infer<typeof ConfirmationKind>;

export const DeliveryStatus = z.enum([
  'expected',
  'shipped',
  'in_transit',
  'arrived',
  'partially_received',
  'received',
  'cancelled',
]);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;
export const DeliveryEventType = z.enum([
  'shipped',
  'in_transit',
  'customs',
  'out_for_delivery',
  'arrived',
  'delayed',
  'eta_changed',
  'note',
]);
export type DeliveryEventType = z.infer<typeof DeliveryEventType>;
export const TransportMode = z.enum(['road', 'rail', 'sea', 'air', 'courier', 'pickup', 'other']);
export const DiscrepancyType = z.enum([
  'short_shipment',
  'over_shipment',
  'damaged',
  'missing',
  'wrong_item',
  'quality_rejection',
  'late_delivery',
  'documentation',
  'other',
]);
export type DiscrepancyType = z.infer<typeof DiscrepancyType>;
export const DiscrepancyStatus = z.enum(['open', 'resolved', 'cancelled']);
export type DiscrepancyStatus = z.infer<typeof DiscrepancyStatus>;
export const DiscrepancyResolution = z.enum([
  'replacement',
  'credit_note',
  'return_to_supplier',
  'accepted',
  'written_off',
  'other',
]);
export type DiscrepancyResolution = z.infer<typeof DiscrepancyResolution>;

export const GoodsReceiptStatus = z.enum([
  'draft',
  'validated',
  'posting',
  'posted',
  'posting_failed',
  'reversal_pending',
  'reversed',
  'cancelled',
]);
export type GoodsReceiptStatus = z.infer<typeof GoodsReceiptStatus>;
export const RejectedReceiptHandling = z.enum(['not_received', 'post_as_rejected']);
export type RejectedReceiptHandling = z.infer<typeof RejectedReceiptHandling>;

export const CommunicationChannel = z.enum([
  'email',
  'phone',
  'meeting',
  'portal',
  'letter',
  'other',
]);
export const CommunicationDirection = z.enum(['inbound', 'outbound']);
export const RelatedDocument = z.enum([
  'rfq',
  'quotation',
  'purchase_order',
  'delivery',
  'goods_receipt',
  'discrepancy',
]);
export type RelatedDocument = z.infer<typeof RelatedDocument>;
export const ContactRole = z.enum(['sales', 'accounts', 'logistics', 'quality', 'technical']);
export const AddressType = z.enum(['registered', 'billing', 'shipping', 'remit_to', 'plant']);
export type AddressType = z.infer<typeof AddressType>;
export const CertificationType = z.enum([
  'iso_9001',
  'iso_14001',
  'iatf_16949',
  'as9100',
  'iso_45001',
  'halal',
  'food_safety',
  'other',
]);
export const SupplierCertificationStatus = z.enum(['valid', 'expired', 'revoked']);
export const SupplierQualificationType = z.enum(['initial', 'requalification', 'audit']);
export const SupplierQualificationResult = z.enum(['qualified', 'conditional', 'not_qualified']);
export type SupplierQualificationResult = z.infer<typeof SupplierQualificationResult>;
export const TermType = z.enum(['payment', 'delivery']);
export type TermType = z.infer<typeof TermType>;
export const ProcurementCatalogStatus = z.enum(['active', 'inactive']);
export type ProcurementCatalogStatus = z.infer<typeof ProcurementCatalogStatus>;

// -- shared view fragments -----------------------------------------------------------------------
export interface CodeName {
  id: string;
  code: string;
  name: string;
}
export interface EmployeeView {
  id: string;
  employee_number: string;
  display_name: string;
}
export interface Transition {
  id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  from_state: string | null;
  to_state: string;
  reason: string | null;
  actor_id: string;
  occurred_at: string;
}

// -- policy and configuration --------------------------------------------------------------------
export const ApprovalDefaultLevels = z.object({
  requisition: z.number().int().min(0).max(3),
  supplier: z.number().int().min(0).max(3),
  sourcing_decision: z.number().int().min(0).max(3),
  purchase_order: z.number().int().min(0).max(3),
  po_amendment: z.number().int().min(0).max(3),
  po_cancellation: z.number().int().min(0).max(3),
});
export const ComparisonWeights = z.partialRecord(ComparisonCriterion, z.number().min(0).max(100));
export type ComparisonWeights = z.infer<typeof ComparisonWeights>;

export const ProcurementPolicyBody = z.strictObject({
  base_currency: Currency,
  allow_non_catalog_items: z.boolean(),
  require_qualified_supplier: z.boolean(),
  allow_prospect_in_rfq: z.boolean(),
  min_quotations: z.number().int().min(1).max(10),
  rfq_required_above: NonNegative.nullable(),
  compare_including_tax: z.boolean(),
  comparison_weights: ComparisonWeights,
  approval_default_levels: ApprovalDefaultLevels,
  sod_requester_cannot_approve: z.boolean(),
  sod_buyer_cannot_approve: z.boolean(),
  approval_due_hours: z.number().int().min(1).max(720),
  amendment_reapproval_threshold_percent: Percent,
  over_delivery_tolerance_percent: Percent,
  rejected_receipt_handling: RejectedReceiptHandling,
  auto_requisition_from_signals: z.boolean(),
  posting_retry_minutes: z.number().int().min(1).max(1440),
  posting_max_attempts: z.number().int().min(1).max(50),
  on_time_baseline: z.enum(['original_promised', 'latest_confirmed']),
  on_time_tolerance_days: z.number().int().min(0).max(60),
  /** Where approvals are decided (J §13.1); kept when omitted. */
  approval_engine: ApprovalEngine.optional(),
});
export type ProcurementPolicyBody = z.input<typeof ProcurementPolicyBody>;
export type ProcurementPolicy = Omit<z.output<typeof ProcurementPolicyBody>, 'approval_engine'> & {
  approval_engine: ApprovalEngine;
  version: number;
  updated_at: string | null;
};

export const CreateCategoryBody = z.strictObject({
  code: Code,
  name: Name,
  description: Text.nullish(),
  parent_id: Uuid.nullish(),
  item_types: z.array(z.string().max(30)).max(10).default([]),
});
export const UpdateCategoryBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullish(),
  parent_id: Uuid.nullish(),
  item_types: z.array(z.string().max(30)).max(10).optional(),
  status: ProcurementCatalogStatus.optional(),
});
export interface PurchaseCategory {
  id: string;
  code: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  item_types: string[];
  status: ProcurementCatalogStatus;
  version: number;
}

export const CreateTermBody = z.strictObject({
  term_type: TermType,
  code: Code,
  name: Name,
  description: Text.nullish(),
  net_days: z.number().int().min(0).max(365).nullish(),
  incoterm: z.string().trim().max(10).nullish(),
});
export const UpdateTermBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullish(),
  net_days: z.number().int().min(0).max(365).nullish(),
  incoterm: z.string().trim().max(10).nullish(),
  status: ProcurementCatalogStatus.optional(),
});
export interface CommercialTerm {
  id: string;
  term_type: TermType;
  code: string;
  name: string;
  description: string | null;
  net_days: number | null;
  incoterm: string | null;
  status: ProcurementCatalogStatus;
  version: number;
}

export const CreateTaxCodeBody = z.strictObject({ code: Code, name: Name, rate_percent: Percent });
export const UpdateTaxCodeBody = z.strictObject({
  name: Name.optional(),
  rate_percent: Percent.optional(),
  status: ProcurementCatalogStatus.optional(),
});
export interface TaxCode {
  id: string;
  code: string;
  name: string;
  rate_percent: string;
  status: ProcurementCatalogStatus;
  version: number;
}

export const CreateExchangeRateBody = z.strictObject({
  currency_code: Currency,
  rate_to_base: Rate,
  valid_from: IsoDate,
  source: z.string().trim().max(100).nullish(),
});
export interface ExchangeRate {
  id: string;
  currency_code: string;
  rate_to_base: string;
  valid_from: string;
  source: string | null;
  created_at: string;
}

export const ApprovalRuleBody = z.strictObject({
  code: Code,
  name: Name,
  subject_type: ProcurementApprovalSubject,
  site_id: Uuid.nullish(),
  department_id: Uuid.nullish(),
  category_id: Uuid.nullish(),
  procurement_type: PurchaseType.nullish(),
  is_emergency: z.boolean().nullish(),
  supplier_risk: SupplierRisk.nullish(),
  min_amount: NonNegative.default('0'),
  max_amount: NonNegative.nullish(),
  required_levels: z.number().int().min(0).max(3),
  priority: z.number().int().min(1).max(999).default(100),
});
export const UpdateApprovalRuleBody = z.strictObject({
  name: Name.optional(),
  site_id: Uuid.nullish(),
  department_id: Uuid.nullish(),
  category_id: Uuid.nullish(),
  procurement_type: PurchaseType.nullish(),
  is_emergency: z.boolean().nullish(),
  supplier_risk: SupplierRisk.nullish(),
  min_amount: NonNegative.optional(),
  max_amount: NonNegative.nullish(),
  required_levels: z.number().int().min(0).max(3).optional(),
  priority: z.number().int().min(1).max(999).optional(),
  status: ProcurementCatalogStatus.optional(),
});
export interface ApprovalRule {
  id: string;
  code: string;
  name: string;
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
  status: ProcurementCatalogStatus;
  version: number;
}
export const ApprovalRuleResolveQuery = z.object({
  subject_type: ProcurementApprovalSubject,
  amount: NonNegative.default('0'),
  site_id: Uuid.optional(),
  department_id: Uuid.optional(),
  category_id: Uuid.optional(),
  procurement_type: PurchaseType.optional(),
  is_emergency: Bool.optional(),
  supplier_risk: SupplierRisk.optional(),
});
export interface ApprovalRuleResolution {
  rule: ApprovalRule | null;
  required_levels: number;
  source: 'rule' | 'policy_default';
}

export const ApprovalAuthorityBody = z.strictObject({
  user_id: Uuid,
  subject_types: z.array(ProcurementApprovalSubject).min(1),
  site_id: Uuid.nullish(),
  max_amount: NonNegative,
  notes: Text.nullish(),
});
export const UpdateApprovalAuthorityBody = z.strictObject({
  subject_types: z.array(ProcurementApprovalSubject).min(1).optional(),
  max_amount: NonNegative.optional(),
  notes: Text.nullish(),
  status: ProcurementCatalogStatus.optional(),
});
export interface ApprovalAuthority {
  id: string;
  user_id: string;
  employee: EmployeeView | null;
  subject_types: ProcurementApprovalSubject[];
  site_id: string | null;
  max_amount: string;
  notes: string | null;
  status: ProcurementCatalogStatus;
  version: number;
}

export const CreateProcurementDelegationBody = z.strictObject({
  delegator_user_id: Uuid.optional(),
  delegate_user_id: Uuid,
  subject_types: z.array(ProcurementApprovalSubject).default([]),
  site_id: Uuid.nullish(),
  valid_from: IsoDateTime,
  valid_to: IsoDateTime,
  reason: Reason.nullish(),
});
export interface ProcurementDelegation {
  id: string;
  delegator_user_id: string;
  delegate_user_id: string;
  subject_types: ProcurementApprovalSubject[];
  site_id: string | null;
  valid_from: string;
  valid_to: string;
  reason: string | null;
  status: 'active' | 'revoked';
  created_at: string;
}

// -- suppliers -----------------------------------------------------------------------------------
const SupplierFields = {
  legal_name: Name,
  trading_name: Name.nullish(),
  registration_number: z.string().trim().max(60).nullish(),
  tax_id: z.string().trim().max(60).nullish(),
  website: z.string().trim().max(300).nullish(),
  email: Email.nullish(),
  phone: z.string().trim().max(40).nullish(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}$/, 'ISO 3166 alpha-2')
    .nullish(),
  risk_level: SupplierRisk.default('medium'),
  currency_code: Currency.nullish(),
  currencies: z.array(Currency).max(20).default([]),
  payment_term_id: Uuid.nullish(),
  delivery_term_id: Uuid.nullish(),
  standard_lead_time_days: z.number().int().min(0).max(730).nullish(),
  min_order_value: NonNegative.nullish(),
  delivery_regions: z.string().trim().max(500).nullish(),
  notes: Text.nullish(),
  attributes: Attributes.default({}),
};
export const CreateSupplierBody = z.strictObject({
  code: Code,
  ...SupplierFields,
  category_ids: z.array(Uuid).max(50).default([]),
});
export type CreateSupplierBody = z.input<typeof CreateSupplierBody>;
export const UpdateSupplierBody = z.strictObject({
  legal_name: Name.optional(),
  trading_name: Name.nullish(),
  registration_number: z.string().trim().max(60).nullish(),
  tax_id: z.string().trim().max(60).nullish(),
  website: z.string().trim().max(300).nullish(),
  email: Email.nullish(),
  phone: z.string().trim().max(40).nullish(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}$/)
    .nullish(),
  risk_level: SupplierRisk.optional(),
  currency_code: Currency.nullish(),
  currencies: z.array(Currency).max(20).optional(),
  payment_term_id: Uuid.nullish(),
  delivery_term_id: Uuid.nullish(),
  standard_lead_time_days: z.number().int().min(0).max(730).nullish(),
  min_order_value: NonNegative.nullish(),
  delivery_regions: z.string().trim().max(500).nullish(),
  notes: Text.nullish(),
  attributes: Attributes.optional(),
});
export const SupplierActionBody = z.strictObject({ reason: Reason.nullish() });

export const SupplierListQuery = z.object({
  status: z.string().optional(),
  category_id: Uuid.optional(),
  risk_level: SupplierRisk.optional(),
  orderable: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type SupplierListQuery = z.input<typeof SupplierListQuery>;

export interface Supplier {
  id: string;
  code: string;
  legal_name: string;
  trading_name: string | null;
  status: SupplierStatus;
  risk_level: SupplierRisk;
  country_code: string | null;
  email: string | null;
  phone: string | null;
  currency_code: string | null;
  categories: CodeName[];
  certifications_expiring: number;
  last_order_at: string | null;
  version: number;
}

export const SupplierContactBody = z.strictObject({
  name: Name,
  job_title: z.string().trim().max(200).nullish(),
  email: Email.nullish(),
  phone: z.string().trim().max(40).nullish(),
  mobile: z.string().trim().max(40).nullish(),
  is_primary: z.boolean().default(false),
  roles: z.array(ContactRole).max(5).default([]),
});
export const UpdateSupplierContactBody = z.strictObject({
  name: Name.optional(),
  job_title: z.string().trim().max(200).nullish(),
  email: Email.nullish(),
  phone: z.string().trim().max(40).nullish(),
  mobile: z.string().trim().max(40).nullish(),
  is_primary: z.boolean().optional(),
  roles: z.array(ContactRole).max(5).optional(),
  status: ProcurementCatalogStatus.optional(),
});
export interface SupplierContact {
  id: string;
  supplier_id: string;
  name: string;
  job_title: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  is_primary: boolean;
  roles: string[];
  status: ProcurementCatalogStatus;
  version: number;
}

export const SupplierAddressBody = z.strictObject({
  address_type: AddressType,
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).nullish(),
  city: z.string().trim().min(1).max(100),
  region: z.string().trim().max(100).nullish(),
  postal_code: z.string().trim().max(20).nullish(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}$/),
  is_primary: z.boolean().default(false),
});
export const UpdateSupplierAddressBody = z.strictObject({
  line1: z.string().trim().min(1).max(200).optional(),
  line2: z.string().trim().max(200).nullish(),
  city: z.string().trim().min(1).max(100).optional(),
  region: z.string().trim().max(100).nullish(),
  postal_code: z.string().trim().max(20).nullish(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  is_primary: z.boolean().optional(),
  status: ProcurementCatalogStatus.optional(),
});
export interface SupplierAddress {
  id: string;
  supplier_id: string;
  address_type: AddressType;
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postal_code: string | null;
  country_code: string;
  is_primary: boolean;
  status: ProcurementCatalogStatus;
  version: number;
}

export const SupplierCategoryBody = z.strictObject({
  category_id: Uuid,
  is_preferred: z.boolean().default(false),
});

export const SupplierItemBody = z.strictObject({
  item_id: Uuid.nullish(),
  category_id: Uuid.nullish(),
  supplier_item_code: z.string().trim().min(1).max(60),
  description: z.string().trim().max(500).nullish(),
  uom: z.string().trim().min(1).max(10),
  min_order_quantity: NonNegative.nullish(),
  order_multiple: Positive.nullish(),
  lead_time_days: z.number().int().min(0).max(730).nullish(),
  unit_price: NonNegative.nullish(),
  currency_code: Currency.nullish(),
  price_valid_from: IsoDate.nullish(),
  price_valid_to: IsoDate.nullish(),
  is_preferred: z.boolean().default(false),
  notes: Text.nullish(),
});
export const UpdateSupplierItemBody = z.strictObject({
  category_id: Uuid.nullish(),
  description: z.string().trim().max(500).nullish(),
  uom: z.string().trim().min(1).max(10).optional(),
  min_order_quantity: NonNegative.nullish(),
  order_multiple: Positive.nullish(),
  lead_time_days: z.number().int().min(0).max(730).nullish(),
  unit_price: NonNegative.nullish(),
  currency_code: Currency.nullish(),
  price_valid_from: IsoDate.nullish(),
  price_valid_to: IsoDate.nullish(),
  is_preferred: z.boolean().optional(),
  notes: Text.nullish(),
  status: ProcurementCatalogStatus.optional(),
});
export interface SupplierItem {
  id: string;
  supplier_id: string;
  supplier: CodeName | null;
  item: CodeName | null;
  category: CodeName | null;
  supplier_item_code: string;
  description: string | null;
  uom: string;
  min_order_quantity: string | null;
  order_multiple: string | null;
  lead_time_days: number | null;
  unit_price: string | null;
  currency_code: string | null;
  price_valid_from: string | null;
  price_valid_to: string | null;
  is_preferred: boolean;
  status: ProcurementCatalogStatus;
  notes: string | null;
  version: number;
}
export const SupplierItemQuery = z.object({
  item_id: Uuid.optional(),
  supplier_id: Uuid.optional(),
  active: Bool.optional(),
});

export const SupplierCertificationBody = z.strictObject({
  cert_type: CertificationType,
  name: Name,
  certificate_number: z.string().trim().max(100).nullish(),
  issuer: z.string().trim().max(200).nullish(),
  issued_on: IsoDate.nullish(),
  expires_on: IsoDate.nullish(),
  document_id: Uuid.nullish(),
});
export const UpdateSupplierCertificationBody = z.strictObject({
  name: Name.optional(),
  certificate_number: z.string().trim().max(100).nullish(),
  issuer: z.string().trim().max(200).nullish(),
  issued_on: IsoDate.nullish(),
  expires_on: IsoDate.nullish(),
  document_id: Uuid.nullish(),
  status: SupplierCertificationStatus.optional(),
});
export interface SupplierCertification {
  id: string;
  supplier_id: string;
  cert_type: string;
  name: string;
  certificate_number: string | null;
  issuer: string | null;
  issued_on: string | null;
  expires_on: string | null;
  document_id: string | null;
  status: 'valid' | 'expired' | 'revoked';
  is_expired: boolean;
  version: number;
}

export const SupplierQualificationBody = z.strictObject({
  qualification_type: SupplierQualificationType,
  score: z.number().int().min(0).max(100).nullish(),
  result: SupplierQualificationResult,
  criteria: Attributes.default({}),
  valid_until: IsoDate.nullish(),
  notes: Text.nullish(),
});
export interface SupplierQualification {
  id: string;
  supplier_id: string;
  qualification_type: string;
  score: number | null;
  result: SupplierQualificationResult;
  criteria: Record<string, unknown>;
  valid_until: string | null;
  notes: string | null;
  evaluated_by: string;
  evaluated_at: string;
}

export const SupplierCommunicationBody = z.strictObject({
  channel: CommunicationChannel,
  direction: CommunicationDirection,
  subject: z.string().trim().min(1).max(300),
  body: Text.nullish(),
  contact_id: Uuid.nullish(),
  related_type: RelatedDocument.nullish(),
  related_id: Uuid.nullish(),
  occurred_at: IsoDateTime.nullish(),
});
export interface SupplierCommunication {
  id: string;
  supplier_id: string;
  site_id: string | null;
  channel: string;
  direction: string;
  subject: string;
  body: string | null;
  contact_id: string | null;
  related_type: RelatedDocument | null;
  related_id: string | null;
  occurred_at: string;
  recorded_by: string;
}
export const CommunicationQuery = z.object({
  supplier_id: Uuid.optional(),
  related_id: Uuid.optional(),
  limit: Limit(200, 100),
});

export interface SupplierPerformance {
  supplier_id: string;
  from: string;
  to: string;
  orders_issued: number;
  spend_base: string;
  lines_received: number;
  lines_on_time: number;
  on_time_rate: string | null;
  lines_without_date: number;
  average_lead_time_days: string | null;
  lead_time_stddev_days: string | null;
  receipts: number;
  receipts_with_discrepancy: number;
  discrepancy_rate: string | null;
  inspections: number;
  inspections_passed: number;
  quality_acceptance_rate: string | null;
  ncrs: number;
  rfq_invitations: number;
  rfq_responses: number;
  response_rate: string | null;
  awards: number;
}

export interface SupplierDetail extends Supplier {
  registration_number: string | null;
  tax_id: string | null;
  website: string | null;
  currencies: string[];
  payment_term: CodeName | null;
  delivery_term: CodeName | null;
  standard_lead_time_days: number | null;
  min_order_value: string | null;
  delivery_regions: string | null;
  notes: string | null;
  status_reason: string | null;
  approved_at: string | null;
  attributes: Record<string, unknown>;
  contacts: SupplierContact[];
  addresses: SupplierAddress[];
  category_assignments: { id: string; category: CodeName; is_preferred: boolean }[];
  certifications: SupplierCertification[];
  qualifications: SupplierQualification[];
  pending_approval: ProcurementApproval | null;
  allowed_actions: SupplierAction[];
  created_at: string;
  updated_at: string;
}

// -- demand signals ------------------------------------------------------------------------------
export interface DemandSignal {
  id: string;
  site_id: string;
  source_type: DemandSource;
  item: CodeName;
  quantity: string;
  uom: string;
  needed_by: string | null;
  reference_type: string | null;
  reference_id: string | null;
  reference_number: string | null;
  status: DemandStatus;
  requisition_id: string | null;
  requisition_number: string | null;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
  data: Record<string, unknown>;
  version: number;
}
export const DemandSignalQuery = z.object({
  site_id: Uuid.optional(),
  status: DemandStatus.optional(),
  source_type: DemandSource.optional(),
  item_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const ConvertSignalsBody = z.strictObject({
  signal_ids: z.array(Uuid).min(1).max(100),
  title: Title.nullish(),
  department_id: Uuid.nullish(),
  priority: ProcurementPriority.default('normal'),
});
export const DismissSignalBody = z.strictObject({ reason: RequiredReason });

// -- requisitions --------------------------------------------------------------------------------
export const RequisitionLineInput = z.strictObject({
  item_id: Uuid.nullish(),
  description: z.string().trim().max(500).nullish(),
  category_id: Uuid.nullish(),
  quantity: Positive,
  uom: z.string().trim().min(1).max(10).nullish(),
  needed_by: IsoDate.nullish(),
  preferred_supplier_id: Uuid.nullish(),
  specification: Text.nullish(),
  estimated_unit_price: NonNegative.nullish(),
  currency_code: Currency.nullish(),
  notes: Text.nullish(),
  source_reference_number: z.string().trim().max(60).nullish(),
});
export type RequisitionLineInput = z.input<typeof RequisitionLineInput>;

const RequisitionHeader = {
  title: Title,
  requisition_type: PurchaseType.default('standard'),
  priority: ProcurementPriority.default('normal'),
  department_id: Uuid.nullish(),
  requester_employee_id: Uuid.nullish(),
  needed_by: IsoDate.nullish(),
  justification: Text.nullish(),
  emergency_justification: Text.nullish(),
  currency_code: Currency.nullish(),
  source_type: z.enum(['manual', 'operational_request']).default('manual'),
  source_reference: z.string().trim().max(100).nullish(),
  attributes: Attributes.default({}),
};
export const CreateRequisitionBody = z.strictObject({
  site_id: Uuid,
  ...RequisitionHeader,
  lines: z.array(RequisitionLineInput).max(200).default([]),
  submit: z.boolean().default(false),
});
export type CreateRequisitionBody = z.input<typeof CreateRequisitionBody>;
export const UpdateRequisitionBody = z.strictObject({
  title: Title.optional(),
  requisition_type: PurchaseType.optional(),
  priority: ProcurementPriority.optional(),
  department_id: Uuid.nullish(),
  requester_employee_id: Uuid.nullish(),
  needed_by: IsoDate.nullish(),
  justification: Text.nullish(),
  emergency_justification: Text.nullish(),
  currency_code: Currency.optional(),
  source_reference: z.string().trim().max(100).nullish(),
  attributes: Attributes.optional(),
});
export const ReplaceRequisitionLinesBody = z.strictObject({
  lines: z.array(RequisitionLineInput).max(200),
});

export const RequisitionListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  requisition_type: PurchaseType.optional(),
  source_type: RequisitionSource.optional(),
  department_id: Uuid.optional(),
  item_id: Uuid.optional(),
  mine: Bool.optional(),
  open: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type RequisitionListQuery = z.input<typeof RequisitionListQuery>;

export interface Requisition {
  id: string;
  site_id: string;
  requisition_number: string;
  title: string;
  requisition_type: PurchaseType;
  priority: ProcurementPriority;
  status: RequisitionStatus;
  source_type: RequisitionSource;
  department: CodeName | null;
  requester: EmployeeView | null;
  requested_by: string;
  needed_by: string | null;
  currency_code: string;
  estimated_total: string;
  estimated_total_base: string;
  line_count: number;
  submitted_at: string | null;
  approved_at: string | null;
  created_at: string;
  version: number;
}
export interface RequisitionLine {
  id: string;
  requisition_id: string;
  line_no: number;
  item: CodeName | null;
  description: string | null;
  category: CodeName | null;
  quantity: string;
  uom: string;
  /** The quantity in the item's base unit (`quantity × conversion_factor`). */
  base_quantity: string;
  /** The item's base unit; the line's own unit for free-text lines. */
  base_uom: string;
  /** 1 line unit = factor × base unit, fixed when the line was saved. */
  conversion_factor: string;
  needed_by: string | null;
  preferred_supplier: CodeName | null;
  specification: string | null;
  estimated_unit_price: string | null;
  currency_code: string;
  estimated_amount: string | null;
  ordered_quantity: string;
  outstanding_quantity: string;
  status: RequisitionLineStatus;
  source_type: string | null;
  source_reference_number: string | null;
  demand_signal_id: string | null;
  notes: string | null;
  orders: { purchase_order_id: string; po_number: string; quantity: string; status: string }[];
  rfqs: { rfq_id: string; rfq_number: string; status: string }[];
}
export interface RequisitionDetail extends Requisition {
  justification: string | null;
  emergency_justification: string | null;
  source_reference: string | null;
  rejection_reason: string | null;
  return_reason: string | null;
  cancel_reason: string | null;
  close_reason: string | null;
  closed_at: string | null;
  attributes: Record<string, unknown>;
  lines: RequisitionLine[];
  approval: ProcurementApproval | null;
  allowed_actions: string[];
  updated_at: string;
}
export const OpenRequisitionLinesQuery = z.object({
  site_id: Uuid,
  item_id: Uuid.optional(),
  supplier_id: Uuid.optional(),
});
export interface OpenRequisitionLine extends RequisitionLine {
  requisition_number: string;
  requisition_title: string;
  requisition_type: PurchaseType;
  priority: ProcurementPriority;
  site_id: string;
}

// -- RFQs and quotations -------------------------------------------------------------------------
export const RfqLineInput = z.strictObject({
  requisition_line_id: Uuid.nullish(),
  item_id: Uuid.nullish(),
  description: z.string().trim().max(500).nullish(),
  quantity: Positive.optional(),
  uom: z.string().trim().min(1).max(10).nullish(),
  needed_by: IsoDate.nullish(),
  specification: Text.nullish(),
});
export type RfqLineInput = z.input<typeof RfqLineInput>;
export const CreateRfqBody = z.strictObject({
  site_id: Uuid,
  title: Title,
  requisition_id: Uuid.nullish(),
  currency_code: Currency.nullish(),
  response_due_at: IsoDateTime.nullish(),
  terms: Text.nullish(),
  notes: Text.nullish(),
  lines: z.array(RfqLineInput).max(200).default([]),
  supplier_ids: z.array(Uuid).max(50).default([]),
});
export type CreateRfqBody = z.input<typeof CreateRfqBody>;
export const UpdateRfqBody = z.strictObject({
  title: Title.optional(),
  currency_code: Currency.optional(),
  response_due_at: IsoDateTime.nullish(),
  terms: Text.nullish(),
  notes: Text.nullish(),
});
export const ReplaceRfqLinesBody = z.strictObject({ lines: z.array(RfqLineInput).min(1).max(200) });
export const InviteSuppliersBody = z.strictObject({
  supplier_ids: z.array(Uuid).min(1).max(50),
});
export const RemoveRfqSupplierBody = z.strictObject({ supplier_id: Uuid });
export const DeclineRfqBody = z.strictObject({ reason: Reason.nullish() });

export const RfqListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  supplier_id: Uuid.optional(),
  requisition_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export interface Rfq {
  id: string;
  site_id: string;
  rfq_number: string;
  title: string;
  status: RfqStatus;
  requisition_id: string | null;
  requisition_number: string | null;
  currency_code: string;
  response_due_at: string | null;
  line_count: number;
  supplier_count: number;
  quotation_count: number;
  sent_at: string | null;
  created_at: string;
  version: number;
}
export interface RfqLine {
  id: string;
  line_no: number;
  requisition_line_id: string | null;
  item: CodeName | null;
  description: string | null;
  quantity: string;
  uom: string;
  needed_by: string | null;
  specification: string | null;
  awarded_quantity: string;
}
export interface RfqSupplier {
  id: string;
  supplier: CodeName & { status: SupplierStatus };
  status: RfqSupplierStatus;
  invited_at: string;
  sent_at: string | null;
  responded_at: string | null;
  decline_reason: string | null;
  current_quotation_id: string | null;
}
export interface RfqDetail extends Rfq {
  terms: string | null;
  notes: string | null;
  closed_at: string | null;
  awarded_at: string | null;
  cancel_reason: string | null;
  lines: RfqLine[];
  suppliers: RfqSupplier[];
  quotations: Quotation[];
  decisions: SourcingDecision[];
  allowed_actions: string[];
}

export const QuotationLineInput = z.strictObject({
  rfq_line_id: Uuid,
  quantity: Positive.optional(),
  unit_price: NonNegative,
  discount_percent: Percent.default('0'),
  tax_rate_percent: Percent.default('0'),
  lead_time_days: z.number().int().min(0).max(730).nullish(),
  min_order_quantity: NonNegative.nullish(),
  is_alternative: z.boolean().default(false),
  alternative_description: z.string().trim().max(500).nullish(),
  compliance: QuoteCompliance.default('compliant'),
  comments: Text.nullish(),
});
export const QuotationChargeInput = z.strictObject({
  charge_type: ChargeType,
  description: z.string().trim().max(200).nullish(),
  amount: NonNegative,
});
export const CreateQuotationBody = z.strictObject({
  supplier_id: Uuid,
  supplier_reference: z.string().trim().max(60).nullish(),
  source: QuotationSource.default('manual_entry'),
  received_at: IsoDateTime.nullish(),
  valid_until: IsoDate.nullish(),
  currency_code: Currency,
  payment_term_id: Uuid.nullish(),
  delivery_term_id: Uuid.nullish(),
  incoterm_place: z.string().trim().max(100).nullish(),
  lead_time_days: z.number().int().min(0).max(730).nullish(),
  warranty_months: z.number().int().min(0).max(240).nullish(),
  comments: Text.nullish(),
  lines: z.array(QuotationLineInput).min(1).max(200),
  charges: z.array(QuotationChargeInput).max(20).default([]),
});
export type CreateQuotationBody = z.input<typeof CreateQuotationBody>;
export const ReviseQuotationBody = CreateQuotationBody.omit({ supplier_id: true }).extend({
  reason: RequiredReason,
});
export const WithdrawQuotationBody = z.strictObject({ reason: RequiredReason });
export const EvaluateQuotationBody = z.strictObject({
  scores: z.partialRecord(ComparisonCriterion, z.number().min(0).max(100)).default({}),
  technical_compliance: QuoteCompliance,
  recommendation: Recommendation,
  notes: Text.nullish(),
});

export interface QuotationLine {
  id: string;
  rfq_line_id: string;
  line_no: number;
  item: CodeName | null;
  description: string | null;
  quantity: string;
  uom: string;
  unit_price: string;
  discount_percent: string;
  tax_rate_percent: string;
  amount: string;
  tax_amount: string;
  lead_time_days: number | null;
  min_order_quantity: string | null;
  is_alternative: boolean;
  alternative_description: string | null;
  compliance: QuoteCompliance;
  comments: string | null;
}
export interface QuotationEvaluation {
  id: string;
  scores: Record<string, number>;
  technical_compliance: QuoteCompliance;
  total_score: string | null;
  recommendation: string;
  notes: string | null;
  evaluated_by: string;
  evaluated_at: string;
}
export interface Quotation {
  id: string;
  site_id: string;
  quotation_number: string;
  rfq_id: string | null;
  supplier: CodeName;
  revision_no: number;
  revision_of_id: string | null;
  status: QuotationStatus;
  supplier_reference: string | null;
  source: string;
  received_at: string;
  valid_until: string | null;
  is_expired: boolean;
  is_late: boolean;
  currency_code: string;
  exchange_rate: string;
  payment_term: CodeName | null;
  delivery_term: CodeName | null;
  incoterm_place: string | null;
  lead_time_days: number | null;
  warranty_months: number | null;
  comments: string | null;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charges_total: string;
  total: string;
  total_base: string;
  version: number;
}
export interface QuotationDetail extends Quotation {
  lines: QuotationLine[];
  charges: { id: string; charge_type: ChargeType; description: string | null; amount: string }[];
  evaluations: QuotationEvaluation[];
  revisions: {
    id: string;
    quotation_number: string;
    revision_no: number;
    status: string;
    total: string;
  }[];
}

export interface ComparisonCell {
  rfq_line_id: string;
  quotation_line_id: string | null;
  quantity: string | null;
  unit_price: string | null;
  unit_price_base: string | null;
  amount_base: string | null;
  lead_time_days: number | null;
  compliance: QuoteCompliance | null;
  is_alternative: boolean;
  is_lowest: boolean;
}
export interface ComparisonColumn {
  quotation_id: string;
  quotation_number: string;
  revision_no: number;
  supplier: CodeName & { status: SupplierStatus; risk_level: SupplierRisk };
  currency_code: string;
  exchange_rate: string;
  total: string;
  subtotal_base: string;
  tax_base: string;
  charges_base: string;
  landed_cost_base: string;
  lead_time_days: number | null;
  payment_term: CodeName | null;
  payment_days: number | null;
  warranty_months: number | null;
  valid_until: string | null;
  is_expired: boolean;
  compliance: QuoteCompliance;
  lines_quoted: number;
  on_time_rate: string | null;
  quality_rate: string | null;
  scores: Record<ComparisonCriterion, number | null>;
  weighted_score: string;
  evaluated_score: string | null;
  is_lowest_cost: boolean;
  is_best_score: boolean;
  orderable: boolean;
  cells: ComparisonCell[];
}
export interface QuotationComparison {
  rfq_id: string;
  base_currency: string;
  weights: Record<string, number>;
  includes_tax: boolean;
  lines: RfqLine[];
  columns: ComparisonColumn[];
  lowest_cost_quotation_id: string | null;
  best_score_quotation_id: string | null;
  computed_at: string;
}

export const SelectSupplierBody = z.strictObject({
  quotation_id: Uuid,
  lines: z
    .array(z.strictObject({ rfq_line_id: Uuid, quantity: Positive.optional() }))
    .max(200)
    .optional(),
  selection_basis: SelectionBasis,
  justification: Text.nullish(),
});
export type SelectSupplierBody = z.input<typeof SelectSupplierBody>;
export interface SourcingAward {
  id: string;
  rfq_line_id: string;
  quotation_line_id: string;
  item: CodeName | null;
  description: string | null;
  quantity: string;
  unit_price: string;
  amount: string;
  ordered_quantity: string;
}
export interface SourcingDecision {
  id: string;
  site_id: string;
  decision_number: string;
  rfq_id: string;
  rfq_number: string;
  quotation_id: string;
  quotation_number: string;
  supplier: CodeName;
  status: SourcingDecisionStatus;
  selection_basis: SelectionBasis;
  justification: string | null;
  is_lowest_cost: boolean;
  quotation_count: number;
  total_amount: string;
  currency_code: string;
  total_base: string;
  decided_by: string;
  decided_at: string;
  approved_at: string | null;
  awards: SourcingAward[];
  approval: ProcurementApproval | null;
  purchase_orders: { id: string; po_number: string; status: string }[];
  version: number;
}
export interface SourcingDecisionDetail extends SourcingDecision {
  comparison: QuotationComparison | null;
}

// -- approvals -----------------------------------------------------------------------------------
export interface ProcurementApprovalDecision {
  id: string;
  level: number;
  decision: 'approved' | 'rejected' | 'changes_requested';
  decided_by: string;
  on_behalf_of: string | null;
  comments: string | null;
  decided_at: string;
}
export interface ProcurementApproval {
  id: string;
  site_id: string | null;
  request_number: string;
  subject_type: ProcurementApprovalSubject;
  subject_id: string;
  subject_number: string;
  summary: string;
  amount: string;
  currency_code: string;
  amount_base: string;
  rule: { id: string; code: string; name: string } | null;
  required_levels: number;
  current_level: number;
  status: ProcurementApprovalStatus;
  display_status: ProcurementApprovalStatus | 'partially_approved';
  requested_by: string;
  requested_at: string;
  due_at: string | null;
  is_overdue: boolean;
  escalation_count: number;
  completed_at: string | null;
  decisions: ProcurementApprovalDecision[];
  /** For the current user: may decide the next level (permission, SoD, authority, delegation). */
  /** `workflow`: decided in Workflow & Approval (the decision commands here are refused). */
  engine: ApprovalEngine;
  can_decide: boolean;
  blocked_reason: string | null;
  version: number;
}
export const ProcurementApprovalListQuery = z.object({
  status: ProcurementApprovalStatus.optional(),
  subject_type: ProcurementApprovalSubject.optional(),
  site_id: Uuid.optional(),
  mine: Bool.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const ProcurementApprovalDecisionBody = z.strictObject({ comments: Reason.nullish() });
export const ProcurementApprovalRejectBody = z.strictObject({ comments: RequiredReason });

// -- purchase orders -----------------------------------------------------------------------------
export const PoLineInput = z.strictObject({
  item_id: Uuid.nullish(),
  description: z.string().trim().max(500).nullish(),
  category_id: Uuid.nullish(),
  supplier_item_code: z.string().trim().max(60).nullish(),
  quantity: Positive,
  uom: z.string().trim().min(1).max(10).nullish(),
  unit_price: NonNegative,
  discount_percent: Percent.default('0'),
  tax_code_id: Uuid.nullish(),
  tax_rate_percent: Percent.nullish(),
  requested_date: IsoDate.nullish(),
  notes: Text.nullish(),
  requisition_line_ids: z.array(Uuid).max(50).default([]),
});
export type PoLineInput = z.input<typeof PoLineInput>;
export const PoChargeInput = z.strictObject({
  charge_type: ChargeType,
  description: z.string().trim().max(200).nullish(),
  amount: NonNegative,
});
export const AddressSnapshot = z.strictObject({
  name: z.string().trim().max(200).nullish(),
  line1: z.string().trim().max(200).nullish(),
  line2: z.string().trim().max(200).nullish(),
  city: z.string().trim().max(100).nullish(),
  region: z.string().trim().max(100).nullish(),
  postal_code: z.string().trim().max(20).nullish(),
  country_code: z.string().trim().max(2).nullish(),
});
export type AddressSnapshot = z.infer<typeof AddressSnapshot>;

const PoHeader = {
  procurement_type: PurchaseType.default('standard'),
  is_emergency: z.boolean().default(false),
  department_id: Uuid.nullish(),
  order_date: IsoDate.nullish(),
  expected_delivery_date: IsoDate.nullish(),
  currency_code: Currency.nullish(),
  payment_term_id: Uuid.nullish(),
  delivery_term_id: Uuid.nullish(),
  incoterm_place: z.string().trim().max(100).nullish(),
  delivery_address: AddressSnapshot.nullish(),
  billing_address: AddressSnapshot.nullish(),
  terms_text: Text.nullish(),
  notes: Text.nullish(),
  sourcing_exception: SourcingException.nullish(),
  sourcing_justification: Text.nullish(),
  attributes: Attributes.default({}),
};
export const CreatePurchaseOrderBody = z.strictObject({
  site_id: Uuid,
  supplier_id: Uuid,
  ...PoHeader,
  lines: z.array(PoLineInput).max(200).default([]),
  charges: z.array(PoChargeInput).max(20).default([]),
});
export type CreatePurchaseOrderBody = z.input<typeof CreatePurchaseOrderBody>;
export const PoFromRequisitionsBody = z.strictObject({
  site_id: Uuid,
  supplier_id: Uuid,
  lines: z
    .array(
      z.strictObject({
        requisition_line_id: Uuid,
        quantity: Positive.optional(),
        unit_price: NonNegative.optional(),
        tax_code_id: Uuid.nullish(),
      }),
    )
    .min(1)
    .max(200),
  consolidate: z.boolean().default(true),
  ...PoHeader,
});
export type PoFromRequisitionsBody = z.input<typeof PoFromRequisitionsBody>;
export const PoFromAwardBody = z.strictObject({
  sourcing_decision_id: Uuid,
  ...PoHeader,
});
export type PoFromAwardBody = z.input<typeof PoFromAwardBody>;
export const UpdatePurchaseOrderBody = z.strictObject({
  procurement_type: PurchaseType.optional(),
  is_emergency: z.boolean().optional(),
  department_id: Uuid.nullish(),
  order_date: IsoDate.optional(),
  expected_delivery_date: IsoDate.nullish(),
  currency_code: Currency.optional(),
  payment_term_id: Uuid.nullish(),
  delivery_term_id: Uuid.nullish(),
  incoterm_place: z.string().trim().max(100).nullish(),
  delivery_address: AddressSnapshot.nullish(),
  billing_address: AddressSnapshot.nullish(),
  terms_text: Text.nullish(),
  notes: Text.nullish(),
  sourcing_exception: SourcingException.nullish(),
  sourcing_justification: Text.nullish(),
  attributes: Attributes.optional(),
});
export const ReplacePoLinesBody = z.strictObject({ lines: z.array(PoLineInput).min(1).max(200) });
export const ReplacePoChargesBody = z.strictObject({ charges: z.array(PoChargeInput).max(20) });
export const ConfirmPurchaseOrderBody = z.strictObject({
  kind: ConfirmationKind.default('confirmation'),
  supplier_reference: z.string().trim().max(60).nullish(),
  confirmed_at: IsoDateTime.nullish(),
  notes: Text.nullish(),
  lines: z
    .array(
      z.strictObject({
        po_line_id: Uuid,
        confirmed_quantity: NonNegative,
        confirmed_date: IsoDate,
      }),
    )
    .max(200)
    .default([]),
});
export type ConfirmPurchaseOrderBody = z.input<typeof ConfirmPurchaseOrderBody>;
export const AmendPurchaseOrderBody = z.strictObject({
  reason: RequiredReason,
  header: z
    .strictObject({
      expected_delivery_date: IsoDate.nullish(),
      payment_term_id: Uuid.nullish(),
      delivery_term_id: Uuid.nullish(),
      incoterm_place: z.string().trim().max(100).nullish(),
      delivery_address: AddressSnapshot.nullish(),
      terms_text: Text.nullish(),
      notes: Text.nullish(),
    })
    .default({}),
  lines: z
    .array(
      z.strictObject({
        po_line_id: Uuid,
        quantity: Positive.optional(),
        unit_price: NonNegative.optional(),
        discount_percent: Percent.optional(),
        tax_rate_percent: Percent.optional(),
        requested_date: IsoDate.nullish(),
      }),
    )
    .max(200)
    .default([]),
  add_lines: z.array(PoLineInput).max(50).default([]),
  charges: z.array(PoChargeInput).max(20).optional(),
});
export type AmendPurchaseOrderBody = z.input<typeof AmendPurchaseOrderBody>;
export const RequestCancellationBody = z.strictObject({
  reason: RequiredReason,
  /** Omitted: cancel the whole outstanding quantity of every line. */
  lines: z
    .array(z.strictObject({ po_line_id: Uuid, quantity: Positive }))
    .max(200)
    .optional(),
});
export type RequestCancellationBody = z.input<typeof RequestCancellationBody>;
export const PoReasonBody = z.strictObject({ reason: RequiredReason });
export const ClosePurchaseOrderBody = z.strictObject({ reason: Reason.nullish() });

export const PurchaseOrderListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  supplier_id: Uuid.optional(),
  item_id: Uuid.optional(),
  requisition_id: Uuid.optional(),
  is_emergency: Bool.optional(),
  open: Bool.optional(),
  awaiting_confirmation: Bool.optional(),
  receivable: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type PurchaseOrderListQuery = z.input<typeof PurchaseOrderListQuery>;

export interface PurchaseOrder {
  id: string;
  site_id: string;
  po_number: string;
  revision_no: number;
  status: PurchaseOrderStatus;
  supplier: CodeName;
  procurement_type: PurchaseType;
  is_emergency: boolean;
  buyer_user_id: string;
  department: CodeName | null;
  order_date: string;
  expected_delivery_date: string | null;
  currency_code: string;
  exchange_rate: string;
  total: string;
  total_base: string;
  source_type: PoSource;
  reissue_required: boolean;
  amendment_pending: boolean;
  line_count: number;
  outstanding_lines: number;
  issued_at: string | null;
  created_at: string;
  version: number;
}
export interface PurchaseOrderLine {
  id: string;
  line_no: number;
  item: CodeName | null;
  description: string | null;
  category: CodeName | null;
  supplier_item_code: string | null;
  quantity: string;
  uom: string;
  /** The quantity in the item's base unit (`quantity × conversion_factor`). */
  base_quantity: string;
  /** The item's base unit; the line's own unit for free-text lines. */
  base_uom: string;
  /** 1 line unit = factor × base unit, fixed when the line was saved. */
  conversion_factor: string;
  unit_price: string;
  discount_percent: string;
  tax_code: CodeName | null;
  tax_rate_percent: string;
  amount: string;
  tax_amount: string;
  requested_date: string | null;
  original_promised_date: string | null;
  confirmed_date: string | null;
  confirmed_quantity: string | null;
  received_quantity: string;
  accepted_quantity: string;
  rejected_quantity: string;
  cancelled_quantity: string;
  outstanding_quantity: string;
  pending_receipt_quantity: string;
  status: PoLineStatus;
  is_overdue: boolean;
  quotation_line_id: string | null;
  notes: string | null;
  requisitions: {
    requisition_line_id: string;
    requisition_id: string;
    requisition_number: string;
    line_no: number;
    quantity: string;
  }[];
  version: number;
}
export interface PurchaseOrderRevision {
  id: string;
  revision_no: number;
  kind: 'issue' | 'amendment';
  status: RevisionStatus;
  reason: string | null;
  changes: Record<string, unknown>;
  is_material: boolean;
  total_before: string | null;
  total_after: string | null;
  approval_request_id: string | null;
  created_by: string;
  created_at: string;
  applied_at: string | null;
}
export interface PurchaseOrderConfirmation {
  id: string;
  confirmation_no: number;
  kind: ConfirmationKind;
  supplier_reference: string | null;
  lines: { po_line_id: string; confirmed_quantity: string; confirmed_date: string }[];
  notes: string | null;
  confirmed_at: string;
  recorded_by: string;
}
export interface PurchaseOrderDetail extends PurchaseOrder {
  supplier_status: SupplierStatus;
  payment_term: CodeName | null;
  payment_terms_text: string | null;
  delivery_term: CodeName | null;
  delivery_terms_text: string | null;
  incoterm_place: string | null;
  delivery_address: AddressSnapshot | null;
  billing_address: AddressSnapshot | null;
  terms_text: string | null;
  notes: string | null;
  sourcing_decision: { id: string; decision_number: string; rfq_id: string } | null;
  sourcing_exception: SourcingException | null;
  sourcing_justification: string | null;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  charges_total: string;
  approved_at: string | null;
  approved_by: string | null;
  issued_by: string | null;
  acknowledged_at: string | null;
  confirmed_at: string | null;
  closed_at: string | null;
  close_reason: string | null;
  cancel_reason: string | null;
  hold_reason: string | null;
  attributes: Record<string, unknown>;
  lines: PurchaseOrderLine[];
  charges: { id: string; charge_type: ChargeType; description: string | null; amount: string }[];
  revisions: PurchaseOrderRevision[];
  confirmations: PurchaseOrderConfirmation[];
  approvals: ProcurementApproval[];
  allowed_actions: string[];
  updated_at: string;
}

// -- deliveries ----------------------------------------------------------------------------------
export const CreateDeliveryBody = z.strictObject({
  supplier_reference: z.string().trim().max(60).nullish(),
  carrier: z.string().trim().max(200).nullish(),
  transport_mode: TransportMode.nullish(),
  tracking_number: z.string().trim().max(100).nullish(),
  shipment_reference: z.string().trim().max(100).nullish(),
  estimated_ship_date: IsoDate.nullish(),
  actual_ship_date: IsoDate.nullish(),
  expected_arrival_date: IsoDate.nullish(),
  notes: Text.nullish(),
  lines: z
    .array(z.strictObject({ po_line_id: Uuid, quantity: Positive }))
    .min(1)
    .max(200),
});
export type CreateDeliveryBody = z.input<typeof CreateDeliveryBody>;
export const UpdateDeliveryTrackingBody = z.strictObject({
  carrier: z.string().trim().max(200).nullish(),
  transport_mode: TransportMode.nullish(),
  tracking_number: z.string().trim().max(100).nullish(),
  shipment_reference: z.string().trim().max(100).nullish(),
  supplier_reference: z.string().trim().max(60).nullish(),
  estimated_ship_date: IsoDate.nullish(),
  actual_ship_date: IsoDate.nullish(),
  expected_arrival_date: IsoDate.nullish(),
  notes: Text.nullish(),
});
export const RecordMilestoneBody = z.strictObject({
  event_type: DeliveryEventType,
  occurred_at: IsoDateTime.nullish(),
  location: z.string().trim().max(200).nullish(),
  description: z.string().trim().max(1000).nullish(),
  expected_arrival_date: IsoDate.nullish(),
  external_event_id: z.string().trim().max(100).nullish(),
});
export type RecordMilestoneBody = z.input<typeof RecordMilestoneBody>;
export const RecordDiscrepancyBody = z.strictObject({
  discrepancy_type: DiscrepancyType,
  po_line_id: Uuid.nullish(),
  quantity: NonNegative.nullish(),
  description: z.string().trim().min(1).max(2000),
});
export const ResolveDiscrepancyBody = z.strictObject({
  resolution: DiscrepancyResolution,
  resolution_notes: Text.nullish(),
});
export const DeliveryListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  supplier_id: Uuid.optional(),
  purchase_order_id: Uuid.optional(),
  delayed: Bool.optional(),
  open: Bool.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export interface DeliveryEvent {
  id: string;
  event_type: DeliveryEventType;
  occurred_at: string;
  location: string | null;
  description: string | null;
  expected_arrival_date: string | null;
  external_event_id: string | null;
  recorded_by: string;
}
export interface SupplierDelivery {
  id: string;
  site_id: string;
  delivery_number: string;
  purchase_order_id: string;
  po_number: string;
  supplier: CodeName;
  status: DeliveryStatus;
  supplier_reference: string | null;
  carrier: string | null;
  transport_mode: string | null;
  tracking_number: string | null;
  shipment_reference: string | null;
  estimated_ship_date: string | null;
  actual_ship_date: string | null;
  expected_arrival_date: string | null;
  original_expected_arrival_date: string | null;
  actual_arrival_at: string | null;
  is_delayed: boolean;
  delay_days: number | null;
  created_at: string;
  version: number;
}
export interface SupplierDeliveryDetail extends SupplierDelivery {
  notes: string | null;
  lines: {
    id: string;
    po_line_id: string;
    line_no: number;
    item: CodeName | null;
    description: string | null;
    uom: string;
    quantity: string;
    received_quantity: string;
  }[];
  events: DeliveryEvent[];
  discrepancies: Discrepancy[];
  receipts: { id: string; receipt_number: string; status: GoodsReceiptStatus }[];
  allowed_actions: string[];
}
export interface Discrepancy {
  id: string;
  site_id: string;
  discrepancy_number: string;
  source: 'delivery' | 'goods_receipt';
  purchase_order_id: string;
  po_number: string;
  po_line_id: string | null;
  delivery_id: string | null;
  goods_receipt_id: string | null;
  goods_receipt_line_id: string | null;
  supplier: CodeName;
  discrepancy_type: DiscrepancyType;
  quantity: string | null;
  description: string;
  status: DiscrepancyStatus;
  resolution: DiscrepancyResolution | null;
  resolution_notes: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  version: number;
}
export const DiscrepancyListQuery = z.object({
  site_id: Uuid.optional(),
  status: DiscrepancyStatus.optional(),
  supplier_id: Uuid.optional(),
  purchase_order_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

// -- goods receipts ------------------------------------------------------------------------------
export const GoodsReceiptLineInput = z.strictObject({
  po_line_id: Uuid,
  delivery_note_quantity: NonNegative.nullish(),
  received_quantity: Positive,
  accepted_quantity: NonNegative.optional(),
  rejected_quantity: NonNegative.default('0'),
  damaged_quantity: NonNegative.default('0'),
  location_id: Uuid.nullish(),
  lot_number: z.string().trim().max(60).nullish(),
  supplier_lot_number: z.string().trim().max(100).nullish(),
  manufactured_on: IsoDate.nullish(),
  expires_on: IsoDate.nullish(),
  serial_numbers: z.array(z.string().trim().min(1).max(100)).max(1000).default([]),
  rejection_reason: z.string().trim().max(500).nullish(),
  notes: Text.nullish(),
});
export type GoodsReceiptLineInput = z.input<typeof GoodsReceiptLineInput>;
export const CreateGoodsReceiptBody = z.strictObject({
  purchase_order_id: Uuid,
  delivery_id: Uuid.nullish(),
  received_at: IsoDateTime.nullish(),
  received_by_employee_id: Uuid.nullish(),
  delivery_note_number: z.string().trim().max(60).nullish(),
  packing_list_number: z.string().trim().max(60).nullish(),
  carrier: z.string().trim().max(200).nullish(),
  notes: Text.nullish(),
  lines: z.array(GoodsReceiptLineInput).min(1).max(200),
});
export type CreateGoodsReceiptBody = z.input<typeof CreateGoodsReceiptBody>;
export const ReplaceGoodsReceiptLinesBody = z.strictObject({
  lines: z.array(GoodsReceiptLineInput).min(1).max(200),
  received_at: IsoDateTime.nullish(),
  received_by_employee_id: Uuid.nullish(),
  delivery_note_number: z.string().trim().max(60).nullish(),
  packing_list_number: z.string().trim().max(60).nullish(),
  carrier: z.string().trim().max(200).nullish(),
  notes: Text.nullish(),
});
export const ValidateGoodsReceiptBody = z.strictObject({
  over_receipt_reason: Reason.nullish(),
});
export const ReverseGoodsReceiptBody = z.strictObject({ reason: RequiredReason });
export const GoodsReceiptListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  supplier_id: Uuid.optional(),
  purchase_order_id: Uuid.optional(),
  delivery_id: Uuid.optional(),
  exceptions: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const OpenReceivingLinesQuery = z.object({
  site_id: Uuid,
  supplier_id: Uuid.optional(),
  q: z.string().max(100).optional(),
});
export interface GoodsReceipt {
  id: string;
  site_id: string;
  receipt_number: string;
  purchase_order_id: string;
  po_number: string;
  supplier: CodeName;
  delivery_id: string | null;
  delivery_number: string | null;
  status: GoodsReceiptStatus;
  received_at: string;
  delivery_note_number: string | null;
  inventory_movement_number: string | null;
  posting_error_code: string | null;
  line_count: number;
  created_at: string;
  version: number;
}
export interface GoodsReceiptLine {
  id: string;
  line_no: number;
  po_line_id: string;
  po_line_no: number;
  item: CodeName | null;
  description: string | null;
  uom: string;
  ordered_quantity: string;
  previously_received_quantity: string;
  outstanding_quantity: string;
  delivery_note_quantity: string | null;
  received_quantity: string;
  accepted_quantity: string;
  rejected_quantity: string;
  damaged_quantity: string;
  missing_quantity: string;
  location_id: string | null;
  lot_number: string | null;
  supplier_lot_number: string | null;
  manufactured_on: string | null;
  expires_on: string | null;
  serial_numbers: string[];
  unit_cost_base: string | null;
  rejection_reason: string | null;
  notes: string | null;
  tracking: string | null;
  inventory_lot_id: string | null;
  inventory_status: string | null;
  quality_result: string | null;
  quality_reference: string | null;
}
export interface GoodsReceiptDetail extends GoodsReceipt {
  received_by: EmployeeView | null;
  packing_list_number: string | null;
  carrier: string | null;
  notes: string | null;
  over_receipt_reason: string | null;
  validated_by: string | null;
  validated_at: string | null;
  posting_attempts: number;
  posting_requested_at: string | null;
  posted_at: string | null;
  inventory_movement_id: string | null;
  posting_error: string | null;
  reversal_reason: string | null;
  reversal_movement_id: string | null;
  reversal_movement_number: string | null;
  reversed_at: string | null;
  cancel_reason: string | null;
  lines: GoodsReceiptLine[];
  discrepancies: Discrepancy[];
  allowed_actions: string[];
}
export interface ReceivingLine {
  purchase_order_id: string;
  po_number: string;
  po_status: PurchaseOrderStatus;
  supplier: CodeName;
  po_line_id: string;
  line_no: number;
  item: CodeName | null;
  description: string | null;
  uom: string;
  tracking: string | null;
  quantity: string;
  accepted_quantity: string;
  outstanding_quantity: string;
  pending_receipt_quantity: string;
  due_date: string | null;
  is_overdue: boolean;
}

// -- history and reports -------------------------------------------------------------------------
export const TimelineQuery = z.object({
  type: z.enum([
    'requisition',
    'rfq',
    'quotation',
    'sourcing_decision',
    'purchase_order',
    'delivery',
    'goods_receipt',
    /** The supplier's own status history only (prospect → approved → suspended …). */
    'supplier',
  ]),
  id: Uuid,
});
export interface TimelineDocument {
  type: string;
  id: string;
  number: string;
  status: string;
  site_id: string | null;
  label: string;
}
export interface ProcurementTimelineEntry {
  at: string;
  document_type: string;
  document_id: string;
  document_number: string;
  action: string;
  from_state: string | null;
  to_state: string;
  reason: string | null;
  actor_id: string;
}
export interface ProcurementTimeline {
  root: TimelineDocument;
  documents: TimelineDocument[];
  inventory_movements: {
    receipt_number: string;
    movement_number: string;
    kind: 'receipt' | 'reversal';
  }[];
  entries: ProcurementTimelineEntry[];
}

export const PriceHistoryQuery = z.object({
  item_id: Uuid.optional(),
  supplier_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  limit: Limit(500, 200),
});
export interface PriceHistoryEntry {
  id: string;
  item: CodeName;
  supplier: CodeName;
  source: 'purchase_order' | 'quotation';
  document_number: string;
  unit_price: string;
  currency_code: string;
  unit_price_base: string;
  quantity: string;
  uom: string;
  price_date: string;
}

export const ProcurementReportQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  site_id: Uuid.optional(),
  supplier_id: Uuid.optional(),
  category_id: Uuid.optional(),
  department_id: Uuid.optional(),
  item_id: Uuid.optional(),
});
export type ProcurementReportQuery = z.input<typeof ProcurementReportQuery>;
export const REPORT_KINDS = [
  'purchase-history',
  'supplier-performance',
  'delivery-performance',
  'purchase-price-analysis',
  'procurement-expenditure',
  'requisition-cycle-time',
  'discrepancies',
] as const;
export type ProcurementReportKind = (typeof REPORT_KINDS)[number];
export interface ProcurementReport {
  report: ProcurementReportKind;
  from: string;
  to: string;
  base_currency: string;
  summary: Record<string, string | number | null>;
  columns: { key: string; label: string }[];
  rows: Record<string, string | number | null>[];
}
export const ProcurementDashboardQuery = z.object({ site_id: Uuid.optional() });
export interface ProcurementDashboard {
  base_currency: string;
  counts: {
    requisitions_total: number;
    requisitions_pending_approval: number;
    requisitions_awaiting_order: number;
    demand_signals_open: number;
    rfqs_active: number;
    quotations_to_evaluate: number;
    pos_pending_approval: number;
    pos_open: number;
    pos_awaiting_confirmation: number;
    deliveries_in_transit: number;
    deliveries_delayed: number;
    overdue_lines: number;
    receipts_to_process: number;
    posting_exceptions: number;
    approvals_overdue: number;
    discrepancies_open: number;
  };
  spend_month_base: string;
  spend_period_base: string;
  emergency_ratio: string | null;
  supplier_on_time_rate: string | null;
  supplier_quality_rate: string | null;
  spend_trend: { week: string; amount_base: string }[];
  top_suppliers: { supplier: CodeName; amount_base: string }[];
}

// -- inventory posting contract ------------------------------------------------------------------
/** One line of a goods receipt posting instruction (`reference` = goods receipt line id). */
export const ReceiptPostingLine = z.looseObject({
  reference: Uuid,
  item_id: Uuid,
  quantity: z.string(),
  uom: z.string(),
  to_location_id: Uuid,
  /** null: inventory decides (available, or inspection for inspection-on-receipt items). */
  to_status: z.enum(['rejected']).nullable(),
  lot_number: z.string().nullish(),
  lot: z
    .looseObject({
      supplier_lot_number: z.string().nullish(),
      manufactured_on: z.string().nullish(),
      expires_on: z.string().nullish(),
    })
    .nullish(),
  serial_numbers: z.array(z.string()).default([]),
  unit_cost: z.string().nullish(),
});
export type ReceiptPostingLine = z.infer<typeof ReceiptPostingLine>;

/** `data` of mom.procurement.goods_receipt.posting_requested.v1 — instruction to inventory. */
export const GoodsReceiptPostingData = z.looseObject({
  goods_receipt_id: Uuid,
  receipt_number: z.string(),
  site_id: Uuid,
  purchase_order_id: Uuid,
  po_number: z.string(),
  supplier_code: z.string(),
  supplier_name: z.string(),
  occurred_at: z.string(),
  currency_code: z.string(),
  attempt: z.number().int(),
  notes: z.string().nullish(),
  lines: z.array(ReceiptPostingLine),
});
export type GoodsReceiptPostingData = z.infer<typeof GoodsReceiptPostingData>;

/** `data` of mom.procurement.goods_receipt.reversal_requested.v1. */
export const GoodsReceiptReversalData = z.looseObject({
  goods_receipt_id: Uuid,
  receipt_number: z.string(),
  site_id: Uuid,
  movement_id: Uuid,
  reason: z.string(),
  attempt: z.number().int(),
});
export type GoodsReceiptReversalData = z.infer<typeof GoodsReceiptReversalData>;

/** `data` of mom.inventory.stock.procurement_receipt_processed.v1 — inventory's answer. */
export const ProcurementReceiptProcessedData = z.looseObject({
  goods_receipt_id: Uuid,
  kind: z.enum(['receipt', 'reversal']),
  outcome: z.enum(['posted', 'already_posted', 'reversed', 'already_reversed', 'rejected']),
  movement_id: Uuid.nullish(),
  movement_number: z.string().nullish(),
  lines: z
    .array(
      z.looseObject({
        reference: Uuid.nullish(),
        lot_id: Uuid.nullish(),
        lot_number: z.string().nullish(),
        to_status: z.string().nullish(),
      }),
    )
    .default([]),
  error_code: z.string().nullish(),
  error_message: z.string().nullish(),
});
export type ProcurementReceiptProcessedData = z.infer<typeof ProcurementReceiptProcessedData>;

/** `data` of mom.procurement.supplier.state.v1 (compacted; key = supplier id). */
export const SupplierStateData = z.object({
  supplier_id: Uuid,
  code: z.string(),
  legal_name: z.string(),
  trading_name: z.string().nullable(),
  status: SupplierStatus,
  risk_level: SupplierRisk,
  currency_code: z.string().nullable(),
  country_code: z.string().nullable(),
});
export type SupplierStateData = z.infer<typeof SupplierStateData>;

export const PROCUREMENT_EVENTS = {
  REQUISITION_CREATED: 'mom.procurement.requisition.created.v1',
  REQUISITION_SUBMITTED: 'mom.procurement.requisition.submitted.v1',
  REQUISITION_APPROVED: 'mom.procurement.requisition.approved.v1',
  REQUISITION_REJECTED: 'mom.procurement.requisition.rejected.v1',
  REQUISITION_RETURNED: 'mom.procurement.requisition.returned.v1',
  REQUISITION_CANCELLED: 'mom.procurement.requisition.cancelled.v1',
  REQUISITION_CLOSED: 'mom.procurement.requisition.closed.v1',
  SUPPLIER_STATE: 'mom.procurement.supplier.state.v1',
  SUPPLIER_CREATED: 'mom.procurement.supplier.created.v1',
  SUPPLIER_UPDATED: 'mom.procurement.supplier.updated.v1',
  SUPPLIER_STATUS_CHANGED: 'mom.procurement.supplier.status_changed.v1',
  SUPPLIER_SELECTED: 'mom.procurement.supplier.selected.v1',
  RFQ_CREATED: 'mom.procurement.rfq.created.v1',
  RFQ_SENT: 'mom.procurement.rfq.sent.v1',
  RFQ_CLOSED: 'mom.procurement.rfq.closed.v1',
  RFQ_AWARDED: 'mom.procurement.rfq.awarded.v1',
  RFQ_CANCELLED: 'mom.procurement.rfq.cancelled.v1',
  QUOTATION_RECEIVED: 'mom.procurement.quotation.received.v1',
  QUOTATION_REVISED: 'mom.procurement.quotation.revised.v1',
  QUOTATION_EVALUATED: 'mom.procurement.quotation.evaluated.v1',
  PO_CREATED: 'mom.procurement.purchase_order.created.v1',
  PO_APPROVED: 'mom.procurement.purchase_order.approved.v1',
  PO_ISSUED: 'mom.procurement.purchase_order.issued.v1',
  PO_ACKNOWLEDGED: 'mom.procurement.purchase_order.acknowledged.v1',
  PO_CONFIRMED: 'mom.procurement.purchase_order.confirmed.v1',
  PO_AMENDED: 'mom.procurement.purchase_order.amended.v1',
  PO_CANCELLED: 'mom.procurement.purchase_order.cancelled.v1',
  PO_ON_HOLD: 'mom.procurement.purchase_order.on_hold.v1',
  PO_RECEIVED: 'mom.procurement.purchase_order.received.v1',
  PO_CLOSED: 'mom.procurement.purchase_order.closed.v1',
  DELIVERY_CREATED: 'mom.procurement.delivery.created.v1',
  DELIVERY_UPDATED: 'mom.procurement.delivery.updated.v1',
  DELIVERY_DELAYED: 'mom.procurement.delivery.delayed.v1',
  DELIVERY_ARRIVED: 'mom.procurement.delivery.arrived.v1',
  GOODS_RECEIPT_CREATED: 'mom.procurement.goods_receipt.created.v1',
  GOODS_RECEIPT_VALIDATED: 'mom.procurement.goods_receipt.validated.v1',
  GOODS_RECEIPT_POSTING_REQUESTED: 'mom.procurement.goods_receipt.posting_requested.v1',
  GOODS_RECEIPT_POSTED: 'mom.procurement.goods_receipt.posted.v1',
  GOODS_RECEIPT_POSTING_FAILED: 'mom.procurement.goods_receipt.posting_failed.v1',
  GOODS_RECEIPT_REVERSAL_REQUESTED: 'mom.procurement.goods_receipt.reversal_requested.v1',
  GOODS_RECEIPT_REVERSED: 'mom.procurement.goods_receipt.reversed.v1',
  GOODS_RECEIPT_DISCREPANCY: 'mom.procurement.goods_receipt.discrepancy_recorded.v1',
  APPROVAL_REQUESTED: 'mom.procurement.approval.requested.v1',
  APPROVAL_COMPLETED: 'mom.procurement.approval.completed.v1',
  APPROVAL_ESCALATED: 'mom.procurement.approval.escalated.v1',
} as const;

export const PROCUREMENT_TOPICS = {
  REQUISITION_EVENTS: 'mom.procurement.requisition.events.v1',
  SUPPLIER_EVENTS: 'mom.procurement.supplier.events.v1',
  SUPPLIER_STATE: 'mom.procurement.supplier.state.v1',
  RFQ_EVENTS: 'mom.procurement.rfq.events.v1',
  QUOTATION_EVENTS: 'mom.procurement.quotation.events.v1',
  PO_EVENTS: 'mom.procurement.purchase_order.events.v1',
  DELIVERY_EVENTS: 'mom.procurement.delivery.events.v1',
  GOODS_RECEIPT_EVENTS: 'mom.procurement.goods_receipt.events.v1',
  APPROVAL_EVENTS: 'mom.procurement.approval.events.v1',
} as const;
