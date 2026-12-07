/**
 * Building blocks of the quality screens (docs/DEV_SECTIONS/G-quality-management.md §7.10):
 * permission names, status badges, links, the command runner, pickers, the transition history
 * table and the lot quality panel shown on the inventory lot page.
 */
import type { ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Card,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  type SelectProps,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { InspectionType, QualityCodeType, QualityTransition } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useBatchHistory,
  useCheckpointTypes,
  usePlans,
  useQaCommand,
  useQualityCodes,
  type QaCommand,
} from '../api/quality';
import { notifyError, notifySuccess } from '../lib/forms';
import { PlantPicker } from './Pickers';
import { QueryState } from './QueryState';
import { Empty, type FieldSpec, Stat, dateTime, label } from './WorkforceParts';

export { label };

/** Permissions checked by the screens (the service re-checks every request). */
export const QP = {
  planRead: 'quality.plan.read',
  planManage: 'quality.plan.manage',
  planApprove: 'quality.plan.approve',
  inspRead: 'quality.inspection.read',
  inspCreate: 'quality.inspection.create',
  inspExecute: 'quality.inspection.execute',
  inspReview: 'quality.inspection.review',
  defectRead: 'quality.defect.read',
  defectReport: 'quality.defect.report',
  defectDisposition: 'quality.defect.disposition',
  ncrRead: 'quality.ncr.read',
  ncrCreate: 'quality.ncr.create',
  ncrManage: 'quality.ncr.manage',
  ncrDisposition: 'quality.ncr.disposition',
  ncrClose: 'quality.ncr.close',
  capaRead: 'quality.capa.read',
  capaManage: 'quality.capa.manage',
  capaComplete: 'quality.capa.complete_action',
  capaVerify: 'quality.capa.verify',
  batchRead: 'quality.batch.read',
  batchHold: 'quality.batch.hold',
  batchRelease: 'quality.batch.release',
  batchReject: 'quality.batch.reject',
  approvalDecide: 'quality.approval.decide',
  reportRead: 'quality.report.read',
  config: 'quality.config.manage',
} as const;

// -- badges --------------------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  // inspections
  planned: 'blue',
  in_progress: 'grape',
  submitted: 'orange',
  completed: 'teal',
  cancelled: 'gray',
  pending: 'blue',
  passed: 'teal',
  failed: 'red',
  conditional: 'yellow',
  pass: 'teal',
  fail: 'red',
  recorded: 'teal',
  not_applicable: 'gray',
  // plans
  draft: 'gray',
  pending_approval: 'orange',
  active: 'teal',
  superseded: 'gray',
  retired: 'gray',
  inactive: 'gray',
  archived: 'dark',
  // severity / criticality
  critical: 'red',
  major: 'orange',
  minor: 'yellow',
  cosmetic: 'gray',
  // defects / NCR / CAPA
  open: 'red',
  dispositioned: 'cyan',
  closed: 'dark',
  reported: 'red',
  under_review: 'orange',
  containment_required: 'red',
  under_investigation: 'grape',
  awaiting_disposition: 'orange',
  corrective_action_required: 'violet',
  pending_verification: 'cyan',
  resolved: 'teal',
  rejected: 'gray',
  not_decided: 'gray',
  decided: 'teal',
  investigating: 'grape',
  actions_in_progress: 'violet',
  done: 'teal',
  effective: 'teal',
  partially_effective: 'yellow',
  not_effective: 'red',
  // batches
  awaiting_inspection: 'blue',
  on_hold: 'orange',
  quarantined: 'red',
  accepted: 'teal',
  conditional_acceptance: 'yellow',
  rework_required: 'violet',
  released: 'green',
  in_sync: 'teal',
  diverged: 'orange',
  applied: 'teal',
  not_required: 'gray',
  // approvals
  approved: 'teal',
  changes_requested: 'yellow',
};

