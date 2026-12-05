import type {
  DefinitionAction,
  DefinitionStatus,
  DepartmentAction,
  DocumentAction,
  DocumentStatus,
  InvitationStatus,
  ItemAction,
  ItemStatus,
  ItemType,
  MachineLifecycleAction,
  MemberAction,
  MemberStatus,
  OperationAction,
  OperationStatus,
  OrderAction,
  OrderStatus,
  ProcurementType,
  RecordType,
  ResourceAction,
  SiteAction,
  SiteStatus,
  TrackingMode,
  WorkOrderAction,
  WorkOrderStatus,
  WorkstationAction,
  WorkstationAvailability,
  WorkstationStatus,
} from '@mom/contracts';
import { getDisplayLocale } from './preferences';

export const ITEM_TYPE_LABELS: Record<ItemType, string> = {
  raw: 'Raw material',
  component: 'Component',
  semi_finished: 'Semi-finished',
  finished: 'Finished good',
  spare: 'Spare part',
  consumable: 'Consumable',
  packaging: 'Packaging',
  tool: 'Tool',
};

export const TRACKING_LABELS: Record<TrackingMode, string> = {
  none: 'Not tracked',
  lot: 'Lot / batch',
  serial: 'Serial number',
};

export const PROCUREMENT_LABELS: Record<ProcurementType, string> = {
  make: 'Make',
  buy: 'Buy',
  both: 'Make or buy',
};

type AnyStatus =
  | ItemStatus
  | SiteStatus
  | MemberStatus
  | DocumentStatus
  | InvitationStatus
  | DefinitionStatus
  | OrderStatus
  | OperationStatus
  | WorkOrderStatus
  | WorkstationStatus
  | WorkstationAvailability;

export const STATUS_COLORS: Record<AnyStatus, string> = {
  active: 'teal',
  blocked: 'orange',
  obsolete: 'gray',
  inactive: 'gray',
  suspended: 'orange',
  removed: 'gray',
  pending: 'yellow',
  archived: 'gray',
  accepted: 'teal',
  declined: 'gray',
  revoked: 'gray',
  expired: 'gray',
  // definitions (BOM / routing revisions)
  draft: 'gray',
  under_review: 'yellow',
  approved: 'blue',
  superseded: 'gray',
  // production orders, operations, work orders
  confirmed: 'cyan',
  planned: 'indigo',
  released: 'blue',
  ready: 'blue',
  in_progress: 'violet',
  partially_completed: 'grape',
  on_hold: 'orange',
  completed: 'teal',
  closed: 'gray',
  skipped: 'gray',
  cancelled: 'red',
  rejected: 'red',
  // workstations
  retired: 'gray',
  available: 'teal',
  unavailable: 'orange',
  maintenance: 'yellow',
};

export const ACTION_LABELS: Record<
  | ItemAction
  | SiteAction
  | DepartmentAction
  | MemberAction
  | DocumentAction
  | DefinitionAction
  | ResourceAction
  | WorkstationAction
  | OrderAction
  | OperationAction
  | WorkOrderAction
  | MachineLifecycleAction,
  string
> = {
  block: 'Block',
  unblock: 'Unblock',
  obsolete: 'Make obsolete',
  activate: 'Activate',
  deactivate: 'Deactivate',
  suspend: 'Suspend',
  reactivate: 'Reactivate',
  remove: 'Remove',
  archive: 'Archive',
  restore: 'Restore',
  submit: 'Submit for review',
  return: 'Return to draft',
  approve: 'Approve',
  retire: 'Retire',
  confirm: 'Confirm',
  reopen: 'Reopen',
  reject: 'Reject',
  plan: 'Plan',
  release: 'Release',
  unrelease: 'Take back',
  start: 'Start',
  pause: 'Pause',
  hold: 'Hold',
  resume: 'Resume',
  release_hold: 'Release hold',
  complete: 'Complete',
  close: 'Close',
  cancel: 'Cancel',
  skip: 'Skip',
  start_commissioning: 'Start commissioning',
  decommission: 'Decommission',
  dispose: 'Dispose',
};

/** Actions that stop normal use get a red button and a reason prompt. */
export const DESTRUCTIVE_ACTIONS = new Set<string>([
  'block',
  'obsolete',
  'deactivate',
  'suspend',
  'remove',
  'archive',
  'retire',
  'reject',
  'cancel',
  'hold',
  'skip',
  'decommission',
  'dispose',
]);

export const RECORD_TYPE_LABELS: Record<RecordType, string> = {
  output: 'Output',
  rework_resolution: 'Rework resolved',
  reversal: 'Reversal',
};

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  draft: 'Draft',
  confirmed: 'Confirmed',
  planned: 'Planned',
  released: 'Released',
  in_progress: 'In progress',
  on_hold: 'On hold',
  completed: 'Completed',
  closed: 'Closed',
  cancelled: 'Cancelled',
  rejected: 'Rejected',
};

/** Decimal strings from the API, shown without trailing zeros and with grouping. */
export function qty(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '–';
  const n = Number(value);
  return Number.isFinite(n)
    ? n.toLocaleString(getDisplayLocale(), { maximumFractionDigits: 6 })
    : value;
}

export function formatOptionalDateTime(iso: string | null | undefined): string {
  return iso ? formatDateTime(iso) : '–';
}

export const options = <K extends string>(labels: Record<K, string>) =>
  (Object.entries(labels) as [K, string][]).map(([value, label]) => ({ value, label }));

export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(getDisplayLocale(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));
}
