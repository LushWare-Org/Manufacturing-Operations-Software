/**
 * Procurement screens, part 1 (docs/DEV_SECTIONS/H §3): overview dashboard, suppliers,
 * purchase requisitions, demand signals and the approvals inbox.
 */
import { BaseHint } from '../components/InventoryParts';
import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  Progress,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { ListSearch } from '../router';
import {
  AddressType,
  CertificationType,
  CommunicationChannel,
  CommunicationDirection,
  DemandStatus,
  ProcurementApprovalStatus,
  ProcurementApprovalSubject,
  ProcurementPriority,
  PurchaseType,
  RequisitionStatus,
  SupplierQualificationResult,
  SupplierQualificationType,
  SupplierRisk,
  SupplierStatus,
  type RequisitionDetail,
  type RequisitionLineInput,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useCommunications,
  useDemandSignals,
  useProcApprovals,
  useProcurementDashboard,
  usePurchaseOrders,
  useRequisition,
  useRequisitions,
  useSupplier,
  useSupplierItems,
  useSupplierPerformance,
  useSuppliers,
} from '../api/procurement';
import { DepartmentPicker } from '../components/MachineForms';
import { ItemPicker, PlantPicker } from '../components/Pickers';
import {
  ActionBar,
  ApprovalDecisionButtons,
  ApprovalPanel,
  approvalSubjectDoc,
  CodeText,
  day,
  DocLink,
  DocumentTimeline,
  Empty,
  Facts,
  FieldsModal,
  Kpi,
  label,
  LoadMore,
  money,
  opts,
  pct,
  PlantName,
  ProcBadge,
  q,
  ReasonModal,
  SupplierPicker,
  useOpenDoc,
  usePlantFilter,
  useProcRun,
  type ActionSpec,
  type FieldSpec,
} from '../components/ProcurementParts';
import { AttachedDocuments } from '../components/AttachedDocuments';
import { QueryState } from '../components/QueryState';
import { EmployeePicker } from '../components/WorkforceParts';

const P = {
  REQ_READ: 'procurement.requisition.read',
  REQ_CREATE: 'procurement.requisition.create',
  REQ_MANAGE: 'procurement.requisition.manage',
  SUP_MANAGE: 'procurement.supplier.manage',
  RFQ_MANAGE: 'procurement.rfq.manage',
  PO_CREATE: 'procurement.po.create',
  SPEND: 'procurement.spend.read',
};

// == overview ====================================================================================
export function ProcurementDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const dashboard = useProcurementDashboard(siteId);
  const access = useAccess();
  const open = useOpenDoc();
  const navigate = useNavigate();
  const go = (to: string, search: ListSearch) => void navigate({ to, search } as never);
  const d = dashboard.data;
  const c = d?.counts;
  const maxWeek = Math.max(1, ...(d?.spend_trend ?? []).map((w) => Number(w.amount_base)));
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Procurement</Title>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && c && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 5 }}>
              <Kpi
                label="Requisitions to approve"
                onClick={() => go('/procurement/requisitions', { status: 'pending_approval' })}
                value={c.requisitions_pending_approval}
              />
              <Kpi
                label="Approved, not ordered"
                onClick={() => go('/procurement/requisitions', { status: 'approved' })}
                value={c.requisitions_awaiting_order}
              />
              <Kpi
                label="Open demand signals"
                onClick={() => go('/procurement/demand', { status: 'open' })}
                value={c.demand_signals_open}
              />
              <Kpi
                label="Active RFQs"
                onClick={() => go('/procurement/rfqs', {})}
                value={c.rfqs_active}
              />
              <Kpi
                label="Quotations to evaluate"
                onClick={() => go('/procurement/rfqs', { status: 'sent' })}
                value={c.quotations_to_evaluate}
              />
              <Kpi
                label="POs to approve"
                onClick={() => go('/procurement/orders', { status: 'pending_approval' })}
                value={c.pos_pending_approval}
              />
              <Kpi
                label="Open POs"
                onClick={() => go('/procurement/orders', {})}
                value={c.pos_open}
              />
              <Kpi
                label="Awaiting confirmation"
                onClick={() => go('/procurement/orders', { status: 'issued' })}
                value={c.pos_awaiting_confirmation}
              />
              <Kpi
                label="Deliveries in transit"
                onClick={() => go('/procurement/deliveries', { view: 'open' })}
                value={c.deliveries_in_transit}
              />
              <Kpi
                label="Delayed deliveries"
                onClick={() => go('/procurement/deliveries', { view: 'delayed' })}
                value={c.deliveries_delayed}
                color={c.deliveries_delayed ? 'red' : undefined}
              />
              <Kpi
                label="Overdue PO lines"
                onClick={() => go('/procurement/receipts', { tab: 'worklist' })}
                value={c.overdue_lines}
                color={c.overdue_lines ? 'orange' : undefined}
              />
              <Kpi
                label="Receipts to process"
                onClick={() => go('/procurement/receipts', { tab: 'receipts', status: 'draft' })}
                value={c.receipts_to_process}
              />
              <Kpi
                label="Posting exceptions"
                onClick={() => go('/procurement/receipts', { tab: 'receipts', view: 'exceptions' })}
                value={c.posting_exceptions}
                color={c.posting_exceptions ? 'red' : undefined}
              />
              <Kpi
                label="Open discrepancies"
                onClick={() => go('/procurement/deliveries', { tab: 'discrepancies' })}
                value={c.discrepancies_open}
              />
              <Kpi
                label="Overdue approvals"
                onClick={() => go('/procurement/approvals', { view: 'all', status: 'pending' })}
                value={c.approvals_overdue}
                color={c.approvals_overdue ? 'orange' : undefined}
              />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }}>
              {access.canAny(P.SPEND) && (
                <Kpi
                  label="Spend this month"
                  value={money(d.spend_month_base, d.base_currency)}
                  hint={`12 weeks: ${money(d.spend_period_base, d.base_currency)}`}
                />
              )}
              <Kpi label="Supplier on-time rate" value={pct(d.supplier_on_time_rate)} />
              <Kpi label="Supplier quality acceptance" value={pct(d.supplier_quality_rate)} />
              <Kpi label="Emergency purchase ratio" value={pct(d.emergency_ratio)} />
            </SimpleGrid>
            {access.canAny(P.SPEND) && (
              <SimpleGrid cols={{ base: 1, lg: 2 }}>
                <Card withBorder>
                  <Text fw={600} mb="xs">
                    Weekly spend (issued POs, {d.base_currency})
                  </Text>
                  {d.spend_trend.length === 0 ? (
                    <Empty>No spend in the last 12 weeks.</Empty>
                  ) : (
                    <Stack gap={4}>
                      {d.spend_trend.map((w) => (
                        <Group key={w.week} gap="xs" wrap="nowrap">
                          <Text size="xs" w={80} c="dimmed">
                            {day(w.week)}
                          </Text>
                          <Progress
                            style={{ flex: 1 }}
                            value={(Number(w.amount_base) / maxWeek) * 100}
                            aria-label={`Week of ${w.week}`}
                          />
                          <Text size="xs" w={110} ta="right">
                            {money(w.amount_base, d.base_currency)}
                          </Text>
                        </Group>
                      ))}
                    </Stack>
                  )}
                </Card>
                <Card withBorder>
                  <Text fw={600} mb="xs">
                    Top suppliers by spend
                  </Text>
                  {d.top_suppliers.length === 0 ? (
                    <Empty>No spend yet.</Empty>
                  ) : (
                    <Table fz="sm" highlightOnHover>
                      <Table.Tbody>
                        {d.top_suppliers.map((s) => (
                          <Table.Tr
                            key={s.supplier.id}
                            style={{ cursor: 'pointer' }}
                            onClick={() => open('supplier', s.supplier.id)}
                          >
                            <Table.Td>
                              <CodeText value={s.supplier} />
                            </Table.Td>
                            <Table.Td ta="right">{money(s.amount_base, d.base_currency)}</Table.Td>
                          </Table.Tr>
                        ))}
                      </Table.Tbody>
                    </Table>
                  )}
                </Card>
              </SimpleGrid>
            )}
          </>
        )}
      </QueryState>
    </Stack>
  );
}