export function QaBadge({ value, size = 'sm' }: { value: string; size?: 'xs' | 'sm' | 'md' }) {
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

// -- formatting ----------------------------------------------------------------------------------
export const pct = (value: string | null | undefined) =>
  value === null || value === undefined ? '–' : `${value} %`;
export const opts = (values: readonly string[]) =>
  values.map((v) => ({ value: v, label: label(v) }));
/** "root_cause" → "root-cause": action names of the state machine as API path segments. */
export const actionPath = (action: string) => action.replace(/_/g, '-');

// -- links ---------------------------------------------------------------------------------------
type LinkTarget =
  | { to: '/quality/inspections/$inspectionId'; params: { inspectionId: string } }
  | { to: '/quality/plans/$planId'; params: { planId: string } }
  | { to: '/quality/defects/$defectId'; params: { defectId: string } }
  | { to: '/quality/ncrs/$ncrId'; params: { ncrId: string } }
  | { to: '/quality/capa/$capaId'; params: { capaId: string } }
  | { to: '/quality/batches/$lotId'; params: { lotId: string } }
  | { to: '/inventory/lots/$lotId'; params: { lotId: string } };

function CodeLink({ target, children }: { target: LinkTarget; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        void navigate(target as never);
      }}
    >
      {children}
    </Anchor>
  );
}

export const InspectionLink = ({ id, number }: { id: string; number: string }) => (
  <CodeLink target={{ to: '/quality/inspections/$inspectionId', params: { inspectionId: id } }}>
    {number}
  </CodeLink>
);
export const PlanLink = ({ id, code }: { id: string; code: string }) => (
  <CodeLink target={{ to: '/quality/plans/$planId', params: { planId: id } }}>{code}</CodeLink>
);
export const DefectLink = ({ id, number }: { id: string; number: string }) => (
  <CodeLink target={{ to: '/quality/defects/$defectId', params: { defectId: id } }}>
    {number}
  </CodeLink>
);
export const NcrLink = ({ id, number }: { id: string; number: string }) => (
  <CodeLink target={{ to: '/quality/ncrs/$ncrId', params: { ncrId: id } }}>{number}</CodeLink>
);
export const CapaLink = ({ id, number }: { id: string; number: string }) => (
  <CodeLink target={{ to: '/quality/capa/$capaId', params: { capaId: id } }}>{number}</CodeLink>
);
/** Quality view of a lot (status, decisions, inspections, NCRs). */
export const BatchLink = ({ lotId, number }: { lotId: string; number: string }) => (
  <CodeLink target={{ to: '/quality/batches/$lotId', params: { lotId } }}>{number}</CodeLink>
);
/** Inventory view of a lot (stock, trace, ledger). */
export const LotStockLink = ({ lotId, number }: { lotId: string; number: string }) => (
  <CodeLink target={{ to: '/inventory/lots/$lotId', params: { lotId } }}>{number}</CodeLink>
);

