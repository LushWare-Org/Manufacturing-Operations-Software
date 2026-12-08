import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { ConfigController } from './api/config.controller';
import { OrdersController } from './api/orders.controller';
import { ReceivingController } from './api/receiving.controller';
import { ReportsController } from './api/reports.controller';
import { RequisitionsController } from './api/requisitions.controller';
import { SourcingController } from './api/sourcing.controller';
import { SuppliersController } from './api/suppliers.controller';
import { ApproveRequest, RejectRequest, RequestChanges } from './application/approvals';
import {
  CreateApprovalAuthority,
  CreateApprovalRule,
  CreateCategory,
  CreateDelegation,
  CreateExchangeRate,
  CreateTaxCode,
  CreateTerm,
  PutPolicy,
  RevokeDelegation,
  SeedConfiguration,
  UpdateApprovalAuthority,
  UpdateApprovalRule,
  UpdateCategory,
  UpdateTaxCode,
  UpdateTerm,
} from './application/catalog';
import {
  CancelDelivery,
  CreateDelivery,
  RecordDeliveryDiscrepancy,
  RecordMilestone,
  ResolveDiscrepancy,
  UpdateDeliveryTracking,
} from './application/deliveries';
import { ConvertSignals, DismissSignal } from './application/demand';
import {
  AmendPurchaseOrder,
  ConfirmPurchaseOrder,
  CreatePoFromAward,
  CreatePoFromRequisitions,
  CreatePurchaseOrder,
  PurchaseOrderAction,
  ReplacePoCharges,
  ReplacePoLines,
  RequestPoCancellation,
  UpdatePurchaseOrder,
} from './application/orders';
import {
  CreateGoodsReceipt,
  GoodsReceiptAction,
  ReplaceGoodsReceiptLines,
  ReverseGoodsReceipt,
  ValidateGoodsReceipt,
} from './application/receipts';
import {
  CreateRequisition,
  ReplaceRequisitionLines,
  RequisitionActionCommand,
  UpdateRequisition,
} from './application/requisitions';
import {
  CancelDecision,
  CreateQuotation,
  CreateRfq,
  DeclineRfq,
  EvaluateQuotation,
  InviteRfqSuppliers,
  RemoveRfqSupplier,
  ReplaceRfqLines,
  ReviseQuotation,
  RfqActionCommand,
  SelectSupplier,
  UpdateRfq,
  WithdrawQuotation,
} from './application/sourcing';
import {
  AddSupplierAddress,
  AddSupplierCertification,
  AddSupplierContact,
  AddSupplierItem,
  AssignSupplierCategory,
  CreateSupplier,
  LogSupplierCommunication,
  RecordSupplierQualification,
  RemoveSupplierCategory,
  SupplierActionCommand,
  UpdateSupplier,
  UpdateSupplierAddress,
  UpdateSupplierCertification,
  UpdateSupplierContact,
  UpdateSupplierItem,
} from './application/suppliers';

export const PROCUREMENT_COMMANDS = [
  // configuration
  PutPolicy,
  SeedConfiguration,
  CreateCategory,
  UpdateCategory,
  CreateTerm,
  UpdateTerm,
  CreateTaxCode,
  UpdateTaxCode,
  CreateExchangeRate,
  CreateApprovalRule,
  UpdateApprovalRule,
  CreateApprovalAuthority,
  UpdateApprovalAuthority,
  CreateDelegation,
  RevokeDelegation,
  // suppliers
  CreateSupplier,
  UpdateSupplier,
  SupplierActionCommand,
  AddSupplierContact,
  UpdateSupplierContact,
  AddSupplierAddress,
  UpdateSupplierAddress,
  AssignSupplierCategory,
  RemoveSupplierCategory,
  AddSupplierItem,
  UpdateSupplierItem,
  AddSupplierCertification,
  UpdateSupplierCertification,
  RecordSupplierQualification,
  LogSupplierCommunication,
  // demand and requisitions
  CreateRequisition,
  UpdateRequisition,
  ReplaceRequisitionLines,
  RequisitionActionCommand,
  ConvertSignals,
  DismissSignal,
  // sourcing
  CreateRfq,
  UpdateRfq,
  ReplaceRfqLines,
  InviteRfqSuppliers,
  RemoveRfqSupplier,
  DeclineRfq,
  RfqActionCommand,
  CreateQuotation,
  ReviseQuotation,
  WithdrawQuotation,
  EvaluateQuotation,
  SelectSupplier,
  CancelDecision,
  // approvals
  ApproveRequest,
  RejectRequest,
  RequestChanges,
  // purchase orders
  CreatePurchaseOrder,
  CreatePoFromRequisitions,
  CreatePoFromAward,
  UpdatePurchaseOrder,
  ReplacePoLines,
  ReplacePoCharges,
  ConfirmPurchaseOrder,
  AmendPurchaseOrder,
  RequestPoCancellation,
  PurchaseOrderAction,
  // deliveries and receiving
  CreateDelivery,
  UpdateDeliveryTracking,
  RecordMilestone,
  CancelDelivery,
  RecordDeliveryDiscrepancy,
  ResolveDiscrepancy,
  CreateGoodsReceipt,
  ReplaceGoodsReceiptLines,
  ValidateGoodsReceipt,
  GoodsReceiptAction,
  ReverseGoodsReceipt,
];

export function createProcurementApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'procurement-service',
    slug: 'procurement',
    permissionPrefix: 'procurement',
    controllers: [
      ConfigController,
      SuppliersController,
      RequisitionsController,
      SourcingController,
      OrdersController,
      ReceivingController,
      ReportsController,
    ],
    commands: PROCUREMENT_COMMANDS,
    // No bus-wide plant scope: procurement roles differ by step (requester, buyer, approver,
    // receiver) and every command authorizes its own permission in the document's plant.
    ...overrides,
  });
}
