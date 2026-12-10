/**
 * Quality Management screens, part 2 (docs/DEV_SECTIONS/G-quality-management.md §7.10): defects,
 * non-conformance reports (containment, investigation, disposition, verification), CAPA (root
 * cause analysis, action plan, effectiveness), the approval queue, reports and the quality
 * settings (policy, checkpoint types, defect taxonomy, checkpoint library, delegations).
 */
import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  MultiSelect,
  NumberInput,
  Progress,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  ApprovalSubject,
  CapaActionType,
  CapaSource,
  CapaType,
  DefectSource,
  Disposition,
  EffectivenessResult,
  EvaluationKind,
  InspectionType,
  MeasurementKind,
  NcrSource,
  QualityCodeType,
  QualitySeverity,
  type ApprovalRequest,
  type CapaDetail,
  type NcrDetail,
  type QualityPolicy,
  type QualityRca,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { useMembers } from '../api/platform';
import {
  QUALITY_REPORTS,
  useApproval,
  useApprovals,
  useCapa,
  useCapaHistory,
  useCapas,
  useCheckpointTemplates,
  useCheckpointTypes,
  useDefect,
  useDefects,
  useDelegations,
  useNcr,
  useNcrHistory,
  useNcrs,
  usePendingApprovals,
  useQualityCodes,
  useQualityPolicy,
  useQualityReport,
  type QualityReportName,
} from '../api/quality';
import { Facts, InventoryItemPicker, LoadMore, LotPicker, q } from '../components/InventoryParts';
import { MachinePicker } from '../components/MachineParts';
import { PlantPicker } from '../components/Pickers';
import {
  BatchLink,
  CapaLink,
  DefectLink,
  InspectionLink,
  NcrLink,
  QP,
  QaBadge,
  QaHistory,
  actionPath,
  codeField,
  opts,
  plantField,
  useQaRun,
} from '../components/QualityParts';
import { InWorkflowNote } from '../components/InWorkflowNote';
import { QueryState } from '../components/QueryState';
import { ENGINE_HINT, engineOptions } from '../lib/approval-engine';
import {
  ActionBar,
  EmployeePicker,
  Empty,
  FormModal,
  PlantName,
  Stat,
  dateTime,
  isoDay,
  label,
  type FieldSpec,
} from '../components/WorkforceParts';
import { notifySuccess } from '../lib/forms';
import { ReportBreakdownModal } from './MaintenanceOpsPages';
import {
  NEW_CHECKPOINT,
  checkpointFields,
  checkpointFromForm,
  checkpointToForm,
  usePlantFilter,
} from './QualityPages';

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '–');
const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);
const caption = (a: string) => {
  const t = label(a.replace(/-/g, '_'));
  return t.charAt(0).toUpperCase() + t.slice(1);
};