// -- command runner ------------------------------------------------------------------------------
/** Runs a quality command with uniform success / error notifications. */
export function useQaRun() {
  const command = useQaCommand();
  const run = async (c: QaCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  /** For FormModal: field violations land on the form. */
  const submit = async (c: QaCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

// -- pickers -------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Active codes of one taxonomy (defect categories, defects, locations, root causes). */
export function QualityCodePicker({
  codeType,
  ...props
}: PickerProps & { codeType: QualityCodeType }) {
  const codes = useQualityCodes(codeType, 'active');
  return (
    <Select
      searchable
      clearable
      placeholder={label(codeType)}
      {...props}
      data={(codes.data?.items ?? []).map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

export function CheckpointTypePicker(props: PickerProps) {
  const types = useCheckpointTypes('active');
  return (
    <Select
      searchable
      placeholder="Checkpoint type"
      {...props}
      data={(types.data?.items ?? []).map((t) => ({
        value: t.id,
        label: `${t.code} · ${t.name} (${t.evaluation})`,
      }))}
    />
  );
}

/** Active plans with an active version, optionally of one inspection type. */
export function PlanPicker({
  inspectionType,
  ...props
}: PickerProps & { inspectionType?: InspectionType | null }) {
  const plans = usePlans({ inspectionType, status: 'active' });
  return (
    <Select
      searchable
      clearable
      placeholder="Resolve from the context"
      {...props}
      data={(plans.data?.items ?? [])
        .filter((p) => p.active_version_id)
        .map((p) => ({
          value: p.id,
          label: `${p.plan_code} · ${p.name} (v${p.active_version_no})`,
        }))}
    />
  );
}

export const plantField: FieldSpec = {
  name: 'site_id',
  label: 'Plant',
  kind: 'custom',
  required: true,
  render: (v, set, error) => (
    <PlantPicker
      label="Plant"
      withAsterisk
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
};

export const codeField = (name: string, codeType: QualityCodeType, title: string): FieldSpec => ({
  name,
  label: title,
  kind: 'custom',
  render: (v, set, error) => (
    <QualityCodePicker
      label={title}
      codeType={codeType}
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
});

// -- history -------------------------------------------------------------------------------------
export function QaHistory({
  query,
}: {
  query: { data?: { items: QualityTransition[] }; isLoading: boolean; error: unknown };
}) {
  const rows = query.data?.items ?? [];
  return (
    <QueryState isLoading={query.isLoading} error={query.error}>
      {rows.length === 0 ? (
        <Empty>No history yet.</Empty>
      ) : (
        <Table verticalSpacing="xs" fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              <Table.Th>What</Table.Th>
              <Table.Th>Action</Table.Th>
              <Table.Th>From → to</Table.Th>
              <Table.Th>Reason</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((t) => (
              <Table.Tr key={t.id}>
                <Table.Td>{dateTime(t.occurred_at)}</Table.Td>
                <Table.Td>{label(t.entity_type)}</Table.Td>
                <Table.Td>{label(t.action)}</Table.Td>
                <Table.Td>
                  {label(t.from_state ?? '–')} → {label(t.to_state)}
                </Table.Td>
                <Table.Td>{t.reason ?? ''}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

// -- lot quality panel (inventory lot page) ------------------------------------------------------
/**
 * Quality status of a lot per plant with its inspections, decisions and NCRs; shown on the
 * inventory lot page. Hidden for users without quality.batch.read.
 */
export function LotQualityPanel({ lotId }: { lotId: string }) {
  const access = useAccess();
  const allowed = access.canAny(QP.batchRead);
  const history = useBatchHistory(allowed ? lotId : null);
  if (!allowed) return <Empty>You have no access to quality information.</Empty>;
  const h = history.data;
  return (
    <QueryState isLoading={history.isLoading} error={history.error}>
      {h && (
        <Stack>
          {h.batches.length === 0 ? (
            <Empty>No quality status recorded for this lot.</Empty>
          ) : (
            h.batches.map((b) => (
              <Card key={b.id} withBorder padding="sm">
                <Group justify="space-between">
                  <Group gap="xs">
                    <QaBadge value={b.quality_status} size="md" />
                    <Text size="sm">{b.status_reason ?? ''}</Text>
                  </Group>
                  <Group gap="xs">
                    <Text size="xs" c="dimmed">
                      Inventory
                    </Text>
                    <QaBadge value={b.inventory_status ?? 'unknown'} />
                    <QaBadge value={b.sync_status} />
                    <BatchLink lotId={b.lot_id} number="Open quality view" />
                  </Group>
                </Group>
                {b.plan_missing && (
                  <Alert color="orange" mt="xs">
                    No inspection plan matched this lot: create an inspection manually or assign a
                    plan.
                  </Alert>
                )}
              </Card>
            ))
          )}
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            <Stat label="Inspections" value={h.inspections.length} />
            <Stat
              label="Failed"
              value={h.inspections.filter((i) => i.result === 'failed').length}
              color="red"
            />
            <Stat
              label="Open defects"
              value={h.defects.filter((d) => d.status === 'open').length}
            />
            <Stat
              label="NCRs"
              value={h.ncrs.length}
              hint={`${h.ncrs.filter((n) => !['closed', 'rejected'].includes(n.status)).length} open`}
            />
          </SimpleGrid>
          {h.inspections.length > 0 && (
            <Table fz="sm" striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Inspection</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Result</Table.Th>
                  <Table.Th>Completed</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {h.inspections.map((i) => (
                  <Table.Tr key={i.id}>
                    <Table.Td>
                      <InspectionLink id={i.id} number={i.inspection_number} />
                    </Table.Td>
                    <Table.Td>{label(i.inspection_type)}</Table.Td>
                    <Table.Td>
                      <QaBadge value={i.status} />
                    </Table.Td>
                    <Table.Td>
                      <QaBadge value={i.result} />
                    </Table.Td>
                    <Table.Td>{dateTime(i.completed_at)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          {h.ncrs.length > 0 && (
            <Group gap="xs">
              <Text size="sm" c="dimmed">
                Non-conformances:
              </Text>
              {h.ncrs.map((n) => (
                <Group key={n.id} gap={4}>
                  <NcrLink id={n.id} number={n.ncr_number} />
                  <QaBadge value={n.status} size="xs" />
                </Group>
              ))}
            </Group>
          )}
        </Stack>
      )}
    </QueryState>
  );
}
