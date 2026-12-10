/**
 * Procurement screens, part 2 (docs/DEV_SECTIONS/H §3): RFQs and quotations with the side-by-side
 * comparison and award, purchase orders, supplier deliveries, goods receipts and the receiving
 * worklist, procurement history, reports and configuration.
 */
import { useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useParams, useSearch } from '@tanstack/react-router';
import type { ListSearch } from '../router';
import {
  ChargeType,
  ConfirmationKind,
  DeliveryEventType,
  DeliveryStatus,
  DiscrepancyResolution,
  DiscrepancyStatus,
  DiscrepancyType,
  GoodsReceiptStatus,
  ComparisonCriterion,
  ProcurementApprovalSubject,
  PurchaseOrderStatus,
  PurchaseType,
  QuoteCompliance,
  Recommendation,
  REPORT_KINDS,
  RfqStatus,
  SelectionBasis,
  SourcingException,
  SupplierRisk,
  TransportMode,
  type ComparisonColumn,
  type Discrepancy,
  type GoodsReceiptDetail,
  type ProcurementReportKind,
  type PurchaseOrderDetail,
  type QuotationDetail,
  type RfqDetail,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useMembers } from '../api/platform';
import {
  useApprovalAuthorities,
  useApprovalRules,
  useCategories,
  useComparison,
  useDeliveries,
  useDelivery,
  useDiscrepancies,
  useExchangeRates,
  useGoodsReceipt,
  useGoodsReceipts,
  usePriceHistory,
  useProcDelegations,
  useProcurementPolicy,
  useProcurementReport,
  usePurchaseOrder,
  usePurchaseOrders,
  useQuotation,
  useReceivingLines,
  useRequisitions,
  useRfq,
  useRfqs,
  useTaxCodes,
  useTerms,
  useApprovalRuleResolve,
} from '../api/procurement';
import { BaseHint, LocationPicker } from '../components/InventoryParts';
import { DepartmentPicker } from '../components/MachineForms';
import { EmployeePicker } from '../components/WorkforceParts';
import { ItemPicker, PlantPicker } from '../components/Pickers';
import {
  ActionBar,
  ApprovalPanel,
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
  toLocalInput,
  type FieldValues,
  CategoryPicker,
  CommunicationLog,
} from '../components/ProcurementParts';
import { AttachedDocuments } from '../components/AttachedDocuments';
import { QueryState } from '../components/QueryState';
import { ENGINE_HINT, engineLabel, engineOptions } from '../lib/approval-engine';

const P = {
  RFQ_MANAGE: 'procurement.rfq.manage',
  SUP_MANAGE: 'procurement.supplier.manage',
  RFQ_EVALUATE: 'procurement.rfq.evaluate',
  RFQ_AWARD: 'procurement.rfq.award',
  PO_CREATE: 'procurement.po.create',
  PO_ISSUE: 'procurement.po.issue',
  PO_AMEND: 'procurement.po.amend',
  PO_CANCEL: 'procurement.po.cancel',
  DELIVERY: 'procurement.delivery.record',
  RECEIPT_CREATE: 'procurement.receipt.create',
  RECEIPT_VALIDATE: 'procurement.receipt.validate',
  RECEIPT_POST: 'procurement.receipt.post',
  RECEIPT_REVERSE: 'procurement.receipt.reverse',
  CONFIG: 'procurement.config.manage',
  SPEND: 'procurement.spend.read',
};

const rowClick = (fn: () => void) => ({ style: { cursor: 'pointer' }, onClick: fn });

/** Runs a modal's save, showing errors inline. */
function useModalSave(onClose: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, save };
}

function ModalButtons({
  onClose,
  busy,
  disabled,
  onSave,
  label: text = 'Save',
}: {
  onClose: () => void;
  busy: boolean;
  disabled?: boolean;
  onSave: () => void;
  label?: string;
}) {
  return (
    <Group justify="flex-end">
      <Button variant="default" onClick={onClose}>
        Cancel
      </Button>
      <Button loading={busy} disabled={disabled} onClick={onSave}>
        {text}
      </Button>
    </Group>
  );
}

// == RFQs ========================================================================================
const RFQ_ACTIONS: Record<string, ActionSpec> = {
  send: { label: 'Send to suppliers', permission: P.RFQ_MANAGE },
  close: { label: 'Close responses', permission: P.RFQ_MANAGE, color: 'gray' },
  cancel: { label: 'Cancel', permission: P.RFQ_MANAGE, reason: 'required', color: 'red' },
};

export function RfqsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const listSearch = useSearch({ strict: false }) as ListSearch;
  const [status, setStatus] = useState<string | null>(listSearch.status ?? null);
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const rfqs = useRfqs({ siteId, status, q: term });
  const access = useAccess();
  const open = useOpenDoc();
  const { submit } = useProcRun();
  const rows = rfqs.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>RFQs & quotations</Title>
        {access.canAny(P.RFQ_MANAGE) && <Button onClick={() => setCreating(true)}>New RFQ</Button>}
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
          data={opts(RfqStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Number or title"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={rfqs.isLoading} error={rfqs.error}>
        {rows.length === 0 ? (
          <Empty>No RFQs.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Requisition</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Responses due</Table.Th>
                <Table.Th ta="right">Lines</Table.Th>
                <Table.Th ta="right">Quotations</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.id} {...rowClick(() => open('rfq', r.id))}>
                  <Table.Td ff="monospace">{r.rfq_number}</Table.Td>
                  <Table.Td>{r.title}</Table.Td>
                  <Table.Td ff="monospace">{r.requisition_number ?? '–'}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={r.site_id} />
                  </Table.Td>
                  <Table.Td>{day(r.response_due_at)}</Table.Td>
                  <Table.Td ta="right">{r.line_count}</Table.Td>
                  <Table.Td ta="right">
                    {r.quotation_count} / {r.supplier_count}
                  </Table.Td>
                  <Table.Td>
                    <ProcBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={rfqs} />
      </QueryState>
      {creating && (
        <FieldsModal
          title="New RFQ"
          submitLabel="Create"
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            { name: 'title', label: 'Title', required: true },
            { name: 'currency_code', label: 'Currency' },
            { name: 'response_due_at', label: 'Responses due', type: 'datetime' },
            { name: 'terms', label: 'Terms for suppliers', type: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const r = await submit({ path: '/rfqs', body: v }, 'RFQ created');
            if (r.id) open('rfq', r.id);
          }}
        />
      )}
    </Stack>
  );
}

type RfqDialog = 'details' | 'lines' | 'invite' | 'quote' | null;

