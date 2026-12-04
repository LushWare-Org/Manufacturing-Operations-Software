import type {
  DepartmentAction,
  DocumentAction,
  DocumentStatus,
  InvitationStatus,
  ItemAction,
  ItemStatus,
  ItemType,
  MemberAction,
  MemberStatus,
  ProcurementType,
  SiteAction,
  SiteStatus,
  TrackingMode,
} from '@mom/contracts';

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

type AnyStatus = ItemStatus | SiteStatus | MemberStatus | DocumentStatus | InvitationStatus;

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
};

export const ACTION_LABELS: Record<
  ItemAction | SiteAction | DepartmentAction | MemberAction | DocumentAction,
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
};

/** Actions that stop normal use get a red button and a reason prompt. */
export const DESTRUCTIVE_ACTIONS = new Set<string>([
  'block',
  'obsolete',
  'deactivate',
  'suspend',
  'remove',
  'archive',
]);

export const options = <K extends string>(labels: Record<K, string>) =>
  (Object.entries(labels) as [K, string][]).map(([value, label]) => ({ value, label }));

export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );
}