// == suppliers ===================================================================================
const SUPPLIER_ACTIONS: Record<string, ActionSpec> = {
  'start-evaluation': { label: 'Start evaluation', permission: P.SUP_MANAGE },
  submit: { label: 'Submit for approval', permission: P.SUP_MANAGE },
  activate: { label: 'Activate', permission: P.SUP_MANAGE },
  hold: { label: 'Put on hold', permission: P.SUP_MANAGE, reason: 'required', color: 'orange' },
  'release-hold': { label: 'Release hold', permission: P.SUP_MANAGE },
  suspend: { label: 'Suspend', permission: P.SUP_MANAGE, reason: 'required', color: 'red' },
  requalify: { label: 'Requalify', permission: P.SUP_MANAGE },
  deactivate: { label: 'Deactivate', permission: P.SUP_MANAGE, reason: 'required', color: 'red' },
  reactivate: { label: 'Reactivate', permission: P.SUP_MANAGE },
};

export function SuppliersPage() {
  const [status, setStatus] = useState<string | null>(null);
  const [risk, setRisk] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const suppliers = useSuppliers({ status, risk, q: term });
  const access = useAccess();
  const open = useOpenDoc();
  const { submit } = useProcRun();
  const rows = suppliers.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Suppliers</Title>
        {access.canAny(P.SUP_MANAGE) && (
          <Button onClick={() => setCreating(true)}>Register supplier</Button>
        )}
      </Group>
      <Group align="flex-end">
        <TextInput
          label="Search"
          placeholder="Code or name"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <Select
          label="Status"
          clearable
          data={opts(SupplierStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Risk"
          clearable
          data={opts(SupplierRisk.options)}
          value={risk}
          onChange={setRisk}
        />
      </Group>
      <QueryState isLoading={suppliers.isLoading} error={suppliers.error}>
        {rows.length === 0 ? (
          <Empty>No suppliers.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Categories</Table.Th>
                <Table.Th>Country</Table.Th>
                <Table.Th>Currency</Table.Th>
                <Table.Th>Risk</Table.Th>
                <Table.Th>Last order</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((s) => (
                <Table.Tr
                  key={s.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('supplier', s.id)}
                >
                  <Table.Td ff="monospace">{s.code}</Table.Td>
                  <Table.Td>
                    {s.legal_name}
                    {s.certifications_expiring > 0 && (
                      <Badge ml="xs" size="xs" color="orange">
                        {s.certifications_expiring} cert. expiring
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>{s.categories.map((c) => c.code).join(', ') || '–'}</Table.Td>
                  <Table.Td>{s.country_code ?? '–'}</Table.Td>
                  <Table.Td>{s.currency_code ?? '–'}</Table.Td>
                  <Table.Td>
                    <ProcBadge value={s.risk_level} />
                  </Table.Td>
                  <Table.Td>{day(s.last_order_at)}</Table.Td>
                  <Table.Td>
                    <ProcBadge value={s.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={suppliers} />
      </QueryState>
      {creating && (
        <FieldsModal
          title="Register supplier"
          submitLabel="Register"
          fields={[
            { name: 'code', label: 'Code', required: true },
            { name: 'legal_name', label: 'Legal name', required: true },
            { name: 'trading_name', label: 'Trading name' },
            { name: 'country_code', label: 'Country (ISO, e.g. DE)' },
            { name: 'currency_code', label: 'Currency', initial: 'USD' },
            {
              name: 'risk_level',
              label: 'Risk',
              type: 'select',
              options: opts(SupplierRisk.options),
              initial: 'medium',
              required: true,
            },
            { name: 'email', label: 'E-mail' },
            { name: 'phone', label: 'Phone' },
            { name: 'tax_id', label: 'Tax id' },
            { name: 'standard_lead_time_days', label: 'Standard lead time (days)', type: 'int' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const r = await submit(
              {
                path: '/suppliers',
                body: {
                  ...v,
                  country_code: v.country_code ? String(v.country_code).toUpperCase() : undefined,
                },
              },
              'Supplier registered',
            );
            if (r.id) open('supplier', r.id);
          }}
        />
      )}
    </Stack>
  );
}

interface ChildEdit {
  title: string;
  fields: FieldSpec[];
  save: (v: Record<string, unknown>) => Promise<unknown>;
}

type SupplierDialog =
  | 'contact'
  | 'address'
  | 'category'
  | 'item'
  | 'certification'
  | 'qualification'
  | 'communication'
  | 'edit'
  | null;

export function SupplierDetailPage() {
  const { supplierId } = useParams({ strict: false }) as { supplierId: string };
  const supplier = useSupplier(supplierId);
  const performance = useSupplierPerformance(supplierId);
  const items = useSupplierItems({ supplierId });
  const comms = useCommunications({ supplierId });
  const orders = usePurchaseOrders({ supplierId });
  const access = useAccess();
  const { run, submit } = useProcRun();
  const open = useOpenDoc();
  const [dialog, setDialog] = useState<SupplierDialog>(null);
  const [childEdit, setChildEdit] = useState<ChildEdit | null>(null);
  const s = supplier.data;
  const patchChild =
    (path: string, version: number, success: string) => (v: Record<string, unknown>) =>
      submit({ path, method: 'PATCH', version, body: v }, success);
  const setChildStatus = (path: string, version: number, status: string, success: string) =>
    void run({ path, method: 'PATCH', version, body: { status } }, success);
  const rowActions = (
    onEdit: () => void,
    path: string,
    version: number,
    status: string,
    activeStatus = 'active',
    inactiveStatus = 'inactive',
    inactiveLabel = 'Deactivate',
  ) =>
    canManage && (
      <Group gap={4} justify="flex-end" wrap="nowrap">
        <Button size="xs" variant="subtle" onClick={onEdit}>
          Edit
        </Button>
        {status === activeStatus ? (
          <Button
            size="xs"
            variant="subtle"
            color="red"
            onClick={() => setChildStatus(path, version, inactiveStatus, `${inactiveLabel}d`)}
          >
            {inactiveLabel}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="subtle"
            onClick={() => setChildStatus(path, version, activeStatus, 'Reactivated')}
          >
            Reactivate
          </Button>
        )}
      </Group>
    );
  const canManage = access.canAny(P.SUP_MANAGE);
  const add = (path: string, success: string) => (v: Record<string, unknown>) =>
    submit({ path: `/suppliers/${supplierId}/${path}`, body: v }, success);
  const dialogs: Record<
    Exclude<SupplierDialog, null>,
    { title: string; fields: FieldSpec[]; save: (v: Record<string, unknown>) => Promise<unknown> }
  > = {
    edit: {
      title: 'Edit supplier',
      fields: [
        { name: 'legal_name', label: 'Legal name', initial: s?.legal_name ?? null, required: true },
        { name: 'trading_name', label: 'Trading name', initial: s?.trading_name ?? null },
        { name: 'email', label: 'E-mail', initial: s?.email ?? null },
        { name: 'phone', label: 'Phone', initial: s?.phone ?? null },
        { name: 'website', label: 'Website', initial: s?.website ?? null },
        { name: 'currency_code', label: 'Currency', initial: s?.currency_code ?? null },
        {
          name: 'risk_level',
          label: 'Risk',
          type: 'select',
          options: opts(SupplierRisk.options),
          initial: s?.risk_level ?? null,
        },
        {
          name: 'standard_lead_time_days',
          label: 'Standard lead time (days)',
          type: 'int',
          initial: s?.standard_lead_time_days?.toString() ?? null,
        },
        { name: 'notes', label: 'Notes', type: 'textarea', initial: s?.notes ?? null },
      ],
      save: (v) =>
        submit(
          { path: `/suppliers/${supplierId}`, method: 'PATCH', version: s?.version, body: v },
          'Supplier saved',
        ),
    },
    contact: {
      title: 'Add contact',
      fields: [
        { name: 'name', label: 'Name', required: true },
        { name: 'job_title', label: 'Job title' },
        { name: 'email', label: 'E-mail' },
        { name: 'phone', label: 'Phone' },
        { name: 'is_primary', label: 'Primary contact', type: 'checkbox' },
      ],
      save: add('contacts', 'Contact added'),
    },
    address: {
      title: 'Add address',
      fields: [
        {
          name: 'address_type',
          label: 'Type',
          type: 'select',
          options: opts(AddressType.options),
          required: true,
          initial: 'shipping',
        },
        { name: 'country_code', label: 'Country (ISO)', required: true },
        { name: 'line1', label: 'Address line 1', required: true, wide: true },
        { name: 'line2', label: 'Address line 2', wide: true },
        { name: 'city', label: 'City', required: true },
        { name: 'postal_code', label: 'Postal code' },
        { name: 'region', label: 'Region' },
        { name: 'is_primary', label: 'Primary', type: 'checkbox' },
      ],
      save: (v) =>
        add(
          'addresses',
          'Address added',
        )({ ...v, country_code: String(v.country_code ?? '').toUpperCase() }),
    },
    category: {
      title: 'Assign category',
      fields: [
        { name: 'category_id', label: 'Category', type: 'category', required: true },
        { name: 'is_preferred', label: 'Preferred supplier for this category', type: 'checkbox' },
      ],
      save: add('categories', 'Category assigned'),
    },
    item: {
      title: 'Add catalog item',
      fields: [
        { name: 'item_id', label: 'Item', type: 'item', wide: true },
        { name: 'supplier_item_code', label: 'Supplier item code', required: true },
        { name: 'uom', label: 'Unit', required: true, initial: 'EA' },
        { name: 'unit_price', label: 'Unit price', type: 'decimal' },
        { name: 'currency_code', label: 'Currency', initial: s?.currency_code ?? null },
        { name: 'lead_time_days', label: 'Lead time (days)', type: 'int' },
        { name: 'min_order_quantity', label: 'Minimum order quantity', type: 'decimal' },
        { name: 'price_valid_to', label: 'Price valid to', type: 'date' },
        { name: 'is_preferred', label: 'Preferred source for the item', type: 'checkbox' },
      ],
      save: add('items', 'Catalog item added'),
    },
    certification: {
      title: 'Add certification',
      fields: [
        {
          name: 'cert_type',
          label: 'Type',
          type: 'select',
          options: opts(CertificationType.options),
          required: true,
        },
        { name: 'name', label: 'Name', required: true },
        { name: 'certificate_number', label: 'Certificate number' },
        { name: 'issuer', label: 'Issuer' },
        { name: 'issued_on', label: 'Issued on', type: 'date' },
        { name: 'expires_on', label: 'Expires on', type: 'date' },
      ],
      save: add('certifications', 'Certification added'),
    },
    qualification: {
      title: 'Record qualification',
      fields: [
        {
          name: 'qualification_type',
          label: 'Type',
          type: 'select',
          options: opts(SupplierQualificationType.options),
          required: true,
          initial: 'initial',
        },
        {
          name: 'result',
          label: 'Result',
          type: 'select',
          options: opts(SupplierQualificationResult.options),
          required: true,
        },
        { name: 'score', label: 'Score (0–100)', type: 'int' },
        { name: 'valid_until', label: 'Valid until', type: 'date' },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ],
      save: add('qualifications', 'Qualification recorded'),
    },
    communication: {
      title: 'Log communication',
      fields: [
        {
          name: 'channel',
          label: 'Channel',
          type: 'select',
          options: opts(CommunicationChannel.options),
          required: true,
          initial: 'email',
        },
        {
          name: 'direction',
          label: 'Direction',
          type: 'select',
          options: opts(CommunicationDirection.options),
          required: true,
          initial: 'outbound',
        },
        { name: 'subject', label: 'Subject', required: true, wide: true },
        { name: 'body', label: 'Notes', type: 'textarea' },
      ],
      save: add('communications', 'Communication logged'),
    },
  };
  const current = dialog ? dialogs[dialog] : null;
  return (
    <QueryState isLoading={supplier.isLoading} error={supplier.error}>
      {s && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>
                {s.code} · {s.legal_name}
              </Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={s.status} />
                <ProcBadge value={s.risk_level} />
                {s.trading_name && (
                  <Text size="sm" c="dimmed">
                    trading as {s.trading_name}
                  </Text>
                )}
              </Group>
            </div>
            <ActionBar
              base={`/suppliers/${s.id}`}
              actions={SUPPLIER_ACTIONS}
              allowed={s.allowed_actions}
              siteId={null}
              version={s.version}
              extra={
                canManage && (
                  <Button size="xs" variant="default" onClick={() => setDialog('edit')}>
                    Edit
                  </Button>
                )
              }
            />
          </Group>
          {s.status_reason && <Alert color="orange">{s.status_reason}</Alert>}
          <ApprovalPanel approval={s.pending_approval} />
          <Tabs defaultValue="overview">
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="contacts">Contacts & addresses</Tabs.Tab>
              <Tabs.Tab value="categories">Categories</Tabs.Tab>
              <Tabs.Tab value="catalog">Catalog</Tabs.Tab>
              <Tabs.Tab value="qualification">Certifications & qualification</Tabs.Tab>
              <Tabs.Tab value="performance">Performance</Tabs.Tab>
              <Tabs.Tab value="orders">Orders</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="communication">Communication</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="overview" pt="md">
              <Facts
                rows={[
                  ['Registration number', s.registration_number ?? '–'],
                  ['Tax id', s.tax_id ?? '–'],
                  ['Country', s.country_code ?? '–'],
                  ['E-mail', s.email ?? '–'],
                  ['Phone', s.phone ?? '–'],
                  ['Website', s.website ?? '–'],
                  [
                    'Currencies',
                    [s.currency_code, ...s.currencies.filter((x) => x !== s.currency_code)]
                      .filter(Boolean)
                      .join(', ') || '–',
                  ],
                  ['Payment terms', <CodeText key="p" value={s.payment_term} />],
                  ['Delivery terms', <CodeText key="d" value={s.delivery_term} />],
                  [
                    'Standard lead time',
                    s.standard_lead_time_days === null ? '–' : `${s.standard_lead_time_days} days`,
                  ],
                  [
                    'Minimum order value',
                    s.min_order_value ? money(s.min_order_value, s.currency_code ?? 'USD') : '–',
                  ],
                  ['Approved', day(s.approved_at)],
                  ['Notes', s.notes ?? '–'],
                ]}
              />
            </Tabs.Panel>
            <Tabs.Panel value="contacts" pt="md">
              <Stack>
                <Group justify="space-between">
                  <Text fw={600}>Contacts</Text>
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('contact')}>
                      Add contact
                    </Button>
                  )}
                </Group>
                {s.contacts.length === 0 ? (
                  <Empty>No contacts.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {s.contacts.map((c) => (
                        <Table.Tr key={c.id}>
                          <Table.Td>
                            {c.name} {c.is_primary && <Badge size="xs">Primary</Badge>}
                          </Table.Td>
                          <Table.Td>{c.job_title ?? ''}</Table.Td>
                          <Table.Td>{c.email ?? ''}</Table.Td>
                          <Table.Td>{c.phone ?? c.mobile ?? ''}</Table.Td>
                          <Table.Td>
                            <ProcBadge value={c.status} />
                          </Table.Td>
                          <Table.Td ta="right">
                            {rowActions(
                              () =>
                                setChildEdit({
                                  title: `Edit contact ${c.name}`,
                                  fields: [
                                    {
                                      name: 'name',
                                      label: 'Name',
                                      required: true,
                                      initial: c.name,
                                    },
                                    { name: 'job_title', label: 'Job title', initial: c.job_title },
                                    { name: 'email', label: 'E-mail', initial: c.email },
                                    { name: 'phone', label: 'Phone', initial: c.phone },
                                    { name: 'mobile', label: 'Mobile', initial: c.mobile },
                                    {
                                      name: 'is_primary',
                                      label: 'Primary contact',
                                      type: 'checkbox',
                                      initial: c.is_primary,
                                    },
                                  ],
                                  save: patchChild(
                                    `/supplier-contacts/${c.id}`,
                                    c.version,
                                    'Contact saved',
                                  ),
                                }),
                              `/supplier-contacts/${c.id}`,
                              c.version,
                              c.status,
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
                <Group justify="space-between">
                  <Text fw={600}>Addresses</Text>
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('address')}>
                      Add address
                    </Button>
                  )}
                </Group>
                {s.addresses.length === 0 ? (
                  <Empty>No addresses.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {s.addresses.map((a) => (
                        <Table.Tr key={a.id}>
                          <Table.Td>{label(a.address_type)}</Table.Td>
                          <Table.Td>
                            {[a.line1, a.line2, a.postal_code, a.city, a.region, a.country_code]
                              .filter(Boolean)
                              .join(', ')}
                          </Table.Td>
                          <Table.Td>{a.is_primary && <Badge size="xs">Primary</Badge>}</Table.Td>
                          <Table.Td>
                            <ProcBadge value={a.status} />
                          </Table.Td>
                          <Table.Td ta="right">
                            {rowActions(
                              () =>
                                setChildEdit({
                                  title: `Edit ${label(a.address_type).toLowerCase()} address`,
                                  fields: [
                                    {
                                      name: 'country_code',
                                      label: 'Country (ISO)',
                                      required: true,
                                      initial: a.country_code,
                                    },
                                    {
                                      name: 'line1',
                                      label: 'Address line 1',
                                      required: true,
                                      wide: true,
                                      initial: a.line1,
                                    },
                                    {
                                      name: 'line2',
                                      label: 'Address line 2',
                                      wide: true,
                                      initial: a.line2,
                                    },
                                    {
                                      name: 'city',
                                      label: 'City',
                                      required: true,
                                      initial: a.city,
                                    },
                                    {
                                      name: 'postal_code',
                                      label: 'Postal code',
                                      initial: a.postal_code,
                                    },
                                    { name: 'region', label: 'Region', initial: a.region },
                                    {
                                      name: 'is_primary',
                                      label: 'Primary',
                                      type: 'checkbox',
                                      initial: a.is_primary,
                                    },
                                  ],
                                  save: (v) =>
                                    patchChild(
                                      `/supplier-addresses/${a.id}`,
                                      a.version,
                                      'Address saved',
                                    )({
                                      ...v,
                                      country_code: String(v.country_code ?? '').toUpperCase(),
                                    }),
                                }),
                              `/supplier-addresses/${a.id}`,
                              a.version,
                              a.status,
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="categories" pt="md">
              <Stack>
                <Group justify="flex-end">
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('category')}>
                      Assign category
                    </Button>
                  )}
                </Group>
                {s.category_assignments.length === 0 ? (
                  <Empty>No categories assigned.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {s.category_assignments.map((a) => (
                        <Table.Tr key={a.id}>
                          <Table.Td>
                            <CodeText value={a.category} />
                          </Table.Td>
                          <Table.Td>
                            {a.is_preferred && <Badge size="xs">Preferred</Badge>}
                          </Table.Td>
                          <Table.Td ta="right">
                            {canManage && (
                              <Button
                                size="xs"
                                variant="subtle"
                                color="red"
                                onClick={() =>
                                  void run(
                                    {
                                      path: `/suppliers/${s.id}/categories/${a.category.id}`,
                                      method: 'DELETE',
                                    },
                                    'Category removed',
                                  )
                                }
                              >
                                Remove
                              </Button>
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="catalog" pt="md">
              <Stack>
                <Group justify="flex-end">
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('item')}>
                      Add catalog item
                    </Button>
                  )}
                </Group>
                {(items.data ?? []).length === 0 ? (
                  <Empty>No catalog items.</Empty>
                ) : (
                  <Table fz="sm" striped>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Supplier code</Table.Th>
                        <Table.Th>Item</Table.Th>
                        <Table.Th ta="right">Price</Table.Th>
                        <Table.Th>Valid to</Table.Th>
                        <Table.Th ta="right">Lead time</Table.Th>
                        <Table.Th ta="right">MOQ</Table.Th>
                        <Table.Th />
                        <Table.Th>Status</Table.Th>
                        <Table.Th />
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {(items.data ?? []).map((i) => (
                        <Table.Tr key={i.id}>
                          <Table.Td ff="monospace">{i.supplier_item_code}</Table.Td>
                          <Table.Td>
                            {i.item ? <CodeText value={i.item} /> : (i.description ?? '–')}
                          </Table.Td>
                          <Table.Td ta="right">
                            {i.unit_price
                              ? `${money(i.unit_price, i.currency_code ?? 'USD')} / ${i.uom}`
                              : '–'}
                          </Table.Td>
                          <Table.Td>{day(i.price_valid_to)}</Table.Td>
                          <Table.Td ta="right">{i.lead_time_days ?? '–'}</Table.Td>
                          <Table.Td ta="right">{q(i.min_order_quantity)}</Table.Td>
                          <Table.Td>
                            {i.is_preferred && <Badge size="xs">Preferred</Badge>}
                          </Table.Td>
                          <Table.Td>
                            <ProcBadge value={i.status} />
                          </Table.Td>
                          <Table.Td ta="right">
                            {rowActions(
                              () =>
                                setChildEdit({
                                  title: `Edit catalog item ${i.supplier_item_code}`,
                                  fields: [
                                    {
                                      name: 'description',
                                      label: 'Description',
                                      wide: true,
                                      initial: i.description,
                                    },
                                    {
                                      name: 'category_id',
                                      label: 'Category',
                                      type: 'category',
                                      initial: i.category?.id ?? null,
                                    },
                                    { name: 'uom', label: 'Unit', required: true, initial: i.uom },
                                    {
                                      name: 'unit_price',
                                      label: 'Unit price',
                                      type: 'decimal',
                                      initial: i.unit_price,
                                    },
                                    {
                                      name: 'currency_code',
                                      label: 'Currency',
                                      initial: i.currency_code,
                                    },
                                    {
                                      name: 'price_valid_from',
                                      label: 'Price valid from',
                                      type: 'date',
                                      initial: i.price_valid_from,
                                    },
                                    {
                                      name: 'price_valid_to',
                                      label: 'Price valid to',
                                      type: 'date',
                                      initial: i.price_valid_to,
                                    },
                                    {
                                      name: 'lead_time_days',
                                      label: 'Lead time (days)',
                                      type: 'int',
                                      initial: i.lead_time_days?.toString() ?? null,
                                    },
                                    {
                                      name: 'min_order_quantity',
                                      label: 'Minimum order quantity',
                                      type: 'decimal',
                                      initial: i.min_order_quantity,
                                    },
                                    {
                                      name: 'order_multiple',
                                      label: 'Order multiple',
                                      type: 'decimal',
                                      initial: i.order_multiple,
                                    },
                                    {
                                      name: 'is_preferred',
                                      label: 'Preferred source for the item',
                                      type: 'checkbox',
                                      initial: i.is_preferred,
                                    },
                                    {
                                      name: 'notes',
                                      label: 'Notes',
                                      type: 'textarea',
                                      initial: i.notes,
                                    },
                                  ],
                                  save: patchChild(
                                    `/supplier-items/${i.id}`,
                                    i.version,
                                    'Catalog item saved',
                                  ),
                                }),
                              `/supplier-items/${i.id}`,
                              i.version,
                              i.status,
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="qualification" pt="md">
              <Stack>
                <Group justify="space-between">
                  <Text fw={600}>Certifications</Text>
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('certification')}>
                      Add certification
                    </Button>
                  )}
                </Group>
                {s.certifications.length === 0 ? (
                  <Empty>No certifications.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {s.certifications.map((c) => (
                        <Table.Tr key={c.id}>
                          <Table.Td>{label(c.cert_type)}</Table.Td>
                          <Table.Td>{c.name}</Table.Td>
                          <Table.Td ff="monospace">{c.certificate_number ?? ''}</Table.Td>
                          <Table.Td>expires {day(c.expires_on)}</Table.Td>
                          <Table.Td>
                            <ProcBadge value={c.is_expired ? 'expired' : c.status} />
                          </Table.Td>
                          <Table.Td ta="right">
                            {rowActions(
                              () =>
                                setChildEdit({
                                  title: `Edit certification ${c.name}`,
                                  fields: [
                                    {
                                      name: 'name',
                                      label: 'Name',
                                      required: true,
                                      initial: c.name,
                                    },
                                    {
                                      name: 'certificate_number',
                                      label: 'Certificate number',
                                      initial: c.certificate_number,
                                    },
                                    { name: 'issuer', label: 'Issuer', initial: c.issuer },
                                    {
                                      name: 'issued_on',
                                      label: 'Issued on',
                                      type: 'date',
                                      initial: c.issued_on,
                                    },
                                    {
                                      name: 'expires_on',
                                      label: 'Expires on',
                                      type: 'date',
                                      initial: c.expires_on,
                                    },
                                  ],
                                  save: patchChild(
                                    `/supplier-certifications/${c.id}`,
                                    c.version,
                                    'Certification saved',
                                  ),
                                }),
                              `/supplier-certifications/${c.id}`,
                              c.version,
                              c.status,
                              'valid',
                              'revoked',
                              'Revoke',
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
                <Group justify="space-between">
                  <Text fw={600}>Qualification</Text>
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('qualification')}>
                      Record qualification
                    </Button>
                  )}
                </Group>
                {s.qualifications.length === 0 ? (
                  <Empty>
                    No qualification recorded. Approval needs a qualified or conditional result.
                  </Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {s.qualifications.map((x) => (
                        <Table.Tr key={x.id}>
                          <Table.Td>{day(x.evaluated_at)}</Table.Td>
                          <Table.Td>{label(x.qualification_type)}</Table.Td>
                          <Table.Td>
                            <ProcBadge
                              value={
                                x.result === 'qualified'
                                  ? 'passed'
                                  : x.result === 'not_qualified'
                                    ? 'failed'
                                    : 'partial'
                              }
                            />{' '}
                            {label(x.result)}
                          </Table.Td>
                          <Table.Td>{x.score ?? '–'}</Table.Td>
                          <Table.Td>valid until {day(x.valid_until)}</Table.Td>
                          <Table.Td>{x.notes ?? ''}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="performance" pt="md">
              <QueryState isLoading={performance.isLoading} error={performance.error}>
                {performance.data && (
                  <Stack>
                    <Text size="sm" c="dimmed">
                      {day(performance.data.from)} – {day(performance.data.to)}
                    </Text>
                    <SimpleGrid cols={{ base: 2, md: 4 }}>
                      <Kpi
                        label="On-time delivery"
                        value={pct(performance.data.on_time_rate)}
                        hint={`${performance.data.lines_on_time} of ${performance.data.lines_received} lines`}
                      />
                      <Kpi
                        label="Quality acceptance"
                        value={pct(performance.data.quality_acceptance_rate)}
                        hint={`${performance.data.inspections_passed} of ${performance.data.inspections} inspections`}
                      />
                      <Kpi
                        label="Discrepancy rate"
                        value={pct(performance.data.discrepancy_rate)}
                        hint={`${performance.data.receipts_with_discrepancy} of ${performance.data.receipts} receipts`}
                      />
                      <Kpi
                        label="RFQ response rate"
                        value={pct(performance.data.response_rate)}
                        hint={`${performance.data.rfq_responses} of ${performance.data.rfq_invitations}`}
                      />
                      <Kpi
                        label="Average lead time"
                        value={
                          performance.data.average_lead_time_days
                            ? `${Number(performance.data.average_lead_time_days).toFixed(1)} d`
                            : '–'
                        }
                      />
                      <Kpi label="Orders issued" value={performance.data.orders_issued} />
                      <Kpi label="NCRs" value={performance.data.ncrs} />
                      <Kpi label="Awards" value={performance.data.awards} />
                    </SimpleGrid>
                  </Stack>
                )}
              </QueryState>
            </Tabs.Panel>
            <Tabs.Panel value="orders" pt="md">
              <PoMiniTable
                rows={orders.data?.pages.flatMap((p) => p.items) ?? []}
                onOpen={(id) => open('purchase_order', id)}
              />
              <LoadMore query={orders} />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_supplier"
                entityId={s.id}
                siteId={null}
                defaultType="contract"
                hint="Contracts, certificates, price lists and audit reports for this supplier."
              />
            </Tabs.Panel>
            <Tabs.Panel value="communication" pt="md">
              <Stack>
                <Group justify="flex-end">
                  {canManage && (
                    <Button size="xs" variant="light" onClick={() => setDialog('communication')}>
                      Log communication
                    </Button>
                  )}
                </Group>
                {(comms.data ?? []).length === 0 ? (
                  <Empty>No communication logged.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {(comms.data ?? []).map((c) => (
                        <Table.Tr key={c.id}>
                          <Table.Td>{new Date(c.occurred_at).toLocaleString()}</Table.Td>
                          <Table.Td>
                            {label(c.direction)} {label(c.channel)}
                          </Table.Td>
                          <Table.Td>
                            <Text size="sm" fw={500}>
                              {c.subject}
                            </Text>
                            {c.body && (
                              <Text size="xs" c="dimmed">
                                {c.body}
                              </Text>
                            )}
                          </Table.Td>
                          <Table.Td>{c.related_type ? label(c.related_type) : ''}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="supplier" id={s.id} />
            </Tabs.Panel>
          </Tabs>
          {current && (
            <FieldsModal
              title={current.title}
              fields={current.fields}
              onClose={() => setDialog(null)}
              onSubmit={current.save}
            />
          )}
          {childEdit && (
            <FieldsModal
              title={childEdit.title}
              fields={childEdit.fields}
              onClose={() => setChildEdit(null)}
              onSubmit={childEdit.save}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function PoMiniTable({
  rows,
  onOpen,
}: {
  rows: {
    id: string;
    po_number: string;
    status: string;
    order_date: string;
    total: string;
    currency_code: string;
    site_id: string;
  }[];
  onOpen: (id: string) => void;
}) {
  if (rows.length === 0) return <Empty>No purchase orders.</Empty>;
  return (
    <Table fz="sm" striped highlightOnHover>
      <Table.Tbody>
        {rows.map((o) => (
          <Table.Tr key={o.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(o.id)}>
            <Table.Td ff="monospace">{o.po_number}</Table.Td>
            <Table.Td>{day(o.order_date)}</Table.Td>
            <Table.Td>
              <PlantName siteId={o.site_id} />
            </Table.Td>
            <Table.Td ta="right">{money(o.total, o.currency_code)}</Table.Td>
            <Table.Td>
              <ProcBadge value={o.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

// == requisitions ================================================================================
const REQUISITION_ACTIONS: Record<string, ActionSpec> = {
  submit: { label: 'Submit for approval', permission: P.REQ_CREATE },
  withdraw: { label: 'Withdraw', permission: P.REQ_CREATE, reason: 'optional' },
  cancel: { label: 'Cancel', permission: P.REQ_CREATE, reason: 'required', color: 'red' },
  close: { label: 'Close', permission: P.REQ_MANAGE, reason: 'optional', color: 'gray' },
};

export function RequisitionsPage() {
  const listSearch = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(listSearch.status ?? null);
  const [mine, setMine] = useState(false);
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const requisitions = useRequisitions({ siteId, status, mine, q: term });
  const access = useAccess();
  const open = useOpenDoc();
  const rows = requisitions.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Purchase requisitions</Title>
        {access.canAny(P.REQ_CREATE) && (
          <Button onClick={() => setCreating(true)}>New requisition</Button>
        )}
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Status"
          clearable
          data={opts(RequisitionStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Number or title"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <Checkbox
          label="Mine"
          checked={mine}
          onChange={(e) => setMine(e.currentTarget.checked)}
          mb={8}
        />
      </Group>
      <QueryState isLoading={requisitions.isLoading} error={requisitions.error}>
        {rows.length === 0 ? (
          <Empty>No requisitions.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Needed by</Table.Th>
                <Table.Th ta="right">Estimate</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('requisition', r.id)}
                >
                  <Table.Td ff="monospace">{r.requisition_number}</Table.Td>
                  <Table.Td>{r.title}</Table.Td>
                  <Table.Td>{label(r.requisition_type)}</Table.Td>
                  <Table.Td>
                    <ProcBadge value={r.priority} />
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={r.site_id} />
                  </Table.Td>
                  <Table.Td>{day(r.needed_by)}</Table.Td>
                  <Table.Td ta="right">{money(r.estimated_total, r.currency_code)}</Table.Td>
                  <Table.Td>
                    <ProcBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={requisitions} />
      </QueryState>
      {creating && <RequisitionModal initialSite={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

interface LineDraft {
  key: number;
  item_id: string | null;
  description: string;
  quantity: string;
  uom: string;
  needed_by: string;
  estimated_unit_price: string;
  preferred_supplier_id: string | null;
}
let lineKey = 0;
const blankLine = (): LineDraft => ({
  key: ++lineKey,
  item_id: null,
  description: '',
  quantity: '',
  uom: '',
  needed_by: '',
  estimated_unit_price: '',
  preferred_supplier_id: null,
});
const lineInput = (l: LineDraft): RequisitionLineInput => ({
  item_id: l.item_id,
  description: l.description.trim() || null,
  quantity: l.quantity,
  uom: l.uom.trim() || null,
  needed_by: l.needed_by || null,
  estimated_unit_price: l.estimated_unit_price || null,
  preferred_supplier_id: l.preferred_supplier_id,
});

/** Lines of a requisition: catalog item or free-text description, quantity, date, estimate. */
function RequisitionLines({
  lines,
  onChange,
}: {
  lines: LineDraft[];
  onChange: (lines: LineDraft[]) => void;
}) {
  const set = (key: number, patch: Partial<LineDraft>) =>
    onChange(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  return (
    <Stack gap="xs">
      {lines.map((l, i) => (
        <Card key={l.key} withBorder padding="xs">
          <Group align="flex-end" wrap="wrap" gap="xs">
            <Text size="xs" c="dimmed" w={20}>
              {i + 1}
            </Text>
            <ItemPicker
              label="Item"
              w={260}
              value={l.item_id}
              onChange={(v) => set(l.key, { item_id: v })}
            />
            <TextInput
              label="or description"
              w={200}
              value={l.description}
              onChange={(e) => set(l.key, { description: e.currentTarget.value })}
            />
            <NumberInput
              label="Quantity"
              w={100}
              value={l.quantity}
              onChange={(v) => set(l.key, { quantity: String(v) })}
            />
            <TextInput
              label="Unit"
              w={70}
              placeholder="base"
              value={l.uom}
              onChange={(e) => set(l.key, { uom: e.currentTarget.value })}
            />
            <TextInput
              label="Needed by"
              type="date"
              w={150}
              value={l.needed_by}
              onChange={(e) => set(l.key, { needed_by: e.currentTarget.value })}
            />
            <NumberInput
              label="Est. unit price"
              w={120}
              value={l.estimated_unit_price}
              onChange={(v) => set(l.key, { estimated_unit_price: String(v) })}
            />
            <SupplierPicker
              label="Preferred supplier"
              w={220}
              value={l.preferred_supplier_id}
              onChange={(v) => set(l.key, { preferred_supplier_id: v })}
            />
            <ActionIcon
              variant="subtle"
              color="red"
              aria-label="Remove line"
              disabled={lines.length === 1}
              onClick={() => onChange(lines.filter((x) => x.key !== l.key))}
            >
              ✕
            </ActionIcon>
          </Group>
        </Card>
      ))}
      <Button
        variant="subtle"
        size="xs"
        onClick={() => onChange([...lines, blankLine()])}
        style={{ alignSelf: 'flex-start' }}
      >
        Add line
      </Button>
    </Stack>
  );
}

function RequisitionModal({
  initialSite,
  onClose,
}: {
  initialSite: string | null;
  onClose: () => void;
}) {
  const [siteId, setSiteId] = useState<string | null>(initialSite);
  const [title, setTitle] = useState('');
  const [type, setType] = useState<string>('standard');
  const [priority, setPriority] = useState<string>('normal');
  const [neededBy, setNeededBy] = useState('');
  const [justification, setJustification] = useState('');
  const [emergency, setEmergency] = useState('');
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [requesterId, setRequesterId] = useState<string | null>(null);
  const [lines, setLines] = useState<LineDraft[]>([blankLine()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { submit } = useProcRun();
  const open = useOpenDoc();
  const save = async (andSubmit: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await submit(
        {
          path: '/requisitions',
          body: {
            site_id: siteId,
            title,
            requisition_type: type,
            priority,
            needed_by: neededBy || null,
            justification: justification.trim() || null,
            emergency_justification: emergency.trim() || null,
            department_id: departmentId,
            requester_employee_id: requesterId,
            lines: lines.filter((l) => l.quantity).map(lineInput),
            submit: andSubmit,
          },
        },
        andSubmit ? 'Requisition submitted' : 'Requisition saved',
      );
      onClose();
      if (r.id) open('requisition', r.id);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="New purchase requisition" size="90%" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          <PlantPicker label="Plant" required value={siteId} onChange={setSiteId} />
          <TextInput
            label="Title"
            required
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
          <TextInput
            label="Needed by"
            type="date"
            value={neededBy}
            onChange={(e) => setNeededBy(e.currentTarget.value)}
          />
          <Select
            label="Type"
            data={opts(PurchaseType.options)}
            value={type}
            onChange={(v) => v && setType(v)}
          />
          <Select
            label="Priority"
            data={opts(ProcurementPriority.options)}
            value={priority}
            onChange={(v) => v && setPriority(v)}
          />
          <DepartmentPicker
            label="Department"
            siteId={siteId}
            value={departmentId}
            onChange={setDepartmentId}
          />
          <EmployeePicker
            label="Requested for"
            placeholder="Me"
            siteId={siteId}
            value={requesterId}
            onChange={setRequesterId}
          />
        </SimpleGrid>
        <Textarea
          label="Business justification"
          autosize
          minRows={2}
          value={justification}
          onChange={(e) => setJustification(e.currentTarget.value)}
        />
        {type === 'emergency' && (
          <Textarea
            label="Emergency justification"
            required
            autosize
            minRows={2}
            value={emergency}
            onChange={(e) => setEmergency(e.currentTarget.value)}
          />
        )}
        <RequisitionLines lines={lines} onChange={setLines} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="light"
            loading={busy}
            disabled={!siteId || !title.trim()}
            onClick={() => void save(false)}
          >
            Save draft
          </Button>
          <Button
            loading={busy}
            disabled={!siteId || !title.trim()}
            onClick={() => void save(true)}
          >
            Save and submit
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function EditLinesModal({ r, onClose }: { r: RequisitionDetail; onClose: () => void }) {
  const [lines, setLines] = useState<LineDraft[]>(() =>
    r.lines.length
      ? r.lines.map((l) => ({
          key: ++lineKey,
          item_id: l.item?.id ?? null,
          description: l.description ?? '',
          quantity: l.quantity,
          uom: l.uom,
          needed_by: l.needed_by ?? '',
          estimated_unit_price: l.estimated_unit_price ?? '',
          preferred_supplier_id: l.preferred_supplier?.id ?? null,
        }))
      : [blankLine()],
  );
  const [error, setError] = useState<string | null>(null);
  const { submit, isPending } = useProcRun();
  return (
    <Modal opened onClose={onClose} title={`Lines of ${r.requisition_number}`} size="90%" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <RequisitionLines lines={lines} onChange={setLines} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={isPending}
            onClick={() =>
              void submit(
                {
                  path: `/requisitions/${r.id}/lines`,
                  method: 'PUT',
                  version: r.version,
                  body: { lines: lines.filter((l) => l.quantity).map(lineInput) },
                },
                'Lines saved',
              )
                .then(onClose)
                .catch((e: unknown) => setError(describeError(e)))
            }
          >
            Save lines
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function RequisitionDetailPage() {
  const { requisitionId } = useParams({ strict: false }) as { requisitionId: string };
  const requisition = useRequisition(requisitionId);
  const access = useAccess();
  const { submit } = useProcRun();
  const open = useOpenDoc();
  const [editing, setEditing] = useState(false);
  const [editingHeader, setEditingHeader] = useState(false);
  const [ordering, setOrdering] = useState(false);
  const [sourcing, setSourcing] = useState(false);
  const r = requisition.data;
  const orderable = r && ['approved', 'partially_ordered'].includes(r.status);
  const outstanding =
    r?.lines.filter((l) => Number(l.outstanding_quantity) > 0 && l.status !== 'cancelled') ?? [];
  return (
    <QueryState isLoading={requisition.isLoading} error={requisition.error}>
      {r && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>
                {r.requisition_number} · {r.title}
              </Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={r.status} />
                <ProcBadge value={r.priority} />
                <Text size="sm" c="dimmed">
                  {label(r.requisition_type)} · <PlantName siteId={r.site_id} />
                </Text>
              </Group>
            </div>
            <ActionBar
              base={`/requisitions/${r.id}`}
              actions={REQUISITION_ACTIONS}
              allowed={r.allowed_actions}
              siteId={r.site_id}
              version={r.version}
              extra={
                <>
                  {r.allowed_actions.includes('edit') && (
                    <>
                      <Button size="xs" variant="default" onClick={() => setEditingHeader(true)}>
                        Edit details
                      </Button>
                      <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                        Edit lines
                      </Button>
                    </>
                  )}
                  {orderable && outstanding.length > 0 && access.can(P.RFQ_MANAGE, r.site_id) && (
                    <Button size="xs" variant="light" onClick={() => setSourcing(true)}>
                      Request quotations
                    </Button>
                  )}
                  {orderable && outstanding.length > 0 && access.can(P.PO_CREATE, r.site_id) && (
                    <Button size="xs" onClick={() => setOrdering(true)}>
                      Create purchase order
                    </Button>
                  )}
                </>
              }
            />
          </Group>
          {(r.rejection_reason || r.return_reason) && (
            <Alert color="orange" title={r.rejection_reason ? 'Rejected' : 'Returned for changes'}>
              {r.rejection_reason ?? r.return_reason}
            </Alert>
          )}
          <ApprovalPanel approval={r.approval} />
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Facts
              rows={[
                [
                  'Source',
                  `${label(r.source_type)}${r.source_reference ? ` · ${r.source_reference}` : ''}`,
                ],
                ['Department', <CodeText key="d" value={r.department} />],
                ['Requester', r.requester?.display_name ?? '–'],
                ['Needed by', day(r.needed_by)],
                ['Estimated total', money(r.estimated_total, r.currency_code)],
              ]}
            />
            <Facts
              rows={[
                ['Justification', r.justification ?? '–'],
                ...(r.emergency_justification
                  ? [['Emergency', r.emergency_justification] as [string, string]]
                  : []),
                ['Submitted', day(r.submitted_at)],
                ['Approved', day(r.approved_at)],
                ...(r.cancel_reason ? [['Cancelled', r.cancel_reason] as [string, string]] : []),
                ...(r.close_reason ? [['Closed', r.close_reason] as [string, string]] : []),
              ]}
            />
          </SimpleGrid>
          <Tabs defaultValue="lines">
            <Tabs.List>
              <Tabs.Tab value="lines">Lines ({r.lines.length})</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              {r.lines.length === 0 ? (
                <Empty>No lines yet. Add lines before submitting.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>#</Table.Th>
                      <Table.Th>Item / description</Table.Th>
                      <Table.Th ta="right">Quantity</Table.Th>
                      <Table.Th ta="right">Ordered</Table.Th>
                      <Table.Th ta="right">Outstanding</Table.Th>
                      <Table.Th>Needed by</Table.Th>
                      <Table.Th ta="right">Estimate</Table.Th>
                      <Table.Th>Supplier</Table.Th>
                      <Table.Th>Orders / RFQs</Table.Th>
                      <Table.Th>Status</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {r.lines.map((l) => (
                      <Table.Tr key={l.id}>
                        <Table.Td>{l.line_no}</Table.Td>
                        <Table.Td>
                          {l.item ? <CodeText value={l.item} /> : l.description}
                          {l.source_reference_number && (
                            <Text size="xs" c="dimmed">
                              {label(l.source_type ?? '')} {l.source_reference_number}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">
                          {q(l.quantity, l.uom)}
                          <BaseHint line={l} />
                        </Table.Td>
                        <Table.Td ta="right">{q(l.ordered_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(l.outstanding_quantity)}</Table.Td>
                        <Table.Td>{day(l.needed_by)}</Table.Td>
                        <Table.Td ta="right">
                          {l.estimated_amount ? money(l.estimated_amount, l.currency_code) : '–'}
                        </Table.Td>
                        <Table.Td>{l.preferred_supplier?.code ?? '–'}</Table.Td>
                        <Table.Td>
                          <Group gap={4}>
                            {l.orders.map((o) => (
                              <DocLink
                                key={o.purchase_order_id}
                                type="purchase_order"
                                id={o.purchase_order_id}
                              >
                                {o.po_number}
                              </DocLink>
                            ))}
                            {l.rfqs.map((x) => (
                              <DocLink key={x.rfq_id} type="rfq" id={x.rfq_id}>
                                {x.rfq_number}
                              </DocLink>
                            ))}
                          </Group>
                        </Table.Td>
                        <Table.Td>
                          <ProcBadge value={l.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_requisition"
                entityId={r.id}
                siteId={r.site_id}
                defaultType="specification"
                hint="Specifications, drawings and quotes supporting the request."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="requisition" id={r.id} />
            </Tabs.Panel>
          </Tabs>
          {editing && <EditLinesModal r={r} onClose={() => setEditing(false)} />}
          {editingHeader && (
            <FieldsModal
              title={`Edit ${r.requisition_number}`}
              siteId={r.site_id}
              fields={[
                { name: 'title', label: 'Title', required: true, initial: r.title, wide: true },
                {
                  name: 'requisition_type',
                  label: 'Type',
                  type: 'select',
                  options: opts(PurchaseType.options),
                  required: true,
                  initial: r.requisition_type,
                },
                {
                  name: 'priority',
                  label: 'Priority',
                  type: 'select',
                  options: opts(ProcurementPriority.options),
                  required: true,
                  initial: r.priority,
                },
                { name: 'needed_by', label: 'Needed by', type: 'date', initial: r.needed_by },
                {
                  name: 'currency_code',
                  label: 'Currency',
                  required: true,
                  initial: r.currency_code,
                },
                {
                  name: 'department_id',
                  label: 'Department',
                  type: 'department',
                  initial: r.department?.id ?? null,
                },
                {
                  name: 'requester_employee_id',
                  label: 'Requested for',
                  type: 'employee',
                  initial: r.requester?.id ?? null,
                  description: r.requester ? `Now: ${r.requester.display_name}` : undefined,
                },
                {
                  name: 'source_reference',
                  label: 'Source reference',
                  initial: r.source_reference,
                },
                {
                  name: 'justification',
                  label: 'Business justification',
                  type: 'textarea',
                  initial: r.justification,
                },
                {
                  name: 'emergency_justification',
                  label: 'Emergency justification',
                  type: 'textarea',
                  initial: r.emergency_justification,
                },
              ]}
              onClose={() => setEditingHeader(false)}
              onSubmit={(v) =>
                submit(
                  { path: `/requisitions/${r.id}`, method: 'PATCH', version: r.version, body: v },
                  'Requisition saved',
                )
              }
            />
          )}
          {sourcing && (
            <FieldsModal
              title="Request quotations"
              submitLabel="Create RFQ"
              intro={
                <Text size="sm">
                  An RFQ is created with the {outstanding.length} outstanding line(s). Invite
                  suppliers and send it from the RFQ.
                </Text>
              }
              fields={[
                { name: 'title', label: 'Title', required: true, initial: r.title, wide: true },
                { name: 'response_due_at', label: 'Responses due', type: 'datetime' },
              ]}
              onClose={() => setSourcing(false)}
              onSubmit={async (v) => {
                const rfq = await submit(
                  {
                    path: '/rfqs',
                    body: {
                      site_id: r.site_id,
                      requisition_id: r.id,
                      currency_code: r.currency_code,
                      ...v,
                      lines: outstanding.map((l) => ({ requisition_line_id: l.id })),
                    },
                  },
                  'RFQ created',
                );
                if (rfq.id) open('rfq', rfq.id);
              }}
            />
          )}
          {ordering && (
            <FieldsModal
              title="Create purchase order"
              submitLabel="Create draft PO"
              intro={
                <Text size="sm">
                  A draft PO is created for the outstanding quantity of {outstanding.length}{' '}
                  line(s), priced from the supplier catalog or the estimate.
                </Text>
              }
              fields={[
                {
                  name: 'supplier_id',
                  label: 'Supplier',
                  type: 'supplier',
                  required: true,
                  wide: true,
                  initial: outstanding[0]?.preferred_supplier?.id ?? null,
                },
                { name: 'expected_delivery_date', label: 'Expected delivery', type: 'date' },
                {
                  name: 'sourcing_exception',
                  label: 'Sourcing exception (no RFQ)',
                  type: 'select',
                  options: opts(['single_source', 'emergency', 'framework', 'other']),
                },
                { name: 'sourcing_justification', label: 'Justification', type: 'textarea' },
              ]}
              onClose={() => setOrdering(false)}
              onSubmit={async (v) => {
                const po = await submit(
                  {
                    path: '/purchase-orders/from-requisitions',
                    body: {
                      site_id: r.site_id,
                      ...v,
                      procurement_type: r.requisition_type,
                      is_emergency: r.requisition_type === 'emergency',
                      lines: outstanding.map((l) => ({ requisition_line_id: l.id })),
                    },
                  },
                  'Purchase order created',
                );
                if (po.id) open('purchase_order', po.id);
              }}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// == demand signals ==============================================================================
export function DemandSignalsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const search = useSearch({ strict: false }) as ListSearch;
  const [status, setStatus] = useState<string | null>(search.status ?? 'open');
  const [selected, setSelected] = useState<string[]>([]);
  const [dismissing, setDismissing] = useState<{ id: string; version: number } | null>(null);
  const signals = useDemandSignals({ siteId, status });
  const access = useAccess();
  const { run, submit } = useProcRun();
  const open = useOpenDoc();
  const rows = signals.data?.pages.flatMap((p) => p.items) ?? [];
  const toggle = (id: string) =>
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Demand signals</Title>
        {access.canAny(P.REQ_CREATE) && (
          <Button
            disabled={selected.length === 0}
            onClick={() =>
              void run(
                { path: '/demand-signals/convert', body: { signal_ids: selected } },
                'Requisition created',
              ).then((r) => {
                setSelected([]);
                if (r.id) open('requisition', r.id);
              })
            }
          >
            Convert {selected.length || ''} to requisition
          </Button>
        )}
      </Group>
      <Text size="sm" c="dimmed">
        Reorder points and material shortages reported by inventory, production and maintenance.
        Signals of one plant convert into one draft requisition.
      </Text>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Status"
          clearable
          data={opts(DemandStatus.options)}
          value={status}
          onChange={setStatus}
        />
      </Group>
      <QueryState isLoading={signals.isLoading} error={signals.error}>
        {rows.length === 0 ? (
          <Empty>No demand signals.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th />
                <Table.Th>Source</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th ta="right">Quantity</Table.Th>
                <Table.Th>Needed by</Table.Th>
                <Table.Th>Reference</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Last seen</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((s) => (
                <Table.Tr key={s.id}>
                  <Table.Td>
                    {s.status === 'open' && (
                      <Checkbox
                        aria-label="Select signal"
                        checked={selected.includes(s.id)}
                        onChange={() => toggle(s.id)}
                      />
                    )}
                  </Table.Td>
                  <Table.Td>{label(s.source_type)}</Table.Td>
                  <Table.Td>
                    <CodeText value={s.item} />
                  </Table.Td>
                  <Table.Td ta="right">{q(s.quantity, s.uom)}</Table.Td>
                  <Table.Td>{day(s.needed_by)}</Table.Td>
                  <Table.Td>{s.reference_number ?? '–'}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={s.site_id} />
                  </Table.Td>
                  <Table.Td>
                    {day(s.last_seen_at)}
                    {s.occurrences > 1 && (
                      <Text span size="xs" c="dimmed">
                        {' '}
                        ×{s.occurrences}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <ProcBadge value={s.status} />
                    {s.requisition_id && (
                      <>
                        {' '}
                        <DocLink type="requisition" id={s.requisition_id}>
                          {s.requisition_number}
                        </DocLink>
                      </>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {s.status === 'open' && access.can(P.REQ_MANAGE, s.site_id) && (
                      <Button
                        size="xs"
                        variant="subtle"
                        color="gray"
                        onClick={() => setDismissing({ id: s.id, version: s.version })}
                      >
                        Dismiss
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={signals} />
      </QueryState>
      {dismissing && (
        <ReasonModal
          title="Dismiss signal"
          reason="required"
          onClose={() => setDismissing(null)}
          onSubmit={(reason) =>
            submit(
              {
                path: `/demand-signals/${dismissing.id}/dismiss`,
                version: dismissing.version,
                body: { reason },
              },
              'Signal dismissed',
            )
          }
        />
      )}
    </Stack>
  );
}

// == approvals ===================================================================================
export function ProcurementApprovalsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [view, setView] = useState<'mine' | 'all'>(search.view === 'all' ? 'all' : 'mine');
  const [status, setStatus] = useState<string | null>(search.status ?? 'pending');
  const [subject, setSubject] = useState<string | null>(null);
  const approvals = useProcApprovals({ status, subjectType: subject, mine: view === 'mine' });
  const rows = approvals.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Procurement approvals</Title>
      <Group align="flex-end">
        <SegmentedControl
          value={view}
          onChange={(v) => setView(v as 'mine' | 'all')}
          data={[
            { value: 'mine', label: 'Waiting for me' },
            { value: 'all', label: 'All requests' },
          ]}
        />
        <Select
          label="Status"
          clearable
          data={opts(ProcurementApprovalStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Subject"
          clearable
          data={opts(ProcurementApprovalSubject.options)}
          value={subject}
          onChange={setSubject}
        />
      </Group>
      <QueryState isLoading={approvals.isLoading} error={approvals.error}>
        {rows.length === 0 ? (
          <Empty>
            {view === 'mine' ? 'Nothing is waiting for your decision.' : 'No approval requests.'}
          </Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Request</Table.Th>
                <Table.Th>Subject</Table.Th>
                <Table.Th>Summary</Table.Th>
                <Table.Th ta="right">Amount</Table.Th>
                <Table.Th>Level</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td ff="monospace">{a.request_number}</Table.Td>
                  <Table.Td>
                    {label(a.subject_type)}{' '}
                    <SubjectLink
                      type={a.subject_type}
                      id={a.subject_id}
                      number={a.subject_number}
                    />
                  </Table.Td>
                  <Table.Td>{a.summary}</Table.Td>
                  <Table.Td ta="right">{money(a.amount, a.currency_code)}</Table.Td>
                  <Table.Td>
                    {Math.min(a.current_level, a.required_levels)} / {a.required_levels}
                  </Table.Td>
                  <Table.Td>
                    {day(a.due_at)}{' '}
                    {a.is_overdue && (
                      <Badge size="xs" color="red">
                        Overdue
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <ProcBadge value={a.display_status} />
                  </Table.Td>
                  <Table.Td>
                    <ApprovalDecisionButtons approval={a} />
                    {!a.can_decide && a.status === 'pending' && a.blocked_reason && (
                      <Text size="xs" c="dimmed">
                        {label(a.blocked_reason.toLowerCase())}
                      </Text>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={approvals} />
      </QueryState>
    </Stack>
  );
}

function SubjectLink({ type, id, number }: { type: string; id: string; number: string }) {
  const doc = approvalSubjectDoc(type);
  if (!doc) {
    return (
      <Text span size="sm" ff="monospace">
        {number}
      </Text>
    );
  }
  return (
    <DocLink type={doc} id={id}>
      {number}
    </DocLink>
  );
}