function PlantFilter({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  return (
    <PlantPicker
      label="Plant"
      placeholder="All plants"
      clearable
      value={value}
      onChange={onChange}
    />
  );
}

const employeeField = (name: string, title: string): FieldSpec => ({
  name,
  label: title,
  kind: 'custom',
  render: (v, set, error, values) => (
    <EmployeePicker
      label={title}
      siteId={(values.site_id as string) ?? null}
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
});
const itemField: FieldSpec = {
  name: 'item_id',
  label: 'Item',
  kind: 'custom',
  render: (v, set, error) => (
    <InventoryItemPicker label="Item" value={(v as string) ?? null} onChange={set} error={error} />
  ),
};
const lotField: FieldSpec = {
  name: 'lot_id',
  label: 'Lot',
  kind: 'custom',
  render: (v, set, error, values) => (
    <LotPicker
      label="Lot"
      placeholder={values.item_id ? 'No lot' : 'Choose an item first'}
      itemId={(values.item_id as string) ?? null}
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
};
const machineField: FieldSpec = {
  name: 'machine_id',
  label: 'Machine',
  kind: 'custom',
  render: (v, set, error, values) => (
    <MachinePicker
      label="Machine"
      clearable
      siteId={(values.site_id as string) ?? null}
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
};

/** User names for user ids (approvals, delegations); falls back to a short id. */
function useUserNames() {
  const members = useMembers();
  const names = new Map((members.data ?? []).map((m) => [m.user_id, m.full_name || m.email]));
  return {
    name: (id: string | null | undefined) => (id ? (names.get(id) ?? id.slice(0, 8)) : '–'),
    options: (members.data ?? [])
      .filter((m) => m.status === 'active')
      .map((m) => ({ value: m.user_id, label: `${m.full_name} · ${m.email}` })),
  };
}

// -- defects -------------------------------------------------------------------------------------
export function NewDefectModal({
  siteId,
  initial = {},
  onClose,
}: {
  siteId: string | null;
  initial?: Record<string, unknown>;
  onClose: () => void;
}) {
  const { submit } = useQaRun();
  return (
    <FormModal
      title="Report a defect"
      submitLabel="Report"
      color="red"
      initial={{ site_id: siteId, source: 'production', quantity: '1', ...initial }}
      fields={[
        plantField,
        { name: 'title', label: 'What is wrong', kind: 'text', required: true },
        {
          name: 'severity',
          label: 'Severity',
          kind: 'select',
          data: opts(QualitySeverity.options),
          required: true,
        },
        { name: 'source', label: 'Found during', kind: 'select', data: opts(DefectSource.options) },
        codeField('category_code_id', 'defect_category', 'Category'),
        codeField('defect_code_id', 'defect', 'Defect code'),
        codeField('location_code_id', 'defect_location', 'Location'),
        { name: 'location_detail', label: 'Location detail', kind: 'text' },
        { name: 'quantity', label: 'Quantity affected', kind: 'text', required: true },
        { name: 'uom', label: 'Unit', kind: 'text' },
        itemField,
        lotField,
        machineField,
        { name: 'operation_code', label: 'Operation', kind: 'text' },
        { name: 'supplier_code', label: 'Supplier code', kind: 'text' },
        { name: 'description', label: 'Description', kind: 'textarea' },
        employeeField('detected_by_employee_id', 'Detected by'),
      ]}
      onSubmit={(v) => submit({ path: '/defects', body: v }, 'Defect reported')}
      onClose={onClose}
    />
  );
}

export function DefectsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [scope, setScope] = useState('open');
  const [severity, setSeverity] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const [reporting, setReporting] = useState(false);
  const access = useAccess();
  const list = useDefects({
    siteId,
    status,
    severity,
    open: scope === 'open' && !status,
    q: search,
  });
  const navigate = useNavigate();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Defects</Title>
        <Group align="flex-end">
          <PlantFilter value={siteId} onChange={setSiteId} />
          {access.canAny(QP.defectReport) && (
            <Button color="red" onClick={() => setReporting(true)}>
              Report defect
            </Button>
          )}
        </Group>
      </Group>
      <Group align="flex-end">
        <SegmentedControl
          value={scope}
          onChange={setScope}
          data={[
            { value: 'open', label: 'Open' },
            { value: 'all', label: 'All' },
          ]}
        />
        <Select
          label="Status"
          clearable
          data={opts(['open', 'dispositioned', 'closed', 'cancelled'])}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Severity"
          clearable
          data={opts(QualitySeverity.options)}
          value={severity}
          onChange={setSeverity}
        />
        <TextInput
          label="Search"
          placeholder="Number, title, lot"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No defects.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Code</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Item / lot</Table.Th>
                <Table.Th>Qty</Table.Th>
                <Table.Th>Detected</Table.Th>
                <Table.Th>NCR</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr
                  key={d.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/quality/defects/$defectId', params: { defectId: d.id } })
                  }
                >
                  <Table.Td ff="monospace">{d.defect_number}</Table.Td>
                  <Table.Td>{d.title}</Table.Td>
                  <Table.Td>{d.defect_code?.code ?? '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={d.severity} />
                  </Table.Td>
                  <Table.Td>
                    {d.item_code ?? ''} {d.lot_number ?? ''}
                  </Table.Td>
                  <Table.Td>{q(d.quantity, d.uom)}</Table.Td>
                  <Table.Td>{dateTime(d.detected_at)}</Table.Td>
                  <Table.Td>{d.ncr_number ?? '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={d.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {reporting && <NewDefectModal siteId={siteId} onClose={() => setReporting(false)} />}
    </Stack>
  );
}

export function DefectDetailPage() {
  const { defectId } = useParams({ strict: false }) as { defectId: string };
  const defect = useDefect(defectId);
  const access = useAccess();
  const { run } = useQaRun();
  const [modal, setModal] = useState<
    'edit' | 'disposition' | 'maintenance' | 'breakdown' | 'ncr' | null
  >(null);
  const d = defect.data;
  return (
    <QueryState isLoading={defect.isLoading} error={defect.error}>
      {d && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {d.defect_number}
                </Title>
                <QaBadge value={d.severity} size="md" />
                <QaBadge value={d.status} size="md" />
              </Group>
              <Text size="sm">{d.title}</Text>
            </Stack>
            {d.status === 'open' && (
              <Group gap="xs">
                {access.can(QP.defectReport, d.site_id) && (
                  <Button size="xs" variant="default" onClick={() => setModal('edit')}>
                    Edit
                  </Button>
                )}
                {access.can(QP.defectDisposition, d.site_id) && (
                  <Button size="xs" onClick={() => setModal('disposition')}>
                    Disposition
                  </Button>
                )}
                {!d.ncr_id && access.can(QP.ncrCreate, d.site_id) && (
                  <Button size="xs" variant="light" onClick={() => setModal('ncr')}>
                    Raise NCR
                  </Button>
                )}
                {!d.maintenance_reference &&
                  d.machine_id &&
                  access.can(QP.defectReport, d.site_id) &&
                  access.can('maintenance.breakdown.report', d.site_id) && (
                    <Button
                      size="xs"
                      variant="light"
                      color="orange"
                      onClick={() => setModal('breakdown')}
                    >
                      Report to maintenance
                    </Button>
                  )}
                {!d.maintenance_reference &&
                  d.machine_id &&
                  access.can(QP.defectReport, d.site_id) && (
                    <Button size="xs" variant="light" onClick={() => setModal('maintenance')}>
                      Link maintenance
                    </Button>
                  )}
                {access.can(QP.defectDisposition, d.site_id) && (
                  <ActionBar
                    actions={['cancel']}
                    reasonRequired={['cancel']}
                    onAction={(_, reason) =>
                      run(
                        { path: `/defects/${d.id}/cancel`, body: { reason }, version: d.version },
                        'Defect cancelled',
                      )
                    }
                  />
                )}
              </Group>
            )}
          </Group>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Plant', <PlantName key="p" siteId={d.site_id} />],
                  ['Source', label(d.source)],
                  [
                    'Inspection',
                    d.inspection_id && d.inspection_number ? (
                      <InspectionLink key="i" id={d.inspection_id} number={d.inspection_number} />
                    ) : (
                      '–'
                    ),
                  ],
                  ['Item', d.item_code ?? '–'],
                  [
                    'Lot',
                    d.lot_id && d.lot_number ? (
                      <BatchLink key="l" lotId={d.lot_id} number={d.lot_number} />
                    ) : (
                      '–'
                    ),
                  ],
                  [
                    'Order / operation',
                    [d.order_number, d.operation_code].filter(Boolean).join(' · ') || '–',
                  ],
                  ['Machine', d.machine_code ?? '–'],
                  ['Supplier', d.supplier_code ?? '–'],
                  ['Quantity', q(d.quantity, d.uom)],
                ]}
              />
            </Card>
            <Card withBorder>
              <Facts
                rows={[
                  ['Category', d.category ? `${d.category.code} · ${d.category.name}` : '–'],
                  [
                    'Defect code',
                    d.defect_code ? `${d.defect_code.code} · ${d.defect_code.name}` : '–',
                  ],
                  [
                    'Location',
                    [d.location_code?.name, d.location_detail].filter(Boolean).join(' · ') || '–',
                  ],
                  ['Detected', dateTime(d.detected_at)],
                  ['Detected by', d.detected_by_employee?.display_name ?? '–'],
                  [
                    'NCR',
                    d.ncr_id && d.ncr_number ? (
                      <NcrLink key="n" id={d.ncr_id} number={d.ncr_number} />
                    ) : (
                      '–'
                    ),
                  ],
                  ['Maintenance', d.maintenance_reference ?? '–'],
                  [
                    'Disposition',
                    d.disposition
                      ? `${label(d.disposition)}${d.disposition_quantity ? ` (${q(d.disposition_quantity, d.uom)})` : ''}`
                      : '–',
                  ],
                  ['Disposition notes', d.disposition_notes ?? '–'],
                ]}
              />
            </Card>
          </SimpleGrid>
          {d.description && (
            <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
              {d.description}
            </Text>
          )}
          {d.cancel_reason && (
            <Alert color="gray" title="Cancelled">
              {d.cancel_reason}
            </Alert>
          )}
          {modal === 'edit' && (
            <FormModal
              title="Edit defect"
              initial={{
                title: d.title,
                severity: d.severity,
                description: d.description,
                quantity: d.quantity,
                category_code_id: d.category?.id ?? null,
                defect_code_id: d.defect_code?.id ?? null,
                location_code_id: d.location_code?.id ?? null,
                location_detail: d.location_detail,
              }}
              fields={[
                { name: 'title', label: 'Title', kind: 'text', required: true },
                {
                  name: 'severity',
                  label: 'Severity',
                  kind: 'select',
                  data: opts(QualitySeverity.options),
                  required: true,
                },
                codeField('category_code_id', 'defect_category', 'Category'),
                codeField('defect_code_id', 'defect', 'Defect code'),
                codeField('location_code_id', 'defect_location', 'Location'),
                { name: 'location_detail', label: 'Location detail', kind: 'text' },
                { name: 'quantity', label: 'Quantity', kind: 'text', required: true },
                { name: 'description', label: 'Description', kind: 'textarea' },
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/defects/${d.id}`, method: 'PATCH', body: v, version: d.version },
                  'Defect saved',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'disposition' && (
            <FormModal
              title="Disposition"
              submitLabel="Decide"
              fields={[
                {
                  name: 'disposition',
                  label: 'Disposition',
                  kind: 'select',
                  data: opts(Disposition.options),
                  required: true,
                },
                {
                  name: 'quantity',
                  label: 'Quantity',
                  kind: 'text',
                  description: `Default: all ${q(d.quantity, d.uom)}`,
                },
                { name: 'notes', label: 'Justification', kind: 'textarea', required: true },
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/defects/${d.id}/disposition`, body: v, version: d.version },
                  'Disposition recorded',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'breakdown' && d.machine_id && (
            <ReportBreakdownModal
              siteId={d.site_id}
              machineId={d.machine_id}
              initial={{
                title: `Quality defect ${d.defect_number}: ${d.title}`.slice(0, 300),
                symptoms: [d.description, d.location_detail].filter(Boolean).join('\n') || null,
                severity:
                  d.severity === 'critical'
                    ? 'critical'
                    : d.severity === 'major'
                      ? 'major'
                      : 'minor',
                operational_impact: 'quality_risk',
                source: 'integration',
              }}
              onCreated={(b) =>
                run(
                  {
                    path: `/defects/${d.id}/link-maintenance`,
                    body: { maintenance_reference: b.breakdown_number, maintenance_id: b.id },
                    version: d.version,
                  },
                  `Breakdown ${b.breakdown_number} reported and linked`,
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'maintenance' && (
            <FormModal
              title="Link maintenance work"
              fields={[
                {
                  name: 'maintenance_reference',
                  label: 'Work order or breakdown number',
                  kind: 'text',
                  required: true,
                },
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/defects/${d.id}/link-maintenance`, body: v, version: d.version },
                  'Linked',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'ncr' && (
            <NewNcrModal
              siteId={d.site_id}
              initial={{
                site_id: d.site_id,
                source_type: 'defect',
                title: d.title,
                severity: d.severity === 'cosmetic' ? 'minor' : d.severity,
                defect_ids: [d.id],
                inspection_id: d.inspection_id,
                item_id: d.item_id,
                lot_id: d.lot_id,
                production_order_id: d.production_order_id,
                operation_code: d.operation_code,
                machine_id: d.machine_id,
                supplier_code: d.supplier_code,
                affected_quantity: d.quantity,
                uom: d.uom,
              }}
              onClose={() => setModal(null)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- non-conformance -----------------------------------------------------------------------------
export function NewNcrModal({
  siteId,
  initial = {},
  onClose,
}: {
  siteId: string | null;
  initial?: Record<string, unknown>;
  onClose: () => void;
}) {
  const { submit } = useQaRun();
  const navigate = useNavigate();
  return (
    <FormModal
      title="Raise a non-conformance"
      submitLabel="Raise NCR"
      initial={{
        site_id: siteId,
        source_type: 'other',
        severity: 'major',
        submit: true,
        ...initial,
      }}
      fields={[
        plantField,
        { name: 'title', label: 'Title', kind: 'text', required: true },
        {
          name: 'severity',
          label: 'Severity',
          kind: 'select',
          data: opts(QualitySeverity.options),
          required: true,
        },
        { name: 'source_type', label: 'Source', kind: 'select', data: opts(NcrSource.options) },
        { name: 'description', label: 'Description', kind: 'textarea' },
        itemField,
        lotField,
        machineField,
        { name: 'operation_code', label: 'Operation', kind: 'text' },
        { name: 'supplier_code', label: 'Supplier code', kind: 'text' },
        { name: 'purchase_order_reference', label: 'Purchase order', kind: 'text' },
        { name: 'affected_quantity', label: 'Affected quantity', kind: 'text' },
        { name: 'uom', label: 'Unit', kind: 'text' },
        { name: 'department_name', label: 'Department', kind: 'text' },
        employeeField('owner_employee_id', 'Owner'),
        {
          name: 'due_on',
          label: 'Due',
          kind: 'date',
          description: 'Default from the policy by severity',
        },
        { name: 'submit', label: 'Submit now (otherwise saved as draft)', kind: 'switch' },
      ]}
      onSubmit={async (v) => {
        const body: Record<string, unknown> = { ...v, submit: Boolean(v.submit) };
        if (body.lot_id)
          body.lots = [{ lot_id: body.lot_id, quantity: body.affected_quantity ?? null }];
        const created = (await submit(
          { path: '/non-conformances', body },
          'Non-conformance raised',
        )) as { id?: string };
        if (created?.id)
          void navigate({ to: '/quality/ncrs/$ncrId', params: { ncrId: created.id } });
      }}
      onClose={onClose}
    />
  );
}

export function NcrsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [scope, setScope] = useState('open');
  const [status, setStatus] = useState<string | null>(null);
  const [severity, setSeverity] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const access = useAccess();
  const list = useNcrs({
    siteId,
    status,
    severity,
    open: scope === 'open' && !status,
    overdue: scope === 'overdue',
    q: search,
  });
  const navigate = useNavigate();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Non-conformances</Title>
        <Group align="flex-end">
          <PlantFilter value={siteId} onChange={setSiteId} />
          {access.canAny(QP.ncrCreate) && (
            <Button onClick={() => setCreating(true)}>Raise NCR</Button>
          )}
        </Group>
      </Group>
      <Group align="flex-end">
        <SegmentedControl
          value={scope}
          onChange={setScope}
          data={[
            { value: 'open', label: 'Open' },
            { value: 'overdue', label: 'Overdue' },
            { value: 'all', label: 'All' },
          ]}
        />
        <Select
          label="Status"
          clearable
          data={opts([
            'draft',
            'reported',
            'under_review',
            'containment_required',
            'under_investigation',
            'awaiting_disposition',
            'corrective_action_required',
            'pending_verification',
            'resolved',
            'closed',
            'rejected',
          ])}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Severity"
          clearable
          data={opts(QualitySeverity.options)}
          value={severity}
          onChange={setSeverity}
        />
        <TextInput
          label="Search"
          placeholder="Number, title, lot, supplier"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No non-conformances.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Item / lot</Table.Th>
                <Table.Th>Owner</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Disposition</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((n) => (
                <Table.Tr
                  key={n.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/quality/ncrs/$ncrId', params: { ncrId: n.id } })
                  }
                >
                  <Table.Td ff="monospace">{n.ncr_number}</Table.Td>
                  <Table.Td>{n.title}</Table.Td>
                  <Table.Td>
                    <QaBadge value={n.severity} />
                  </Table.Td>
                  <Table.Td>
                    {n.item_code ?? ''} {n.lot_number ?? ''}
                  </Table.Td>
                  <Table.Td>{n.owner?.display_name ?? '–'}</Table.Td>
                  <Table.Td c={n.is_overdue ? 'red' : undefined}>{day(n.due_on)}</Table.Td>
                  <Table.Td>{n.disposition ? label(n.disposition) : '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={n.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {creating && <NewNcrModal siteId={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

/** NCR steps that need more than an optional reason. */
const NCR_FORMS = new Set(['root_cause', 'disposition', 'verify', 'close']);

export function NcrDetailPage() {
  const { ncrId } = useParams({ strict: false }) as { ncrId: string };
  const ncr = useNcr(ncrId);
  const history = useNcrHistory(ncrId);
  const access = useAccess();
  const { run } = useQaRun();
  const [modal, setModal] = useState<string | null>(null);
  const n = ncr.data;
  const manage = n ? access.can(QP.ncrManage, n.site_id) : false;
  const simple = (n?.allowed_actions ?? []).filter((a) => !NCR_FORMS.has(a));
  const formActions = (n?.allowed_actions ?? []).filter((a) => NCR_FORMS.has(a));
  return (
    <QueryState isLoading={ncr.isLoading} error={ncr.error}>
      {n && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {n.ncr_number}
                </Title>
                <QaBadge value={n.severity} size="md" />
                <QaBadge value={n.status} size="md" />
                <Badge variant="outline">P{n.priority}</Badge>
                {n.is_overdue && <Badge color="red">overdue</Badge>}
                {n.reopen_count > 0 && (
                  <Badge color="orange" variant="outline">
                    reopened {n.reopen_count}×
                  </Badge>
                )}
              </Group>
              <Text size="sm">{n.title}</Text>
            </Stack>
            <Group gap="xs">
              {manage && !['closed', 'rejected'].includes(n.status) && (
                <Button size="xs" variant="default" onClick={() => setModal('edit')}>
                  Edit
                </Button>
              )}
              {formActions.map((a) => (
                <Button key={a} size="xs" onClick={() => setModal(a)}>
                  {caption(a)}
                </Button>
              ))}
              <ActionBar
                actions={simple}
                reasonRequired={['reject', 'reopen']}
                onAction={(a, reason) =>
                  run(
                    {
                      path: `/non-conformances/${n.id}/${actionPath(a)}`,
                      body: { reason },
                      version: n.version,
                    },
                    `NCR: ${label(a)}`,
                  )
                }
              />
            </Group>
          </Group>
          {n.rejection_reason && (
            <Alert color="gray" title="Rejected">
              {n.rejection_reason}
            </Alert>
          )}
          {n.disposition_status === 'pending_approval' && (
            <Alert color="orange">
              The disposition {label(n.disposition ?? '')} is waiting for approval.
            </Alert>
          )}
          {n.verification_notes && n.status !== 'closed' && (
            <Alert color="yellow" title="Verification">
              {n.verification_notes}
            </Alert>
          )}
          <Tabs defaultValue="overview" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="containment">Containment & actions ({n.actions.length})</Tabs.Tab>
              <Tabs.Tab value="investigation">Investigation</Tabs.Tab>
              <Tabs.Tab value="lots">Lots & defects ({n.lots.length + n.defects.length})</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="overview" pt="md">
              <NcrOverview n={n} />
            </Tabs.Panel>
            <Tabs.Panel value="containment" pt="md">
              <NcrActions n={n} />
            </Tabs.Panel>
            <Tabs.Panel value="investigation" pt="md">
              <Stack>
                <Card withBorder>
                  <Facts
                    rows={[
                      ['Root cause', n.root_cause ?? '–'],
                      [
                        'Root cause code',
                        n.root_cause_code
                          ? `${n.root_cause_code.code} · ${n.root_cause_code.name}`
                          : '–',
                      ],
                      ['CAPA required', n.requires_capa ? 'yes' : 'no'],
                    ]}
                  />
                </Card>
                <RcaSection
                  analyses={n.analyses}
                  siteId={n.site_id}
                  owner={{ ncr_id: n.id }}
                  canManage={manage && !['closed', 'rejected'].includes(n.status)}
                />
                <Group gap="xs">
                  <Text size="sm" fw={600}>
                    CAPA
                  </Text>
                  {n.capas.length === 0 && (
                    <Text size="sm" c="dimmed">
                      none
                    </Text>
                  )}
                  {n.capas.map((c) => (
                    <Group key={c.id} gap={4}>
                      <CapaLink id={c.id} number={c.capa_number} />
                      <QaBadge value={c.status} size="xs" />
                    </Group>
                  ))}
                  {access.can(QP.capaManage, n.site_id) &&
                    !['closed', 'rejected'].includes(n.status) && (
                      <Button size="compact-xs" variant="light" onClick={() => setModal('capa')}>
                        Create CAPA
                      </Button>
                    )}
                </Group>
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="lots" pt="md">
              <NcrLots n={n} />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <QaHistory query={history} />
            </Tabs.Panel>
          </Tabs>
          {modal === 'edit' && (
            <FormModal
              title="Edit non-conformance"
              initial={{
                site_id: n.site_id,
                title: n.title,
                description: n.description,
                severity: n.severity,
                priority: n.priority,
                affected_quantity: n.affected_quantity,
                department_name: n.department_name,
                owner_employee_id: n.owner?.id ?? null,
                due_on: n.due_on,
                containment_summary: n.containment_summary,
                requires_capa: n.requires_capa,
                cost_amount: n.cost_amount,
              }}
              fields={[
                { name: 'title', label: 'Title', kind: 'text', required: true },
                {
                  name: 'severity',
                  label: 'Severity',
                  kind: 'select',
                  data: opts(QualitySeverity.options),
                  required: true,
                },
                { name: 'priority', label: 'Priority (1 highest)', kind: 'number', min: 1, max: 5 },
                { name: 'description', label: 'Description', kind: 'textarea' },
                { name: 'affected_quantity', label: 'Affected quantity', kind: 'text' },
                { name: 'department_name', label: 'Department', kind: 'text' },
                employeeField('owner_employee_id', 'Owner'),
                { name: 'due_on', label: 'Due', kind: 'date' },
                { name: 'containment_summary', label: 'Containment summary', kind: 'textarea' },
                { name: 'requires_capa', label: 'CAPA required', kind: 'switch' },
                { name: 'cost_amount', label: 'Cost of poor quality', kind: 'text' },
              ]}
              onSubmit={(v) => {
                const { site_id: _site, ...changes } = v;
                void _site;
                return run(
                  {
                    path: `/non-conformances/${n.id}`,
                    method: 'PATCH',
                    body: { ...changes, requires_capa: Boolean(changes.requires_capa) },
                    version: n.version,
                  },
                  'NCR saved',
                );
              }}
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'root_cause' && (
            <FormModal
              title="Root cause"
              submitLabel="Record"
              initial={{
                root_cause: n.root_cause,
                root_cause_code_id: n.root_cause_code?.id ?? null,
              }}
              fields={[
                { name: 'root_cause', label: 'Root cause', kind: 'textarea', required: true },
                codeField('root_cause_code_id', 'root_cause', 'Root cause code'),
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/non-conformances/${n.id}/root-cause`, body: v, version: n.version },
                  'Root cause recorded',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'disposition' && (
            <FormModal
              title="Disposition"
              submitLabel="Decide"
              initial={{
                requires_capa: n.requires_capa || ['critical', 'major'].includes(n.severity),
              }}
              fields={[
                {
                  name: 'disposition',
                  label: 'Disposition',
                  kind: 'select',
                  data: opts(Disposition.options),
                  required: true,
                },
                { name: 'quantity', label: 'Quantity', kind: 'text' },
                { name: 'notes', label: 'Justification', kind: 'textarea', required: true },
                {
                  name: 'requires_capa',
                  label: 'Requires corrective action (CAPA)',
                  kind: 'switch',
                },
              ]}
              onSubmit={(v) =>
                run(
                  {
                    path: `/non-conformances/${n.id}/disposition`,
                    body: { ...v, requires_capa: Boolean(v.requires_capa) },
                    version: n.version,
                  },
                  'Disposition recorded',
                )
              }
              onClose={() => setModal(null)}
            >
              <Text size="sm" c="dimmed">
                The disposition also decides the affected lots (rework, scrap and return reject
                them; use as is accepts conditionally). Depending on severity it needs approval.
              </Text>
            </FormModal>
          )}
          {modal === 'verify' && (
            <FormModal
              title="Verify the correction"
              submitLabel="Record verification"
              initial={{ effective: true }}
              fields={[
                { name: 'effective', label: 'The non-conformance is resolved', kind: 'switch' },
                { name: 'notes', label: 'Verification notes', kind: 'textarea', required: true },
              ]}
              onSubmit={(v) =>
                run(
                  {
                    path: `/non-conformances/${n.id}/verify`,
                    body: { effective: Boolean(v.effective), notes: v.notes },
                    version: n.version,
                  },
                  'Verification recorded',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'close' && (
            <FormModal
              title="Close the non-conformance"
              submitLabel="Close"
              fields={[
                { name: 'resolution', label: 'Resolution', kind: 'textarea', required: true },
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/non-conformances/${n.id}/close`, body: v, version: n.version },
                  'NCR closed',
                )
              }
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'capa' && (
            <NewCapaModal
              siteId={n.site_id}
              initial={{
                site_id: n.site_id,
                capa_type: 'corrective',
                source: 'ncr',
                title: n.title,
                problem_statement: n.description,
                ncr_ids: [n.id],
                item_id: n.item_id,
                supplier_code: n.supplier_code,
                machine_id: n.machine_id,
              }}
              onClose={() => setModal(null)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function NcrOverview({ n }: { n: NcrDetail }) {
  return (
    <Stack>
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Card withBorder>
          <Facts
            rows={[
              ['Plant', <PlantName key="p" siteId={n.site_id} />],
              ['Source', label(n.source_type)],
              [
                'Inspection',
                n.inspection_id && n.inspection_number ? (
                  <InspectionLink key="i" id={n.inspection_id} number={n.inspection_number} />
                ) : (
                  '–'
                ),
              ],
              ['Item', n.item_code ?? '–'],
              [
                'Lot',
                n.lot_id && n.lot_number ? (
                  <BatchLink key="l" lotId={n.lot_id} number={n.lot_number} />
                ) : (
                  '–'
                ),
              ],
              [
                'Order / operation',
                [n.order_number, n.operation_code].filter(Boolean).join(' · ') || '–',
              ],
              ['Machine', n.machine_code ?? '–'],
              [
                'Supplier',
                n.supplier_code
                  ? `${n.supplier_code}${n.supplier_name ? ` · ${n.supplier_name}` : ''}`
                  : '–',
              ],
              ['Purchase order', n.purchase_order_reference ?? '–'],
              ['Affected quantity', n.affected_quantity ? q(n.affected_quantity, n.uom) : '–'],
            ]}
          />
        </Card>
        <Card withBorder>
          <Facts
            rows={[
              ['Owner', n.owner ? `${n.owner.display_name} · ${n.owner.employee_number}` : '–'],
              ['Department', n.department_name ?? '–'],
              ['Due', day(n.due_on)],
              [
                'Disposition',
                n.disposition ? `${label(n.disposition)} (${label(n.disposition_status)})` : '–',
              ],
              ['Disposition notes', n.disposition_notes ?? '–'],
              ['Cost of poor quality', n.cost_amount ?? '–'],
              ['Maintenance', n.maintenance_reference ?? '–'],
              ['Raised', dateTime(n.created_at)],
              ['Verified', dateTime(n.verified_at)],
              ['Closed', dateTime(n.closed_at)],
            ]}
          />
        </Card>
      </SimpleGrid>
      {n.description && (
        <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
          {n.description}
        </Text>
      )}
      {n.resolution && (
        <Alert color="teal" title="Resolution">
          {n.resolution}
        </Alert>
      )}
      {n.approvals.length > 0 && (
        <Group gap="xs">
          <Text size="sm" c="dimmed">
            Approvals:
          </Text>
          {n.approvals.map((a) => (
            <Group key={a.id} gap={4}>
              <Text size="sm" ff="monospace">
                {a.request_number}
              </Text>
              <QaBadge value={a.status} size="xs" />
            </Group>
          ))}
        </Group>
      )}
    </Stack>
  );
}

function NcrActions({ n }: { n: NcrDetail }) {
  const access = useAccess();
  const { run } = useQaRun();
  const [adding, setAdding] = useState(false);
  const [completing, setCompleting] = useState<string | null>(null);
  const manage = access.can(QP.ncrManage, n.site_id) && !['closed', 'rejected'].includes(n.status);
  return (
    <Stack>
      {n.containment_summary && (
        <Alert color="blue" title="Containment">
          {n.containment_summary}
        </Alert>
      )}
      {manage && (
        <Group>
          <Button size="xs" onClick={() => setAdding(true)}>
            Add action
          </Button>
        </Group>
      )}
      {n.actions.length === 0 ? (
        <Empty>No containment or correction actions.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Type</Table.Th>
              <Table.Th>Action</Table.Th>
              <Table.Th>Owner</Table.Th>
              <Table.Th>Due</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Result</Table.Th>
              {manage && <Table.Th />}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {n.actions.map((a) => (
              <Table.Tr key={a.id}>
                <Table.Td>{label(a.action_type)}</Table.Td>
                <Table.Td>{a.description}</Table.Td>
                <Table.Td>{a.owner?.display_name ?? '–'}</Table.Td>
                <Table.Td>{day(a.due_on)}</Table.Td>
                <Table.Td>
                  <QaBadge value={a.status} />
                </Table.Td>
                <Table.Td>{a.result_notes ?? ''}</Table.Td>
                {manage && (
                  <Table.Td>
                    {a.status === 'open' && (
                      <Group gap={4} wrap="nowrap">
                        <Button size="compact-xs" onClick={() => setCompleting(a.id)}>
                          Done
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="red"
                          onClick={() =>
                            quietly(
                              run(
                                {
                                  path: `/ncr-actions/${a.id}/cancel`,
                                  body: {},
                                  version: a.version,
                                },
                                'Action cancelled',
                              ),
                            )
                          }
                        >
                          Cancel
                        </Button>
                      </Group>
                    )}
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {adding && (
        <FormModal
          title="Add action"
          submitLabel="Add"
          initial={{ site_id: n.site_id, action_type: 'containment' }}
          fields={[
            {
              name: 'action_type',
              label: 'Type',
              kind: 'select',
              data: opts(['containment', 'correction']),
              required: true,
            },
            { name: 'description', label: 'Action', kind: 'textarea', required: true },
            employeeField('owner_employee_id', 'Owner'),
            { name: 'due_on', label: 'Due', kind: 'date' },
          ]}
          onSubmit={(v) => {
            const { site_id: _s, ...body } = v;
            void _s;
            return run({ path: `/non-conformances/${n.id}/actions`, body }, 'Action added');
          }}
          onClose={() => setAdding(false)}
        />
      )}
      {completing && (
        <FormModal
          title="Complete action"
          submitLabel="Done"
          fields={[{ name: 'notes', label: 'Result', kind: 'textarea' }]}
          onSubmit={(v) =>
            run({ path: `/ncr-actions/${completing}/complete`, body: v }, 'Action completed')
          }
          onClose={() => setCompleting(null)}
        />
      )}
    </Stack>
  );
}

function NcrLots({ n }: { n: NcrDetail }) {
  const access = useAccess();
  const { run } = useQaRun();
  const [adding, setAdding] = useState(false);
  const manage = access.can(QP.ncrManage, n.site_id) && !['closed', 'rejected'].includes(n.status);
  return (
    <Stack>
      {manage && (
        <Group>
          <Button size="xs" variant="light" onClick={() => setAdding(true)}>
            Add affected lot
          </Button>
        </Group>
      )}
      {n.lots.length === 0 ? (
        <Empty>No affected lots.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Lot</Table.Th>
              <Table.Th>Item</Table.Th>
              <Table.Th>Quantity</Table.Th>
              <Table.Th>Quality status</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {n.lots.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>
                  <BatchLink lotId={l.lot_id} number={l.lot_number} />
                </Table.Td>
                <Table.Td>{l.item_code}</Table.Td>
                <Table.Td>{l.quantity ? q(l.quantity, l.uom) : '–'}</Table.Td>
                <Table.Td>{l.quality_status ? <QaBadge value={l.quality_status} /> : '–'}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Text size="sm" fw={600}>
        Defects
      </Text>
      {n.defects.length === 0 ? (
        <Empty>No linked defects.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Tbody>
            {n.defects.map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>
                  <DefectLink id={d.id} number={d.defect_number} />
                </Table.Td>
                <Table.Td>{d.title}</Table.Td>
                <Table.Td>
                  <QaBadge value={d.severity} />
                </Table.Td>
                <Table.Td>{q(d.quantity, d.uom)}</Table.Td>
                <Table.Td>
                  <QaBadge value={d.status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {adding && (
        <FormModal
          title="Add affected lot"
          submitLabel="Add"
          initial={{ item_id: n.item_id }}
          fields={[
            itemField,
            { ...lotField, required: true } as FieldSpec,
            { name: 'quantity', label: 'Quantity', kind: 'text' },
          ]}
          onSubmit={(v) =>
            run(
              {
                path: `/non-conformances/${n.id}/lots`,
                body: { lots: [{ lot_id: v.lot_id, quantity: v.quantity }] },
              },
              'Lot added',
            )
          }
          onClose={() => setAdding(false)}
        />
      )}
    </Stack>
  );
}

// -- root cause analysis -------------------------------------------------------------------------
const FISHBONE = ['man', 'machine', 'method', 'material', 'measurement', 'environment'] as const;

function RcaSection({
  analyses,
  siteId,
  owner,
  canManage,
}: {
  analyses: QualityRca[];
  siteId: string;
  owner: { ncr_id?: string; capa_id?: string };
  canManage: boolean;
}) {
  const policy = useQualityPolicy();
  const { run } = useQaRun();
  const [starting, setStarting] = useState(false);
  void siteId;
  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" fw={600}>
          Root cause analysis
        </Text>
        {canManage && (
          <Button size="compact-xs" variant="light" onClick={() => setStarting(true)}>
            Start analysis
          </Button>
        )}
      </Group>
      {analyses.length === 0 && <Empty>No analysis yet.</Empty>}
      {analyses.map((a) => (
        <RcaCard key={a.id} rca={a} canManage={canManage} />
      ))}
      {starting && (
        <FormModal
          title="Start root cause analysis"
          submitLabel="Start"
          initial={{ method: policy.data?.rca_methods[0] ?? 'five_why' }}
          fields={[
            {
              name: 'method',
              label: 'Method',
              kind: 'select',
              data: opts(policy.data?.rca_methods ?? ['five_why', 'fishbone']),
              required: true,
            },
            { name: 'problem_statement', label: 'Problem statement', kind: 'textarea' },
          ]}
          onSubmit={(v) => run({ path: '/rca', body: { ...owner, ...v } }, 'Analysis started')}
          onClose={() => setStarting(false)}
        />
      )}
    </Stack>
  );
}

function RcaCard({ rca, canManage }: { rca: QualityRca; canManage: boolean }) {
  const { run } = useQaRun();
  const editable = canManage && rca.status === 'draft';
  const whys0 = Array.isArray(rca.analysis.whys) ? (rca.analysis.whys as string[]) : [];
  const bones0 = (rca.analysis.fishbone ?? {}) as Record<string, string>;
  const [problem, setProblem] = useState(rca.problem_statement ?? '');
  const [whys, setWhys] = useState<string[]>([0, 1, 2, 3, 4].map((i) => whys0[i] ?? ''));
  const [bones, setBones] = useState<Record<string, string>>(bones0);
  const [notes, setNotes] = useState(
    typeof rca.analysis.notes === 'string' ? rca.analysis.notes : '',
  );
  const [rootCause, setRootCause] = useState(rca.root_cause ?? '');
  const [factors, setFactors] = useState(rca.contributing_factors ?? '');
  const [codeId, setCodeId] = useState<string | null>(rca.root_cause_code?.id ?? null);
  const codes = useQualityCodes('root_cause', 'active');
  const analysis =
    rca.method === 'five_why'
      ? { whys: whys.filter((w) => w.trim()) }
      : rca.method === 'fishbone'
        ? { fishbone: bones }
        : { notes };
  const save = () =>
    run(
      {
        path: `/rca/${rca.id}`,
        method: 'PATCH',
        body: {
          problem_statement: problem || null,
          analysis,
          root_cause: rootCause || null,
          root_cause_code_id: codeId,
          contributing_factors: factors || null,
        },
        version: rca.version,
      },
      'Analysis saved',
    );
  return (
    <Card withBorder>
      <Stack gap="xs">
        <Group justify="space-between">
          <Group gap="xs">
            <Text fw={600}>{label(rca.method)}</Text>
            <QaBadge value={rca.status} />
            {rca.completed_at && (
              <Text size="xs" c="dimmed">
                completed {dateTime(rca.completed_at)}
              </Text>
            )}
          </Group>
          {editable && (
            <Group gap="xs">
              <Button size="compact-xs" variant="default" onClick={() => quietly(save())}>
                Save
              </Button>
              <Button
                size="compact-xs"
                onClick={() =>
                  quietly(
                    run(
                      { path: `/rca/${rca.id}/complete`, version: rca.version },
                      'Analysis completed',
                    ),
                  )
                }
              >
                Complete
              </Button>
            </Group>
          )}
        </Group>
        <Textarea
          label="Problem statement"
          autosize
          readOnly={!editable}
          value={problem}
          onChange={(e) => setProblem(e.currentTarget.value)}
        />
        {rca.method === 'five_why' &&
          whys.map((w, i) => (
            <TextInput
              key={i}
              label={`Why ${i + 1}`}
              readOnly={!editable}
              value={w}
              onChange={(e) => {
                const value = e.currentTarget.value;
                setWhys((s) => s.map((x, n) => (n === i ? value : x)));
              }}
            />
          ))}
        {rca.method === 'fishbone' && (
          <SimpleGrid cols={{ base: 1, md: 3 }}>
            {FISHBONE.map((b) => (
              <Textarea
                key={b}
                label={label(b)}
                autosize
                readOnly={!editable}
                value={bones[b] ?? ''}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setBones((s) => ({ ...s, [b]: value }));
                }}
              />
            ))}
          </SimpleGrid>
        )}
        {rca.method !== 'five_why' && rca.method !== 'fishbone' && (
          <Textarea
            label="Analysis"
            autosize
            readOnly={!editable}
            value={notes}
            onChange={(e) => setNotes(e.currentTarget.value)}
          />
        )}
        <Textarea
          label="Root cause"
          autosize
          readOnly={!editable}
          value={rootCause}
          onChange={(e) => setRootCause(e.currentTarget.value)}
        />
        <Group grow>
          <Select
            label="Root cause code"
            clearable
            searchable
            readOnly={!editable}
            data={(codes.data?.items ?? []).map((c) => ({
              value: c.id,
              label: `${c.code} · ${c.name}`,
            }))}
            value={codeId}
            onChange={setCodeId}
          />
          <TextInput
            label="Contributing factors"
            readOnly={!editable}
            value={factors}
            onChange={(e) => setFactors(e.currentTarget.value)}
          />
        </Group>
      </Stack>
    </Card>
  );
}

// -- CAPA ----------------------------------------------------------------------------------------
export function NewCapaModal({
  siteId,
  initial = {},
  onClose,
}: {
  siteId: string | null;
  initial?: Record<string, unknown>;
  onClose: () => void;
}) {
  const { submit } = useQaRun();
  const navigate = useNavigate();
  return (
    <FormModal
      title="New CAPA"
      submitLabel="Create"
      initial={{
        site_id: siteId,
        capa_type: 'corrective',
        source: 'other',
        priority: 3,
        submit: true,
        ...initial,
      }}
      fields={[
        plantField,
        {
          name: 'capa_type',
          label: 'Type',
          kind: 'select',
          data: opts(CapaType.options),
          required: true,
        },
        { name: 'source', label: 'Source', kind: 'select', data: opts(CapaSource.options) },
        { name: 'title', label: 'Title', kind: 'text', required: true },
        { name: 'problem_statement', label: 'Problem statement', kind: 'textarea' },
        { name: 'priority', label: 'Priority (1 highest)', kind: 'number', min: 1, max: 5 },
        employeeField('owner_employee_id', 'Owner'),
        itemField,
        machineField,
        { name: 'supplier_code', label: 'Supplier code', kind: 'text' },
        codeField('defect_code_id', 'defect', 'Defect code'),
        { name: 'investigation_due_on', label: 'Investigation due', kind: 'date' },
        { name: 'implementation_due_on', label: 'Implementation due', kind: 'date' },
        { name: 'verification_due_on', label: 'Verification due', kind: 'date' },
        {
          name: 'effectiveness_criteria',
          label: 'Effectiveness criteria',
          kind: 'textarea',
          description: 'How will you know it worked? e.g. no recurrence in 3 months',
        },
        { name: 'submit', label: 'Open now (otherwise saved as draft)', kind: 'switch' },
      ]}
      onSubmit={async (v) => {
        const created = (await submit(
          { path: '/capa', body: { ...v, submit: Boolean(v.submit) } },
          'CAPA created',
        )) as { id?: string };
        if (created?.id)
          void navigate({ to: '/quality/capa/$capaId', params: { capaId: created.id } });
      }}
      onClose={onClose}
    />
  );
}

export function CapasPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [scope, setScope] = useState('open');
  const [status, setStatus] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const access = useAccess();
  const list = useCapas({
    siteId,
    status,
    open: scope === 'open' && !status,
    overdue: scope === 'overdue',
    q: search,
  });
  const navigate = useNavigate();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Corrective & preventive actions</Title>
        <Group align="flex-end">
          <PlantFilter value={siteId} onChange={setSiteId} />
          {access.canAny(QP.capaManage) && (
            <Button onClick={() => setCreating(true)}>New CAPA</Button>
          )}
        </Group>
      </Group>
      <Group align="flex-end">
        <SegmentedControl
          value={scope}
          onChange={setScope}
          data={[
            { value: 'open', label: 'Open' },
            { value: 'overdue', label: 'Overdue' },
            { value: 'all', label: 'All' },
          ]}
        />
        <Select
          label="Status"
          clearable
          data={opts([
            'draft',
            'open',
            'investigating',
            'actions_in_progress',
            'pending_verification',
            'closed',
            'cancelled',
          ])}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Number or title"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No CAPA.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Owner</Table.Th>
                <Table.Th>Actions</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((c) => (
                <Table.Tr
                  key={c.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/quality/capa/$capaId', params: { capaId: c.id } })
                  }
                >
                  <Table.Td ff="monospace">{c.capa_number}</Table.Td>
                  <Table.Td>{c.title}</Table.Td>
                  <Table.Td>{label(c.capa_type)}</Table.Td>
                  <Table.Td>{label(c.source)}</Table.Td>
                  <Table.Td>{c.owner?.display_name ?? '–'}</Table.Td>
                  <Table.Td>
                    {c.open_actions} open
                    {c.overdue_actions ? (
                      <Text span c="red" size="sm">
                        {' '}
                        ({c.overdue_actions} overdue)
                      </Text>
                    ) : null}
                  </Table.Td>
                  <Table.Td>{day(c.implementation_due_on ?? c.investigation_due_on)}</Table.Td>
                  <Table.Td>
                    <QaBadge value={c.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {creating && <NewCapaModal siteId={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

export function CapaDetailPage() {
  const { capaId } = useParams({ strict: false }) as { capaId: string };
  const capa = useCapa(capaId);
  const history = useCapaHistory(capaId);
  const access = useAccess();
  const { run } = useQaRun();
  const [modal, setModal] = useState<string | null>(null);
  const c = capa.data;
  const manage = c ? access.can(QP.capaManage, c.site_id) : false;
  const verify = c ? access.can(QP.capaVerify, c.site_id) : false;
  const simple = (c?.allowed_actions ?? []).filter((a) => a !== 'verify' && (manage || false));
  return (
    <QueryState isLoading={capa.isLoading} error={capa.error}>
      {c && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {c.capa_number}
                </Title>
                <Badge variant="outline">{label(c.capa_type)}</Badge>
                <QaBadge value={c.status} size="md" />
                <Badge variant="outline">P{c.priority}</Badge>
                {c.reopen_count > 0 && (
                  <Badge color="orange" variant="outline">
                    reopened {c.reopen_count}×
                  </Badge>
                )}
              </Group>
              <Text size="sm">{c.title}</Text>
            </Stack>
            <Group gap="xs">
              {manage && !['closed', 'cancelled'].includes(c.status) && (
                <Button size="xs" variant="default" onClick={() => setModal('edit')}>
                  Edit
                </Button>
              )}
              {c.allowed_actions.includes('verify') && verify && (
                <Button size="xs" onClick={() => setModal('verify')}>
                  Verify effectiveness
                </Button>
              )}
              <ActionBar
                actions={simple}
                reasonRequired={['cancel', 'reopen']}
                onAction={(a, reason) =>
                  run(
                    {
                      path: `/capa/${c.id}/${actionPath(a)}`,
                      body: { reason },
                      version: c.version,
                    },
                    `CAPA: ${label(a)}`,
                  )
                }
              />
            </Group>
          </Group>
          {c.cancel_reason && (
            <Alert color="gray" title="Cancelled">
              {c.cancel_reason}
            </Alert>
          )}
          {c.status === 'investigating' && c.analyses.every((a) => a.status !== 'completed') && (
            <Alert color="blue">Complete a root cause analysis before planning the actions.</Alert>
          )}
          <Tabs defaultValue="actions" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="actions">Action plan ({c.actions.length})</Tabs.Tab>
              <Tabs.Tab value="rca">Root cause</Tabs.Tab>
              <Tabs.Tab value="effectiveness">Effectiveness ({c.checks.length})</Tabs.Tab>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="actions" pt="md">
              <CapaActions c={c} />
            </Tabs.Panel>
            <Tabs.Panel value="rca" pt="md">
              <RcaSection
                analyses={c.analyses}
                siteId={c.site_id}
                owner={{ capa_id: c.id }}
                canManage={
                  manage && ['open', 'investigating', 'actions_in_progress'].includes(c.status)
                }
              />
            </Tabs.Panel>
            <Tabs.Panel value="effectiveness" pt="md">
              {c.effectiveness_criteria && (
                <Alert color="blue" title="Criteria" mb="sm">
                  {c.effectiveness_criteria}
                </Alert>
              )}
              {c.checks.length === 0 ? (
                <Empty>Not verified yet.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>#</Table.Th>
                      <Table.Th>Result</Table.Th>
                      <Table.Th>Method</Table.Th>
                      <Table.Th>Evidence</Table.Th>
                      <Table.Th>When</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {c.checks.map((k) => (
                      <Table.Tr key={k.id}>
                        <Table.Td>{k.check_no}</Table.Td>
                        <Table.Td>
                          <QaBadge value={k.result} />
                        </Table.Td>
                        <Table.Td>{k.method ?? '–'}</Table.Td>
                        <Table.Td>{k.evidence}</Table.Td>
                        <Table.Td>{dateTime(k.verified_at)}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="overview" pt="md">
              <Card withBorder>
                <Facts
                  rows={[
                    ['Plant', <PlantName key="p" siteId={c.site_id} />],
                    ['Source', label(c.source)],
                    [
                      'Owner',
                      c.owner ? `${c.owner.display_name} · ${c.owner.employee_number}` : '–',
                    ],
                    ['Item', c.item_code ?? '–'],
                    ['Supplier', c.supplier_code ?? '–'],
                    [
                      'Defect code',
                      c.defect_code ? `${c.defect_code.code} · ${c.defect_code.name}` : '–',
                    ],
                    ['Investigation due', day(c.investigation_due_on)],
                    ['Implementation due', day(c.implementation_due_on)],
                    ['Verification due', day(c.verification_due_on)],
                    ['Closed', dateTime(c.closed_at)],
                    [
                      'Non-conformances',
                      c.ncrs.length ? (
                        <Group key="n" gap="xs">
                          {c.ncrs.map((n) => (
                            <Group key={n.id} gap={4}>
                              <NcrLink id={n.id} number={n.ncr_number} />
                              <QaBadge value={n.status} size="xs" />
                            </Group>
                          ))}
                        </Group>
                      ) : (
                        '–'
                      ),
                    ],
                  ]}
                />
                {c.problem_statement && (
                  <Text size="sm" mt="sm" style={{ whiteSpace: 'pre-wrap' }}>
                    {c.problem_statement}
                  </Text>
                )}
              </Card>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <QaHistory query={history} />
            </Tabs.Panel>
          </Tabs>
          {modal === 'edit' && (
            <FormModal
              title="Edit CAPA"
              initial={{
                site_id: c.site_id,
                title: c.title,
                problem_statement: c.problem_statement,
                priority: c.priority,
                owner_employee_id: c.owner?.id ?? null,
                investigation_due_on: c.investigation_due_on,
                implementation_due_on: c.implementation_due_on,
                verification_due_on: c.verification_due_on,
                effectiveness_criteria: c.effectiveness_criteria,
              }}
              fields={[
                { name: 'title', label: 'Title', kind: 'text', required: true },
                { name: 'problem_statement', label: 'Problem statement', kind: 'textarea' },
                { name: 'priority', label: 'Priority (1 highest)', kind: 'number', min: 1, max: 5 },
                employeeField('owner_employee_id', 'Owner'),
                { name: 'investigation_due_on', label: 'Investigation due', kind: 'date' },
                { name: 'implementation_due_on', label: 'Implementation due', kind: 'date' },
                { name: 'verification_due_on', label: 'Verification due', kind: 'date' },
                {
                  name: 'effectiveness_criteria',
                  label: 'Effectiveness criteria',
                  kind: 'textarea',
                },
              ]}
              onSubmit={(v) => {
                const { site_id: _s, ...changes } = v;
                void _s;
                return run(
                  { path: `/capa/${c.id}`, method: 'PATCH', body: changes, version: c.version },
                  'CAPA saved',
                );
              }}
              onClose={() => setModal(null)}
            />
          )}
          {modal === 'verify' && (
            <FormModal
              title="Verify effectiveness"
              submitLabel="Record"
              initial={{ result: 'effective', criteria: c.effectiveness_criteria }}
              fields={[
                {
                  name: 'result',
                  label: 'Result',
                  kind: 'select',
                  data: opts(EffectivenessResult.options),
                  required: true,
                },
                {
                  name: 'method',
                  label: 'Method',
                  kind: 'text',
                  description: 'e.g. 3 months of inspection data, audit',
                },
                { name: 'criteria', label: 'Criteria', kind: 'textarea' },
                { name: 'evidence', label: 'Evidence', kind: 'textarea', required: true },
              ]}
              onSubmit={(v) =>
                run(
                  { path: `/capa/${c.id}/verify-effectiveness`, body: v, version: c.version },
                  'Effectiveness recorded',
                )
              }
              onClose={() => setModal(null)}
            >
              <Text size="sm" c="dimmed">
                Effective closes the CAPA; partially or not effective sends it back to the action
                plan. The CAPA owner cannot verify their own CAPA.
              </Text>
            </FormModal>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function CapaActions({ c }: { c: CapaDetail }) {
  const access = useAccess();
  const { run } = useQaRun();
  const [adding, setAdding] = useState(false);
  const [completing, setCompleting] = useState<string | null>(null);
  const manage =
    access.can(QP.capaManage, c.site_id) &&
    !['closed', 'cancelled', 'pending_verification'].includes(c.status);
  const complete = access.can(QP.capaComplete, c.site_id);
  return (
    <Stack>
      {manage && (
        <Group>
          <Button size="xs" onClick={() => setAdding(true)}>
            Add action
          </Button>
        </Group>
      )}
      {c.actions.length === 0 ? (
        <Empty>No actions planned yet.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Type</Table.Th>
              <Table.Th>Action</Table.Th>
              <Table.Th>Owner</Table.Th>
              <Table.Th>Due</Table.Th>
              <Table.Th w={120}>Progress</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {c.actions.map((a) => (
              <Table.Tr key={a.id}>
                <Table.Td>{label(a.action_type)}</Table.Td>
                <Table.Td>
                  {a.description}
                  {a.completion_notes && (
                    <Text size="xs" c="dimmed">
                      {a.completion_notes}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>{a.owner?.display_name ?? '–'}</Table.Td>
                <Table.Td c={a.is_overdue ? 'red' : undefined}>{day(a.due_on)}</Table.Td>
                <Table.Td>
                  <Progress value={a.status === 'done' ? 100 : a.progress_percent} size="sm" />
                </Table.Td>
                <Table.Td>
                  <QaBadge value={a.status} />
                </Table.Td>
                <Table.Td>
                  {['open', 'in_progress'].includes(a.status) && (
                    <Group gap={4} wrap="nowrap">
                      {(complete || manage) && (
                        <NumberInput
                          size="xs"
                          w={70}
                          min={0}
                          max={100}
                          suffix="%"
                          defaultValue={a.progress_percent}
                          onBlur={(e) => {
                            const value = Number(e.currentTarget.value.replace('%', ''));
                            if (!Number.isNaN(value) && value !== a.progress_percent)
                              quietly(
                                run(
                                  {
                                    path: `/capa-actions/${a.id}`,
                                    method: 'PATCH',
                                    body: {
                                      progress_percent: value,
                                      status: value > 0 ? 'in_progress' : 'open',
                                    },
                                    version: a.version,
                                  },
                                  'Progress saved',
                                ),
                              );
                          }}
                        />
                      )}
                      {complete && (
                        <Button size="compact-xs" onClick={() => setCompleting(a.id)}>
                          Done
                        </Button>
                      )}
                      {manage && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="red"
                          onClick={() =>
                            quietly(
                              run(
                                {
                                  path: `/capa-actions/${a.id}/cancel`,
                                  body: {},
                                  version: a.version,
                                },
                                'Action cancelled',
                              ),
                            )
                          }
                        >
                          Cancel
                        </Button>
                      )}
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {adding && (
        <FormModal
          title="Add action"
          submitLabel="Add"
          initial={{
            site_id: c.site_id,
            action_type: c.capa_type === 'preventive' ? 'preventive' : 'corrective',
          }}
          fields={[
            {
              name: 'action_type',
              label: 'Type',
              kind: 'select',
              data: opts(CapaActionType.options),
              required: true,
            },
            { name: 'description', label: 'Action', kind: 'textarea', required: true },
            employeeField('owner_employee_id', 'Owner'),
            { name: 'due_on', label: 'Due', kind: 'date' },
          ]}
          onSubmit={(v) => {
            const { site_id: _s, ...body } = v;
            void _s;
            return run({ path: `/capa/${c.id}/actions`, body }, 'Action added');
          }}
          onClose={() => setAdding(false)}
        />
      )}
      {completing && (
        <FormModal
          title="Complete action"
          submitLabel="Done"
          fields={[{ name: 'notes', label: 'What was done', kind: 'textarea', required: true }]}
          onSubmit={(v) =>
            run(
              { path: `/capa-actions/${completing}/complete`, body: { notes: v.notes } },
              'Action completed',
            )
          }
          onClose={() => setCompleting(null)}
        />
      )}
    </Stack>
  );
}

// -- approvals -----------------------------------------------------------------------------------
export function ApprovalsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [scope, setScope] = useState('mine');
  const [subject, setSubject] = useState<string | null>(null);
  const pending = usePendingApprovals();
  const list = useApprovals({
    siteId,
    subjectType: subject,
    status: scope === 'pending' ? 'pending' : null,
  });
  const [open, setOpen] = useState<string | null>(null);
  const users = useUserNames();
  const rows: ApprovalRequest[] =
    scope === 'mine'
      ? (pending.data?.items ?? []).filter((r) => !subject || r.subject_type === subject)
      : (list.data?.pages.flatMap((p) => p.items) ?? []);
  const query = scope === 'mine' ? pending : list;
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Quality approvals</Title>
        <PlantFilter value={siteId} onChange={setSiteId} />
      </Group>
      <Group align="flex-end">
        <SegmentedControl
          value={scope}
          onChange={setScope}
          data={[
            {
              value: 'mine',
              label: `Waiting for me${pending.data ? ` (${pending.data.items.length})` : ''}`,
            },
            { value: 'pending', label: 'All pending' },
            { value: 'all', label: 'All' },
          ]}
        />
        <Select
          label="Subject"
          clearable
          data={opts(ApprovalSubject.options)}
          value={subject}
          onChange={setSubject}
        />
      </Group>
      <QueryState isLoading={query.isLoading} error={query.error}>
        {rows.length === 0 ? (
          <Empty>No approval requests.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Request</Table.Th>
                <Table.Th>Subject</Table.Th>
                <Table.Th>Summary</Table.Th>
                <Table.Th>Level</Table.Th>
                <Table.Th>Requested</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(r.id)}>
                  <Table.Td ff="monospace">{r.request_number}</Table.Td>
                  <Table.Td>{label(r.subject_type)}</Table.Td>
                  <Table.Td>{r.summary}</Table.Td>
                  <Table.Td>
                    {r.current_level}/{r.required_levels}
                  </Table.Td>
                  <Table.Td>
                    {dateTime(r.requested_at)} · {users.name(r.requested_by)}
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {scope !== 'mine' && <LoadMore query={list} />}
      </QueryState>
      {open && <ApprovalPanel id={open} onClose={() => setOpen(null)} />}
    </Stack>
  );
}

function ApprovalPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const approval = useApproval(id);
  const { run } = useQaRun();
  const users = useUserNames();
  const [comments, setComments] = useState('');
  const [assignee, setAssignee] = useState<string | null>(null);
  const a = approval.data;
  const decide = (action: string, message: string) =>
    quietly(
      run(
        {
          path: `/approvals/${id}/${action}`,
          body: { comments: comments.trim() || null },
          version: a?.version,
        },
        message,
      ).then(() => {
        setComments('');
        onClose();
      }),
    );
  return (
    <FormModal
      title="Approval request"
      submitLabel="Close"
      fields={[]}
      onSubmit={async () => undefined}
      onClose={onClose}
    >
      <QueryState isLoading={approval.isLoading} error={approval.error}>
        {a && (
          <Stack>
            <Group gap="xs">
              <Text ff="monospace" fw={600}>
                {a.request_number}
              </Text>
              <QaBadge value={a.status} />
              <Text size="sm">{label(a.subject_type)}</Text>
            </Group>
            <Text size="sm">{a.summary}</Text>
            <Facts
              rows={[
                ['Plant', <PlantName key="p" siteId={a.site_id} />],
                [
                  'Lot',
                  a.lot_id ? <BatchLink key="l" lotId={a.lot_id} number="quality view" /> : '–',
                ],
                [
                  'Inspection',
                  a.inspection_id ? (
                    <InspectionLink key="i" id={a.inspection_id} number="open" />
                  ) : (
                    '–'
                  ),
                ],
                ['Levels', `${a.current_level} of ${a.required_levels} approved`],
                ['Requested by', `${users.name(a.requested_by)} · ${dateTime(a.requested_at)}`],
                ['Assigned to', users.name(a.assigned_to_user_id)],
              ]}
            />
            {a.decisions.length > 0 && (
              <Table fz="sm">
                <Table.Tbody>
                  {a.decisions.map((d) => (
                    <Table.Tr key={d.id}>
                      <Table.Td>L{d.level}</Table.Td>
                      <Table.Td>
                        <QaBadge value={d.decision} />
                      </Table.Td>
                      <Table.Td>
                        {users.name(d.decided_by)}
                        {d.on_behalf_of ? ` for ${users.name(d.on_behalf_of)}` : ''}
                      </Table.Td>
                      <Table.Td>{d.comments ?? ''}</Table.Td>
                      <Table.Td>{dateTime(d.decided_at)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            {a.status === 'pending' && a.engine === 'workflow' && <InWorkflowNote />}
            {a.status === 'pending' && a.engine !== 'workflow' && (
              <>
                {a.blocked_reason && <Alert color="orange">{a.blocked_reason}</Alert>}
                <Textarea
                  label="Comments"
                  value={comments}
                  onChange={(e) => setComments(e.currentTarget.value)}
                />
                <Group gap="xs">
                  <Button
                    size="xs"
                    disabled={!a.can_decide}
                    onClick={() => decide('approve', 'Approved')}
                  >
                    Approve
                  </Button>
                  <Button
                    size="xs"
                    variant="light"
                    color="yellow"
                    disabled={!a.can_decide}
                    onClick={() => decide('request-changes', 'Changes requested')}
                  >
                    Request changes
                  </Button>
                  <Button
                    size="xs"
                    variant="light"
                    color="red"
                    disabled={!a.can_decide}
                    onClick={() => decide('reject', 'Rejected')}
                  >
                    Reject
                  </Button>
                </Group>
                <Group align="flex-end" gap="xs">
                  <Select
                    label="Assign to"
                    searchable
                    clearable
                    data={users.options}
                    value={assignee}
                    onChange={setAssignee}
                    w={260}
                  />
                  <Button
                    size="xs"
                    variant="default"
                    onClick={() =>
                      quietly(
                        run(
                          {
                            path: `/approvals/${id}/assign`,
                            body: { assigned_to_user_id: assignee },
                            version: a.version,
                          },
                          'Assigned',
                        ),
                      )
                    }
                  >
                    Assign
                  </Button>
                </Group>
              </>
            )}
          </Stack>
        )}
      </QueryState>
    </FormModal>
  );
}

// -- reports -------------------------------------------------------------------------------------
/** Report rows as a CSV file (columns in report order, RFC 4180 quoting). */
function downloadCsv(
  r: { columns: string[]; rows: Record<string, unknown>[]; from: string; to: string },
  name: string,
) {
  const esc = (v: unknown) => {
    const t = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const text = [
    r.columns.join(','),
    ...r.rows.map((row) => r.columns.map((c) => esc(row[c])).join(',')),
  ].join('\r\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `quality-${name}-${r.from}-${r.to}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function QualityReportsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [name, setName] = useState<QualityReportName>('inspection-performance');
  const [from, setFrom] = useState(isoDay(-90));
  const [to, setTo] = useState(isoDay(0));
  const [type, setType] = useState<string | null>(null);
  const report = useQualityReport(name, { siteId, from, to, inspectionType: type });
  const r = report.data;
  const cell = (v: string | number | null | undefined) =>
    v === null || v === undefined ? '–' : String(v);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Quality reports</Title>
        <Group align="flex-end">
          <PlantFilter value={siteId} onChange={setSiteId} />
          <Button
            variant="default"
            disabled={!r || r.rows.length === 0}
            onClick={() => r && downloadCsv(r, name)}
          >
            CSV
          </Button>
        </Group>
      </Group>
      <Group align="flex-end">
        <Select
          label="Report"
          w={380}
          data={Object.entries(QUALITY_REPORTS).map(([value, title]) => ({ value, label: title }))}
          value={name}
          onChange={(v) => v && setName(v as QualityReportName)}
        />
        <TextInput
          type="date"
          label="From"
          value={from}
          onChange={(e) => setFrom(e.currentTarget.value)}
        />
        <TextInput
          type="date"
          label="To"
          value={to}
          onChange={(e) => setTo(e.currentTarget.value)}
        />
        <Select
          label="Inspection type"
          clearable
          data={opts(InspectionType.options)}
          value={type}
          onChange={setType}
        />
      </Group>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {r && (
          <Stack>
            {Object.keys(r.summary).length > 0 && (
              <SimpleGrid cols={{ base: 2, md: 4, lg: 6 }}>
                {Object.entries(r.summary).map(([k, v]) => (
                  <Stat key={k} label={label(k)} value={cell(v)} />
                ))}
              </SimpleGrid>
            )}
            {r.rows.length === 0 ? (
              <Empty>No data in this period.</Empty>
            ) : (
              <Table striped fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    {r.columns.map((c) => (
                      <Table.Th key={c}>{label(c)}</Table.Th>
                    ))}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {r.rows.map((row, i) => (
                    <Table.Tr key={i}>
                      {r.columns.map((c) => (
                        <Table.Td key={c} ta={typeof row[c] === 'number' ? 'right' : undefined}>
                          {cell(row[c])}
                        </Table.Td>
                      ))}
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- settings ------------------------------------------------------------------------------------
/** Checkpoint library and checkpoint types (plan §3): reusable checkpoints for plan builders. */
export function CheckpointLibraryPage() {
  const access = useAccess();
  return (
    <Stack>
      <Title order={2}>Checkpoint library</Title>
      <Tabs defaultValue="library" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="library">Library</Tabs.Tab>
          <Tabs.Tab value="types">Checkpoint types</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="library" pt="md">
          <LibraryPanel editable={access.canAny(QP.planManage)} />
        </Tabs.Panel>
        <Tabs.Panel value="types" pt="md">
          <TypesPanel editable={access.canAny(QP.config)} />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

export function QualitySettingsPage() {
  const access = useAccess();
  const config = access.canAny(QP.config);
  return (
    <Stack>
      <Title order={2}>Quality settings</Title>
      <Tabs defaultValue="policy" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="types">Checkpoint types</Tabs.Tab>
          <Tabs.Tab value="codes">Defect & cause codes</Tabs.Tab>
          <Tabs.Tab value="library">Checkpoint library</Tabs.Tab>
          <Tabs.Tab value="delegations">Delegations</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="md">
          <PolicyPanel editable={config} />
        </Tabs.Panel>
        <Tabs.Panel value="types" pt="md">
          <TypesPanel editable={config} />
        </Tabs.Panel>
        <Tabs.Panel value="codes" pt="md">
          <CodesPanel editable={config} />
        </Tabs.Panel>
        <Tabs.Panel value="library" pt="md">
          <LibraryPanel editable={access.canAny(QP.planManage)} />
        </Tabs.Panel>
        <Tabs.Panel value="delegations" pt="md">
          <DelegationsPanel />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

const SWITCHES: [keyof QualityPolicy, string][] = [
  [
    'inspection_on_receipt',
    'Create an incoming inspection when a lot is received into inspection status',
  ],
  [
    'inspection_on_operation',
    'Create an in-process inspection when a production operation completes (if a plan matches)',
  ],
  ['inspection_on_order_completion', 'Create a final inspection when a production order completes'],
  ['release_request_on_pass', 'Request batch release when an inspection passes'],
  ['hold_on_failure', 'Put the batch on hold when an inspection fails'],
  ['ncr_on_failure', 'Raise an NCR when an inspection fails'],
  ['ncr_on_critical_defect', 'Raise an NCR for every critical defect'],
  ['capa_on_repeat_defects', 'Propose a CAPA when a defect code repeats'],
  ['sod_inspector_cannot_approve', 'The inspector cannot review or approve their own work'],
  ['sod_capa_owner_cannot_verify', 'The CAPA owner cannot verify its effectiveness'],
];

function PolicyPanel({ editable }: { editable: boolean }) {
  const policy = useQualityPolicy();
  const p = policy.data;
  return (
    <QueryState isLoading={policy.isLoading} error={policy.error}>
      {p && <PolicyForm key={p.version} p={p} editable={editable} />}
    </QueryState>
  );
}

function PolicyForm({ p, editable }: { p: QualityPolicy; editable: boolean }) {
  const { run, isPending } = useQaRun();
  const [v, setV] = useState<QualityPolicy>(p);
  const set = <K extends keyof QualityPolicy>(k: K, value: QualityPolicy[K]) =>
    setV((s) => ({ ...s, [k]: value }));
  const levels = v.approval_levels;
  const setLevel = (
    k: 'batch_release' | 'batch_reject' | 'batch_rework' | 'deviation',
    n: number,
  ) => set('approval_levels', { ...levels, [k]: n });
  const save = () => {
    const { version: _v, updated_at: _u, ...body } = v;
    void _v;
    void _u;
    quietly(run({ path: '/policy', method: 'PUT', body, version: p.version }, 'Policy saved'));
  };
  const num = (
    value: number,
    onChange: (n: number) => void,
    title: string,
    min = 0,
    max = 1000,
  ) => (
    <NumberInput
      label={title}
      min={min}
      max={max}
      readOnly={!editable}
      value={value}
      onChange={(n) => typeof n === 'number' && onChange(n)}
    />
  );
  return (
    <Stack maw={900}>
      <Card withBorder>
        <Stack gap="xs">
          <Text fw={600} size="sm">
            Automation
          </Text>
          {SWITCHES.map(([k, title]) => (
            <Switch
              key={k}
              label={title}
              disabled={!editable}
              checked={Boolean(v[k])}
              onChange={(e) => set(k, e.currentTarget.checked as never)}
            />
          ))}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            {num(
              v.repeat_defect_threshold,
              (n) => set('repeat_defect_threshold', n),
              'Repeat defects threshold',
              2,
              100,
            )}
            {num(
              v.repeat_defect_window_days,
              (n) => set('repeat_defect_window_days', n),
              'Repeat defects window (days)',
              1,
              365,
            )}
          </SimpleGrid>
          <MultiSelect
            label="Inspection types that need a review"
            readOnly={!editable}
            data={opts(InspectionType.options)}
            value={v.review_required_types}
            onChange={(x) =>
              set('review_required_types', x as QualityPolicy['review_required_types'])
            }
          />
          <MultiSelect
            label="NCR severities that require containment"
            readOnly={!editable}
            data={opts(QualitySeverity.options)}
            value={v.containment_required_severities}
            onChange={(x) =>
              set(
                'containment_required_severities',
                x as QualityPolicy['containment_required_severities'],
              )
            }
          />
        </Stack>
      </Card>
      <Card withBorder>
        <Stack gap="xs">
          <Text fw={600} size="sm">
            Approval levels (0 = no approval)
          </Text>
          <Select
            label="Approvals decided in"
            description={ENGINE_HINT}
            readOnly={!editable}
            allowDeselect={false}
            data={engineOptions('Quality')}
            value={v.approval_engine}
            onChange={(x) => x && set('approval_engine', x as QualityPolicy['approval_engine'])}
          />
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            {num(levels.batch_release, (n) => setLevel('batch_release', n), 'Batch release', 0, 3)}
            {num(levels.batch_reject, (n) => setLevel('batch_reject', n), 'Batch reject', 0, 3)}
            {num(levels.batch_rework, (n) => setLevel('batch_rework', n), 'Batch rework', 0, 3)}
            {num(levels.deviation, (n) => setLevel('deviation', n), 'Deviation (use as is)', 0, 3)}
          </SimpleGrid>
          <Text size="sm">NCR disposition by severity</Text>
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            {(['critical', 'major', 'minor', 'cosmetic'] as const).map((s) => (
              <div key={s}>
                {num(
                  levels.ncr_disposition[s],
                  (n) =>
                    set('approval_levels', {
                      ...levels,
                      ncr_disposition: { ...levels.ncr_disposition, [s]: n },
                    }),
                  label(s),
                  0,
                  3,
                )}
              </div>
            ))}
          </SimpleGrid>
          <Text size="sm">NCR due days by severity</Text>
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            {(['critical', 'major', 'minor', 'cosmetic'] as const).map((s) => (
              <div key={s}>
                {num(
                  v.ncr_due_days[s] ?? 30,
                  (n) => set('ncr_due_days', { ...v.ncr_due_days, [s]: n }),
                  label(s),
                  1,
                  365,
                )}
              </div>
            ))}
          </SimpleGrid>
        </Stack>
      </Card>
      <Card withBorder>
        <SimpleGrid cols={{ base: 1, md: 3 }}>
          {num(
            v.instruction_retry_minutes,
            (n) => set('instruction_retry_minutes', n),
            'Resend inventory instructions after (min)',
            1,
            1440,
          )}
          {num(
            v.instruction_max_attempts,
            (n) => set('instruction_max_attempts', n),
            'Maximum instruction attempts',
            1,
            50,
          )}
          <TextInput
            label="Currency"
            readOnly={!editable}
            value={v.currency_code}
            onChange={(e) => set('currency_code', e.currentTarget.value.toUpperCase())}
          />
        </SimpleGrid>
        <TextInput
          mt="xs"
          label="Root cause analysis methods"
          description="Comma separated, e.g. five_why, fishbone, fault_tree"
          readOnly={!editable}
          value={v.rca_methods.join(', ')}
          onChange={(e) =>
            set(
              'rca_methods',
              e.currentTarget.value
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean),
            )
          }
        />
      </Card>
      {editable && (
        <Group>
          <Button loading={isPending} onClick={save}>
            Save policy
          </Button>
        </Group>
      )}
    </Stack>
  );
}

function TypesPanel({ editable }: { editable: boolean }) {
  const types = useCheckpointTypes();
  const { run } = useQaRun();
  const [modal, setModal] = useState<'new' | string | null>(null);
  const rows = types.data?.items ?? [];
  const editing = rows.find((t) => t.id === modal);
  return (
    <Stack>
      {editable && (
        <Group>
          <Button size="xs" onClick={() => setModal('new')}>
            New type
          </Button>
          <Button
            size="xs"
            variant="default"
            onClick={() =>
              quietly(run({ path: '/checkpoint-types/seed-defaults' }, 'Default types added'))
            }
          >
            Add default types
          </Button>
        </Group>
      )}
      <QueryState isLoading={types.isLoading} error={types.error}>
        {rows.length === 0 ? (
          <Empty>No checkpoint types: add the defaults to start.</Empty>
        ) : (
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Evaluation</Table.Th>
                <Table.Th>Measurement</Table.Th>
                <Table.Th>Unit</Table.Th>
                <Table.Th>Status</Table.Th>
                {editable && <Table.Th />}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((t) => (
                <Table.Tr key={t.id}>
                  <Table.Td ff="monospace">{t.code}</Table.Td>
                  <Table.Td>{t.name}</Table.Td>
                  <Table.Td>{label(t.evaluation)}</Table.Td>
                  <Table.Td>{t.measurement_kind ? label(t.measurement_kind) : '–'}</Table.Td>
                  <Table.Td>{t.default_unit ?? '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={t.status} />
                  </Table.Td>
                  {editable && (
                    <Table.Td>
                      <Group gap={4}>
                        <Button size="compact-xs" variant="light" onClick={() => setModal(t.id)}>
                          Edit
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          onClick={() =>
                            quietly(
                              run(
                                {
                                  path: `/checkpoint-types/${t.id}/${t.status === 'active' ? 'deactivate' : 'activate'}`,
                                  version: t.version,
                                },
                                'Saved',
                              ),
                            )
                          }
                        >
                          {t.status === 'active' ? 'Deactivate' : 'Activate'}
                        </Button>
                      </Group>
                    </Table.Td>
                  )}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {modal === 'new' && (
        <FormModal
          title="New checkpoint type"
          fields={[
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'evaluation',
              label: 'Evaluation',
              kind: 'select',
              data: opts(EvaluationKind.options),
              required: true,
            },
            {
              name: 'measurement_kind',
              label: 'Measurement',
              kind: 'select',
              data: opts(MeasurementKind.options),
              clearable: true,
            },
            { name: 'default_unit', label: 'Default unit', kind: 'text' },
          ]}
          onSubmit={(v) => run({ path: '/checkpoint-types', body: v }, 'Type created')}
          onClose={() => setModal(null)}
        />
      )}
      {editing && (
        <FormModal
          title={`Checkpoint type ${editing.code}`}
          initial={{
            name: editing.name,
            measurement_kind: editing.measurement_kind,
            default_unit: editing.default_unit,
          }}
          fields={[
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'measurement_kind',
              label: 'Measurement',
              kind: 'select',
              data: opts(MeasurementKind.options),
              clearable: true,
            },
            { name: 'default_unit', label: 'Default unit', kind: 'text' },
          ]}
          onSubmit={(v) =>
            run(
              {
                path: `/checkpoint-types/${editing.id}`,
                method: 'PATCH',
                body: v,
                version: editing.version,
              },
              'Type saved',
            )
          }
          onClose={() => setModal(null)}
        />
      )}
    </Stack>
  );
}

function CodesPanel({ editable }: { editable: boolean }) {
  const [codeType, setCodeType] = useState<string>('defect');
  const codes = useQualityCodes(codeType);
  const categories = useQualityCodes('defect_category', 'active');
  const { run } = useQaRun();
  const [modal, setModal] = useState<'new' | string | null>(null);
  const rows = codes.data?.items ?? [];
  const editing = rows.find((c) => c.id === modal);
  return (
    <Stack>
      <Group align="flex-end">
        <SegmentedControl
          value={codeType}
          onChange={setCodeType}
          data={opts(QualityCodeType.options)}
        />
        {editable && (
          <>
            <Button size="xs" onClick={() => setModal('new')}>
              New code
            </Button>
            <Button
              size="xs"
              variant="default"
              onClick={() => quietly(run({ path: '/codes/seed-defaults' }, 'Default codes added'))}
            >
              Add default codes
            </Button>
          </>
        )}
      </Group>
      <QueryState isLoading={codes.isLoading} error={codes.error}>
        {rows.length === 0 ? (
          <Empty>No codes of this kind.</Empty>
        ) : (
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Default severity</Table.Th>
                <Table.Th>Status</Table.Th>
                {editable && <Table.Th />}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td ff="monospace">{c.code}</Table.Td>
                  <Table.Td>{c.name}</Table.Td>
                  <Table.Td>{c.parent_code ?? '–'}</Table.Td>
                  <Table.Td>
                    {c.default_severity ? <QaBadge value={c.default_severity} /> : '–'}
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={c.status} />
                  </Table.Td>
                  {editable && (
                    <Table.Td>
                      <Group gap={4}>
                        <Button size="compact-xs" variant="light" onClick={() => setModal(c.id)}>
                          Edit
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          onClick={() =>
                            quietly(
                              run(
                                {
                                  path: `/codes/${c.id}/${c.status === 'active' ? 'deactivate' : 'activate'}`,
                                  version: c.version,
                                },
                                'Saved',
                              ),
                            )
                          }
                        >
                          {c.status === 'active' ? 'Deactivate' : 'Activate'}
                        </Button>
                      </Group>
                    </Table.Td>
                  )}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {modal === 'new' && (
        <FormModal
          title={`New ${label(codeType)} code`}
          initial={{ code_type: codeType }}
          fields={[
            {
              name: 'code_type',
              label: 'Kind',
              kind: 'select',
              data: opts(QualityCodeType.options),
              required: true,
            },
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'parent_id',
              label: 'Category (defect codes)',
              kind: 'select',
              clearable: true,
              data: (categories.data?.items ?? []).map((c) => ({
                value: c.id,
                label: `${c.code} · ${c.name}`,
              })),
            },
            {
              name: 'default_severity',
              label: 'Default severity',
              kind: 'select',
              clearable: true,
              data: opts(QualitySeverity.options),
            },
            { name: 'description', label: 'Description', kind: 'textarea' },
          ]}
          onSubmit={(v) => run({ path: '/codes', body: v }, 'Code created')}
          onClose={() => setModal(null)}
        />
      )}
      {editing && (
        <FormModal
          title={`Code ${editing.code}`}
          initial={{
            name: editing.name,
            description: editing.description,
            default_severity: editing.default_severity,
          }}
          fields={[
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'default_severity',
              label: 'Default severity',
              kind: 'select',
              clearable: true,
              data: opts(QualitySeverity.options),
            },
            { name: 'description', label: 'Description', kind: 'textarea' },
          ]}
          onSubmit={(v) =>
            run(
              { path: `/codes/${editing.id}`, method: 'PATCH', body: v, version: editing.version },
              'Code saved',
            )
          }
          onClose={() => setModal(null)}
        />
      )}
    </Stack>
  );
}

function LibraryPanel({ editable }: { editable: boolean }) {
  const templates = useCheckpointTemplates();
  const { run } = useQaRun();
  const [modal, setModal] = useState<'new' | string | null>(null);
  const rows = templates.data?.items ?? [];
  const editing = rows.find((t) => t.id === modal);
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Reusable checkpoints: plans copy them, so later changes here do not alter existing plan
        versions.
      </Text>
      {editable && (
        <Group>
          <Button size="xs" onClick={() => setModal('new')}>
            New library checkpoint
          </Button>
        </Group>
      )}
      <QueryState isLoading={templates.isLoading} error={templates.error}>
        {rows.length === 0 ? (
          <Empty>The library is empty.</Empty>
        ) : (
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Criticality</Table.Th>
                <Table.Th>Status</Table.Th>
                {editable && <Table.Th />}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((t) => (
                <Table.Tr key={t.id}>
                  <Table.Td ff="monospace">{t.code}</Table.Td>
                  <Table.Td>{t.name}</Table.Td>
                  <Table.Td>{t.checkpoint_type_code}</Table.Td>
                  <Table.Td>
                    <QaBadge value={t.criticality} />
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={t.status} />
                  </Table.Td>
                  {editable && (
                    <Table.Td>
                      <Group gap={4}>
                        <Button size="compact-xs" variant="light" onClick={() => setModal(t.id)}>
                          Edit
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          onClick={() =>
                            quietly(
                              run(
                                {
                                  path: `/checkpoints/${t.id}/${t.status === 'active' ? 'deactivate' : 'activate'}`,
                                  version: t.version,
                                },
                                'Saved',
                              ),
                            )
                          }
                        >
                          {t.status === 'active' ? 'Deactivate' : 'Activate'}
                        </Button>
                      </Group>
                    </Table.Td>
                  )}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {modal === 'new' && (
        <FormModal
          title="New library checkpoint"
          initial={NEW_CHECKPOINT}
          fields={checkpointFields}
          onSubmit={(v) =>
            run(
              { path: '/checkpoints', body: checkpointFromForm(v) },
              'Checkpoint added to the library',
            )
          }
          onClose={() => setModal(null)}
        />
      )}
      {editing && (
        <FormModal
          title={`Library checkpoint ${editing.code}`}
          initial={checkpointToForm(editing)}
          fields={checkpointFields.filter((f) => f.name !== 'code')}
          onSubmit={(v) => {
            const { code: _c, ...changes } = checkpointFromForm(v) as Record<string, unknown>;
            void _c;
            return run(
              {
                path: `/checkpoints/${editing.id}`,
                method: 'PATCH',
                body: changes,
                version: editing.version,
              },
              'Checkpoint saved',
            );
          }}
          onClose={() => setModal(null)}
        />
      )}
    </Stack>
  );
}

function DelegationsPanel() {
  const delegations = useDelegations();
  const users = useUserNames();
  const { run } = useQaRun();
  const [adding, setAdding] = useState(false);
  const rows = delegations.data?.items ?? [];
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        A delegate may decide approvals on behalf of the delegator during the period (for example
        during leave). Decisions record both names.
      </Text>
      <Group>
        <Button size="xs" onClick={() => setAdding(true)}>
          New delegation
        </Button>
      </Group>
      <QueryState isLoading={delegations.isLoading} error={delegations.error}>
        {rows.length === 0 ? (
          <Empty>No delegations.</Empty>
        ) : (
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Delegator</Table.Th>
                <Table.Th>Delegate</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Subjects</Table.Th>
                <Table.Th>Period</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>{users.name(d.delegator_user_id)}</Table.Td>
                  <Table.Td>{users.name(d.delegate_user_id)}</Table.Td>
                  <Table.Td>{d.site_id ? <PlantName siteId={d.site_id} /> : 'All plants'}</Table.Td>
                  <Table.Td>
                    {d.subject_types.length ? d.subject_types.map(label).join(', ') : 'all'}
                  </Table.Td>
                  <Table.Td>
                    {dateTime(d.valid_from)} → {dateTime(d.valid_to)}
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={d.status} />
                  </Table.Td>
                  <Table.Td>
                    {d.status === 'active' && (
                      <Button
                        size="compact-xs"
                        variant="light"
                        color="red"
                        onClick={() =>
                          quietly(
                            run(
                              { path: `/delegations/${d.id}/revoke`, version: d.version },
                              'Delegation revoked',
                            ),
                          )
                        }
                      >
                        Revoke
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {adding && (
        <FormModal
          title="New delegation"
          fields={[
            {
              name: 'delegator_user_id',
              label: 'Delegator (empty = me)',
              kind: 'select',
              clearable: true,
              data: users.options,
            },
            {
              name: 'delegate_user_id',
              label: 'Delegate',
              kind: 'select',
              required: true,
              data: users.options,
            },
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
              render: (v, set, error) => (
                <PlantPicker
                  label="Plant"
                  placeholder="All plants"
                  clearable
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'subject_types',
              label: 'Subjects',
              kind: 'custom',
              render: (v, set) => (
                <MultiSelect
                  label="Subjects"
                  placeholder="All subjects"
                  data={opts(ApprovalSubject.options)}
                  value={(v as string[]) ?? []}
                  onChange={set}
                />
              ),
            },
            { name: 'valid_from', label: 'From', kind: 'datetime', required: true },
            { name: 'valid_to', label: 'To', kind: 'datetime', required: true },
            { name: 'reason', label: 'Reason', kind: 'textarea' },
          ]}
          onSubmit={async (v) => {
            await run(
              { path: '/delegations', body: { ...v, subject_types: v.subject_types ?? [] } },
              'Delegation created',
            );
            notifySuccess('The delegate can now decide approvals in this period');
          }}
          onClose={() => setAdding(false)}
        />
      )}
    </Stack>
  );
}