export function RfqDetailPage() {
  const { rfqId } = useParams({ strict: false }) as { rfqId: string };
  const rfq = useRfq(rfqId);
  const [tab, setTab] = useState<string | null>('lines');
  const comparison = useComparison(rfqId, tab === 'comparison');
  const access = useAccess();
  const { run, submit } = useProcRun();
  const open = useOpenDoc();
  const [dialog, setDialog] = useState<RfqDialog>(null);
  const [quotationId, setQuotationId] = useState<string | null>(null);
  const [awarding, setAwarding] = useState<string | null>(null);
  const [cancelDecision, setCancelDecision] = useState<{ id: string; version: number } | null>(
    null,
  );
  const r = rfq.data;
  const can = (p: string) => Boolean(r && access.can(p, r.site_id));
  const c = comparison.data;
  return (
    <QueryState isLoading={rfq.isLoading} error={rfq.error}>
      {r && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>
                {r.rfq_number} · {r.title}
              </Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={r.status} />
                <Text size="sm" c="dimmed">
                  <PlantName siteId={r.site_id} /> · responses due {day(r.response_due_at)}
                  {r.requisition_id && (
                    <>
                      {' · '}
                      <DocLink type="requisition" id={r.requisition_id}>
                        {r.requisition_number}
                      </DocLink>
                    </>
                  )}
                </Text>
              </Group>
            </div>
            <ActionBar
              base={`/rfqs/${r.id}`}
              actions={RFQ_ACTIONS}
              allowed={r.allowed_actions}
              siteId={r.site_id}
              version={r.version}
              extra={
                <>
                  {r.allowed_actions.includes('edit') && can(P.RFQ_MANAGE) && (
                    <>
                      <Button size="xs" variant="default" onClick={() => setDialog('details')}>
                        Edit details
                      </Button>
                      <Button size="xs" variant="default" onClick={() => setDialog('lines')}>
                        Edit lines
                      </Button>
                    </>
                  )}
                  {r.allowed_actions.includes('invite') && can(P.RFQ_MANAGE) && (
                    <Button size="xs" variant="default" onClick={() => setDialog('invite')}>
                      Invite supplier
                    </Button>
                  )}
                  {r.allowed_actions.includes('quote') && can(P.RFQ_MANAGE) && (
                    <Button size="xs" variant="light" onClick={() => setDialog('quote')}>
                      Record quotation
                    </Button>
                  )}
                </>
              }
            />
          </Group>
          {r.cancel_reason && <Alert color="gray">Cancelled: {r.cancel_reason}</Alert>}
          <Tabs value={tab} onChange={setTab}>
            <Tabs.List>
              <Tabs.Tab value="lines">Lines ({r.lines.length})</Tabs.Tab>
              <Tabs.Tab value="suppliers">Suppliers ({r.suppliers.length})</Tabs.Tab>
              <Tabs.Tab value="quotations">Quotations ({r.quotations.length})</Tabs.Tab>
              <Tabs.Tab value="comparison">Comparison</Tabs.Tab>
              <Tabs.Tab value="award">Award ({r.decisions.length})</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              {r.lines.length === 0 ? (
                <Empty>No lines. Add lines before sending.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>#</Table.Th>
                      <Table.Th>Item / description</Table.Th>
                      <Table.Th ta="right">Quantity</Table.Th>
                      <Table.Th>Needed by</Table.Th>
                      <Table.Th ta="right">Awarded</Table.Th>
                      <Table.Th>Specification</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {r.lines.map((l) => (
                      <Table.Tr key={l.id}>
                        <Table.Td>{l.line_no}</Table.Td>
                        <Table.Td>{l.item ? <CodeText value={l.item} /> : l.description}</Table.Td>
                        <Table.Td ta="right">{q(l.quantity, l.uom)}</Table.Td>
                        <Table.Td>{day(l.needed_by)}</Table.Td>
                        <Table.Td ta="right">{q(l.awarded_quantity)}</Table.Td>
                        <Table.Td>{l.specification ?? ''}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="suppliers" pt="md">
              {r.suppliers.length === 0 ? (
                <Empty>No suppliers invited.</Empty>
              ) : (
                <Table fz="sm">
                  <Table.Tbody>
                    {r.suppliers.map((s) => (
                      <Table.Tr key={s.id}>
                        <Table.Td>
                          <DocLink type="supplier" id={s.supplier.id}>
                            {s.supplier.code}
                          </DocLink>{' '}
                          {s.supplier.name}
                        </Table.Td>
                        <Table.Td>
                          <ProcBadge value={s.status} />
                        </Table.Td>
                        <Table.Td>sent {day(s.sent_at)}</Table.Td>
                        <Table.Td>responded {day(s.responded_at)}</Table.Td>
                        <Table.Td>{s.decline_reason ?? ''}</Table.Td>
                        <Table.Td ta="right">
                          {can(P.RFQ_MANAGE) && ['invited', 'sent'].includes(s.status) && (
                            <Group gap={4} justify="flex-end">
                              {r.status === 'sent' && (
                                <Button
                                  size="xs"
                                  variant="subtle"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: `/rfqs/${r.id}/suppliers/${s.supplier.id}/decline`,
                                        body: { reason: null },
                                      },
                                      'Recorded as declined',
                                    )
                                  }
                                >
                                  Declined
                                </Button>
                              )}
                              {r.status === 'draft' && (
                                <Button
                                  size="xs"
                                  variant="subtle"
                                  color="red"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: `/rfqs/${r.id}/suppliers/${s.supplier.id}`,
                                        method: 'DELETE',
                                        version: r.version,
                                      },
                                      'Supplier removed',
                                    )
                                  }
                                >
                                  Remove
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
            </Tabs.Panel>
            <Tabs.Panel value="quotations" pt="md">
              {r.quotations.length === 0 ? (
                <Empty>No quotations yet.</Empty>
              ) : (
                <Table fz="sm" striped highlightOnHover>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Number</Table.Th>
                      <Table.Th>Supplier</Table.Th>
                      <Table.Th>Received</Table.Th>
                      <Table.Th>Valid until</Table.Th>
                      <Table.Th ta="right">Total</Table.Th>
                      <Table.Th ta="right">Total (base)</Table.Th>
                      <Table.Th ta="right">Lead time</Table.Th>
                      <Table.Th>Status</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {r.quotations.map((x) => (
                      <Table.Tr key={x.id} {...rowClick(() => setQuotationId(x.id))}>
                        <Table.Td ff="monospace">
                          {x.quotation_number}
                          {x.revision_no > 1 && (
                            <Text span size="xs" c="dimmed">
                              {' '}
                              rev {x.revision_no}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <CodeText value={x.supplier} />
                        </Table.Td>
                        <Table.Td>
                          {day(x.received_at)}{' '}
                          {x.is_late && (
                            <Badge size="xs" color="orange">
                              Late
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td>
                          {day(x.valid_until)}{' '}
                          {x.is_expired && (
                            <Badge size="xs" color="red">
                              Expired
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">{money(x.total, x.currency_code)}</Table.Td>
                        <Table.Td ta="right">{q(x.total_base)}</Table.Td>
                        <Table.Td ta="right">{x.lead_time_days ?? '–'}</Table.Td>
                        <Table.Td>
                          <ProcBadge value={x.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="comparison" pt="md">
              <QueryState isLoading={comparison.isLoading} error={comparison.error}>
                {c && c.columns.length === 0 && <Empty>No quotations to compare.</Empty>}
                {c && c.columns.length > 0 && (
                  <Stack>
                    <Text size="sm" c="dimmed">
                      Amounts in {c.base_currency} at the frozen quotation rates,{' '}
                      {c.includes_tax ? 'including' : 'excluding'} tax. Lowest price per line is
                      highlighted. Weights:{' '}
                      {Object.entries(c.weights)
                        .map(([k, w]) => `${label(k)} ${w}`)
                        .join(', ')}
                    </Text>
                    <Table fz="sm" withColumnBorders style={{ overflowX: 'auto' }}>
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>Line</Table.Th>
                          {c.columns.map((col) => (
                            <Table.Th key={col.quotation_id}>
                              <Stack gap={2}>
                                <Text size="sm" fw={600}>
                                  {col.supplier.code}
                                </Text>
                                <Text size="xs" c="dimmed">
                                  {col.quotation_number} · {col.currency_code}
                                </Text>
                                <Group gap={4}>
                                  {col.is_lowest_cost && (
                                    <Badge size="xs" color="teal">
                                      Lowest cost
                                    </Badge>
                                  )}
                                  {col.is_best_score && (
                                    <Badge size="xs" color="blue">
                                      Best score
                                    </Badge>
                                  )}
                                  {col.is_expired && (
                                    <Badge size="xs" color="red">
                                      Expired
                                    </Badge>
                                  )}
                                  {!col.orderable && (
                                    <Badge size="xs" color="orange">
                                      Supplier not orderable
                                    </Badge>
                                  )}
                                </Group>
                              </Stack>
                            </Table.Th>
                          ))}
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {c.lines.map((l) => (
                          <Table.Tr key={l.id}>
                            <Table.Td>
                              {l.line_no}. {l.item?.code ?? l.description} · {q(l.quantity, l.uom)}
                            </Table.Td>
                            {c.columns.map((col) => {
                              const cell = col.cells.find((x) => x.rfq_line_id === l.id);
                              return (
                                <Table.Td
                                  key={col.quotation_id}
                                  bg={
                                    cell?.is_lowest ? 'var(--mantine-color-teal-light)' : undefined
                                  }
                                >
                                  {cell?.unit_price_base ? (
                                    <>
                                      {q(cell.unit_price_base)} / {l.uom}
                                      <Text size="xs" c="dimmed">
                                        {q(cell.amount_base)}
                                        {cell.lead_time_days !== null
                                          ? ` · ${cell.lead_time_days} d`
                                          : ''}
                                        {cell.is_alternative ? ' · alternative' : ''}
                                        {cell.compliance && cell.compliance !== 'compliant'
                                          ? ` · ${label(cell.compliance)}`
                                          : ''}
                                      </Text>
                                    </>
                                  ) : (
                                    <Text size="xs" c="dimmed">
                                      not quoted
                                    </Text>
                                  )}
                                </Table.Td>
                              );
                            })}
                          </Table.Tr>
                        ))}
                        {(
                          [
                            ['Goods', (col) => q(col.subtotal_base)],
                            ['Tax', (col) => q(col.tax_base)],
                            ['Charges', (col) => q(col.charges_base)],
                            [
                              'Landed cost',
                              (col) => <b>{money(col.landed_cost_base, c.base_currency)}</b>,
                            ],
                            [
                              'Lead time',
                              (col) =>
                                col.lead_time_days === null ? '–' : `${col.lead_time_days} days`,
                            ],
                            [
                              'Payment terms',
                              (col) =>
                                col.payment_term?.name ??
                                (col.payment_days !== null ? `${col.payment_days} days` : '–'),
                            ],
                            [
                              'Warranty',
                              (col) =>
                                col.warranty_months === null
                                  ? '–'
                                  : `${col.warranty_months} months`,
                            ],
                            ['Valid until', (col) => day(col.valid_until)],
                            ['Compliance', (col) => label(col.compliance)],
                            ['Supplier risk', (col) => label(col.supplier.risk_level)],
                            ['On-time rate', (col) => pct(col.on_time_rate)],
                            ['Quality rate', (col) => pct(col.quality_rate)],
                            [
                              'Weighted score',
                              (col) => <b>{Number(col.weighted_score).toFixed(1)}</b>,
                            ],
                            [
                              'Evaluated score',
                              (col) =>
                                col.evaluated_score ? Number(col.evaluated_score).toFixed(1) : '–',
                            ],
                          ] as [string, (col: ComparisonColumn) => ReactNode][]
                        ).map(([title, render]) => (
                          <Table.Tr key={title}>
                            <Table.Td c="dimmed">{title}</Table.Td>
                            {c.columns.map((col) => (
                              <Table.Td key={col.quotation_id}>{render(col)}</Table.Td>
                            ))}
                          </Table.Tr>
                        ))}
                        {r.allowed_actions.includes('award') && can(P.RFQ_AWARD) && (
                          <Table.Tr>
                            <Table.Td />
                            {c.columns.map((col) => (
                              <Table.Td key={col.quotation_id}>
                                <Button
                                  size="xs"
                                  disabled={!col.orderable || col.is_expired}
                                  onClick={() => setAwarding(col.quotation_id)}
                                >
                                  Award
                                </Button>
                              </Table.Td>
                            ))}
                          </Table.Tr>
                        )}
                      </Table.Tbody>
                    </Table>
                  </Stack>
                )}
              </QueryState>
            </Tabs.Panel>
            <Tabs.Panel value="award" pt="md">
              {r.decisions.length === 0 ? (
                <Empty>No supplier selected yet. Award from the comparison.</Empty>
              ) : (
                <Stack>
                  {r.decisions.map((d) => (
                    <Card key={d.id} withBorder>
                      <Stack gap="xs">
                        <Group justify="space-between">
                          <Group gap="xs">
                            <Text fw={600} ff="monospace">
                              {d.decision_number}
                            </Text>
                            <ProcBadge value={d.status} />
                            <Text size="sm">
                              {d.supplier.code} · {d.quotation_number} ·{' '}
                              {money(d.total_amount, d.currency_code)} · {label(d.selection_basis)}
                            </Text>
                            {!d.is_lowest_cost && (
                              <Badge size="xs" color="orange">
                                Not the lowest cost
                              </Badge>
                            )}
                          </Group>
                          <Group gap="xs">
                            {d.status === 'approved' &&
                              d.purchase_orders.length === 0 &&
                              can(P.PO_CREATE) && (
                                <Button
                                  size="xs"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: '/purchase-orders/from-award',
                                        body: { sourcing_decision_id: d.id },
                                      },
                                      'Purchase order created',
                                    ).then((po) => po.id && open('purchase_order', po.id))
                                  }
                                >
                                  Create purchase order
                                </Button>
                              )}
                            {['pending_approval', 'approved'].includes(d.status) &&
                              d.purchase_orders.length === 0 &&
                              can(P.RFQ_AWARD) && (
                                <Button
                                  size="xs"
                                  variant="light"
                                  color="red"
                                  onClick={() =>
                                    setCancelDecision({ id: d.id, version: d.version })
                                  }
                                >
                                  Cancel award
                                </Button>
                              )}
                          </Group>
                        </Group>
                        {d.justification && <Text size="sm">Justification: {d.justification}</Text>}
                        <Group gap="xs">
                          {d.purchase_orders.map((po) => (
                            <DocLink key={po.id} type="purchase_order" id={po.id}>
                              {po.po_number}
                            </DocLink>
                          ))}
                        </Group>
                        <ApprovalPanel approval={d.approval} />
                      </Stack>
                    </Card>
                  ))}
                </Stack>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_rfq"
                entityId={r.id}
                siteId={r.site_id}
                defaultType="specification"
                hint="Specifications and drawings sent with the RFQ, and supplier quotation documents."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="rfq" id={r.id} />
            </Tabs.Panel>
          </Tabs>
          {dialog === 'lines' && <RfqLinesModal rfq={r} onClose={() => setDialog(null)} />}
          {dialog === 'details' && (
            <FieldsModal
              title={`Edit ${r.rfq_number}`}
              fields={[
                { name: 'title', label: 'Title', required: true, initial: r.title, wide: true },
                {
                  name: 'currency_code',
                  label: 'Currency',
                  required: true,
                  initial: r.currency_code,
                },
                {
                  name: 'response_due_at',
                  label: 'Responses due',
                  type: 'datetime',
                  initial: toLocalInput(r.response_due_at),
                },
                { name: 'terms', label: 'Terms for suppliers', type: 'textarea', initial: r.terms },
                { name: 'notes', label: 'Internal notes', type: 'textarea', initial: r.notes },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/rfqs/${r.id}`, method: 'PATCH', version: r.version, body: v },
                  'RFQ saved',
                )
              }
            />
          )}
          {dialog === 'invite' && (
            <FieldsModal
              title="Invite supplier"
              submitLabel="Invite"
              fields={[
                {
                  name: 'supplier_id',
                  label: 'Supplier',
                  type: 'supplier',
                  required: true,
                  wide: true,
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/rfqs/${r.id}/suppliers`,
                    version: r.version,
                    body: { supplier_ids: [v.supplier_id] },
                  },
                  'Supplier invited',
                )
              }
            />
          )}
          {dialog === 'quote' && <QuotationModal rfq={r} onClose={() => setDialog(null)} />}
          {quotationId && (
            <QuotationModalView id={quotationId} rfq={r} onClose={() => setQuotationId(null)} />
          )}
          {awarding && c?.columns.some((col) => col.quotation_id === awarding) && (
            <AwardModal
              rfq={r}
              column={c.columns.find((col) => col.quotation_id === awarding)!}
              baseCurrency={c.base_currency}
              onClose={() => setAwarding(null)}
            />
          )}
          {cancelDecision && (
            <ReasonModal
              title="Cancel award"
              reason="required"
              onClose={() => setCancelDecision(null)}
              onSubmit={(reason) =>
                submit(
                  {
                    path: `/sourcing-decisions/${cancelDecision.id}/cancel`,
                    version: cancelDecision.version,
                    body: { reason },
                  },
                  'Award cancelled',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

/**
 * Award a quotation: all its lines, or selected lines and quantities (each RFQ line can be
 * awarded once, so lines can go to different suppliers).
 */
function AwardModal({
  rfq,
  column,
  baseCurrency,
  onClose,
}: {
  rfq: RfqDetail;
  column: ComparisonColumn;
  baseCurrency: string;
  onClose: () => void;
}) {
  const quoted = rfq.lines.filter((l) =>
    column.cells.some((cell) => cell.rfq_line_id === l.id && cell.quotation_line_id),
  );
  const open = quoted.filter((l) => Number(l.awarded_quantity) === 0);
  const [basis, setBasis] = useState<string>(column.is_lowest_cost ? 'lowest_price' : 'best_value');
  const [justification, setJustification] = useState('');
  const [chosen, setChosen] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      open.map((l) => {
        const cell = column.cells.find((x) => x.rfq_line_id === l.id)!;
        return [l.id, cell.quantity ?? l.quantity];
      }),
    ),
  );
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const picked = open.filter((l) => chosen[l.id] !== undefined && Number(chosen[l.id]) > 0);
  const all =
    picked.length === quoted.length &&
    picked.every(
      (l) => chosen[l.id] === column.cells.find((x) => x.rfq_line_id === l.id)!.quantity,
    );
  const needsReason =
    !column.is_lowest_cost || ['single_source', 'emergency', 'other'].includes(basis);
  return (
    <Modal opened onClose={onClose} title={`Award to ${column.supplier.code}`} size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm">
          {column.quotation_number} · landed cost {money(column.landed_cost_base, baseCurrency)}
          {column.is_lowest_cost ? ' · lowest cost' : ''}. The award goes through approval when a
          rule requires it.
        </Text>
        <Table fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th />
              <Table.Th>Line</Table.Th>
              <Table.Th ta="right">Quoted</Table.Th>
              <Table.Th>Award quantity</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {quoted.map((l) => {
              const cell = column.cells.find((x) => x.rfq_line_id === l.id)!;
              const done = Number(l.awarded_quantity) > 0;
              const on = chosen[l.id] !== undefined;
              return (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    <Checkbox
                      aria-label="Award this line"
                      disabled={done}
                      checked={on && !done}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setChosen((x) => {
                          const next = { ...x };
                          if (checked) next[l.id] = cell.quantity ?? l.quantity;
                          else delete next[l.id];
                          return next;
                        });
                      }}
                    />
                  </Table.Td>
                  <Table.Td>
                    {l.line_no}. {l.item?.code ?? l.description}
                    {done && (
                      <Text size="xs" c="dimmed">
                        already awarded ({q(l.awarded_quantity)})
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td ta="right">{q(cell.quantity, l.uom)}</Table.Td>
                  <Table.Td>
                    {on && !done && (
                      <NumberInput
                        size="xs"
                        w={110}
                        aria-label="Award quantity"
                        value={chosen[l.id]}
                        onChange={(v) => setChosen((x) => ({ ...x, [l.id]: String(v) }))}
                      />
                    )}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
        <Select
          label="Basis"
          data={opts(SelectionBasis.options)}
          value={basis}
          onChange={(v) => v && setBasis(v)}
        />
        <TextInput
          label="Justification"
          required={needsReason}
          description={
            needsReason
              ? 'Required: the offer is not the lowest cost, or the basis needs a reason.'
              : undefined
          }
          value={justification}
          onChange={(e) => setJustification(e.currentTarget.value)}
        />
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={picked.length === 0 || (needsReason && !justification.trim())}
          label="Select supplier"
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/rfqs/${rfq.id}/select`,
                  body: {
                    quotation_id: column.quotation_id,
                    selection_basis: basis,
                    justification: justification.trim() || null,
                    ...(all
                      ? {}
                      : {
                          lines: picked.map((l) => ({ rfq_line_id: l.id, quantity: chosen[l.id] })),
                        }),
                  },
                },
                'Supplier selected',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

/** Ask the supplier to cancel the whole outstanding quantity or chosen quantities per line. */
function CancellationModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const max = (l: PurchaseOrderDetail['lines'][number]) =>
    Math.max(0, Number(l.outstanding_quantity) - Number(l.pending_receipt_quantity));
  const lines = po.lines.filter((l) => !['cancelled', 'closed'].includes(l.status) && max(l) > 0);
  const [reason, setReason] = useState('');
  const [everything, setEverything] = useState(true);
  const [qty, setQty] = useState<Record<string, string>>({});
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const partial = lines.filter((l) => Number(qty[l.id]) > 0);
  return (
    <Modal
      opened
      onClose={onClose}
      title={`Request cancellation of ${po.po_number}`}
      size="lg"
      centered
    >
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm" c="dimmed">
          Quantities already received or waiting in a receipt cannot be cancelled. The request needs
          approval when a rule requires it.
        </Text>
        <SegmentedControl
          value={everything ? 'all' : 'lines'}
          onChange={(v) => setEverything(v === 'all')}
          data={[
            { value: 'all', label: 'Everything outstanding' },
            { value: 'lines', label: 'Chosen quantities' },
          ]}
        />
        {!everything && (
          <Table fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Line</Table.Th>
                <Table.Th ta="right">Can cancel</Table.Th>
                <Table.Th>Cancel</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {lines.map((l) => (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    {l.line_no}. {l.item?.code ?? l.description}
                  </Table.Td>
                  <Table.Td ta="right">{q(String(max(l)), l.uom)}</Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={110}
                      min={0}
                      max={max(l)}
                      aria-label="Quantity to cancel"
                      value={qty[l.id] ?? ''}
                      onChange={(v) => setQty((x) => ({ ...x, [l.id]: String(v) }))}
                    />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <TextInput
          label="Reason"
          required
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={!reason.trim() || (!everything && partial.length === 0)}
          label="Request cancellation"
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/purchase-orders/${po.id}/cancellation-requests`,
                  version: po.version,
                  body: {
                    reason: reason.trim(),
                    ...(everything
                      ? {}
                      : { lines: partial.map((l) => ({ po_line_id: l.id, quantity: qty[l.id] })) }),
                  },
                },
                'Cancellation requested',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

interface RfqLineDraft {
  key: number;
  requisition_line_id: string | null;
  item_id: string | null;
  description: string;
  quantity: string;
  uom: string;
  needed_by: string;
}
let draftKey = 0;

function RfqLinesModal({ rfq, onClose }: { rfq: RfqDetail; onClose: () => void }) {
  const blank = (): RfqLineDraft => ({
    key: ++draftKey,
    requisition_line_id: null,
    item_id: null,
    description: '',
    quantity: '',
    uom: '',
    needed_by: '',
  });
  const [lines, setLines] = useState<RfqLineDraft[]>(() =>
    rfq.lines.length
      ? rfq.lines.map((l) => ({
          key: ++draftKey,
          requisition_line_id: l.requisition_line_id,
          item_id: l.item?.id ?? null,
          description: l.description ?? '',
          quantity: l.quantity,
          uom: l.uom,
          needed_by: l.needed_by ?? '',
        }))
      : [blank()],
  );
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const set = (key: number, patch: Partial<RfqLineDraft>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  return (
    <Modal opened onClose={onClose} title={`Lines of ${rfq.rfq_number}`} size="xl" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        {lines.map((l) => (
          <Group key={l.key} align="flex-end" gap="xs">
            <ItemPicker
              label="Item"
              w={240}
              value={l.item_id}
              onChange={(v) => set(l.key, { item_id: v })}
            />
            <TextInput
              label="or description"
              w={180}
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
            <Button
              variant="subtle"
              color="red"
              size="xs"
              onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
            >
              Remove
            </Button>
          </Group>
        ))}
        <Button
          variant="subtle"
          size="xs"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => setLines((ls) => [...ls, blank()])}
        >
          Add line
        </Button>
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={lines.length === 0}
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/rfqs/${rfq.id}/lines`,
                  method: 'PUT',
                  version: rfq.version,
                  body: {
                    lines: lines.map((l) => ({
                      requisition_line_id: l.requisition_line_id,
                      item_id: l.item_id,
                      description: l.description.trim() || null,
                      quantity: l.quantity || undefined,
                      uom: l.uom.trim() || null,
                      needed_by: l.needed_by || null,
                    })),
                  },
                },
                'Lines saved',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

/** Enter a supplier's quotation: header terms, one price per RFQ line, freight. */
/**
 * Enter a supplier's quotation, or with `revise` record a new revision of one: the form starts
 * from the current revision; line details the form does not show (alternatives, line lead times,
 * comments) and charges other than freight are carried over unchanged.
 */
function QuotationModal({
  rfq,
  revise,
  onClose,
}: {
  rfq: RfqDetail;
  revise?: QuotationDetail;
  onClose: () => void;
}) {
  const invited = rfq.suppliers.filter((s) => s.status !== 'declined');
  const [supplierId, setSupplierId] = useState<string | null>(
    revise?.supplier.id ?? invited[0]?.supplier.id ?? null,
  );
  const [currency, setCurrency] = useState(revise?.currency_code ?? rfq.currency_code);
  const [reference, setReference] = useState(revise?.supplier_reference ?? '');
  const [validUntil, setValidUntil] = useState(revise?.valid_until ?? '');
  const [leadTime, setLeadTime] = useState<string>(revise?.lead_time_days?.toString() ?? '');
  const [warranty, setWarranty] = useState<string>(revise?.warranty_months?.toString() ?? '');
  const otherCharges = (revise?.charges ?? [])
    .filter((c) => c.charge_type !== 'freight')
    .map((c) => ({ charge_type: c.charge_type, description: c.description, amount: c.amount }));
  const [freight, setFreight] = useState<string>(
    revise
      ? revise.charges
          .filter((c) => c.charge_type === 'freight')
          .reduce((sum, c) => sum + Number(c.amount), 0)
          .toString()
          .replace(/^0$/, '')
      : '',
  );
  const [reason, setReason] = useState('');
  const [prices, setPrices] = useState<
    Record<string, { price: string; discount: string; tax: string; compliance: string }>
  >(() =>
    Object.fromEntries(
      (revise?.lines ?? []).map((l) => [
        l.rfq_line_id,
        {
          price: l.unit_price,
          discount: l.discount_percent,
          tax: l.tax_rate_percent,
          compliance: l.compliance,
        },
      ]),
    ),
  );
  const original = (rfqLineId: string) => revise?.lines.find((l) => l.rfq_line_id === rfqLineId);
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const setPrice = (
    id: string,
    patch: Partial<{ price: string; discount: string; tax: string; compliance: string }>,
  ) =>
    setPrices((p) => ({
      ...p,
      [id]: { price: '', discount: '', tax: '', compliance: 'compliant', ...p[id], ...patch },
    }));
  const quoted = rfq.lines.filter((l) => prices[l.id]?.price);
  return (
    <Modal
      opened
      onClose={onClose}
      title={
        revise
          ? `Revise ${revise.quotation_number} (now rev ${revise.revision_no})`
          : `Record quotation for ${rfq.rfq_number}`
      }
      size="xl"
      centered
    >
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          <Select
            label="Supplier"
            required
            data={invited.map((s) => ({
              value: s.supplier.id,
              label: `${s.supplier.code} · ${s.supplier.name}`,
            }))}
            value={supplierId}
            onChange={setSupplierId}
            disabled={Boolean(revise)}
          />
          <TextInput
            label="Supplier reference"
            value={reference}
            onChange={(e) => setReference(e.currentTarget.value)}
          />
          <TextInput
            label="Currency"
            required
            value={currency}
            onChange={(e) => setCurrency(e.currentTarget.value.toUpperCase())}
          />
          <TextInput
            label="Valid until"
            type="date"
            value={validUntil}
            onChange={(e) => setValidUntil(e.currentTarget.value)}
          />
          <NumberInput
            label="Lead time (days)"
            value={leadTime}
            onChange={(v) => setLeadTime(String(v))}
          />
          <NumberInput
            label="Warranty (months)"
            value={warranty}
            onChange={(v) => setWarranty(String(v))}
          />
          <NumberInput label="Freight" value={freight} onChange={(v) => setFreight(String(v))} />
        </SimpleGrid>
        <Table fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Line</Table.Th>
              <Table.Th>Unit price</Table.Th>
              <Table.Th>Discount %</Table.Th>
              <Table.Th>Tax %</Table.Th>
              <Table.Th>Compliance</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rfq.lines.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>
                  {l.line_no}. {l.item?.code ?? l.description} · {q(l.quantity, l.uom)}
                </Table.Td>
                <Table.Td>
                  <NumberInput
                    size="xs"
                    w={110}
                    value={prices[l.id]?.price ?? ''}
                    onChange={(v) => setPrice(l.id, { price: String(v) })}
                  />
                </Table.Td>
                <Table.Td>
                  <NumberInput
                    size="xs"
                    w={80}
                    value={prices[l.id]?.discount ?? ''}
                    onChange={(v) => setPrice(l.id, { discount: String(v) })}
                  />
                </Table.Td>
                <Table.Td>
                  <NumberInput
                    size="xs"
                    w={80}
                    value={prices[l.id]?.tax ?? ''}
                    onChange={(v) => setPrice(l.id, { tax: String(v) })}
                  />
                </Table.Td>
                <Table.Td>
                  <Select
                    size="xs"
                    w={150}
                    data={opts(QuoteCompliance.options)}
                    value={prices[l.id]?.compliance ?? 'compliant'}
                    onChange={(v) => v && setPrice(l.id, { compliance: v })}
                  />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        <Text size="xs" c="dimmed">
          Leave the price empty for lines the supplier did not quote.
        </Text>
        {revise && (
          <TextInput
            label="Reason for the revision"
            required
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
          />
        )}
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={
            !supplierId || quoted.length === 0 || !currency || (Boolean(revise) && !reason.trim())
          }
          label={revise ? 'Record revision' : 'Record'}
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: revise ? `/quotations/${revise.id}/revise` : `/rfqs/${rfq.id}/quotations`,
                  version: revise?.version,
                  body: {
                    ...(revise ? { reason: reason.trim() } : { supplier_id: supplierId }),
                    supplier_reference: reference.trim() || null,
                    currency_code: currency,
                    valid_until: validUntil || null,
                    lead_time_days: leadTime ? Number(leadTime) : null,
                    warranty_months: warranty ? Number(warranty) : null,
                    lines: quoted.map((l) => ({
                      rfq_line_id: l.id,
                      unit_price: prices[l.id]!.price,
                      discount_percent: prices[l.id]!.discount || '0',
                      tax_rate_percent: prices[l.id]!.tax || '0',
                      compliance: prices[l.id]!.compliance,
                      lead_time_days: original(l.id)?.lead_time_days ?? null,
                      min_order_quantity: original(l.id)?.min_order_quantity ?? null,
                      is_alternative: original(l.id)?.is_alternative ?? false,
                      alternative_description: original(l.id)?.alternative_description ?? null,
                      comments: original(l.id)?.comments ?? null,
                    })),
                    charges: [
                      ...otherCharges,
                      ...(freight && Number(freight) > 0
                        ? [{ charge_type: 'freight', amount: freight }]
                        : []),
                    ],
                    ...(revise
                      ? {
                          payment_term_id: revise.payment_term?.id ?? null,
                          delivery_term_id: revise.delivery_term?.id ?? null,
                          incoterm_place: revise.incoterm_place,
                          comments: revise.comments,
                        }
                      : {}),
                  },
                },
                revise ? 'Revision recorded' : 'Quotation recorded',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

function QuotationModalView({
  id,
  rfq,
  onClose,
}: {
  id: string;
  rfq: RfqDetail;
  onClose: () => void;
}) {
  const quotation = useQuotation(id);
  const access = useAccess();
  const { submit } = useProcRun();
  const [evaluating, setEvaluating] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [revising, setRevising] = useState(false);
  const siteId = rfq.site_id;
  const x = quotation.data;
  const open = x && ['received', 'under_review'].includes(x.status);
  return (
    <Modal
      opened
      onClose={onClose}
      title={x ? `Quotation ${x.quotation_number}` : 'Quotation'}
      size="xl"
      centered
    >
      <QueryState isLoading={quotation.isLoading} error={quotation.error}>
        {x && (
          <Stack>
            <Group justify="space-between">
              <Group gap="xs">
                <ProcBadge value={x.status} />
                <Text size="sm">
                  {x.supplier.code} · {x.supplier.name} · rev {x.revision_no}
                </Text>
              </Group>
              <Group gap="xs">
                {open && access.can(P.RFQ_EVALUATE, siteId) && (
                  <Button size="xs" onClick={() => setEvaluating(true)}>
                    Evaluate
                  </Button>
                )}
                {open && access.can(P.RFQ_MANAGE, siteId) && (
                  <Button size="xs" variant="default" onClick={() => setRevising(true)}>
                    Revise
                  </Button>
                )}
                {open && access.can(P.RFQ_MANAGE, siteId) && (
                  <Button
                    size="xs"
                    variant="light"
                    color="red"
                    onClick={() => setWithdrawing(true)}
                  >
                    Withdraw
                  </Button>
                )}
              </Group>
            </Group>
            <Facts
              rows={[
                ['Supplier reference', x.supplier_reference ?? '–'],
                ['Valid until', day(x.valid_until)],
                ['Lead time', x.lead_time_days === null ? '–' : `${x.lead_time_days} days`],
                ['Warranty', x.warranty_months === null ? '–' : `${x.warranty_months} months`],
                ['Exchange rate', `${x.exchange_rate} (to base)`],
                ['Total', `${money(x.total, x.currency_code)} · base ${q(x.total_base)}`],
              ]}
            />
            <Table fz="sm" striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Line</Table.Th>
                  <Table.Th ta="right">Quantity</Table.Th>
                  <Table.Th ta="right">Unit price</Table.Th>
                  <Table.Th ta="right">Disc. %</Table.Th>
                  <Table.Th ta="right">Amount</Table.Th>
                  <Table.Th>Compliance</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {x.lines.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>
                      {l.line_no}. {l.item?.code ?? l.description}
                      {l.is_alternative && (
                        <Text size="xs">Alternative: {l.alternative_description}</Text>
                      )}
                    </Table.Td>
                    <Table.Td ta="right">{q(l.quantity, l.uom)}</Table.Td>
                    <Table.Td ta="right">{money(l.unit_price, x.currency_code)}</Table.Td>
                    <Table.Td ta="right">{q(l.discount_percent)}</Table.Td>
                    <Table.Td ta="right">{money(l.amount, x.currency_code)}</Table.Td>
                    <Table.Td>{label(l.compliance)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            {x.charges.length > 0 && (
              <Text size="sm">
                Charges:{' '}
                {x.charges
                  .map((ch) => `${label(ch.charge_type)} ${money(ch.amount, x.currency_code)}`)
                  .join(', ')}
              </Text>
            )}
            {x.evaluations.map((e) => (
              <Card key={e.id} withBorder padding="xs">
                <Text size="sm">
                  Evaluation: {label(e.recommendation)} · {label(e.technical_compliance)} · score{' '}
                  {e.total_score ? Number(e.total_score).toFixed(1) : '–'} ·{' '}
                  {Object.entries(e.scores)
                    .map(([k, v]) => `${label(k)} ${v}`)
                    .join(', ')}
                </Text>
                {e.notes && (
                  <Text size="xs" c="dimmed">
                    {e.notes}
                  </Text>
                )}
              </Card>
            ))}
          </Stack>
        )}
      </QueryState>
      {x && revising && <QuotationModal rfq={rfq} revise={x} onClose={() => setRevising(false)} />}
      {x && evaluating && (
        <FieldsModal
          title="Evaluate quotation"
          submitLabel="Record evaluation"
          fields={[
            { name: 'price', label: 'Price score (0–100)', type: 'int' },
            { name: 'quality', label: 'Quality score', type: 'int' },
            { name: 'lead_time', label: 'Lead time score', type: 'int' },
            { name: 'compliance', label: 'Compliance score', type: 'int' },
            {
              name: 'technical_compliance',
              label: 'Technical compliance',
              type: 'select',
              options: opts(QuoteCompliance.options),
              required: true,
              initial: 'compliant',
            },
            {
              name: 'recommendation',
              label: 'Recommendation',
              type: 'select',
              options: opts(Recommendation.options),
              required: true,
              initial: 'acceptable',
            },
            { name: 'notes', label: 'Notes', type: 'textarea' },
          ]}
          onClose={() => setEvaluating(false)}
          onSubmit={(v: FieldValues) => {
            const scores = Object.fromEntries(
              ['price', 'quality', 'lead_time', 'compliance']
                .filter((k) => v[k] !== undefined)
                .map((k) => [k, v[k]]),
            );
            return submit(
              {
                path: `/quotations/${x.id}/evaluate`,
                version: x.version,
                body: {
                  scores,
                  technical_compliance: v.technical_compliance,
                  recommendation: v.recommendation,
                  notes: v.notes ?? null,
                },
              },
              'Evaluation recorded',
            );
          }}
        />
      )}
      {x && withdrawing && (
        <ReasonModal
          title="Withdraw quotation"
          reason="required"
          onClose={() => setWithdrawing(false)}
          onSubmit={(reason) =>
            submit(
              { path: `/quotations/${x.id}/withdraw`, version: x.version, body: { reason } },
              'Quotation withdrawn',
            )
          }
        />
      )}
    </Modal>
  );
}

// == purchase orders =============================================================================
const PO_ACTIONS: Record<string, ActionSpec> = {
  submit: { label: 'Submit for approval', permission: P.PO_CREATE },
  issue: { label: 'Issue to supplier', permission: P.PO_ISSUE },
  hold: { label: 'Put on hold', permission: P.PO_AMEND, reason: 'required', color: 'orange' },
  'release-hold': { label: 'Release hold', permission: P.PO_AMEND },
  close: { label: 'Close', permission: P.PO_AMEND, reason: 'optional', color: 'gray' },
  cancel: { label: 'Cancel', permission: P.PO_CANCEL, reason: 'required', color: 'red' },
};

export function PurchaseOrdersPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const listSearch = useSearch({ strict: false }) as ListSearch;
  const [status, setStatus] = useState<string | null>(listSearch.status ?? null);
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const [openOnly, setOpenOnly] = useState(listSearch.view !== 'all');
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const orders = usePurchaseOrders({
    siteId,
    status,
    supplierId,
    open: openOnly && !status,
    q: term,
  });
  const access = useAccess();
  const open = useOpenDoc();
  const { submit } = useProcRun();
  const rows = orders.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Purchase orders</Title>
        {access.canAny(P.PO_CREATE) && (
          <Button onClick={() => setCreating(true)}>New purchase order</Button>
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
          data={opts(PurchaseOrderStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <SupplierPicker label="Supplier" value={supplierId} onChange={setSupplierId} />
        <TextInput
          label="Search"
          placeholder="PO number"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <Switch
          label="Open only"
          checked={openOnly}
          onChange={(e) => setOpenOnly(e.currentTarget.checked)}
          mb={8}
        />
      </Group>
      <QueryState isLoading={orders.isLoading} error={orders.error}>
        {rows.length === 0 ? (
          <Empty>No purchase orders.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Supplier</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Ordered</Table.Th>
                <Table.Th>Expected</Table.Th>
                <Table.Th ta="right">Total</Table.Th>
                <Table.Th ta="right">Open lines</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((o) => (
                <Table.Tr key={o.id} {...rowClick(() => open('purchase_order', o.id))}>
                  <Table.Td ff="monospace">
                    {o.po_number}
                    {o.revision_no > 0 && (
                      <Text span size="xs" c="dimmed">
                        {' '}
                        rev {o.revision_no}
                      </Text>
                    )}
                    {o.is_emergency && (
                      <Badge ml={4} size="xs" color="red">
                        Emergency
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <CodeText value={o.supplier} />
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={o.site_id} />
                  </Table.Td>
                  <Table.Td>{day(o.order_date)}</Table.Td>
                  <Table.Td>{day(o.expected_delivery_date)}</Table.Td>
                  <Table.Td ta="right">{money(o.total, o.currency_code)}</Table.Td>
                  <Table.Td ta="right">
                    {o.outstanding_lines} / {o.line_count}
                  </Table.Td>
                  <Table.Td>
                    <ProcBadge value={o.status} />
                    {o.amendment_pending && (
                      <Badge ml={4} size="xs" color="yellow">
                        Amendment
                      </Badge>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={orders} />
      </QueryState>
      {creating && (
        <FieldsModal
          title="New purchase order"
          submitLabel="Create draft"
          intro={
            <Text size="sm">
              Creates a draft; add lines on the order. To order approved requisitions, open the
              requisition.
            </Text>
          }
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            { name: 'supplier_id', label: 'Supplier', type: 'supplier', required: true },
            {
              name: 'procurement_type',
              label: 'Type',
              type: 'select',
              options: opts(PurchaseType.options),
              initial: 'standard',
              required: true,
            },
            { name: 'expected_delivery_date', label: 'Expected delivery', type: 'date' },
            { name: 'currency_code', label: 'Currency (default: supplier)' },
            {
              name: 'sourcing_exception',
              label: 'Sourcing exception',
              type: 'select',
              options: opts(SourcingException.options),
            },
            { name: 'sourcing_justification', label: 'Justification', type: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const po = await submit(
              {
                path: '/purchase-orders',
                body: { ...v, is_emergency: v.procurement_type === 'emergency' },
              },
              'Purchase order created',
            );
            if (po.id) open('purchase_order', po.id);
          }}
        />
      )}
    </Stack>
  );
}

type PoDialog =
  | 'details'
  | 'lines'
  | 'charges'
  | 'confirm'
  | 'amend'
  | 'cancel-request'
  | 'delivery'
  | 'receive'
  | null;

export function PurchaseOrderDetailPage() {
  const { orderId } = useParams({ strict: false }) as { orderId: string };
  const order = usePurchaseOrder(orderId);
  const deliveries = useDeliveries({ purchaseOrderId: orderId });
  const receipts = useGoodsReceipts({ purchaseOrderId: orderId });
  const access = useAccess();
  const { submit } = useProcRun();
  const open = useOpenDoc();
  const [dialog, setDialog] = useState<PoDialog>(null);
  const o = order.data;
  const can = (p: string) => Boolean(o && access.can(p, o.site_id));
  const allowed = o?.allowed_actions ?? [];
  return (
    <QueryState isLoading={order.isLoading} error={order.error}>
      {o && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>
                {o.po_number}
                {o.revision_no > 0 && (
                  <Text span c="dimmed">
                    {' '}
                    rev {o.revision_no}
                  </Text>
                )}
              </Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={o.status} />
                {o.is_emergency && <Badge color="red">Emergency</Badge>}
                {o.reissue_required && <Badge color="orange">Reissue required</Badge>}
                {o.amendment_pending && <Badge color="yellow">Amendment pending approval</Badge>}
                <Text size="sm" c="dimmed">
                  <DocLink type="supplier" id={o.supplier.id}>
                    {o.supplier.code}
                  </DocLink>{' '}
                  {o.supplier.name} · <PlantName siteId={o.site_id} />
                </Text>
              </Group>
            </div>
            <ActionBar
              base={`/purchase-orders/${o.id}`}
              actions={PO_ACTIONS}
              allowed={allowed}
              siteId={o.site_id}
              version={o.version}
              extra={
                <>
                  {allowed.includes('edit') && can(P.PO_CREATE) && (
                    <>
                      <Button size="xs" variant="default" onClick={() => setDialog('details')}>
                        Edit details
                      </Button>
                      <Button size="xs" variant="default" onClick={() => setDialog('lines')}>
                        Edit lines
                      </Button>
                      <Button size="xs" variant="default" onClick={() => setDialog('charges')}>
                        Edit charges
                      </Button>
                    </>
                  )}
                  {allowed.includes('confirm') && can(P.PO_ISSUE) && (
                    <Button size="xs" variant="default" onClick={() => setDialog('confirm')}>
                      Record confirmation
                    </Button>
                  )}
                  {allowed.includes('amend') && !o.amendment_pending && can(P.PO_AMEND) && (
                    <Button size="xs" variant="default" onClick={() => setDialog('amend')}>
                      Amend
                    </Button>
                  )}
                  {allowed.includes('deliver') && can(P.DELIVERY) && (
                    <Button size="xs" variant="default" onClick={() => setDialog('delivery')}>
                      Expect delivery
                    </Button>
                  )}
                  {allowed.includes('receive') && can(P.RECEIPT_CREATE) && (
                    <Button size="xs" onClick={() => setDialog('receive')}>
                      Receive goods
                    </Button>
                  )}
                  {allowed.includes('request-cancellation') && can(P.PO_CANCEL) && (
                    <Button
                      size="xs"
                      variant="light"
                      color="red"
                      onClick={() => setDialog('cancel-request')}
                    >
                      Request cancellation
                    </Button>
                  )}
                </>
              }
            />
          </Group>
          {o.hold_reason && o.status === 'on_hold' && (
            <Alert color="orange">On hold: {o.hold_reason}</Alert>
          )}
          {o.cancel_reason && <Alert color="gray">Cancelled: {o.cancel_reason}</Alert>}
          {o.approvals
            .filter((a) => a.status === 'pending')
            .map((a) => (
              <ApprovalPanel key={a.id} approval={a} />
            ))}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Facts
              rows={[
                ['Type', label(o.procurement_type)],
                ['Order date', day(o.order_date)],
                ['Expected delivery', day(o.expected_delivery_date)],
                ['Payment terms', o.payment_term?.name ?? o.payment_terms_text ?? '–'],
                [
                  'Delivery terms',
                  `${o.delivery_term?.name ?? o.delivery_terms_text ?? '–'}${o.incoterm_place ? ` ${o.incoterm_place}` : ''}`,
                ],
                ['Source', label(o.source_type)],
                ...(o.sourcing_decision
                  ? [
                      [
                        'Award',
                        <DocLink key="a" type="rfq" id={o.sourcing_decision.rfq_id}>
                          {o.sourcing_decision.decision_number}
                        </DocLink>,
                      ] as [string, ReactNode],
                    ]
                  : []),
                ...(o.sourcing_exception
                  ? [
                      [
                        'Sourcing exception',
                        `${label(o.sourcing_exception)}: ${o.sourcing_justification ?? ''}`,
                      ] as [string, ReactNode],
                    ]
                  : []),
              ]}
            />
            <Facts
              rows={[
                ['Subtotal', money(o.subtotal, o.currency_code)],
                ['Discount', money(o.discount_total, o.currency_code)],
                ['Tax', money(o.tax_total, o.currency_code)],
                ['Charges', money(o.charges_total, o.currency_code)],
                ['Total', <b key="t">{money(o.total, o.currency_code)}</b>],
                ['Base currency', `${q(o.total_base)} at ${o.exchange_rate}`],
                ['Issued', day(o.issued_at)],
                ['Confirmed', day(o.confirmed_at)],
              ]}
            />
          </SimpleGrid>
          <Tabs defaultValue="lines">
            <Tabs.List>
              <Tabs.Tab value="lines">Lines ({o.lines.length})</Tabs.Tab>
              <Tabs.Tab value="deliveries">Deliveries & receipts</Tabs.Tab>
              <Tabs.Tab value="confirmations">Confirmations ({o.confirmations.length})</Tabs.Tab>
              <Tabs.Tab value="revisions">Revisions ({o.revisions.length})</Tabs.Tab>
              <Tabs.Tab value="approvals">Approvals ({o.approvals.length})</Tabs.Tab>
              <Tabs.Tab value="communication">Communication</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              {o.lines.length === 0 ? (
                <Empty>No lines. Edit lines to add what is ordered.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>#</Table.Th>
                      <Table.Th>Item</Table.Th>
                      <Table.Th ta="right">Ordered</Table.Th>
                      <Table.Th ta="right">Unit price</Table.Th>
                      <Table.Th ta="right">Amount</Table.Th>
                      <Table.Th>Requested / confirmed</Table.Th>
                      <Table.Th ta="right">Received</Table.Th>
                      <Table.Th ta="right">Accepted</Table.Th>
                      <Table.Th ta="right">Rejected</Table.Th>
                      <Table.Th ta="right">Cancelled</Table.Th>
                      <Table.Th ta="right">Outstanding</Table.Th>
                      <Table.Th>Status</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {o.lines.map((l) => (
                      <Table.Tr key={l.id}>
                        <Table.Td>{l.line_no}</Table.Td>
                        <Table.Td>
                          {l.item ? <CodeText value={l.item} /> : l.description}
                          {l.requisitions.length > 0 && (
                            <Text size="xs" c="dimmed">
                              {l.requisitions
                                .map((x) => `${x.requisition_number}/${x.line_no}`)
                                .join(', ')}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">
                          {q(l.quantity, l.uom)}
                          <BaseHint line={l} />
                        </Table.Td>
                        <Table.Td ta="right">
                          {money(l.unit_price, o.currency_code)}
                          {Number(l.discount_percent) > 0 && (
                            <Text size="xs" c="dimmed">
                              −{q(l.discount_percent)} %
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">{money(l.amount, o.currency_code)}</Table.Td>
                        <Table.Td>
                          {day(l.requested_date)}
                          {l.confirmed_date && (
                            <Text size="xs">confirmed {day(l.confirmed_date)}</Text>
                          )}
                          {l.is_overdue && (
                            <Badge size="xs" color="red">
                              Overdue
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">{q(l.received_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(l.accepted_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(l.rejected_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(l.cancelled_quantity)}</Table.Td>
                        <Table.Td ta="right">
                          {q(l.outstanding_quantity)}
                          {Number(l.pending_receipt_quantity) > 0 && (
                            <Text size="xs" c="dimmed">
                              {q(l.pending_receipt_quantity)} pending
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          <ProcBadge value={l.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
              {o.charges.length > 0 && (
                <Text size="sm" mt="sm">
                  Charges:{' '}
                  {o.charges
                    .map((c) => `${label(c.charge_type)} ${money(c.amount, o.currency_code)}`)
                    .join(', ')}
                </Text>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="deliveries" pt="md">
              <Stack>
                <Text fw={600}>Deliveries</Text>
                <DeliveryTable
                  rows={deliveries.data?.pages.flatMap((p) => p.items) ?? []}
                  onOpen={(id) => open('delivery', id)}
                />
                <Text fw={600}>Goods receipts</Text>
                <ReceiptTable
                  rows={receipts.data?.pages.flatMap((p) => p.items) ?? []}
                  onOpen={(id) => open('goods_receipt', id)}
                />
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="confirmations" pt="md">
              {o.confirmations.length === 0 ? (
                <Empty>The supplier has not confirmed yet.</Empty>
              ) : (
                <Table fz="sm">
                  <Table.Tbody>
                    {o.confirmations.map((c) => (
                      <Table.Tr key={c.id}>
                        <Table.Td>#{c.confirmation_no}</Table.Td>
                        <Table.Td>
                          <ProcBadge value={c.kind === 'rejection' ? 'rejected' : 'confirmed'} />{' '}
                          {label(c.kind)}
                        </Table.Td>
                        <Table.Td>{c.supplier_reference ?? ''}</Table.Td>
                        <Table.Td>{new Date(c.confirmed_at).toLocaleString()}</Table.Td>
                        <Table.Td>
                          {c.lines
                            .map((l) => {
                              const line = o.lines.find((x) => x.id === l.po_line_id);
                              return `#${line?.line_no ?? '?'} ${q(l.confirmed_quantity)} on ${day(l.confirmed_date)}`;
                            })
                            .join('; ')}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="revisions" pt="md">
              {o.revisions.length === 0 ? (
                <Empty>No revisions yet.</Empty>
              ) : (
                <Table fz="sm">
                  <Table.Tbody>
                    {o.revisions.map((rv) => (
                      <Table.Tr key={rv.id}>
                        <Table.Td>rev {rv.revision_no}</Table.Td>
                        <Table.Td>{label(rv.kind)}</Table.Td>
                        <Table.Td>
                          <ProcBadge value={rv.status === 'applied' ? 'posted' : rv.status} />{' '}
                          {label(rv.status)}
                        </Table.Td>
                        <Table.Td>{rv.reason ?? ''}</Table.Td>
                        <Table.Td>
                          {rv.total_before && rv.total_after
                            ? `${money(rv.total_before, o.currency_code)} → ${money(rv.total_after, o.currency_code)}`
                            : ''}
                        </Table.Td>
                        <Table.Td>
                          {rv.is_material && <Badge size="xs">Re-approval</Badge>}
                        </Table.Td>
                        <Table.Td>{day(rv.created_at)}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="approvals" pt="md">
              <Stack>
                {o.approvals.length === 0 ? (
                  <Empty>No approvals.</Empty>
                ) : (
                  o.approvals.map((a) => <ApprovalPanel key={a.id} approval={a} />)
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="communication" pt="md">
              <CommunicationLog
                supplierId={o.supplier.id}
                relatedType="purchase_order"
                relatedId={o.id}
                canLog={
                  access.can(P.PO_CREATE, o.site_id) ||
                  access.can(P.DELIVERY, o.site_id) ||
                  access.canAny(P.SUP_MANAGE)
                }
              />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_po"
                entityId={o.id}
                siteId={o.site_id}
                defaultType="contract"
                hint="Signed orders, supplier confirmations and agreements."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="purchase_order" id={o.id} />
            </Tabs.Panel>
          </Tabs>
          {dialog === 'lines' && <PoLinesModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'details' && <PoDetailsModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'charges' && (
            <ChargesModal
              title={`Charges of ${o.po_number}`}
              currency={o.currency_code}
              initial={o.charges}
              onClose={() => setDialog(null)}
              onSave={(charges) =>
                submit(
                  {
                    path: `/purchase-orders/${o.id}/charges`,
                    method: 'PUT',
                    version: o.version,
                    body: { charges },
                  },
                  'Charges saved',
                )
              }
            />
          )}
          {dialog === 'confirm' && <ConfirmModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'amend' && <AmendModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'delivery' && <DeliveryModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'receive' && <ReceiptModal po={o} onClose={() => setDialog(null)} />}
          {dialog === 'cancel-request' && (
            <CancellationModal po={o} onClose={() => setDialog(null)} />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

const ADDRESS_FIELDS = [
  'name',
  'line1',
  'line2',
  'city',
  'region',
  'postal_code',
  'country_code',
] as const;

/** Header of a draft PO: type, dates, currency, terms, delivery address, notes, sourcing exception. */
function PoDetailsModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const paymentTerms = useTerms('payment');
  const deliveryTerms = useTerms('delivery');
  const { submit } = useProcRun();
  const termOptions = (
    rows: { id: string; code: string; name: string; status: string }[] | undefined,
  ) =>
    (rows ?? [])
      .filter((t) => t.status === 'active')
      .map((t) => ({ value: t.id, label: `${t.code} · ${t.name}` }));
  const address = po.delivery_address ?? {};
  return (
    <FieldsModal
      title={`Edit ${po.po_number}`}
      siteId={po.site_id}
      size="xl"
      fields={[
        {
          name: 'procurement_type',
          label: 'Type',
          type: 'select',
          options: opts(PurchaseType.options),
          required: true,
          initial: po.procurement_type,
        },
        {
          name: 'is_emergency',
          label: 'Emergency purchase',
          type: 'checkbox',
          initial: po.is_emergency,
        },
        {
          name: 'order_date',
          label: 'Order date',
          type: 'date',
          required: true,
          initial: po.order_date,
        },
        {
          name: 'expected_delivery_date',
          label: 'Expected delivery',
          type: 'date',
          initial: po.expected_delivery_date,
        },
        { name: 'currency_code', label: 'Currency', required: true, initial: po.currency_code },
        {
          name: 'department_id',
          label: 'Department',
          type: 'department',
          initial: po.department?.id ?? null,
        },
        {
          name: 'payment_term_id',
          label: 'Payment terms',
          type: 'select',
          options: termOptions(paymentTerms.data),
          initial: po.payment_term?.id ?? null,
        },
        {
          name: 'delivery_term_id',
          label: 'Delivery terms',
          type: 'select',
          options: termOptions(deliveryTerms.data),
          initial: po.delivery_term?.id ?? null,
        },
        { name: 'incoterm_place', label: 'Incoterm place', initial: po.incoterm_place },
        {
          name: 'sourcing_exception',
          label: 'Sourcing exception',
          type: 'select',
          options: opts(SourcingException.options),
          initial: po.sourcing_exception,
        },
        {
          name: 'sourcing_justification',
          label: 'Sourcing justification',
          type: 'textarea',
          initial: po.sourcing_justification,
        },
        { name: 'addr_name', label: 'Deliver to (name)', initial: address.name ?? null },
        { name: 'addr_line1', label: 'Address line 1', initial: address.line1 ?? null },
        { name: 'addr_line2', label: 'Address line 2', initial: address.line2 ?? null },
        { name: 'addr_city', label: 'City', initial: address.city ?? null },
        { name: 'addr_region', label: 'Region', initial: address.region ?? null },
        { name: 'addr_postal_code', label: 'Postal code', initial: address.postal_code ?? null },
        {
          name: 'addr_country_code',
          label: 'Country (ISO)',
          initial: address.country_code ?? null,
        },
        {
          name: 'terms_text',
          label: 'Terms printed on the order',
          type: 'textarea',
          initial: po.terms_text,
        },
        { name: 'notes', label: 'Notes', type: 'textarea', initial: po.notes },
      ]}
      onClose={onClose}
      onSubmit={(v) => {
        const body: Record<string, unknown> = {};
        const addr: Record<string, unknown> = {};
        for (const [k, value] of Object.entries(v)) {
          if (k.startsWith('addr_')) addr[k.slice(5)] = value;
          else body[k] = value;
        }
        const touched = ADDRESS_FIELDS.some((f) => f in addr);
        if (touched) {
          const merged = Object.fromEntries(
            ADDRESS_FIELDS.map((f) => [f, f in addr ? addr[f] : (address[f] ?? null)]),
          );
          if (typeof merged.country_code === 'string')
            merged.country_code = merged.country_code.toUpperCase();
          body.delivery_address = Object.values(merged).some((x) => x) ? merged : null;
        }
        return submit(
          { path: `/purchase-orders/${po.id}`, method: 'PATCH', version: po.version, body },
          'Purchase order saved',
        );
      }}
    />
  );
}

interface ChargeDraft {
  key: number;
  charge_type: string;
  description: string;
  amount: string;
}

const chargeDrafts = (
  charges: { charge_type: string; description: string | null; amount: string }[],
) =>
  charges.map((c) => ({
    key: ++draftKey,
    charge_type: c.charge_type,
    description: c.description ?? '',
    amount: c.amount,
  }));
const chargeBody = (rows: ChargeDraft[]) =>
  rows.map((r) => ({
    charge_type: r.charge_type,
    description: r.description.trim() || null,
    amount: r.amount,
  }));

/** Editable rows of charges (type, description, amount). */
function ChargeRows({
  rows,
  setRows,
  currency,
}: {
  rows: ChargeDraft[];
  setRows: (update: (rows: ChargeDraft[]) => ChargeDraft[]) => void;
  currency: string;
}) {
  const set = (key: number, patch: Partial<ChargeDraft>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <Stack gap="xs">
      {rows.length === 0 && <Empty>No charges.</Empty>}
      {rows.map((r) => (
        <Group key={r.key} align="flex-end" gap="xs">
          <Select
            label="Type"
            w={150}
            data={opts(ChargeType.options)}
            value={r.charge_type}
            onChange={(v) => v && set(r.key, { charge_type: v })}
          />
          <TextInput
            label="Description"
            w={200}
            value={r.description}
            onChange={(e) => set(r.key, { description: e.currentTarget.value })}
          />
          <NumberInput
            label={`Amount (${currency})`}
            w={130}
            value={r.amount}
            onChange={(v) => set(r.key, { amount: String(v) })}
          />
          <Button
            variant="subtle"
            color="red"
            size="xs"
            onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
          >
            Remove
          </Button>
        </Group>
      ))}
      <Button
        variant="subtle"
        size="xs"
        style={{ alignSelf: 'flex-start' }}
        onClick={() =>
          setRows((rs) => [
            ...rs,
            { key: ++draftKey, charge_type: 'freight', description: '', amount: '' },
          ])
        }
      >
        Add charge
      </Button>
    </Stack>
  );
}

/** Freight, insurance and other charges of a document (replaces the whole list). */
function ChargesModal({
  title,
  currency,
  initial,
  onClose,
  onSave,
}: {
  title: string;
  currency: string;
  initial: { charge_type: string; description: string | null; amount: string }[];
  onClose: () => void;
  onSave: (
    charges: { charge_type: string; description: string | null; amount: string }[],
  ) => Promise<unknown>;
}) {
  const [rows, setRows] = useState<ChargeDraft[]>(() => chargeDrafts(initial));
  const { error, busy, save } = useModalSave(onClose);
  return (
    <Modal opened onClose={onClose} title={title} size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <ChargeRows rows={rows} setRows={setRows} currency={currency} />
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={rows.some((r) => !r.amount)}
          onSave={() => void save(() => onSave(chargeBody(rows)))}
        />
      </Stack>
    </Modal>
  );
}

interface PoLineDraft {
  key: number;
  item_id: string | null;
  description: string;
  quantity: string;
  uom: string;
  unit_price: string;
  discount_percent: string;
  tax_rate_percent: string;
  requested_date: string;
  requisition_line_ids: string[];
}

function PoLinesModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const blank = (): PoLineDraft => ({
    key: ++draftKey,
    item_id: null,
    description: '',
    quantity: '',
    uom: '',
    unit_price: '',
    discount_percent: '',
    tax_rate_percent: '',
    requested_date: po.expected_delivery_date ?? '',
    requisition_line_ids: [],
  });
  const [lines, setLines] = useState<PoLineDraft[]>(() =>
    po.lines.length
      ? po.lines.map((l) => ({
          key: ++draftKey,
          item_id: l.item?.id ?? null,
          description: l.description ?? '',
          quantity: l.quantity,
          uom: l.uom,
          unit_price: l.unit_price,
          discount_percent: l.discount_percent,
          tax_rate_percent: l.tax_rate_percent,
          requested_date: l.requested_date ?? '',
          requisition_line_ids: l.requisitions.map((x) => x.requisition_line_id),
        }))
      : [blank()],
  );
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const set = (key: number, patch: Partial<PoLineDraft>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  return (
    <Modal opened onClose={onClose} title={`Lines of ${po.po_number}`} size="90%" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        {lines.map((l) => (
          <Group key={l.key} align="flex-end" gap="xs">
            <ItemPicker
              label="Item"
              w={240}
              value={l.item_id}
              onChange={(v) => set(l.key, { item_id: v })}
            />
            <TextInput
              label="or description"
              w={170}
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
              value={l.uom}
              onChange={(e) => set(l.key, { uom: e.currentTarget.value })}
            />
            <NumberInput
              label={`Price (${po.currency_code})`}
              w={110}
              value={l.unit_price}
              onChange={(v) => set(l.key, { unit_price: String(v) })}
            />
            <NumberInput
              label="Disc. %"
              w={80}
              value={l.discount_percent}
              onChange={(v) => set(l.key, { discount_percent: String(v) })}
            />
            <NumberInput
              label="Tax %"
              w={80}
              value={l.tax_rate_percent}
              onChange={(v) => set(l.key, { tax_rate_percent: String(v) })}
            />
            <TextInput
              label="Requested"
              type="date"
              w={150}
              value={l.requested_date}
              onChange={(e) => set(l.key, { requested_date: e.currentTarget.value })}
            />
            <Button
              variant="subtle"
              color="red"
              size="xs"
              onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
            >
              Remove
            </Button>
          </Group>
        ))}
        <Button
          variant="subtle"
          size="xs"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => setLines((ls) => [...ls, blank()])}
        >
          Add line
        </Button>
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={lines.length === 0}
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/purchase-orders/${po.id}/lines`,
                  method: 'PUT',
                  version: po.version,
                  body: {
                    lines: lines.map((l) => ({
                      item_id: l.item_id,
                      description: l.description.trim() || null,
                      quantity: l.quantity,
                      uom: l.uom.trim() || null,
                      unit_price: l.unit_price || '0',
                      discount_percent: l.discount_percent || '0',
                      tax_rate_percent: l.tax_rate_percent || null,
                      requested_date: l.requested_date || null,
                      requisition_line_ids: l.requisition_line_ids,
                    })),
                  },
                },
                'Lines saved',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

function ConfirmModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const open = po.lines.filter((l) => Number(l.outstanding_quantity) > 0);
  const [kind, setKind] = useState<string>(
    po.status === 'issued' ? 'acknowledgement' : 'confirmation',
  );
  const [reference, setReference] = useState('');
  const [lines, setLines] = useState<Record<string, { qty: string; date: string }>>(() =>
    Object.fromEntries(
      open.map((l) => [
        l.id,
        {
          qty: l.confirmed_quantity ?? l.outstanding_quantity,
          date: l.confirmed_date ?? l.requested_date ?? '',
        },
      ]),
    ),
  );
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  return (
    <Modal opened onClose={onClose} title="Supplier confirmation" size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group grow>
          <Select
            label="Kind"
            data={opts(ConfirmationKind.options)}
            value={kind}
            onChange={(v) => v && setKind(v)}
          />
          <TextInput
            label="Supplier reference"
            value={reference}
            onChange={(e) => setReference(e.currentTarget.value)}
          />
        </Group>
        {kind === 'confirmation' && (
          <Table fz="sm">
            <Table.Tbody>
              {open.map((l) => (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    {l.line_no}. {l.item?.code ?? l.description}
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={110}
                      aria-label="Confirmed quantity"
                      value={lines[l.id]?.qty ?? ''}
                      onChange={(v) =>
                        setLines((x) => ({ ...x, [l.id]: { ...x[l.id]!, qty: String(v) } }))
                      }
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      type="date"
                      aria-label="Confirmed date"
                      value={lines[l.id]?.date ?? ''}
                      onChange={(e) => {
                        const date = e.currentTarget.value;
                        setLines((x) => ({ ...x, [l.id]: { ...x[l.id]!, date } }));
                      }}
                    />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <ModalButtons
          onClose={onClose}
          busy={busy}
          label="Record"
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/purchase-orders/${po.id}/confirmations`,
                  version: po.version,
                  body: {
                    kind,
                    supplier_reference: reference.trim() || null,
                    lines:
                      kind === 'confirmation'
                        ? open
                            .filter((l) => lines[l.id]?.qty && lines[l.id]?.date)
                            .map((l) => ({
                              po_line_id: l.id,
                              confirmed_quantity: lines[l.id]!.qty,
                              confirmed_date: lines[l.id]!.date,
                            }))
                        : [],
                  },
                },
                'Confirmation recorded',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

function AmendModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [expected, setExpected] = useState(po.expected_delivery_date ?? '');
  const [changes, setChanges] = useState<
    Record<string, { quantity?: string; unit_price?: string; requested_date?: string }>
  >({});
  const [added, setAdded] = useState<PoLineDraft[]>([]);
  const [changeCharges, setChangeCharges] = useState(false);
  const [charges, setCharges] = useState<ChargeDraft[]>(() => chargeDrafts(po.charges));
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const set = (id: string, patch: Record<string, string>) =>
    setChanges((c) => ({ ...c, [id]: { ...c[id], ...patch } }));
  const setAddedLine = (key: number, patch: Partial<PoLineDraft>) =>
    setAdded((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  return (
    <Modal opened onClose={onClose} title={`Amend ${po.po_number}`} size="90%" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm" c="dimmed">
          Material changes (above the policy threshold) need re-approval; the order is then reissued
          as a new revision.
        </Text>
        <Group grow>
          <TextInput
            label="Reason"
            required
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
          />
          <TextInput
            label="Expected delivery"
            type="date"
            value={expected}
            onChange={(e) => setExpected(e.currentTarget.value)}
          />
        </Group>
        <Table fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Line</Table.Th>
              <Table.Th>Quantity</Table.Th>
              <Table.Th>Unit price</Table.Th>
              <Table.Th>Requested date</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {po.lines
              .filter((l) => l.status !== 'cancelled')
              .map((l) => (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    {l.line_no}. {l.item?.code ?? l.description}
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={110}
                      placeholder={l.quantity}
                      value={changes[l.id]?.quantity ?? ''}
                      onChange={(v) => set(l.id, { quantity: String(v) })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={110}
                      placeholder={l.unit_price}
                      value={changes[l.id]?.unit_price ?? ''}
                      onChange={(v) => set(l.id, { unit_price: String(v) })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      type="date"
                      value={changes[l.id]?.requested_date ?? l.requested_date ?? ''}
                      onChange={(e) => set(l.id, { requested_date: e.currentTarget.value })}
                    />
                  </Table.Td>
                </Table.Tr>
              ))}
          </Table.Tbody>
        </Table>
        <Text fw={600} size="sm">
          Added lines
        </Text>
        {added.map((l) => (
          <Group key={l.key} align="flex-end" gap="xs">
            <ItemPicker
              label="Item"
              w={240}
              value={l.item_id}
              onChange={(v) => setAddedLine(l.key, { item_id: v })}
            />
            <TextInput
              label="or description"
              w={170}
              value={l.description}
              onChange={(e) => setAddedLine(l.key, { description: e.currentTarget.value })}
            />
            <NumberInput
              label="Quantity"
              w={100}
              value={l.quantity}
              onChange={(v) => setAddedLine(l.key, { quantity: String(v) })}
            />
            <TextInput
              label="Unit"
              w={70}
              value={l.uom}
              onChange={(e) => setAddedLine(l.key, { uom: e.currentTarget.value })}
            />
            <NumberInput
              label={`Price (${po.currency_code})`}
              w={110}
              value={l.unit_price}
              onChange={(v) => setAddedLine(l.key, { unit_price: String(v) })}
            />
            <TextInput
              label="Requested"
              type="date"
              w={150}
              value={l.requested_date}
              onChange={(e) => setAddedLine(l.key, { requested_date: e.currentTarget.value })}
            />
            <Button
              variant="subtle"
              color="red"
              size="xs"
              onClick={() => setAdded((ls) => ls.filter((x) => x.key !== l.key))}
            >
              Remove
            </Button>
          </Group>
        ))}
        <Button
          variant="subtle"
          size="xs"
          style={{ alignSelf: 'flex-start' }}
          onClick={() =>
            setAdded((ls) => [
              ...ls,
              {
                key: ++draftKey,
                item_id: null,
                description: '',
                quantity: '',
                uom: '',
                unit_price: '',
                discount_percent: '',
                tax_rate_percent: '',
                requested_date: expected,
                requisition_line_ids: [],
              },
            ])
          }
        >
          Add line
        </Button>
        <Switch
          label="Change charges"
          checked={changeCharges}
          onChange={(e) => setChangeCharges(e.currentTarget.checked)}
        />
        {changeCharges && (
          <ChargeRows rows={charges} setRows={setCharges} currency={po.currency_code} />
        )}
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={!reason.trim()}
          label="Submit amendment"
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/purchase-orders/${po.id}/amendments`,
                  version: po.version,
                  body: {
                    reason,
                    header:
                      expected !== (po.expected_delivery_date ?? '')
                        ? { expected_delivery_date: expected || null }
                        : {},
                    lines: Object.entries(changes)
                      .map(([id, c]) => ({
                        po_line_id: id,
                        ...(c.quantity ? { quantity: c.quantity } : {}),
                        ...(c.unit_price ? { unit_price: c.unit_price } : {}),
                        ...(c.requested_date ? { requested_date: c.requested_date } : {}),
                      }))
                      .filter((l) => Object.keys(l).length > 1),
                    add_lines: added
                      .filter((l) => Number(l.quantity) > 0)
                      .map((l) => ({
                        item_id: l.item_id,
                        description: l.description.trim() || null,
                        quantity: l.quantity,
                        uom: l.uom.trim() || null,
                        unit_price: l.unit_price || '0',
                        requested_date: l.requested_date || null,
                      })),
                    ...(changeCharges ? { charges: chargeBody(charges) } : {}),
                  },
                },
                'Amendment submitted',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

// == deliveries ==================================================================================
function DeliveryModal({ po, onClose }: { po: PurchaseOrderDetail; onClose: () => void }) {
  const open = po.lines.filter((l) => Number(l.outstanding_quantity) > 0);
  const [qty, setQty] = useState<Record<string, string>>(() =>
    Object.fromEntries(open.map((l) => [l.id, l.outstanding_quantity])),
  );
  const [header, setHeader] = useState({
    carrier: '',
    tracking_number: '',
    supplier_reference: '',
    expected_arrival_date: po.expected_delivery_date ?? '',
  });
  const [mode, setMode] = useState<string | null>(null);
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const field = (name: keyof typeof header, title: string, type = 'text') => (
    <TextInput
      label={title}
      type={type}
      value={header[name]}
      onChange={(e) => {
        const value = e.currentTarget.value;
        setHeader((h) => ({ ...h, [name]: value }));
      }}
    />
  );
  return (
    <Modal opened onClose={onClose} title="Expected delivery" size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <SimpleGrid cols={2}>
          {field('supplier_reference', 'Supplier reference / ASN')}
          {field('expected_arrival_date', 'Expected arrival', 'date')}
          {field('carrier', 'Carrier')}
          {field('tracking_number', 'Tracking number')}
          <Select
            label="Transport mode"
            clearable
            data={opts(TransportMode.options)}
            value={mode}
            onChange={setMode}
          />
        </SimpleGrid>
        <Table fz="sm">
          <Table.Tbody>
            {open.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>
                  {l.line_no}. {l.item?.code ?? l.description} · outstanding{' '}
                  {q(l.outstanding_quantity, l.uom)}
                </Table.Td>
                <Table.Td>
                  <NumberInput
                    size="xs"
                    w={120}
                    aria-label="Quantity"
                    value={qty[l.id] ?? ''}
                    onChange={(v) => setQty((x) => ({ ...x, [l.id]: String(v) }))}
                  />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        <ModalButtons
          onClose={onClose}
          busy={busy}
          label="Record delivery"
          onSave={() =>
            void save(() =>
              submit(
                {
                  path: `/purchase-orders/${po.id}/deliveries`,
                  body: {
                    supplier_reference: header.supplier_reference.trim() || null,
                    carrier: header.carrier.trim() || null,
                    tracking_number: header.tracking_number.trim() || null,
                    transport_mode: mode,
                    expected_arrival_date: header.expected_arrival_date || null,
                    lines: open
                      .filter((l) => Number(qty[l.id]) > 0)
                      .map((l) => ({ po_line_id: l.id, quantity: qty[l.id] })),
                  },
                },
                'Delivery recorded',
              ),
            )
          }
        />
      </Stack>
    </Modal>
  );
}

function DeliveryTable({
  rows,
  onOpen,
}: {
  rows: {
    id: string;
    delivery_number: string;
    po_number: string;
    supplier: { code: string };
    status: string;
    expected_arrival_date: string | null;
    is_delayed: boolean;
    delay_days: number | null;
    carrier: string | null;
    tracking_number: string | null;
  }[];
  onOpen: (id: string) => void;
}) {
  if (rows.length === 0) return <Empty>No deliveries.</Empty>;
  return (
    <Table fz="sm" striped highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Number</Table.Th>
          <Table.Th>PO</Table.Th>
          <Table.Th>Supplier</Table.Th>
          <Table.Th>Carrier / tracking</Table.Th>
          <Table.Th>Expected</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((d) => (
          <Table.Tr key={d.id} {...rowClick(() => onOpen(d.id))}>
            <Table.Td ff="monospace">{d.delivery_number}</Table.Td>
            <Table.Td ff="monospace">{d.po_number}</Table.Td>
            <Table.Td>{d.supplier.code}</Table.Td>
            <Table.Td>{[d.carrier, d.tracking_number].filter(Boolean).join(' · ') || '–'}</Table.Td>
            <Table.Td>
              {day(d.expected_arrival_date)}
              {d.is_delayed && (
                <Badge ml={4} size="xs" color="red">
                  {d.delay_days ? `${d.delay_days} d late` : 'Delayed'}
                </Badge>
              )}
            </Table.Td>
            <Table.Td>
              <ProcBadge value={d.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function DeliveriesPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const listSearch = useSearch({ strict: false }) as ListSearch;
  const [tab, setTab] = useState<string | null>(listSearch.tab ?? 'deliveries');
  const [status, setStatus] = useState<string | null>(null);
  const [discrepancyStatus, setDiscrepancyStatus] = useState<string | null>('open');
  const [view, setView] = useState<'open' | 'delayed' | 'all'>(
    listSearch.view === 'delayed' || listSearch.view === 'all' ? listSearch.view : 'open',
  );
  const deliveries = useDeliveries({
    siteId,
    status,
    open: view === 'open',
    delayed: view === 'delayed',
  });
  const discrepancies = useDiscrepancies({ siteId, status: discrepancyStatus });
  const open = useOpenDoc();
  const discrepancyRows = discrepancies.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Supplier deliveries</Title>
      <PlantPicker
        label="Plant"
        placeholder="All plants"
        clearable
        w={260}
        value={siteId}
        onChange={setSiteId}
      />
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List>
          <Tabs.Tab value="deliveries">Deliveries</Tabs.Tab>
          <Tabs.Tab value="discrepancies">Discrepancies</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="deliveries" pt="md">
          <Stack>
            <Group align="flex-end">
              <SegmentedControl
                value={view}
                onChange={(v) => setView(v as 'open' | 'delayed' | 'all')}
                data={[
                  { value: 'open', label: 'Open' },
                  { value: 'delayed', label: 'Delayed' },
                  { value: 'all', label: 'All' },
                ]}
              />
              <Select
                label="Status"
                clearable
                data={opts(DeliveryStatus.options)}
                value={status}
                onChange={setStatus}
              />
            </Group>
            <QueryState isLoading={deliveries.isLoading} error={deliveries.error}>
              <DeliveryTable
                rows={deliveries.data?.pages.flatMap((p) => p.items) ?? []}
                onOpen={(id) => open('delivery', id)}
              />
              <LoadMore query={deliveries} />
            </QueryState>
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="discrepancies" pt="md">
          <Stack>
            <Select
              label="Status"
              clearable
              w={200}
              data={opts(DiscrepancyStatus.options)}
              value={discrepancyStatus}
              onChange={setDiscrepancyStatus}
            />
            <QueryState isLoading={discrepancies.isLoading} error={discrepancies.error}>
              {discrepancyRows.length === 0 ? (
                <Empty>No discrepancies.</Empty>
              ) : (
                <Stack>
                  {[...new Set(discrepancyRows.map((x) => x.site_id))].map((site) => (
                    <DiscrepancyTable
                      key={site}
                      rows={discrepancyRows.filter((x) => x.site_id === site)}
                      siteId={site}
                      showSource
                    />
                  ))}
                </Stack>
              )}
              <LoadMore query={discrepancies} />
            </QueryState>
          </Stack>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

type DeliveryDialog = 'tracking' | 'milestone' | 'discrepancy' | 'cancel' | 'receive' | null;

export function DeliveryDetailPage() {
  const { deliveryId } = useParams({ strict: false }) as { deliveryId: string };
  const delivery = useDelivery(deliveryId);
  const d = delivery.data;
  const po = usePurchaseOrder(d?.purchase_order_id ?? '');
  const access = useAccess();
  const { submit } = useProcRun();
  const open = useOpenDoc();
  const [dialog, setDialog] = useState<DeliveryDialog>(null);
  const canRecord = Boolean(d && access.can(P.DELIVERY, d.site_id));
  const isOpen = d && !['received', 'cancelled'].includes(d.status);
  return (
    <QueryState isLoading={delivery.isLoading} error={delivery.error}>
      {d && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>{d.delivery_number}</Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={d.status} />
                {d.is_delayed && (
                  <Badge color="red">
                    {d.delay_days ? `${d.delay_days} days late` : 'Delayed'}
                  </Badge>
                )}
                <Text size="sm" c="dimmed">
                  <DocLink type="purchase_order" id={d.purchase_order_id}>
                    {d.po_number}
                  </DocLink>{' '}
                  · {d.supplier.code} {d.supplier.name}
                </Text>
              </Group>
            </div>
            {isOpen && (
              <Group gap="xs">
                {canRecord && (
                  <>
                    <Button size="xs" variant="default" onClick={() => setDialog('tracking')}>
                      Update tracking
                    </Button>
                    <Button size="xs" variant="default" onClick={() => setDialog('milestone')}>
                      Record milestone
                    </Button>
                    <Button size="xs" variant="default" onClick={() => setDialog('discrepancy')}>
                      Record discrepancy
                    </Button>
                  </>
                )}
                {access.can(P.RECEIPT_CREATE, d.site_id) && po.data && (
                  <Button size="xs" onClick={() => setDialog('receive')}>
                    Receive goods
                  </Button>
                )}
                {canRecord && d.status === 'expected' && (
                  <Button size="xs" variant="light" color="red" onClick={() => setDialog('cancel')}>
                    Cancel
                  </Button>
                )}
              </Group>
            )}
          </Group>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Facts
              rows={[
                ['Supplier reference', d.supplier_reference ?? '–'],
                ['Carrier', d.carrier ?? '–'],
                ['Transport', d.transport_mode ? label(d.transport_mode) : '–'],
                ['Tracking number', d.tracking_number ?? '–'],
                ['Shipment reference', d.shipment_reference ?? '–'],
              ]}
            />
            <Facts
              rows={[
                ['Shipped', day(d.actual_ship_date ?? d.estimated_ship_date)],
                ['Expected arrival', day(d.expected_arrival_date)],
                ['Originally expected', day(d.original_expected_arrival_date)],
                [
                  'Arrived',
                  d.actual_arrival_at ? new Date(d.actual_arrival_at).toLocaleString() : '–',
                ],
                ['Notes', d.notes ?? '–'],
              ]}
            />
          </SimpleGrid>
          <Tabs defaultValue="lines">
            <Tabs.List>
              <Tabs.Tab value="lines">Lines</Tabs.Tab>
              <Tabs.Tab value="tracking">Tracking ({d.events.length})</Tabs.Tab>
              <Tabs.Tab value="discrepancies">Discrepancies ({d.discrepancies.length})</Tabs.Tab>
              <Tabs.Tab value="communication">Communication</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              <Table fz="sm">
                <Table.Tbody>
                  {d.lines.map((l) => (
                    <Table.Tr key={l.id}>
                      <Table.Td>
                        {l.line_no}. {l.item ? <CodeText value={l.item} /> : l.description}
                      </Table.Td>
                      <Table.Td ta="right">{q(l.quantity, l.uom)}</Table.Td>
                      <Table.Td ta="right">received {q(l.received_quantity)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
              {d.receipts.length > 0 && (
                <Group gap="xs" mt="sm">
                  <Text size="sm">Receipts:</Text>
                  {d.receipts.map((r) => (
                    <DocLink key={r.id} type="goods_receipt" id={r.id}>
                      {r.receipt_number}
                    </DocLink>
                  ))}
                </Group>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="tracking" pt="md">
              {d.events.length === 0 ? (
                <Empty>No milestones recorded.</Empty>
              ) : (
                <Table fz="sm">
                  <Table.Tbody>
                    {d.events.map((e) => (
                      <Table.Tr key={e.id}>
                        <Table.Td>{new Date(e.occurred_at).toLocaleString()}</Table.Td>
                        <Table.Td>{label(e.event_type)}</Table.Td>
                        <Table.Td>{e.location ?? ''}</Table.Td>
                        <Table.Td>{e.description ?? ''}</Table.Td>
                        <Table.Td>
                          {e.expected_arrival_date ? `ETA ${day(e.expected_arrival_date)}` : ''}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="discrepancies" pt="md">
              <DiscrepancyTable rows={d.discrepancies} siteId={d.site_id} />
            </Tabs.Panel>
            <Tabs.Panel value="communication" pt="md">
              <CommunicationLog
                supplierId={d.supplier.id}
                relatedType="delivery"
                relatedId={d.id}
                canLog={canRecord || access.canAny(P.SUP_MANAGE)}
              />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_delivery"
                entityId={d.id}
                siteId={d.site_id}
                defaultType="general"
                hint="Advance shipping notices, packing lists and transport documents."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="delivery" id={d.id} />
            </Tabs.Panel>
          </Tabs>
          {dialog === 'tracking' && (
            <FieldsModal
              title="Update tracking"
              fields={[
                { name: 'carrier', label: 'Carrier', initial: d.carrier },
                {
                  name: 'transport_mode',
                  label: 'Transport mode',
                  type: 'select',
                  options: opts(TransportMode.options),
                  initial: d.transport_mode,
                },
                { name: 'tracking_number', label: 'Tracking number', initial: d.tracking_number },
                {
                  name: 'shipment_reference',
                  label: 'Shipment reference',
                  initial: d.shipment_reference,
                },
                {
                  name: 'actual_ship_date',
                  label: 'Shipped on',
                  type: 'date',
                  initial: d.actual_ship_date,
                },
                {
                  name: 'expected_arrival_date',
                  label: 'Expected arrival',
                  type: 'date',
                  initial: d.expected_arrival_date,
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/deliveries/${d.id}`, method: 'PATCH', version: d.version, body: v },
                  'Tracking updated',
                )
              }
            />
          )}
          {dialog === 'milestone' && (
            <FieldsModal
              title="Record milestone"
              fields={[
                {
                  name: 'event_type',
                  label: 'Milestone',
                  type: 'select',
                  options: opts(DeliveryEventType.options),
                  required: true,
                },
                { name: 'occurred_at', label: 'When', type: 'datetime' },
                { name: 'location', label: 'Location' },
                { name: 'expected_arrival_date', label: 'New expected arrival', type: 'date' },
                { name: 'description', label: 'Description', type: 'textarea' },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: `/deliveries/${d.id}/milestones`, body: v }, 'Milestone recorded')
              }
            />
          )}
          {dialog === 'discrepancy' && (
            <FieldsModal
              title="Record discrepancy"
              fields={[
                {
                  name: 'discrepancy_type',
                  label: 'Type',
                  type: 'select',
                  options: opts(DiscrepancyType.options),
                  required: true,
                },
                {
                  name: 'po_line_id',
                  label: 'Line',
                  type: 'select',
                  options: d.lines.map((l) => ({
                    value: l.po_line_id,
                    label: `${l.line_no}. ${l.item?.code ?? l.description ?? ''}`,
                  })),
                },
                { name: 'quantity', label: 'Quantity', type: 'decimal' },
                { name: 'description', label: 'Description', type: 'textarea', required: true },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/deliveries/${d.id}/discrepancies`, body: v },
                  'Discrepancy recorded',
                )
              }
            />
          )}
          {dialog === 'cancel' && (
            <ReasonModal
              title="Cancel delivery"
              reason="required"
              onClose={() => setDialog(null)}
              onSubmit={(reason) =>
                submit(
                  { path: `/deliveries/${d.id}/cancel`, version: d.version, body: { reason } },
                  'Delivery cancelled',
                )
              }
            />
          )}
          {dialog === 'receive' && po.data && (
            <ReceiptModal
              po={po.data}
              deliveryId={d.id}
              initial={Object.fromEntries(
                d.lines.map((l) => [
                  l.po_line_id,
                  String(Math.max(0, Number(l.quantity) - Number(l.received_quantity))),
                ]),
              )}
              onClose={() => setDialog(null)}
              onCreated={(id) => open('goods_receipt', id)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function DiscrepancyTable({
  rows,
  siteId,
  showSource,
}: {
  rows: Discrepancy[];
  siteId: string;
  showSource?: boolean;
}) {
  const access = useAccess();
  const { submit } = useProcRun();
  const [resolving, setResolving] = useState<Discrepancy | null>(null);
  const [cancelling, setCancelling] = useState<Discrepancy | null>(null);
  if (rows.length === 0) return <Empty>No discrepancies.</Empty>;
  return (
    <>
      <Table fz="sm" striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Number</Table.Th>
            {showSource && <Table.Th>PO / supplier</Table.Th>}
            <Table.Th>Type</Table.Th>
            <Table.Th ta="right">Quantity</Table.Th>
            <Table.Th>Description</Table.Th>
            <Table.Th>Resolution</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((x) => (
            <Table.Tr key={x.id}>
              <Table.Td ff="monospace">{x.discrepancy_number}</Table.Td>
              {showSource && (
                <Table.Td>
                  <DocLink type="purchase_order" id={x.purchase_order_id}>
                    {x.po_number}
                  </DocLink>{' '}
                  {x.supplier.code}
                  {x.goods_receipt_id && (
                    <Text size="xs">
                      <DocLink type="goods_receipt" id={x.goods_receipt_id}>
                        receipt
                      </DocLink>
                    </Text>
                  )}
                  {x.delivery_id && !x.goods_receipt_id && (
                    <Text size="xs">
                      <DocLink type="delivery" id={x.delivery_id}>
                        delivery
                      </DocLink>
                    </Text>
                  )}
                </Table.Td>
              )}
              <Table.Td>{label(x.discrepancy_type)}</Table.Td>
              <Table.Td ta="right">{q(x.quantity)}</Table.Td>
              <Table.Td>{x.description}</Table.Td>
              <Table.Td>
                {x.resolution ? label(x.resolution) : ''}
                {x.resolution_notes && (
                  <Text size="xs" c="dimmed">
                    {x.resolution_notes}
                  </Text>
                )}
              </Table.Td>
              <Table.Td>
                <ProcBadge value={x.status} />
              </Table.Td>
              <Table.Td>
                {x.status === 'open' && access.can(P.DELIVERY, siteId) && (
                  <Group gap={4} wrap="nowrap">
                    <Button size="xs" variant="subtle" onClick={() => setResolving(x)}>
                      Resolve
                    </Button>
                    <Button size="xs" variant="subtle" color="red" onClick={() => setCancelling(x)}>
                      Cancel
                    </Button>
                  </Group>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {resolving && (
        <FieldsModal
          title={`Resolve ${resolving.discrepancy_number}`}
          fields={[
            {
              name: 'resolution',
              label: 'Resolution',
              type: 'select',
              options: opts(DiscrepancyResolution.options),
              required: true,
            },
            { name: 'resolution_notes', label: 'Notes', type: 'textarea' },
          ]}
          onClose={() => setResolving(null)}
          onSubmit={(v) =>
            submit(
              {
                path: `/discrepancies/${resolving.id}/resolve`,
                version: resolving.version,
                body: v,
              },
              'Discrepancy resolved',
            )
          }
        />
      )}
      {cancelling && (
        <ReasonModal
          title={`Cancel ${cancelling.discrepancy_number}`}
          message="Use this when the discrepancy was recorded in error. A genuine problem is resolved instead."
          reason="required"
          onClose={() => setCancelling(null)}
          onSubmit={(reason) =>
            submit(
              {
                path: `/discrepancies/${cancelling.id}/cancel`,
                version: cancelling.version,
                body: { resolution_notes: reason },
              },
              'Discrepancy cancelled',
            )
          }
        />
      )}
    </>
  );
}

// == goods receipts ==============================================================================
interface ReceiptDraft {
  received: string;
  rejected: string;
  damaged: string;
  location_id: string | null;
  lot_number: string;
  expires_on: string;
  serials: string;
  rejection_reason: string;
}

/**
 * Receipt entry for one PO (optionally against a delivery): per line ordered, previously
 * received, outstanding, this receipt, rejected, damaged, location, lot, expiry and serials.
 * With `receipt` it edits the lines of a draft receipt instead.
 */
function ReceiptModal({
  po,
  deliveryId,
  receipt,
  initial,
  onClose,
  onCreated,
}: {
  po: PurchaseOrderDetail;
  deliveryId?: string | null;
  receipt?: GoodsReceiptDetail;
  initial?: Record<string, string>;
  onClose: () => void;
  onCreated?: (id: string) => void;
}) {
  const lines = po.lines.filter(
    (l) => Number(l.outstanding_quantity) > 0 || receipt?.lines.some((r) => r.po_line_id === l.id),
  );
  const [note, setNote] = useState(receipt?.delivery_note_number ?? '');
  const [packingList, setPackingList] = useState(receipt?.packing_list_number ?? '');
  const [carrier, setCarrier] = useState(receipt?.carrier ?? '');
  const [receivedBy, setReceivedBy] = useState<string | null>(receipt?.received_by?.id ?? null);
  const header = {
    delivery_note_number: note.trim() || null,
    packing_list_number: packingList.trim() || null,
    carrier: carrier.trim() || null,
    received_by_employee_id: receivedBy,
  };
  const [drafts, setDrafts] = useState<Record<string, ReceiptDraft>>(() =>
    Object.fromEntries(
      lines.map((l) => {
        const r = receipt?.lines.find((x) => x.po_line_id === l.id);
        return [
          l.id,
          {
            received: r?.received_quantity ?? initial?.[l.id] ?? '',
            rejected: r && Number(r.rejected_quantity) > 0 ? r.rejected_quantity : '',
            damaged: r && Number(r.damaged_quantity) > 0 ? r.damaged_quantity : '',
            location_id: r?.location_id ?? null,
            lot_number: r?.lot_number ?? '',
            expires_on: r?.expires_on ?? '',
            serials: r?.serial_numbers.join(', ') ?? '',
            rejection_reason: r?.rejection_reason ?? '',
          },
        ];
      }),
    ),
  );
  const { submit } = useProcRun();
  const { error, busy, save } = useModalSave(onClose);
  const set = (id: string, patch: Partial<ReceiptDraft>) =>
    setDrafts((x) => ({ ...x, [id]: { ...x[id]!, ...patch } }));
  const included = lines.filter((l) => Number(drafts[l.id]?.received) > 0);
  const body = included.map((l) => {
    const d = drafts[l.id]!;
    return {
      po_line_id: l.id,
      received_quantity: d.received,
      rejected_quantity: d.rejected || '0',
      damaged_quantity: d.damaged || '0',
      location_id: d.location_id,
      lot_number: d.lot_number.trim() || null,
      expires_on: d.expires_on || null,
      serial_numbers: d.serials
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      rejection_reason: d.rejection_reason.trim() || null,
    };
  });
  return (
    <Modal
      opened
      onClose={onClose}
      title={receipt ? `Lines of ${receipt.receipt_number}` : `Receive against ${po.po_number}`}
      size="95%"
      centered
    >
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group align="flex-end" gap="sm">
          <TextInput
            label="Delivery note number"
            w={200}
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
          />
          <TextInput
            label="Packing list number"
            w={200}
            value={packingList}
            onChange={(e) => setPackingList(e.currentTarget.value)}
          />
          <TextInput
            label="Carrier"
            w={200}
            value={carrier}
            onChange={(e) => setCarrier(e.currentTarget.value)}
          />
          <EmployeePicker
            label="Received by"
            w={260}
            siteId={po.site_id}
            value={receivedBy}
            onChange={setReceivedBy}
          />
        </Group>
        <Table fz="sm" verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Line</Table.Th>
              <Table.Th ta="right">Ordered</Table.Th>
              <Table.Th ta="right">Received before</Table.Th>
              <Table.Th ta="right">Outstanding</Table.Th>
              <Table.Th>This receipt</Table.Th>
              <Table.Th>Rejected</Table.Th>
              <Table.Th>Damaged</Table.Th>
              <Table.Th>Location</Table.Th>
              <Table.Th>Lot / expiry</Table.Th>
              <Table.Th>Serials</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {lines.map((l) => {
              const d = drafts[l.id]!;
              const rejecting = Number(d.rejected) > 0 || Number(d.damaged) > 0;
              return (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    {l.line_no}. {l.item ? <CodeText value={l.item} /> : l.description}
                  </Table.Td>
                  <Table.Td ta="right">{q(l.quantity, l.uom)}</Table.Td>
                  <Table.Td ta="right">{q(l.received_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.outstanding_quantity)}</Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={100}
                      aria-label="Received"
                      value={d.received}
                      onChange={(v) => set(l.id, { received: String(v) })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={80}
                      aria-label="Rejected"
                      value={d.rejected}
                      onChange={(v) => set(l.id, { rejected: String(v) })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      w={80}
                      aria-label="Damaged"
                      value={d.damaged}
                      onChange={(v) => set(l.id, { damaged: String(v) })}
                    />
                    {rejecting && (
                      <TextInput
                        size="xs"
                        mt={4}
                        placeholder="Rejection reason"
                        value={d.rejection_reason}
                        onChange={(e) => set(l.id, { rejection_reason: e.currentTarget.value })}
                      />
                    )}
                  </Table.Td>
                  <Table.Td>
                    {l.item ? (
                      <LocationPicker
                        siteId={po.site_id}
                        value={d.location_id}
                        onChange={(v) => set(l.id, { location_id: v })}
                      />
                    ) : (
                      <Text size="xs" c="dimmed">
                        not stocked
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      w={120}
                      placeholder="Lot"
                      value={d.lot_number}
                      onChange={(e) => set(l.id, { lot_number: e.currentTarget.value })}
                    />
                    <TextInput
                      size="xs"
                      w={140}
                      mt={4}
                      type="date"
                      aria-label="Expires on"
                      value={d.expires_on}
                      onChange={(e) => set(l.id, { expires_on: e.currentTarget.value })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      size="xs"
                      w={160}
                      placeholder="SN1, SN2"
                      value={d.serials}
                      onChange={(e) => set(l.id, { serials: e.currentTarget.value })}
                    />
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
        <Text size="xs" c="dimmed">
          Accepted = received − rejected − damaged. Only accepted quantities are posted to stock;
          rejected goods follow the policy (rejected stock or not posted). Lot and serials are
          required for tracked items.
        </Text>
        <ModalButtons
          onClose={onClose}
          busy={busy}
          disabled={included.length === 0}
          label={receipt ? 'Save lines' : 'Create receipt'}
          onSave={() =>
            void save(async () => {
              if (receipt) {
                await submit(
                  {
                    path: `/goods-receipts/${receipt.id}/lines`,
                    method: 'PUT',
                    version: receipt.version,
                    body: { lines: body, ...header },
                  },
                  'Receipt saved',
                );
              } else {
                const r = await submit(
                  {
                    path: '/goods-receipts',
                    body: {
                      purchase_order_id: po.id,
                      delivery_id: deliveryId ?? null,
                      ...header,
                      lines: body,
                    },
                  },
                  'Receipt created',
                );
                if (r.id) onCreated?.(r.id);
              }
            })
          }
        />
      </Stack>
    </Modal>
  );
}

function ReceiptTable({
  rows,
  onOpen,
}: {
  rows: {
    id: string;
    receipt_number: string;
    po_number: string;
    supplier: { code: string };
    status: string;
    received_at: string;
    inventory_movement_number: string | null;
    posting_error_code: string | null;
    line_count: number;
    site_id: string;
  }[];
  onOpen: (id: string) => void;
}) {
  if (rows.length === 0) return <Empty>No goods receipts.</Empty>;
  return (
    <Table fz="sm" striped highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Number</Table.Th>
          <Table.Th>PO</Table.Th>
          <Table.Th>Supplier</Table.Th>
          <Table.Th>Plant</Table.Th>
          <Table.Th>Received</Table.Th>
          <Table.Th ta="right">Lines</Table.Th>
          <Table.Th>Stock movement</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((r) => (
          <Table.Tr key={r.id} {...rowClick(() => onOpen(r.id))}>
            <Table.Td ff="monospace">{r.receipt_number}</Table.Td>
            <Table.Td ff="monospace">{r.po_number}</Table.Td>
            <Table.Td>{r.supplier.code}</Table.Td>
            <Table.Td>
              <PlantName siteId={r.site_id} />
            </Table.Td>
            <Table.Td>{day(r.received_at)}</Table.Td>
            <Table.Td ta="right">{r.line_count}</Table.Td>
            <Table.Td ff="monospace">
              {r.inventory_movement_number ??
                (r.posting_error_code ? (
                  <Text c="red" size="sm">
                    {r.posting_error_code}
                  </Text>
                ) : (
                  '–'
                ))}
            </Table.Td>
            <Table.Td>
              <ProcBadge value={r.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function GoodsReceiptsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const listSearch = useSearch({ strict: false }) as ListSearch;
  const [tab, setTab] = useState<string | null>(listSearch.tab ?? 'worklist');
  const [status, setStatus] = useState<string | null>(listSearch.status ?? null);
  const [exceptions, setExceptions] = useState(listSearch.view === 'exceptions');
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [receiving, setReceiving] = useState<string | null>(null);
  const receipts = useGoodsReceipts({ siteId, status, exceptions, q: term });
  const lines = useReceivingLines(tab === 'worklist' ? siteId : null, term);
  const po = usePurchaseOrder(receiving ?? '');
  const access = useAccess();
  const open = useOpenDoc();
  const byPo = useMemo(() => {
    const groups = new Map<string, NonNullable<typeof lines.data>>();
    for (const l of lines.data ?? [])
      groups.set(l.purchase_order_id, [...(groups.get(l.purchase_order_id) ?? []), l]);
    return [...groups.values()];
  }, [lines.data]);
  return (
    <Stack>
      <Title order={2}>Goods receipts</Title>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder={tab === 'worklist' ? 'Choose plant' : 'All plants'}
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <TextInput
          label="Search"
          placeholder="PO or receipt number"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
      </Group>
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List>
          <Tabs.Tab value="worklist">Receiving worklist</Tabs.Tab>
          <Tabs.Tab value="receipts">Receipts</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="worklist" pt="md">
          {!siteId ? (
            <Empty>Choose a plant to see what is due to arrive.</Empty>
          ) : (
            <QueryState isLoading={lines.isLoading} error={lines.error}>
              {byPo.length === 0 ? (
                <Empty>Nothing outstanding on issued purchase orders.</Empty>
              ) : (
                <Stack>
                  {byPo.map((group) => {
                    const first = group[0]!;
                    return (
                      <Card key={first.purchase_order_id} withBorder padding="sm">
                        <Group justify="space-between" mb="xs">
                          <Group gap="xs">
                            <DocLink type="purchase_order" id={first.purchase_order_id}>
                              {first.po_number}
                            </DocLink>
                            <Text size="sm">
                              {first.supplier.code} · {first.supplier.name}
                            </Text>
                            <ProcBadge value={first.po_status} />
                          </Group>
                          {access.can(P.RECEIPT_CREATE, siteId) && (
                            <Button size="xs" onClick={() => setReceiving(first.purchase_order_id)}>
                              Receive
                            </Button>
                          )}
                        </Group>
                        <Table fz="sm">
                          <Table.Tbody>
                            {group.map((l) => (
                              <Table.Tr key={l.po_line_id}>
                                <Table.Td>
                                  {l.line_no}.{' '}
                                  {l.item ? <CodeText value={l.item} /> : l.description}
                                  {l.tracking && l.tracking !== 'none' && (
                                    <Badge ml={4} size="xs" variant="outline">
                                      {l.tracking}
                                    </Badge>
                                  )}
                                </Table.Td>
                                <Table.Td ta="right">ordered {q(l.quantity, l.uom)}</Table.Td>
                                <Table.Td ta="right">
                                  outstanding {q(l.outstanding_quantity)}
                                </Table.Td>
                                <Table.Td ta="right">
                                  {Number(l.pending_receipt_quantity) > 0
                                    ? `${q(l.pending_receipt_quantity)} pending`
                                    : ''}
                                </Table.Td>
                                <Table.Td>
                                  due {day(l.due_date)}{' '}
                                  {l.is_overdue && (
                                    <Badge size="xs" color="red">
                                      Overdue
                                    </Badge>
                                  )}
                                </Table.Td>
                              </Table.Tr>
                            ))}
                          </Table.Tbody>
                        </Table>
                      </Card>
                    );
                  })}
                </Stack>
              )}
            </QueryState>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="receipts" pt="md">
          <Stack>
            <Group align="flex-end">
              <Select
                label="Status"
                clearable
                data={opts(GoodsReceiptStatus.options)}
                value={status}
                onChange={setStatus}
              />
              <Switch
                label="Posting exceptions"
                checked={exceptions}
                onChange={(e) => setExceptions(e.currentTarget.checked)}
                mb={8}
              />
            </Group>
            <QueryState isLoading={receipts.isLoading} error={receipts.error}>
              <ReceiptTable
                rows={receipts.data?.pages.flatMap((p) => p.items) ?? []}
                onOpen={(id) => open('goods_receipt', id)}
              />
              <LoadMore query={receipts} />
            </QueryState>
          </Stack>
        </Tabs.Panel>
      </Tabs>
      {receiving && po.data && (
        <ReceiptModal
          po={po.data}
          onClose={() => setReceiving(null)}
          onCreated={(id) => open('goods_receipt', id)}
        />
      )}
    </Stack>
  );
}

const RECEIPT_ACTIONS: Record<string, ActionSpec> = {
  reopen: { label: 'Reopen', permission: P.RECEIPT_VALIDATE, color: 'gray' },
  post: { label: 'Post to inventory', permission: P.RECEIPT_POST, color: 'teal' },
  resend: { label: 'Resend to inventory', permission: P.RECEIPT_POST },
  cancel: { label: 'Cancel', permission: P.RECEIPT_CREATE, reason: 'optional', color: 'red' },
  reverse: {
    label: 'Reverse',
    permission: P.RECEIPT_REVERSE,
    reason: 'required',
    color: 'red',
    confirm: 'Reverses the stock movement in inventory and returns the quantities to the PO.',
  },
};

export function GoodsReceiptDetailPage() {
  const { receiptId } = useParams({ strict: false }) as { receiptId: string };
  const receipt = useGoodsReceipt(receiptId);
  const g = receipt.data;
  const po = usePurchaseOrder(g?.purchase_order_id ?? '');
  const access = useAccess();
  const { submit } = useProcRun();
  const [editing, setEditing] = useState(false);
  const [validating, setValidating] = useState(false);
  return (
    <QueryState isLoading={receipt.isLoading} error={receipt.error}>
      {g && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Title order={2}>{g.receipt_number}</Title>
              <Group gap="xs" mt={4}>
                <ProcBadge value={g.status} />
                <Text size="sm" c="dimmed">
                  <DocLink type="purchase_order" id={g.purchase_order_id}>
                    {g.po_number}
                  </DocLink>{' '}
                  · {g.supplier.code} {g.supplier.name}
                  {g.delivery_id && (
                    <>
                      {' · '}
                      <DocLink type="delivery" id={g.delivery_id}>
                        {g.delivery_number}
                      </DocLink>
                    </>
                  )}
                </Text>
              </Group>
            </div>
            <ActionBar
              base={`/goods-receipts/${g.id}`}
              actions={RECEIPT_ACTIONS}
              allowed={g.allowed_actions}
              siteId={g.site_id}
              version={g.version}
              extra={
                <>
                  {g.allowed_actions.includes('edit') &&
                    access.can(P.RECEIPT_CREATE, g.site_id) &&
                    po.data && (
                      <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                        Edit lines
                      </Button>
                    )}
                  {g.allowed_actions.includes('validate') &&
                    access.can(P.RECEIPT_VALIDATE, g.site_id) && (
                      <Button size="xs" onClick={() => setValidating(true)}>
                        Validate
                      </Button>
                    )}
                </>
              }
            />
          </Group>
          {g.status === 'posting_failed' && (
            <Alert
              color="red"
              title={`Inventory refused the posting (${g.posting_error_code ?? 'error'})`}
            >
              {g.posting_error} Correct the cause (for example the lot or location), then resend, or
              cancel the receipt.
            </Alert>
          )}
          {g.status === 'posting' && (
            <Alert color="yellow">Waiting for inventory to post the stock movement…</Alert>
          )}
          {g.status === 'reversed' && <Alert color="gray">Reversed: {g.reversal_reason}</Alert>}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Facts
              rows={[
                ['Received', new Date(g.received_at).toLocaleString()],
                ['Received by', g.received_by?.display_name ?? '–'],
                ['Delivery note', g.delivery_note_number ?? '–'],
                ['Carrier', g.carrier ?? '–'],
                ['Over-receipt reason', g.over_receipt_reason ?? '–'],
                ['Notes', g.notes ?? '–'],
              ]}
            />
            <Facts
              rows={[
                ['Validated', day(g.validated_at)],
                ['Posting attempts', g.posting_attempts],
                ['Posted', g.posted_at ? new Date(g.posted_at).toLocaleString() : '–'],
                ['Stock movement', g.inventory_movement_number ?? '–'],
                ['Reversal movement', g.reversal_movement_number ?? '–'],
              ]}
            />
          </SimpleGrid>
          <Tabs defaultValue="lines">
            <Tabs.List>
              <Tabs.Tab value="lines">Lines ({g.lines.length})</Tabs.Tab>
              <Tabs.Tab value="discrepancies">Discrepancies ({g.discrepancies.length})</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Line</Table.Th>
                    <Table.Th ta="right">Ordered</Table.Th>
                    <Table.Th ta="right">Before</Table.Th>
                    <Table.Th ta="right">Received</Table.Th>
                    <Table.Th ta="right">Accepted</Table.Th>
                    <Table.Th ta="right">Rejected</Table.Th>
                    <Table.Th ta="right">Damaged</Table.Th>
                    <Table.Th>Lot / serials</Table.Th>
                    <Table.Th>Stock status</Table.Th>
                    <Table.Th>Quality</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {g.lines.map((l) => (
                    <Table.Tr key={l.id}>
                      <Table.Td>
                        {l.po_line_no}. {l.item ? <CodeText value={l.item} /> : l.description}
                        {l.rejection_reason && (
                          <Text size="xs" c="dimmed">
                            {l.rejection_reason}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td ta="right">{q(l.ordered_quantity, l.uom)}</Table.Td>
                      <Table.Td ta="right">{q(l.previously_received_quantity)}</Table.Td>
                      <Table.Td ta="right">{q(l.received_quantity)}</Table.Td>
                      <Table.Td ta="right">{q(l.accepted_quantity)}</Table.Td>
                      <Table.Td ta="right">{q(l.rejected_quantity)}</Table.Td>
                      <Table.Td ta="right">{q(l.damaged_quantity)}</Table.Td>
                      <Table.Td>
                        {l.lot_number ?? ''}
                        {l.expires_on && (
                          <Text size="xs" c="dimmed">
                            exp. {day(l.expires_on)}
                          </Text>
                        )}
                        {l.serial_numbers.length > 0 && (
                          <Text size="xs">{l.serial_numbers.join(', ')}</Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        {l.inventory_status ? <ProcBadge value={l.inventory_status} /> : '–'}
                      </Table.Td>
                      <Table.Td>
                        {l.quality_result ? <ProcBadge value={l.quality_result} /> : '–'}
                        {l.quality_reference && (
                          <Text size="xs" c="dimmed">
                            {l.quality_reference}
                          </Text>
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Tabs.Panel>
            <Tabs.Panel value="discrepancies" pt="md">
              <DiscrepancyTable rows={g.discrepancies} siteId={g.site_id} />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="procurement_receipt"
                entityId={g.id}
                siteId={g.site_id}
                defaultType="report"
                hint="Delivery notes, certificates of conformity and photos of damaged goods."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <DocumentTimeline type="goods_receipt" id={g.id} />
            </Tabs.Panel>
          </Tabs>
          {editing && po.data && (
            <ReceiptModal po={po.data} receipt={g} onClose={() => setEditing(false)} />
          )}
          {validating && (
            <ReasonModal
              title="Validate"
              message="Checks quantities against the order and records discrepancies (missing, damaged, rejected, over-shipment). A reason is needed only to receive more than the order allows."
              reason="optional"
              fieldLabel="Over-receipt reason"
              onClose={() => setValidating(false)}
              onSubmit={(reason) =>
                submit(
                  {
                    path: `/goods-receipts/${g.id}/validate`,
                    version: g.version,
                    body: { over_receipt_reason: reason || null },
                  },
                  'Receipt validated',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// == history =====================================================================================
const TIMELINE_TYPES = ['requisition', 'rfq', 'purchase_order', 'goods_receipt'] as const;

export function ProcurementHistoryPage() {
  const [type, setType] = useState<(typeof TIMELINE_TYPES)[number]>('purchase_order');
  const [docId, setDocId] = useState<string | null>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const prices = usePriceHistory({ itemId, supplierId });
  return (
    <Stack>
      <Title order={2}>Procurement history</Title>
      <Tabs defaultValue="timeline">
        <Tabs.List>
          <Tabs.Tab value="timeline">Document timeline</Tabs.Tab>
          <Tabs.Tab value="prices">Price history</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="timeline" pt="md">
          <Stack>
            <Group align="flex-end">
              <Select
                label="Document type"
                data={opts(TIMELINE_TYPES)}
                value={type}
                onChange={(v) => {
                  if (v) setType(v as (typeof TIMELINE_TYPES)[number]);
                  setDocId(null);
                }}
              />
              <DocumentSearch key={type} type={type} value={docId} onChange={setDocId} />
            </Group>
            {docId ? (
              <DocumentTimeline type={type} id={docId} />
            ) : (
              <Empty>
                Choose a document to see its history and every linked document: requisition → RFQ →
                award → PO → deliveries → receipts → stock movements.
              </Empty>
            )}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="prices" pt="md">
          <Stack>
            <Group align="flex-end">
              <ItemPicker label="Item" value={itemId} onChange={setItemId} />
              <SupplierPicker label="Supplier" value={supplierId} onChange={setSupplierId} />
            </Group>
            {!itemId && !supplierId ? (
              <Empty>Choose an item or a supplier.</Empty>
            ) : (
              <QueryState isLoading={prices.isLoading} error={prices.error}>
                {(prices.data ?? []).length === 0 ? (
                  <Empty>No prices recorded.</Empty>
                ) : (
                  <Table fz="sm" striped>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Date</Table.Th>
                        <Table.Th>Item</Table.Th>
                        <Table.Th>Supplier</Table.Th>
                        <Table.Th>Source</Table.Th>
                        <Table.Th ta="right">Quantity</Table.Th>
                        <Table.Th ta="right">Unit price</Table.Th>
                        <Table.Th ta="right">Base</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {(prices.data ?? []).map((p) => (
                        <Table.Tr key={p.id}>
                          <Table.Td>{day(p.price_date)}</Table.Td>
                          <Table.Td>{p.item.code}</Table.Td>
                          <Table.Td>{p.supplier.code}</Table.Td>
                          <Table.Td>
                            {label(p.source)} {p.document_number}
                          </Table.Td>
                          <Table.Td ta="right">{q(p.quantity, p.uom)}</Table.Td>
                          <Table.Td ta="right">{money(p.unit_price, p.currency_code)}</Table.Td>
                          <Table.Td ta="right">{q(p.unit_price_base)}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </QueryState>
            )}
          </Stack>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

/** Searchable document number of one type (each type uses its own list). */
function DocumentSearch({
  type,
  value,
  onChange,
}: {
  type: (typeof TIMELINE_TYPES)[number];
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const Search = {
    requisition: RequisitionOptions,
    rfq: RfqOptions,
    purchase_order: PoOptions,
    goods_receipt: ReceiptOptions,
  }[type];
  return (
    <Search q={term}>
      {(data) => (
        <Select
          label="Document"
          searchable
          clearable
          w={360}
          placeholder="Search number"
          data={data}
          value={value}
          onChange={onChange}
          searchValue={search}
          onSearchChange={setSearch}
          filter={({ options }) => options}
        />
      )}
    </Search>
  );
}
type OptionsProps = {
  q: string;
  children: (data: { value: string; label: string }[]) => ReactNode;
};
function RequisitionOptions({ q: term, children }: OptionsProps) {
  const r = useRequisitions({ q: term });
  return (
    <>
      {children(
        (r.data?.pages.flatMap((p) => p.items) ?? []).map((x) => ({
          value: x.id,
          label: `${x.requisition_number} · ${x.title}`,
        })),
      )}
    </>
  );
}
function RfqOptions({ q: term, children }: OptionsProps) {
  const r = useRfqs({ q: term });
  return (
    <>
      {children(
        (r.data?.pages.flatMap((p) => p.items) ?? []).map((x) => ({
          value: x.id,
          label: `${x.rfq_number} · ${x.title}`,
        })),
      )}
    </>
  );
}
function PoOptions({ q: term, children }: OptionsProps) {
  const r = usePurchaseOrders({ q: term });
  return (
    <>
      {children(
        (r.data?.pages.flatMap((p) => p.items) ?? []).map((x) => ({
          value: x.id,
          label: `${x.po_number} · ${x.supplier.code}`,
        })),
      )}
    </>
  );
}
function ReceiptOptions({ q: term, children }: OptionsProps) {
  const r = useGoodsReceipts({ q: term });
  return (
    <>
      {children(
        (r.data?.pages.flatMap((p) => p.items) ?? []).map((x) => ({
          value: x.id,
          label: `${x.receipt_number} · ${x.po_number}`,
        })),
      )}
    </>
  );
}

// == reports =====================================================================================
const SPEND_REPORTS: readonly ProcurementReportKind[] = [
  'procurement-expenditure',
  'purchase-price-analysis',
];

const toCsv = (
  columns: { key: string; label: string }[],
  rows: Record<string, string | number | null>[],
) => {
  const cell = (v: unknown) => {
    const text = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [
    columns.map((c) => cell(c.label)).join(','),
    ...rows.map((r) => columns.map((c) => cell(r[c.key])).join(',')),
  ].join('\n');
};

export function ProcurementReportsPage() {
  const access = useAccess();
  const kinds = REPORT_KINDS.filter((k) => !SPEND_REPORTS.includes(k) || access.canAny(P.SPEND));
  const [kind, setKind] = useState<ProcurementReportKind>('supplier-performance');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const report = useProcurementReport(kind, {
    from: from || null,
    to: to || null,
    siteId,
    supplierId,
    categoryId,
    departmentId,
    itemId,
  });
  const r = report.data;
  const download = () => {
    if (!r) return;
    const blob = new Blob([toCsv(r.columns, r.rows)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${r.report}-${r.from}-${r.to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Procurement reports</Title>
        <Button variant="light" disabled={!r || r.rows.length === 0} onClick={download}>
          Export CSV
        </Button>
      </Group>
      <Group align="flex-end">
        <Select
          label="Report"
          w={260}
          data={opts(kinds.map((k) => k.replaceAll('-', '_')))}
          value={kind.replaceAll('-', '_')}
          onChange={(v) => v && setKind(v.replaceAll('_', '-') as ProcurementReportKind)}
        />
        <TextInput
          label="From"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.currentTarget.value)}
        />
        <TextInput
          label="To"
          type="date"
          value={to}
          onChange={(e) => setTo(e.currentTarget.value)}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <SupplierPicker label="Supplier" value={supplierId} onChange={setSupplierId} />
        <CategoryPicker label="Category" value={categoryId} onChange={setCategoryId} />
        <DepartmentPicker
          label="Department"
          siteId={siteId}
          clearable
          value={departmentId}
          onChange={setDepartmentId}
        />
        <ItemPicker label="Item" w={240} clearable value={itemId} onChange={setItemId} />
      </Group>
      <Text size="xs" c="dimmed">
        Each report applies the filters that fit it: department to purchase orders and requisitions,
        category and item to their lines and price history.
      </Text>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {r && (
          <Stack>
            <Text size="sm" c="dimmed">
              {day(r.from)} – {day(r.to)} · amounts in {r.base_currency}
            </Text>
            {Object.keys(r.summary).length > 0 && (
              <SimpleGrid cols={{ base: 2, md: 4 }}>
                {Object.entries(r.summary).map(([k, v]) => (
                  <Kpi
                    key={k}
                    label={label(k)}
                    value={v === null ? '–' : typeof v === 'number' ? v.toLocaleString() : q(v)}
                  />
                ))}
              </SimpleGrid>
            )}
            {r.rows.length === 0 ? (
              <Empty>No data for this period.</Empty>
            ) : (
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    {r.columns.map((c) => (
                      <Table.Th key={c.key}>{c.label}</Table.Th>
                    ))}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {r.rows.map((row, i) => (
                    <Table.Tr key={i}>
                      {r.columns.map((c) => (
                        <Table.Td key={c.key}>{row[c.key] ?? '–'}</Table.Td>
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

// == settings ====================================================================================
type SettingsDialog =
  'policy' | 'category' | 'term' | 'tax' | 'rate' | 'rule' | 'authority' | 'delegation' | null;

export function ProcurementSettingsPage() {
  const policy = useProcurementPolicy();
  const categories = useCategories();
  const terms = useTerms();
  const taxes = useTaxCodes();
  const rates = useExchangeRates();
  const access = useAccess();
  const canConfig = access.canAny(P.CONFIG);
  const rules = useApprovalRules();
  const authorities = useApprovalAuthorities();
  const delegations = useProcDelegations();
  const members = useMembers();
  const { run, submit } = useProcRun();
  const [dialog, setDialog] = useState<SettingsDialog>(null);
  const [recordEdit, setRecordEdit] = useState<{
    title: string;
    fields: FieldSpec[];
    save: (v: FieldValues) => Promise<unknown>;
  } | null>(null);
  const patch = (path: string, version: number, success: string) => (v: FieldValues) =>
    submit({ path, method: 'PATCH', version, body: v }, success);
  /** Edit and deactivate/reactivate buttons for one configuration record. */
  const recordActions = (
    path: string,
    rec: { version: number; status: string },
    edit: { title: string; fields: FieldSpec[]; save?: (v: FieldValues) => Promise<unknown> },
  ) =>
    canConfig ? (
      <Group key="actions" gap={4} justify="flex-end" wrap="nowrap">
        <Button
          size="xs"
          variant="subtle"
          onClick={() =>
            setRecordEdit({ ...edit, save: edit.save ?? patch(path, rec.version, 'Saved') })
          }
        >
          Edit
        </Button>
        <Button
          size="xs"
          variant="subtle"
          color={rec.status === 'active' ? 'red' : undefined}
          onClick={() =>
            void run(
              {
                path,
                method: 'PATCH',
                version: rec.version,
                body: { status: rec.status === 'active' ? 'inactive' : 'active' },
              },
              rec.status === 'active' ? 'Deactivated' : 'Reactivated',
            )
          }
        >
          {rec.status === 'active' ? 'Deactivate' : 'Reactivate'}
        </Button>
      </Group>
    ) : null;
  const userOptions = (members.data ?? []).map((m) => ({
    value: m.user_id,
    label: m.full_name || m.email,
  }));
  const userName = (id: string) => userOptions.find((u) => u.value === id)?.label ?? id.slice(0, 8);
  const p = policy.data;
  const dialogs: Record<
    Exclude<SettingsDialog, null>,
    { title: string; fields: FieldSpec[]; save: (v: FieldValues) => Promise<unknown> }
  > = {
    policy: {
      title: 'Procurement policy',
      fields: p
        ? [
            {
              name: 'base_currency',
              label: 'Base currency',
              initial: p.base_currency,
              required: true,
            },
            {
              name: 'min_quotations',
              label: 'Minimum quotations',
              type: 'int',
              initial: String(p.min_quotations),
            },
            {
              name: 'rfq_required_above',
              label: 'RFQ required above (base)',
              type: 'decimal',
              initial: p.rfq_required_above,
            },
            {
              name: 'over_delivery_tolerance_percent',
              label: 'Over-delivery tolerance %',
              type: 'decimal',
              initial: p.over_delivery_tolerance_percent,
            },
            {
              name: 'amendment_reapproval_threshold_percent',
              label: 'Amendment re-approval threshold %',
              type: 'decimal',
              initial: p.amendment_reapproval_threshold_percent,
            },
            {
              name: 'approval_due_hours',
              label: 'Approval due (hours)',
              type: 'int',
              initial: String(p.approval_due_hours),
            },
            {
              name: 'on_time_tolerance_days',
              label: 'On-time tolerance (days)',
              type: 'int',
              initial: String(p.on_time_tolerance_days),
            },
            {
              name: 'approval_engine',
              label: 'Approvals decided in',
              type: 'select',
              options: engineOptions('Procurement'),
              initial: p.approval_engine,
              description: `${ENGINE_HINT} Supplier approvals stay in Procurement.`,
              wide: true,
            },
            {
              name: 'rejected_receipt_handling',
              label: 'Rejected goods',
              type: 'select',
              options: opts(['post_as_rejected', 'do_not_post']),
              initial: p.rejected_receipt_handling,
            },
            {
              name: 'require_qualified_supplier',
              label: 'Order only from approved suppliers',
              type: 'checkbox',
              initial: p.require_qualified_supplier,
            },
            {
              name: 'allow_non_catalog_items',
              label: 'Allow free-text lines',
              type: 'checkbox',
              initial: p.allow_non_catalog_items,
            },
            {
              name: 'compare_including_tax',
              label: 'Compare quotations including tax',
              type: 'checkbox',
              initial: p.compare_including_tax,
            },
            {
              name: 'sod_requester_cannot_approve',
              label: 'Requester cannot approve',
              type: 'checkbox',
              initial: p.sod_requester_cannot_approve,
            },
            {
              name: 'sod_buyer_cannot_approve',
              label: 'Buyer cannot approve own PO',
              type: 'checkbox',
              initial: p.sod_buyer_cannot_approve,
            },
            {
              name: 'auto_requisition_from_signals',
              label: 'Draft requisitions from demand signals automatically',
              type: 'checkbox',
              initial: p.auto_requisition_from_signals,
            },
            {
              name: 'allow_prospect_in_rfq',
              label: 'Invite prospective (not yet approved) suppliers to RFQs',
              type: 'checkbox',
              initial: p.allow_prospect_in_rfq,
            },
            {
              name: 'on_time_baseline',
              label: 'On-time measured against',
              type: 'select',
              options: opts(['original_promised', 'latest_confirmed']),
              initial: p.on_time_baseline,
            },
            {
              name: 'posting_retry_minutes',
              label: 'Stock posting retry every (minutes)',
              type: 'int',
              initial: String(p.posting_retry_minutes),
            },
            {
              name: 'posting_max_attempts',
              label: 'Stock posting attempts at most',
              type: 'int',
              initial: String(p.posting_max_attempts),
            },
            ...ComparisonCriterion.options.map((c): FieldSpec => ({
              name: `weight_${c}`,
              label: `Comparison weight: ${label(c)}`,
              type: 'int',
              initial:
                p.comparison_weights[c] === undefined ? null : String(p.comparison_weights[c]),
            })),
            ...(
              Object.keys(p.approval_default_levels) as (keyof typeof p.approval_default_levels)[]
            ).map((k): FieldSpec => ({
              name: `levels_${k}`,
              label: `Default approval levels: ${label(k)}`,
              type: 'int',
              required: true,
              initial: String(p.approval_default_levels[k]),
            })),
          ]
        : [],
      save: (v) => {
        const { version: _v, updated_at: _u, ...current } = p!;
        const plain: FieldValues = {};
        const comparison_weights: Record<string, number> = {};
        const approval_default_levels: Record<string, number> = {
          ...current.approval_default_levels,
        };
        for (const [k, value] of Object.entries(v)) {
          if (k.startsWith('weight_')) {
            if (value !== null && value !== '') comparison_weights[k.slice(7)] = Number(value);
          } else if (k.startsWith('levels_')) {
            if (value !== null && value !== '') approval_default_levels[k.slice(7)] = Number(value);
          } else plain[k] = value;
        }
        return submit(
          {
            path: '/policy',
            method: 'PUT',
            body: { ...current, ...plain, comparison_weights, approval_default_levels },
          },
          'Policy saved',
        );
      },
    },
    category: {
      title: 'New category',
      fields: [
        { name: 'code', label: 'Code', required: true },
        { name: 'name', label: 'Name', required: true },
        { name: 'description', label: 'Description', type: 'textarea' },
      ],
      save: (v) => submit({ path: '/categories', body: v }, 'Category created'),
    },
    term: {
      title: 'New commercial term',
      fields: [
        {
          name: 'term_type',
          label: 'Type',
          type: 'select',
          options: opts(['payment', 'delivery']),
          required: true,
        },
        { name: 'code', label: 'Code', required: true },
        { name: 'name', label: 'Name', required: true },
        { name: 'net_days', label: 'Net days (payment)', type: 'int' },
        { name: 'incoterm', label: 'Incoterm (delivery)' },
      ],
      save: (v) => submit({ path: '/terms', body: v }, 'Term created'),
    },
    tax: {
      title: 'New tax code',
      fields: [
        { name: 'code', label: 'Code', required: true },
        { name: 'name', label: 'Name', required: true },
        { name: 'rate_percent', label: 'Rate %', type: 'decimal', required: true },
      ],
      save: (v) => submit({ path: '/tax-codes', body: v }, 'Tax code created'),
    },
    rate: {
      title: 'New exchange rate',
      fields: [
        { name: 'currency_code', label: 'Currency', required: true },
        {
          name: 'rate_to_base',
          label: `1 unit in ${p?.base_currency ?? 'base'}`,
          type: 'decimal',
          required: true,
        },
        { name: 'valid_from', label: 'Valid from', type: 'date', required: true },
        { name: 'source', label: 'Source' },
      ],
      save: (v) =>
        submit(
          {
            path: '/exchange-rates',
            body: { ...v, currency_code: String(v.currency_code).toUpperCase() },
          },
          'Rate recorded',
        ),
    },
    rule: {
      title: 'New approval rule',
      fields: [
        { name: 'code', label: 'Code', required: true },
        { name: 'name', label: 'Name', required: true },
        {
          name: 'subject_type',
          label: 'Applies to',
          type: 'select',
          options: opts(ProcurementApprovalSubject.options),
          required: true,
        },
        {
          name: 'required_levels',
          label: 'Approval levels (0–3)',
          type: 'int',
          required: true,
          initial: '1',
        },
        { name: 'min_amount', label: 'From amount (base)', type: 'decimal', initial: '0' },
        { name: 'max_amount', label: 'Below amount (base)', type: 'decimal' },
        { name: 'site_id', label: 'Plant', type: 'plant' },
        { name: 'category_id', label: 'Category', type: 'category' },
        {
          name: 'procurement_type',
          label: 'Purchase type',
          type: 'select',
          options: opts(PurchaseType.options),
        },
        {
          name: 'supplier_risk',
          label: 'Supplier risk',
          type: 'select',
          options: opts(SupplierRisk.options),
        },
        { name: 'priority', label: 'Priority (lower wins)', type: 'int', initial: '100' },
      ],
      save: (v) => submit({ path: '/approval-rules', body: v }, 'Rule created'),
    },
    authority: {
      title: 'New approval authority',
      fields: [
        {
          name: 'user_id',
          label: 'Approver',
          type: 'select',
          options: userOptions,
          required: true,
        },
        {
          name: 'subject_type',
          label: 'Documents',
          type: 'select',
          options: opts(ProcurementApprovalSubject.options),
          required: true,
        },
        { name: 'max_amount', label: 'Up to amount (base)', type: 'decimal', required: true },
        { name: 'site_id', label: 'Plant (empty: all)', type: 'plant' },
      ],
      save: ({ subject_type, ...v }) =>
        submit(
          { path: '/approval-authorities', body: { ...v, subject_types: [subject_type] } },
          'Authority created',
        ),
    },
    delegation: {
      title: 'Delegate my approvals',
      fields: [
        {
          name: 'delegate_user_id',
          label: 'Delegate',
          type: 'select',
          options: userOptions,
          required: true,
        },
        { name: 'valid_from', label: 'From', type: 'datetime', required: true },
        { name: 'valid_to', label: 'To', type: 'datetime', required: true },
        { name: 'reason', label: 'Reason' },
      ],
      save: (v) => submit({ path: '/delegations', body: v }, 'Delegation created'),
    },
  };
  const current = dialog ? dialogs[dialog] : null;
  const addButton = (d: SettingsDialog, text: string, allowed = canConfig) =>
    allowed && (
      <Button size="xs" variant="light" onClick={() => setDialog(d)}>
        {text}
      </Button>
    );
  const simpleTable = (headers: string[], rows: ReactNode[][]) =>
    rows.length === 0 ? (
      <Empty>Nothing configured yet.</Empty>
    ) : (
      <Table fz="sm" striped>
        <Table.Thead>
          <Table.Tr>
            {headers.map((h) => (
              <Table.Th key={h}>{h}</Table.Th>
            ))}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r, i) => (
            <Table.Tr key={i}>
              {r.map((c, j) => (
                <Table.Td key={j}>{c}</Table.Td>
              ))}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    );
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Procurement settings</Title>
        {canConfig && (
          <Button
            variant="default"
            onClick={() => void run({ path: '/config/seed' }, 'Default categories and terms added')}
          >
            Add default categories & terms
          </Button>
        )}
      </Group>
      <Tabs defaultValue="policy">
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="catalog">Categories & terms</Tabs.Tab>
          <Tabs.Tab value="money">Taxes & rates</Tabs.Tab>
          <Tabs.Tab value="approvals">Approval rules</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="md">
          <QueryState isLoading={policy.isLoading} error={policy.error}>
            {p && (
              <Stack>
                <Group justify="flex-end">{addButton('policy', 'Edit policy')}</Group>
                <Facts
                  rows={[
                    ['Base currency', p.base_currency],
                    [
                      'Order only from approved suppliers',
                      p.require_qualified_supplier ? 'Yes' : 'No',
                    ],
                    ['Minimum quotations', p.min_quotations],
                    [
                      'RFQ required above',
                      p.rfq_required_above ? money(p.rfq_required_above, p.base_currency) : 'Never',
                    ],
                    [
                      'Comparison weights',
                      Object.entries(p.comparison_weights)
                        .map(([k, w]) => `${label(k)} ${w}`)
                        .join(', '),
                    ],
                    [
                      'Default approval levels',
                      Object.entries(p.approval_default_levels)
                        .map(([k, n]) => `${label(k)} ${n}`)
                        .join(', '),
                    ],
                    [
                      'Segregation of duties',
                      [
                        p.sod_requester_cannot_approve && 'requester',
                        p.sod_buyer_cannot_approve && 'buyer',
                      ]
                        .filter(Boolean)
                        .join(' and ') + ' cannot approve',
                    ],
                    ['Approvals decided in', engineLabel(p.approval_engine, 'Procurement')],
                    ['Approval due', `${p.approval_due_hours} hours`],
                    [
                      'Amendment re-approval above',
                      `${p.amendment_reapproval_threshold_percent} %`,
                    ],
                    ['Over-delivery tolerance', `${p.over_delivery_tolerance_percent} %`],
                    ['Rejected goods', label(p.rejected_receipt_handling)],
                    [
                      'Posting retries',
                      `every ${p.posting_retry_minutes} min, at most ${p.posting_max_attempts}`,
                    ],
                    [
                      'On-time',
                      `${label(p.on_time_baseline)} date ± ${p.on_time_tolerance_days} days`,
                    ],
                  ]}
                />
              </Stack>
            )}
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="catalog" pt="md">
          <Stack>
            <Group justify="space-between">
              <Text fw={600}>Purchase categories</Text>
              {addButton('category', 'New category')}
            </Group>
            {simpleTable(
              ['Code', 'Name', 'Status', ''],
              (categories.data ?? []).map((c) => [
                c.code,
                c.name,
                <ProcBadge key="s" value={c.status} />,
                recordActions(`/categories/${c.id}`, c, {
                  title: `Edit category ${c.code}`,
                  fields: [
                    { name: 'name', label: 'Name', required: true, initial: c.name },
                    {
                      name: 'description',
                      label: 'Description',
                      type: 'textarea',
                      initial: c.description,
                    },
                  ],
                }),
              ]),
            )}
            <Group justify="space-between">
              <Text fw={600}>Payment and delivery terms</Text>
              {addButton('term', 'New term')}
            </Group>
            {simpleTable(
              ['Type', 'Code', 'Name', 'Net days / Incoterm', 'Status', ''],
              (terms.data ?? []).map((t) => [
                label(t.term_type),
                t.code,
                t.name,
                t.net_days ?? t.incoterm ?? '–',
                <ProcBadge key="s" value={t.status} />,
                recordActions(`/terms/${t.id}`, t, {
                  title: `Edit term ${t.code}`,
                  fields: [
                    { name: 'name', label: 'Name', required: true, initial: t.name },
                    {
                      name: 'description',
                      label: 'Description',
                      type: 'textarea',
                      initial: t.description,
                    },
                    ...(t.term_type === 'payment'
                      ? [
                          {
                            name: 'net_days',
                            label: 'Net days',
                            type: 'int',
                            initial: t.net_days?.toString() ?? null,
                          } as FieldSpec,
                        ]
                      : [
                          { name: 'incoterm', label: 'Incoterm', initial: t.incoterm } as FieldSpec,
                        ]),
                  ],
                }),
              ]),
            )}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="money" pt="md">
          <Stack>
            <Group justify="space-between">
              <Text fw={600}>Tax codes</Text>
              {addButton('tax', 'New tax code')}
            </Group>
            {simpleTable(
              ['Code', 'Name', 'Rate', 'Status', ''],
              (taxes.data ?? []).map((t) => [
                t.code,
                t.name,
                `${q(t.rate_percent)} %`,
                <ProcBadge key="s" value={t.status} />,
                recordActions(`/tax-codes/${t.id}`, t, {
                  title: `Edit tax code ${t.code}`,
                  fields: [
                    { name: 'name', label: 'Name', required: true, initial: t.name },
                    {
                      name: 'rate_percent',
                      label: 'Rate %',
                      type: 'decimal',
                      required: true,
                      initial: t.rate_percent,
                    },
                  ],
                }),
              ]),
            )}
            <Group justify="space-between">
              <Text fw={600}>Exchange rates</Text>
              {addButton('rate', 'New rate')}
            </Group>
            {simpleTable(
              ['Currency', `Rate to ${p?.base_currency ?? 'base'}`, 'Valid from', 'Source'],
              (rates.data ?? []).map((r) => [
                r.currency_code,
                r.rate_to_base,
                day(r.valid_from),
                r.source ?? '–',
              ]),
            )}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="approvals" pt="md">
          <Stack>
            <Group justify="space-between">
              <Text fw={600}>Approval rules</Text>
              {addButton('rule', 'New rule')}
            </Group>
            <Text size="xs" c="dimmed">
              The matching rule with the lowest priority number wins, then the most specific.
              Without a match the policy default levels apply.
            </Text>
            {simpleTable(
              [
                'Code',
                'Applies to',
                'Amount (base)',
                'Conditions',
                'Levels',
                'Priority',
                'Status',
                '',
              ],
              (rules.data ?? []).map((r) => [
                r.code,
                label(r.subject_type),
                `${q(r.min_amount)} – ${r.max_amount ? q(r.max_amount) : '∞'}`,
                [
                  r.site_id && 'plant',
                  r.category_id && 'category',
                  r.procurement_type && label(r.procurement_type),
                  r.supplier_risk && `${r.supplier_risk} risk`,
                  r.is_emergency && 'emergency',
                ]
                  .filter(Boolean)
                  .join(', ') || 'any',
                r.required_levels,
                r.priority,
                <ProcBadge key="s" value={r.status} />,
                recordActions(`/approval-rules/${r.id}`, r, {
                  title: `Edit rule ${r.code}`,
                  fields: [
                    { name: 'name', label: 'Name', required: true, initial: r.name },
                    {
                      name: 'required_levels',
                      label: 'Approval levels (0–3)',
                      type: 'int',
                      required: true,
                      initial: String(r.required_levels),
                    },
                    {
                      name: 'min_amount',
                      label: 'From amount (base)',
                      type: 'decimal',
                      required: true,
                      initial: r.min_amount,
                    },
                    {
                      name: 'max_amount',
                      label: 'Below amount (base)',
                      type: 'decimal',
                      initial: r.max_amount,
                    },
                    { name: 'site_id', label: 'Plant', type: 'plant', initial: r.site_id },
                    {
                      name: 'category_id',
                      label: 'Category',
                      type: 'category',
                      initial: r.category_id,
                    },
                    {
                      name: 'procurement_type',
                      label: 'Purchase type',
                      type: 'select',
                      options: opts(PurchaseType.options),
                      initial: r.procurement_type,
                    },
                    {
                      name: 'supplier_risk',
                      label: 'Supplier risk',
                      type: 'select',
                      options: opts(SupplierRisk.options),
                      initial: r.supplier_risk,
                    },
                    {
                      name: 'priority',
                      label: 'Priority (lower wins)',
                      type: 'int',
                      required: true,
                      initial: String(r.priority),
                    },
                  ],
                }),
              ]),
            )}
            <RulePreview baseCurrency={p?.base_currency ?? 'USD'} />
            <Group justify="space-between">
              <Text fw={600}>Approval authorities</Text>
              {addButton('authority', 'New authority')}
            </Group>
            {simpleTable(
              ['Approver', 'Documents', 'Up to', 'Plant', 'Status', ''],
              (authorities.data ?? []).map((a) => [
                a.employee?.display_name ?? userName(a.user_id),
                a.subject_types.map(label).join(', '),
                money(a.max_amount, p?.base_currency ?? 'USD'),
                a.site_id ? <PlantName key="p" siteId={a.site_id} /> : 'All',
                <ProcBadge key="s" value={a.status} />,
                recordActions(`/approval-authorities/${a.id}`, a, {
                  title: `Edit authority of ${a.employee?.display_name ?? userName(a.user_id)}`,
                  fields: [
                    {
                      name: 'max_amount',
                      label: 'Up to amount (base)',
                      type: 'decimal',
                      required: true,
                      initial: a.max_amount,
                    },
                    ...ProcurementApprovalSubject.options.map((sub): FieldSpec => ({
                      name: `subject_${sub}`,
                      label: `Approves ${label(sub).toLowerCase()}`,
                      type: 'checkbox',
                      initial: a.subject_types.includes(sub),
                    })),
                    { name: 'notes', label: 'Notes', type: 'textarea', initial: a.notes },
                  ],
                  save: (v) => {
                    const body: FieldValues = {};
                    const subject_types: string[] = [];
                    for (const [k, value] of Object.entries(v)) {
                      if (k.startsWith('subject_')) {
                        if (value === true) subject_types.push(k.slice(8));
                      } else body[k] = value;
                    }
                    return submit(
                      {
                        path: `/approval-authorities/${a.id}`,
                        method: 'PATCH',
                        version: a.version,
                        body: { ...body, subject_types },
                      },
                      'Authority saved',
                    );
                  },
                }),
              ]),
            )}
            <Group justify="space-between">
              <Text fw={600}>Delegations</Text>
              {addButton(
                'delegation',
                'Delegate my approvals',
                access.canAny('procurement.approval.decide'),
              )}
            </Group>
            {simpleTable(
              ['From', 'To', 'Valid', 'Reason', 'Status', ''],
              (delegations.data ?? []).map((d) => [
                userName(d.delegator_user_id),
                userName(d.delegate_user_id),
                `${day(d.valid_from)} – ${day(d.valid_to)}`,
                d.reason ?? '',
                <ProcBadge key="s" value={d.status} />,
                d.status === 'active' ? (
                  <Button
                    key="r"
                    size="xs"
                    variant="subtle"
                    color="red"
                    onClick={() =>
                      void run({ path: `/delegations/${d.id}/revoke` }, 'Delegation revoked')
                    }
                  >
                    Revoke
                  </Button>
                ) : null,
              ]),
            )}
          </Stack>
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
      {recordEdit && (
        <FieldsModal
          title={recordEdit.title}
          fields={recordEdit.fields}
          onClose={() => setRecordEdit(null)}
          onSubmit={recordEdit.save}
        />
      )}
    </Stack>
  );
}

/** Try the approval rules: which rule (or policy default) a document with these attributes gets. */
function RulePreview({ baseCurrency }: { baseCurrency: string }) {
  const [subject, setSubject] = useState<string>('purchase_order');
  const [amount, setAmount] = useState<string>('');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [risk, setRisk] = useState<string | null>(null);
  const [emergency, setEmergency] = useState(false);
  const [debounced] = useDebouncedValue(amount, 400);
  const result = useApprovalRuleResolve({
    subject_type: subject,
    amount: debounced || '0',
    site_id: siteId,
    category_id: categoryId,
    procurement_type: type,
    supplier_risk: risk,
    is_emergency: emergency ? 'true' : undefined,
  });
  const r = result.data;
  return (
    <Card withBorder>
      <Stack gap="xs">
        <Text fw={600} size="sm">
          Try the rules
        </Text>
        <Group align="flex-end" gap="xs">
          <Select
            label="Document"
            w={190}
            data={opts(ProcurementApprovalSubject.options)}
            value={subject}
            onChange={(v) => v && setSubject(v)}
          />
          <NumberInput
            label={`Amount (${baseCurrency})`}
            w={150}
            min={0}
            value={amount}
            onChange={(v) => setAmount(String(v))}
          />
          <PlantPicker label="Plant" w={180} value={siteId} onChange={setSiteId} clearable />
          <CategoryPicker label="Category" w={180} value={categoryId} onChange={setCategoryId} />
          <Select
            label="Purchase type"
            w={150}
            clearable
            data={opts(PurchaseType.options)}
            value={type}
            onChange={setType}
          />
          <Select
            label="Supplier risk"
            w={130}
            clearable
            data={opts(SupplierRisk.options)}
            value={risk}
            onChange={setRisk}
          />
          <Checkbox
            label="Emergency"
            mb={8}
            checked={emergency}
            onChange={(e) => setEmergency(e.currentTarget.checked)}
          />
        </Group>
        <QueryState isLoading={result.isLoading} error={result.error}>
          {r && (
            <Text size="sm">
              {r.required_levels === 0
                ? 'No approval needed'
                : `${r.required_levels} approval level${r.required_levels === 1 ? '' : 's'}`}{' '}
              —{' '}
              {r.rule
                ? `rule ${r.rule.code} (${r.rule.name})`
                : 'no rule matches, so the policy default applies'}
            </Text>
          )}
        </QueryState>
      </Stack>
    </Card>
  );
}
