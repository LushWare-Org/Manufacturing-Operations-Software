/**
 * Quality Management screens, part 1 (docs/DEV_SECTIONS/G-quality-management.md §7.10): the
 * quality dashboard, inspections (list, execution with the results grid, review), inspection
 * plans (versions, checkpoint editor, assignments, approval) and batch quality (status per plant,
 * decisions and their inventory instructions).
 */
import { useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  MultiSelect,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  AssignmentTarget,
  Aggregate,
  BatchQualityStatus,
  CheckpointCriticality,
  InspectionType,
  RoundingMode,
  SamplingMethod,
  InspectionFrequency,
  JUDGEMENT_KINDS,
  type BatchQuality,
  type CheckpointResultView,
  type InspectionDetail,
  type InspectionPlanDetail,
  type LotQualitySummary,
  type TraceNode,
  type PlanCheckpoint,
  type PlanCheckpointInput,
  type PlanVersion,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { useTraceability } from '../api/inventory';
import { useDocuments } from '../api/platform';
import {
  useBatchHistory,
  useBatches,
  useCheckpointTemplates,
  useDefects,
  useInspection,
  useInspectionHistory,
  useInspections,
  useLotQualitySummary,
  usePlan,
  usePlanHistory,
  usePlanVersion,
  usePlans,
  useQualityDashboard,
} from '../api/quality';
import { useSession } from '../api/session';
import { AttachedDocuments } from '../components/AttachedDocuments';
import { Facts, InventoryItemPicker, LoadMore, LotPicker, q } from '../components/InventoryParts';
import { MachinePicker } from '../components/MachineParts';
import { PlantPicker, ProductionOrderPicker } from '../components/Pickers';
import {
  BatchLink,
  CapaLink,
  CheckpointTypePicker,
  DefectLink,
  InspectionLink,
  LotStockLink,
  NcrLink,
  PlanLink,
  PlanPicker,
  QP,
  QaBadge,
  QaHistory,
  codeField,
  opts,
  pct,
  plantField,
  useQaRun,
} from '../components/QualityParts';
import { QueryState } from '../components/QueryState';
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
import { previewResult } from '../lib/qualityEvaluation';
import { NewDefectModal, NewNcrModal } from './QualityOpsPages';

export function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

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

// -- dashboard -----------------------------------------------------------------------------------
export function QualityDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [days, setDays] = useState('30');
  const from = isoDay(-Number(days));
  const dashboard = useQualityDashboard({ siteId, from, to: isoDay(0) });
  const navigate = useNavigate();
  const d = dashboard.data;
  const go = (to: string) => () => void navigate({ to } as never);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Quality</Title>
        <Group align="flex-end">
          <SegmentedControl
            value={days}
            onChange={setDays}
            data={[
              { value: '7', label: '7 days' },
              { value: '30', label: '30 days' },
              { value: '90', label: '90 days' },
            ]}
          />
          <PlantFilter value={siteId} onChange={setSiteId} />
        </Group>
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <Text size="sm" fw={600}>
              Inspections
            </Text>
            <SimpleGrid cols={{ base: 2, md: 4, lg: 7 }}>
              <Stat label="Planned" value={d.inspections_planned} />
              <Stat label="In progress" value={d.inspections_in_progress} />
              <Stat
                label="Awaiting review"
                value={d.inspections_awaiting_review}
                color={d.inspections_awaiting_review ? 'orange' : undefined}
              />
              <Stat label="Completed" value={d.inspections_completed} hint={`since ${d.from}`} />
              <Stat label="Pass rate" value={pct(d.pass_rate)} color="teal" />
              <Stat
                label="Failure rate"
                value={pct(d.failure_rate)}
                color={d.failure_rate && Number(d.failure_rate) > 0 ? 'red' : undefined}
              />
              <Stat label="First-pass yield" value={pct(d.first_pass_yield)} />
            </SimpleGrid>
            <Text size="sm" fw={600}>
              Problems and decisions
            </Text>
            <SimpleGrid cols={{ base: 2, md: 4, lg: 6 }}>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/defects')}
              >
                <Stat
                  label="Open defects"
                  value={d.open_defects}
                  hint={`${d.critical_defects} critical`}
                  color={d.critical_defects ? 'red' : undefined}
                />
              </Card>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/ncrs')}
              >
                <Stat
                  label="Open NCRs"
                  value={d.open_ncrs}
                  hint={`${d.overdue_ncrs} overdue`}
                  color={d.overdue_ncrs ? 'red' : undefined}
                />
              </Card>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/capa')}
              >
                <Stat
                  label="Open CAPA"
                  value={d.open_capas}
                  hint={`${d.overdue_capa_actions} overdue actions`}
                />
              </Card>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/batches')}
              >
                <Stat
                  label="Batches on hold"
                  value={d.batches_on_hold}
                  hint={`${d.batches_awaiting_inspection} awaiting inspection`}
                  color={d.batches_on_hold ? 'orange' : undefined}
                />
              </Card>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/approvals')}
              >
                <Stat
                  label="Pending approvals"
                  value={d.pending_approvals}
                  hint={`${d.batches_awaiting_release} batches awaiting release`}
                />
              </Card>
              <Card
                withBorder
                padding={0}
                style={{ cursor: 'pointer' }}
                onClick={go('/quality/batches')}
              >
                <Stat
                  label="Inventory sync exceptions"
                  value={d.instruction_exceptions}
                  color={d.instruction_exceptions ? 'red' : undefined}
                />
              </Card>
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Text size="sm" fw={600} mb="xs">
                  Weekly trend
                </Text>
                {d.trend.length === 0 ? (
                  <Empty>No completed inspections in this period.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Week</Table.Th>
                        <Table.Th ta="right">Completed</Table.Th>
                        <Table.Th ta="right">Passed</Table.Th>
                        <Table.Th ta="right">Failed</Table.Th>
                        <Table.Th ta="right">Defects</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {d.trend.map((t) => (
                        <Table.Tr key={t.week}>
                          <Table.Td>{t.week}</Table.Td>
                          <Table.Td ta="right">{t.completed}</Table.Td>
                          <Table.Td ta="right">{t.passed}</Table.Td>
                          <Table.Td ta="right" c={t.failed ? 'red' : undefined}>
                            {t.failed}
                          </Table.Td>
                          <Table.Td ta="right">{t.defects}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Text size="sm" fw={600} mb="xs">
                  Top defects (Pareto)
                </Text>
                {d.top_defects.length === 0 ? (
                  <Empty>No defects in this period.</Empty>
                ) : (
                  <Table fz="sm">
                    <Table.Tbody>
                      {d.top_defects.map((t) => (
                        <Table.Tr key={t.code}>
                          <Table.Td ff="monospace">{t.code}</Table.Td>
                          <Table.Td>{t.name}</Table.Td>
                          <Table.Td ta="right">{t.count}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
            </SimpleGrid>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- inspections ---------------------------------------------------------------------------------
export function InspectionsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [scope, setScope] = useState('open');
  const [status, setStatus] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [lotId, setLotId] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const access = useAccess();
  const list = useInspections({
    siteId,
    status,
    inspectionType: type,
    result,
    itemId,
    lotId,
    orderId,
    open: scope === 'open' && !status,
    q: search,
  });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const navigate = useNavigate();
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Inspections</Title>
        <Group align="flex-end">
          <PlantFilter value={siteId} onChange={setSiteId} />
          {access.canAny(QP.inspCreate) && (
            <Button onClick={() => setCreating(true)}>New inspection</Button>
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
          data={opts(['planned', 'in_progress', 'submitted', 'completed', 'cancelled'])}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Type"
          clearable
          data={opts(InspectionType.options)}
          value={type}
          onChange={setType}
        />
        <Select
          label="Result"
          clearable
          data={opts(['pending', 'passed', 'failed', 'conditional'])}
          value={result}
          onChange={setResult}
        />
        <TextInput
          label="Search"
          placeholder="Number, item, lot, order"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <Group align="flex-end">
        <InventoryItemPicker
          label="Item"
          placeholder="All items"
          w={280}
          value={itemId}
          onChange={(v) => {
            setItemId(v);
            setLotId(null);
          }}
        />
        <LotPicker
          label="Lot"
          placeholder={itemId ? 'All lots' : 'Choose an item first'}
          w={220}
          itemId={itemId}
          value={lotId}
          onChange={setLotId}
        />
        <ProductionOrderPicker
          label="Production order"
          placeholder="All orders"
          clearable
          w={240}
          siteId={siteId}
          value={orderId}
          onChange={setOrderId}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No inspections.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th>Lot / order</Table.Th>
                <Table.Th>Plan</Table.Th>
                <Table.Th>Sample</Table.Th>
                <Table.Th>Inspector</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Result</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((i) => (
                <Table.Tr
                  key={i.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/quality/inspections/$inspectionId',
                      params: { inspectionId: i.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{i.inspection_number}</Table.Td>
                  <Table.Td>{label(i.inspection_type)}</Table.Td>
                  <Table.Td>
                    <Text span ff="monospace" size="sm">
                      {i.item_code}
                    </Text>{' '}
                    <Text span size="xs" c="dimmed">
                      {i.item_name}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    {i.lot_number ?? ''}
                    {i.order_number ? ` ${i.order_number}` : ''}
                    {i.operation_code ? ` · ${i.operation_code}` : ''}
                  </Table.Td>
                  <Table.Td ff="monospace">
                    {i.plan_code} v{i.version_no}
                  </Table.Td>
                  <Table.Td>
                    {i.sample_size}
                    {i.defective_samples ? (
                      <Text span c="red" size="sm">
                        {' '}
                        ({i.defective_samples} bad)
                      </Text>
                    ) : null}
                  </Table.Td>
                  <Table.Td>{i.inspector?.display_name ?? '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={i.status} />
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={i.result} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {creating && <NewInspectionModal siteId={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

export function NewInspectionModal({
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
      title="New inspection"
      submitLabel="Create"
      initial={{ site_id: siteId, inspection_type: 'incoming', ...initial }}
      fields={[
        plantField,
        {
          name: 'inspection_type',
          label: 'Inspection type',
          kind: 'select',
          data: opts(InspectionType.options),
          required: true,
        },
        {
          name: 'item_id',
          label: 'Item',
          kind: 'custom',
          required: true,
          render: (v, set, error) => (
            <InventoryItemPicker
              label="Item"
              withAsterisk
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        {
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
        },
        {
          name: 'plan_id',
          label: 'Inspection plan',
          kind: 'custom',
          render: (v, set, error, values) => (
            <PlanPicker
              label="Inspection plan"
              description="Leave empty to resolve the plan from item, operation, machine or supplier"
              inspectionType={(values.inspection_type as InspectionType) ?? null}
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        {
          name: 'production_order_id',
          label: 'Production order',
          kind: 'custom',
          render: (v, set, error, values) => (
            <ProductionOrderPicker
              label="Production order"
              clearable
              siteId={(values.site_id as string) ?? null}
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        { name: 'operation_code', label: 'Operation', kind: 'text' },
        {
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
        },
        { name: 'supplier_code', label: 'Supplier code', kind: 'text' },
        { name: 'purchase_order_reference', label: 'Purchase order', kind: 'text' },
        {
          name: 'lot_quantity',
          label: 'Lot quantity',
          kind: 'text',
          description: 'Used to size the sample',
        },
        { name: 'uom', label: 'Unit', kind: 'text' },
        {
          name: 'inspector_employee_id',
          label: 'Inspector',
          kind: 'custom',
          render: (v, set, error, values) => (
            <EmployeePicker
              label="Inspector"
              siteId={(values.site_id as string) ?? null}
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        { name: 'scheduled_for', label: 'Scheduled for', kind: 'datetime' },
      ]}
      onSubmit={async (v) => {
        const created = (await submit({ path: '/inspections', body: v }, 'Inspection created')) as {
          id?: string;
        };
        if (created?.id)
          void navigate({
            to: '/quality/inspections/$inspectionId',
            params: { inspectionId: created.id },
          });
      }}
      onClose={onClose}
    />
  );
}

export function InspectionDetailPage() {
  const { inspectionId } = useParams({ strict: false }) as { inspectionId: string };
  const inspection = useInspection(inspectionId);
  const history = useInspectionHistory(inspectionId);
  const access = useAccess();
  const { run } = useQaRun();
  const navigate = useNavigate();
  const [defect, setDefect] = useState(false);
  const [ncr, setNcr] = useState(false);
  const i = inspection.data;
  const actions: string[] = [];
  if (i) {
    const site = i.site_id;
    if (i.status === 'planned' && access.can(QP.inspExecute, site)) actions.push('start');
    if (i.status === 'in_progress' && access.can(QP.inspExecute, site)) actions.push('submit');
    if (i.status === 'submitted' && access.can(QP.inspReview, site))
      actions.push('approve', 'request_changes');
    if (i.status === 'completed' && i.result !== 'passed' && access.can(QP.inspCreate, site))
      actions.push('reinspect');
    if (['planned', 'in_progress'].includes(i.status) && access.can(QP.inspExecute, site))
      actions.push('cancel');
  }
  const onAction = async (action: string, reason: string | null) => {
    if (!i) return;
    const path = `/inspections/${i.id}`;
    if (action === 'start')
      return run({ path: `${path}/start`, version: i.version }, 'Inspection started');
    if (action === 'submit')
      return run(
        { path: `${path}/submit`, body: { notes: reason }, version: i.version },
        'Inspection submitted',
      );
    if (action === 'approve')
      return run(
        {
          path: `${path}/review`,
          body: { decision: 'approve', notes: reason },
          version: i.version,
        },
        'Inspection approved',
      );
    if (action === 'request_changes')
      return run(
        {
          path: `${path}/review`,
          body: { decision: 'request_changes', notes: reason },
          version: i.version,
        },
        'Sent back to the inspector',
      );
    if (action === 'cancel')
      return run(
        { path: `${path}/cancel`, body: { reason }, version: i.version },
        'Inspection cancelled',
      );
    if (action === 'reinspect') {
      const created = (await run(
        { path: `${path}/reinspect`, body: { reason } },
        'Re-inspection created',
      )) as { id?: string };
      if (created?.id)
        void navigate({
          to: '/quality/inspections/$inspectionId',
          params: { inspectionId: created.id },
        });
    }
  };
  return (
    <QueryState isLoading={inspection.isLoading} error={inspection.error}>
      {i && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {i.inspection_number}
                </Title>
                <QaBadge value={i.status} size="md" />
                <QaBadge value={i.result} size="md" />
                {i.reinspection_of_id && <Badge variant="outline">re-inspection</Badge>}
              </Group>
              <Text c="dimmed" size="sm">
                {label(i.inspection_type)} inspection of {i.item_code} · {i.item_name}
              </Text>
            </Stack>
            <Group gap="xs">
              {access.can(QP.defectReport, i.site_id) && (
                <Button size="xs" variant="default" onClick={() => setDefect(true)}>
                  Report defect
                </Button>
              )}
              {access.can(QP.ncrCreate, i.site_id) && (
                <Button size="xs" variant="default" onClick={() => setNcr(true)}>
                  Raise NCR
                </Button>
              )}
              <ActionBar
                actions={actions}
                onAction={onAction}
                skip={[]}
                reasonRequired={['cancel', 'reinspect']}
              />
            </Group>
          </Group>
          {['planned', 'in_progress'].includes(i.status) && i.missing.length > 0 && (
            <Alert color="blue">
              {i.missing.length} mandatory result(s) still to record before the inspection can be
              submitted.
            </Alert>
          )}
          {i.review_notes && (
            <Alert color="yellow" title="Review notes">
              {i.review_notes}
            </Alert>
          )}
          {i.cancel_reason && (
            <Alert color="gray" title="Cancelled">
              {i.cancel_reason}
            </Alert>
          )}
          <Tabs defaultValue="results" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="results">Results</Tabs.Tab>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="defects">Defects</Tabs.Tab>
              <Tabs.Tab value="documents">Evidence</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="results" pt="md">
              <ResultsGrid inspection={i} />
            </Tabs.Panel>
            <Tabs.Panel value="defects" pt="md">
              <InspectionDefects inspectionId={i.id} />
            </Tabs.Panel>
            <Tabs.Panel value="overview" pt="md">
              <InspectionOverview i={i} />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="quality_inspection"
                entityId={i.id}
                siteId={i.site_id}
                defaultType="report"
                hint="Photos, certificates and reports. Attached documents can be linked to results as evidence."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <QaHistory query={history} />
            </Tabs.Panel>
          </Tabs>
          {defect && (
            <NewDefectModal
              siteId={i.site_id}
              initial={{
                site_id: i.site_id,
                source: 'inspection',
                inspection_id: i.id,
                item_id: i.item_id,
                lot_id: i.lot_id,
                production_order_id: i.production_order_id,
                operation_code: i.operation_code,
                machine_id: i.machine_id,
                supplier_code: i.supplier_code,
              }}
              onClose={() => setDefect(false)}
            />
          )}
          {ncr && (
            <NewNcrModal
              siteId={i.site_id}
              initial={{
                site_id: i.site_id,
                source_type: 'inspection',
                inspection_id: i.id,
                item_id: i.item_id,
                lot_id: i.lot_id,
                production_order_id: i.production_order_id,
                operation_code: i.operation_code,
                supplier_code: i.supplier_code,
                title: `${label(i.inspection_type)} inspection ${i.inspection_number} ${i.result}`,
              }}
              onClose={() => setNcr(false)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

/** Defects raised from this inspection (G-quality-management.md §3, inspection execution). */
function InspectionDefects({ inspectionId }: { inspectionId: string }) {
  const list = useDefects({ inspectionId });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {rows.length === 0 ? (
        <Empty>No defects reported from this inspection.</Empty>
      ) : (
        <Stack>
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Code</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Qty</Table.Th>
                <Table.Th>NCR</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>
                    <DefectLink id={d.id} number={d.defect_number} />
                  </Table.Td>
                  <Table.Td>{d.title}</Table.Td>
                  <Table.Td>{d.defect_code?.code ?? '–'}</Table.Td>
                  <Table.Td>
                    <QaBadge value={d.severity} />
                  </Table.Td>
                  <Table.Td>{q(d.quantity, d.uom)}</Table.Td>
                  <Table.Td>
                    {d.ncr_id ? <NcrLink id={d.ncr_id} number={d.ncr_number ?? 'NCR'} /> : '–'}
                  </Table.Td>
                  <Table.Td>
                    <QaBadge value={d.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <LoadMore query={list} />
        </Stack>
      )}
    </QueryState>
  );
}

function InspectionOverview({ i }: { i: InspectionDetail }) {
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }}>
      <Card withBorder>
        <Facts
          rows={[
            ['Plant', <PlantName key="p" siteId={i.site_id} />],
            ['Item', `${i.item_code} · ${i.item_name}`],
            [
              'Lot',
              i.lot_id && i.lot_number ? (
                <Group key="l" gap="xs">
                  <BatchLink lotId={i.lot_id} number={i.lot_number} />
                  <LotStockLink lotId={i.lot_id} number="stock" />
                </Group>
              ) : (
                '–'
              ),
            ],
            ['Lot quantity', i.lot_quantity ? q(i.lot_quantity, i.uom) : '–'],
            ['Production order', i.order_number ?? '–'],
            ['Operation', i.operation_code ?? '–'],
            ['Machine', i.machine_code ?? '–'],
            [
              'Supplier',
              i.supplier_code
                ? `${i.supplier_code}${i.supplier_name ? ` · ${i.supplier_name}` : ''}`
                : '–',
            ],
            ['Purchase order', i.purchase_order_reference ?? '–'],
            ['Source', label(i.source_type)],
          ]}
        />
      </Card>
      <Card withBorder>
        <Facts
          rows={[
            [
              'Plan',
              <Group key="pl" gap="xs">
                <PlanLink id={i.plan_id} code={i.plan_code} />
                <Text size="sm">
                  v{i.version_no} · {i.plan_name}
                </Text>
              </Group>,
            ],
            ['Sample size', `${i.sample_size} (accept up to ${i.acceptance_number} defective)`],
            ['Defective samples', i.defective_samples],
            ['Retests', i.retest_count],
            ['First-pass result', <QaBadge key="f" value={i.first_pass_result} />],
            [
              'Inspector',
              i.inspector ? `${i.inspector.display_name} · ${i.inspector.employee_number}` : '–',
            ],
            ['Scheduled', dateTime(i.scheduled_for)],
            ['Started', dateTime(i.started_at)],
            ['Submitted', dateTime(i.submitted_at)],
            ['Completed', dateTime(i.completed_at)],
            ['Defects / NCRs', `${i.defect_count} / ${i.ncr_count}`],
          ]}
        />
        {i.instructions && (
          <Text size="sm" mt="sm" style={{ whiteSpace: 'pre-wrap' }}>
            {i.instructions}
          </Text>
        )}
      </Card>
    </SimpleGrid>
  );
}

// -- results grid --------------------------------------------------------------------------------
interface Draft {
  readings?: string;
  boolean_value?: boolean | null;
  selected_value?: string | null;
  text_value?: string;
  outcome?: string | null;
  not_applicable?: boolean;
  instrument_code?: string;
  evidence_document_ids?: string[];
  comment?: string;
}
const key = (checkpointId: string, sampleNo: number | null) => `${checkpointId}:${sampleNo ?? 0}`;

function spec(c: PlanCheckpoint) {
  if (c.evaluation === 'numeric') {
    const lim = [c.lower_limit ?? '−∞', c.upper_limit ?? '+∞'].join(' … ');
    return `${c.target_value ? `target ${c.target_value}, ` : ''}${lim}${c.unit ? ` ${c.unit}` : ''}${c.aggregate === 'average' ? ' (average)' : ''}`;
  }
  if (c.evaluation === 'boolean') return `expected ${c.expected_boolean ? 'yes' : 'no'}`;
  if (c.evaluation === 'categorical')
    return c.allowed_values.map((a) => `${a.value}→${a.outcome}`).join(', ');
  return 'inspector judgement';
}

/**
 * Enter moves to the next entry field of the grid (keyboard / scanner friendly); on the last field
 * it does nothing so a stray Enter never saves. Open dropdowns keep Enter for choosing an option.
 */
function enterToNext(e: React.KeyboardEvent<HTMLElement>) {
  const target = e.target as HTMLElement;
  if (e.key !== 'Enter' || target.tagName !== 'INPUT') return;
  if (target.getAttribute('aria-expanded') === 'true') return;
  const fields = Array.from(
    e.currentTarget.querySelectorAll<HTMLInputElement>(
      'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([disabled])',
    ),
  );
  const next = fields[fields.indexOf(target as HTMLInputElement) + 1];
  if (next) {
    e.preventDefault();
    next.focus();
    next.select();
  }
}

function ResultsGrid({ inspection: i }: { inspection: InspectionDetail }) {
  const access = useAccess();
  const { run } = useQaRun();
  const canRecord =
    ['planned', 'in_progress'].includes(i.status) && access.can(QP.inspExecute, i.site_id);
  const canRetest = i.status === 'in_progress' && access.can(QP.inspExecute, i.site_id);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [retest, setRetest] = useState<string[]>([]);
  const [asking, setAsking] = useState(false);
  const documents = useDocuments({ entityType: 'quality_inspection', entityId: i.id });
  const docOptions = (documents.data?.pages.flatMap((p) => p.items) ?? []).map((d) => ({
    value: d.id,
    label: d.title,
  }));
  const current = useMemo(() => {
    const m = new Map<string, CheckpointResultView>();
    for (const r of i.results) if (r.is_current) m.set(key(r.checkpoint_id, r.sample_no), r);
    return m;
  }, [i.results]);
  const missing = useMemo(
    () => new Set(i.missing.map((m) => key(m.checkpoint_id, m.sample_no))),
    [i.missing],
  );
  const rows = i.checkpoints.flatMap((c) =>
    c.sample_scope === 'once'
      ? [{ c, sampleNo: null as number | null }]
      : i.samples.map((s) => ({ c, sampleNo: s.sample_no as number | null })),
  );
  const set = (k: string, patch: Draft) => setDrafts((d) => ({ ...d, [k]: { ...d[k], ...patch } }));
  const save = async () => {
    const entries = Object.entries(drafts).map(([k, d]) => {
      const [checkpointId, sample] = k.split(':');
      const c = i.checkpoints.find((x) => x.id === checkpointId)!;
      const entry: Record<string, unknown> = {
        checkpoint_id: checkpointId,
        sample_no: Number(sample) || null,
        not_applicable: d.not_applicable ?? false,
        comment: d.comment?.trim() || null,
        instrument_code: d.instrument_code?.trim() || null,
        evidence_document_ids: d.evidence_document_ids ?? null,
      };
      if (!d.not_applicable) {
        if (c.evaluation === 'numeric')
          entry.readings = (d.readings ?? '').split(/[\s,;]+/).filter(Boolean);
        if (c.evaluation === 'boolean') entry.boolean_value = d.boolean_value ?? null;
        if (c.evaluation === 'categorical') entry.selected_value = d.selected_value ?? null;
        if (JUDGEMENT_KINDS.includes(c.evaluation)) {
          entry.outcome = d.outcome ?? null;
          entry.text_value = d.text_value?.trim() || null;
        }
      }
      return entry;
    });
    if (!entries.length) return;
    setBusy(true);
    try {
      await run(
        { path: `/inspections/${i.id}/record-results`, body: { entries }, version: i.version },
        `${entries.length} result(s) recorded`,
      );
      setDrafts({});
    } catch {
      // notified by useQaRun
    } finally {
      setBusy(false);
    }
  };
  if (i.checkpoints.length === 0) return <Empty>The plan version has no checkpoints.</Empty>;
  return (
    <Stack>
      {canRecord && (
        <Group justify="space-between">
          <Text size="sm" c="dimmed">
            Numeric checkpoints take one or more readings separated by spaces or commas. Results are
            evaluated against the plan when saved.
          </Text>
          <Group gap="xs">
            {canRetest && retest.length > 0 && (
              <Button size="xs" variant="light" color="orange" onClick={() => setAsking(true)}>
                Retest {retest.length} selected
              </Button>
            )}
            <Button
              size="xs"
              loading={busy}
              disabled={Object.keys(drafts).length === 0}
              onClick={() => void save()}
            >
              {Object.keys(drafts).length
                ? `Save ${Object.keys(drafts).length} result(s)`
                : 'Save results'}
            </Button>
          </Group>
        </Group>
      )}
      <Table fz="sm" verticalSpacing={4} striped onKeyDown={canRecord ? enterToNext : undefined}>
        <Table.Thead>
          <Table.Tr>
            {canRetest && <Table.Th w={30} />}
            <Table.Th>Checkpoint</Table.Th>
            <Table.Th>Sample</Table.Th>
            <Table.Th>Specification</Table.Th>
            <Table.Th>Recorded</Table.Th>
            <Table.Th>Outcome</Table.Th>
            {canRecord && <Table.Th>Enter</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map(({ c, sampleNo }) => {
            const k = key(c.id, sampleNo);
            const r = current.get(k);
            const d = drafts[k] ?? {};
            const preview = canRecord && drafts[k] ? previewResult(c, d) : null;
            return (
              <Table.Tr
                key={k}
                bg={missing.has(k) && canRecord ? 'var(--mantine-color-blue-light)' : undefined}
              >
                {canRetest && (
                  <Table.Td>
                    {r?.status === 'recorded' && (
                      <Checkbox
                        size="xs"
                        checked={retest.includes(r.id)}
                        onChange={(e) =>
                          setRetest((s) =>
                            e.currentTarget.checked ? [...s, r.id] : s.filter((x) => x !== r.id),
                          )
                        }
                      />
                    )}
                  </Table.Td>
                )}
                <Table.Td>
                  <Group gap={4}>
                    <Text size="sm" ff="monospace">
                      {c.code}
                    </Text>
                    <Text size="sm">{c.name}</Text>
                    <QaBadge value={c.criticality} size="xs" />
                    {!c.is_mandatory && (
                      <Badge size="xs" variant="outline">
                        optional
                      </Badge>
                    )}
                    {c.requires_evidence && (
                      <Badge size="xs" variant="outline" color="grape">
                        evidence
                      </Badge>
                    )}
                  </Group>
                </Table.Td>
                <Table.Td>{sampleNo ?? 'once'}</Table.Td>
                <Table.Td>
                  <Text size="xs">{spec(c)}</Text>
                </Table.Td>
                <Table.Td>
                  {r ? (
                    <Stack gap={0}>
                      <Text size="sm">
                        {r.status === 'not_applicable'
                          ? 'n/a'
                          : (r.readings.length > 1
                              ? `${r.readings.map((x) => x.raw_value).join(', ')} → `
                              : '') +
                            (r.evaluated_value ??
                              (r.boolean_value === null ? '' : r.boolean_value ? 'yes' : 'no') +
                                (r.selected_value ?? '') +
                                (r.text_value ?? ''))}
                      </Text>
                      {r.deviation && (
                        <Text size="xs" c="dimmed">
                          deviation {r.deviation}
                        </Text>
                      )}
                      {r.attempt_no > 1 && (
                        <Text size="xs" c="orange">
                          attempt {r.attempt_no}
                        </Text>
                      )}
                      {r.comment && (
                        <Text size="xs" c="dimmed">
                          {r.comment}
                        </Text>
                      )}
                    </Stack>
                  ) : (
                    '–'
                  )}
                </Table.Td>
                <Table.Td>
                  {preview ? (
                    <Stack gap={0}>
                      {preview.outcome ? (
                        <Badge
                          size="sm"
                          radius="sm"
                          variant="outline"
                          color={
                            preview.outcome === 'pass'
                              ? 'teal'
                              : preview.outcome === 'fail'
                                ? 'red'
                                : 'yellow'
                          }
                          title="Preview — saved results are evaluated by the server"
                        >
                          {preview.outcome}
                          {preview.evaluated ? ` · ${preview.evaluated}` : ''}
                        </Badge>
                      ) : (
                        <Text size="xs" c="red">
                          {preview.problem}
                        </Text>
                      )}
                      <Text size="xs" c="dimmed">
                        not saved
                      </Text>
                    </Stack>
                  ) : r?.outcome ? (
                    <QaBadge value={r.outcome} />
                  ) : r ? (
                    <QaBadge value={r.status} />
                  ) : null}
                </Table.Td>
                {canRecord && (
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      {!d.not_applicable && c.evaluation === 'numeric' && (
                        <TextInput
                          size="xs"
                          w={140}
                          placeholder={
                            c.min_readings > 1 ? `${c.min_readings} readings` : (c.unit ?? 'value')
                          }
                          value={d.readings ?? ''}
                          onChange={(e) => set(k, { readings: e.currentTarget.value })}
                        />
                      )}
                      {!d.not_applicable && c.evaluation === 'boolean' && (
                        <SegmentedControl
                          size="xs"
                          value={
                            d.boolean_value === undefined || d.boolean_value === null
                              ? ''
                              : String(d.boolean_value)
                          }
                          onChange={(v) => set(k, { boolean_value: v === 'true' })}
                          data={[
                            { value: 'true', label: 'Yes' },
                            { value: 'false', label: 'No' },
                          ]}
                        />
                      )}
                      {!d.not_applicable && c.evaluation === 'categorical' && (
                        <Select
                          size="xs"
                          w={140}
                          data={c.allowed_values.map((a) => a.value)}
                          value={d.selected_value ?? null}
                          onChange={(v) => set(k, { selected_value: v })}
                        />
                      )}
                      {!d.not_applicable && JUDGEMENT_KINDS.includes(c.evaluation) && (
                        <>
                          <Select
                            size="xs"
                            w={120}
                            placeholder="Judgement"
                            data={opts(['pass', 'conditional', 'fail'])}
                            value={d.outcome ?? null}
                            onChange={(v) => set(k, { outcome: v })}
                          />
                          <TextInput
                            size="xs"
                            w={140}
                            placeholder="Observation"
                            value={d.text_value ?? ''}
                            onChange={(e) => set(k, { text_value: e.currentTarget.value })}
                          />
                        </>
                      )}
                      {c.instrument_type && (
                        <TextInput
                          size="xs"
                          w={100}
                          placeholder="Instrument"
                          value={d.instrument_code ?? ''}
                          onChange={(e) => set(k, { instrument_code: e.currentTarget.value })}
                        />
                      )}
                      {c.requires_evidence && (
                        <MultiSelect
                          size="xs"
                          w={160}
                          placeholder={docOptions.length ? 'Evidence' : 'Attach under Evidence'}
                          data={docOptions}
                          value={d.evidence_document_ids ?? []}
                          onChange={(v) => set(k, { evidence_document_ids: v })}
                        />
                      )}
                      <TextInput
                        size="xs"
                        w={120}
                        placeholder="Comment"
                        value={d.comment ?? ''}
                        onChange={(e) => set(k, { comment: e.currentTarget.value })}
                      />
                      {!c.is_mandatory && (
                        <Checkbox
                          size="xs"
                          label="n/a"
                          checked={d.not_applicable ?? false}
                          onChange={(e) => set(k, { not_applicable: e.currentTarget.checked })}
                        />
                      )}
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      {asking && (
        <FormModal
          title={`Retest ${retest.length} result(s)`}
          submitLabel="Retest"
          fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
          onSubmit={async (v) => {
            await run(
              {
                path: `/inspections/${i.id}/retest`,
                body: { result_ids: retest, reason: v.reason },
                version: i.version,
              },
              'Results opened for retest',
            );
            setRetest([]);
          }}
          onClose={() => setAsking(false)}
        />
      )}
    </Stack>
  );
}

// -- plans ---------------------------------------------------------------------------------------
export function PlansPage() {
  const [type, setType] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>('active');
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const { submit } = useQaRun();
  const plans = usePlans({ inspectionType: type, status, q: search });
  const access = useAccess();
  const navigate = useNavigate();
  const rows = plans.data?.items ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Inspection plans</Title>
        {access.canAny(QP.planManage) && (
          <Button onClick={() => setCreating(true)}>New plan</Button>
        )}
      </Group>
      <Group align="flex-end">
        <Select
          label="Type"
          clearable
          data={opts(InspectionType.options)}
          value={type}
          onChange={setType}
        />
        <Select
          label="Status"
          clearable
          data={opts(['active', 'inactive', 'archived'])}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Code or name"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={plans.isLoading} error={plans.error}>
        {rows.length === 0 ? (
          <Empty>No inspection plans.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Active version</Table.Th>
                <Table.Th>Draft</Table.Th>
                <Table.Th>Assignments</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((p) => (
                <Table.Tr
                  key={p.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/quality/plans/$planId', params: { planId: p.id } })
                  }
                >
                  <Table.Td ff="monospace">{p.plan_code}</Table.Td>
                  <Table.Td>{p.name}</Table.Td>
                  <Table.Td>{label(p.inspection_type)}</Table.Td>
                  <Table.Td>{p.active_version_no ? `v${p.active_version_no}` : '–'}</Table.Td>
                  <Table.Td>{p.draft_status ? <QaBadge value={p.draft_status} /> : '–'}</Table.Td>
                  <Table.Td>{p.assignment_count}</Table.Td>
                  <Table.Td>
                    <QaBadge value={p.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New inspection plan"
          submitLabel="Create"
          initial={{
            inspection_type: 'incoming',
            sampling_method: 'fixed',
            sample_size: 5,
            acceptance_number: 0,
            frequency: 'every_lot',
          }}
          fields={[
            { name: 'plan_code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'inspection_type',
              label: 'Inspection type',
              kind: 'select',
              data: opts(InspectionType.options),
              required: true,
            },
            { name: 'description', label: 'Description', kind: 'textarea' },
            ...samplingFields,
          ]}
          onSubmit={async (v) => {
            const { plan_code, name, inspection_type, description, ...settings } = v;
            const created = (await submit(
              {
                path: '/inspection-plans',
                body: {
                  plan_code,
                  name,
                  inspection_type,
                  description,
                  settings: settingsBody(settings),
                },
              },
              'Plan created — add checkpoints to its draft version',
            )) as { id?: string };
            if (created?.id)
              void navigate({ to: '/quality/plans/$planId', params: { planId: created.id } });
          }}
          onClose={() => setCreating(false)}
        />
      )}
    </Stack>
  );
}

const samplingFields: FieldSpec[] = [
  {
    name: 'sampling_method',
    label: 'Sampling',
    kind: 'select',
    data: opts(SamplingMethod.options),
    required: true,
    description: 'full = every unit, fixed = n units, percent = % of the lot, sqrt = √N + 1',
  },
  { name: 'sample_size', label: 'Sample size (fixed)', kind: 'number', min: 1, max: 500 },
  { name: 'sample_percent', label: 'Sample percent', kind: 'number', min: 0.01, max: 100 },
  { name: 'min_sample', label: 'Minimum sample', kind: 'number', min: 1, max: 500 },
  { name: 'max_sample', label: 'Maximum sample', kind: 'number', min: 1, max: 500 },
  {
    name: 'acceptance_number',
    label: 'Acceptance number (Ac)',
    kind: 'number',
    min: 0,
    max: 500,
    description: 'Defective samples tolerated; a failed critical checkpoint always fails',
  },
  {
    name: 'frequency',
    label: 'Frequency',
    kind: 'select',
    data: opts(InspectionFrequency.options),
  },
  { name: 'frequency_value', label: 'Every n-th', kind: 'number', min: 1 },
  { name: 'instructions', label: 'Instructions', kind: 'textarea' },
];
function settingsBody(v: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const f of samplingFields) if (f.name in v) out[f.name] = v[f.name] ?? null;
  if (out.acceptance_number === null) delete out.acceptance_number;
  if (!out.sampling_method) delete out.sampling_method;
  if (!out.frequency) delete out.frequency;
  return out;
}

export function PlanDetailPage() {
  const { planId } = useParams({ strict: false }) as { planId: string };
  const plan = usePlan(planId);
  const history = usePlanHistory(planId);
  const access = useAccess();
  const { run } = useQaRun();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [newVersion, setNewVersion] = useState(false);
  const p = plan.data;
  const manage = access.canAny(QP.planManage);
  const versionId =
    selected ?? p?.draft_version_id ?? p?.active_version_id ?? p?.versions[0]?.id ?? null;
  const planActions =
    !p || !manage
      ? []
      : p.status === 'active'
        ? ['deactivate', 'archive']
        : p.status === 'inactive'
          ? ['activate', 'archive']
          : [];
  return (
    <QueryState isLoading={plan.isLoading} error={plan.error}>
      {p && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {p.plan_code}
                </Title>
                <QaBadge value={p.status} size="md" />
              </Group>
              <Text c="dimmed" size="sm">
                {p.name} · {label(p.inspection_type)}
                {p.active_version_no ? ` · active v${p.active_version_no}` : ' · no active version'}
              </Text>
            </Stack>
            <Group gap="xs">
              {manage && (
                <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                  Edit
                </Button>
              )}
              {manage && !p.draft_version_id && p.status !== 'archived' && (
                <Button size="xs" onClick={() => setNewVersion(true)}>
                  New version
                </Button>
              )}
              <ActionBar
                actions={planActions}
                onAction={(a) =>
                  run(
                    { path: `/inspection-plans/${p.id}/${a}`, version: p.version },
                    `Plan ${label(a)}d`,
                  )
                }
              />
            </Group>
          </Group>
          {p.description && <Text size="sm">{p.description}</Text>}
          <Tabs defaultValue="version" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="version">Versions & checkpoints</Tabs.Tab>
              <Tabs.Tab value="assignments">
                Assignments ({p.assignments.filter((a) => a.status === 'active').length})
              </Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="version" pt="md">
              <Stack>
                <VersionTable plan={p} selected={versionId} onSelect={setSelected} />
                {versionId && <VersionPanel plan={p} versionId={versionId} />}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="assignments" pt="md">
              <AssignmentsPanel plan={p} />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <QaHistory query={history} />
            </Tabs.Panel>
          </Tabs>
          {editing && (
            <FormModal
              title="Edit plan"
              initial={{ name: p.name, description: p.description }}
              fields={[
                { name: 'name', label: 'Name', kind: 'text', required: true },
                { name: 'description', label: 'Description', kind: 'textarea' },
              ]}
              onSubmit={(v) =>
                run(
                  {
                    path: `/inspection-plans/${p.id}`,
                    method: 'PATCH',
                    body: v,
                    version: p.version,
                  },
                  'Plan saved',
                )
              }
              onClose={() => setEditing(false)}
            />
          )}
          {newVersion && (
            <FormModal
              title="New plan version"
              submitLabel="Create draft"
              initial={{ copy_from_current: true }}
              fields={[
                {
                  name: 'copy_from_current',
                  label: 'Copy settings and checkpoints from the active version',
                  kind: 'switch',
                },
                { name: 'change_note', label: 'What changes', kind: 'textarea' },
              ]}
              onSubmit={async (v) => {
                await run(
                  {
                    path: `/inspection-plans/${p.id}/versions`,
                    body: {
                      copy_from_current: Boolean(v.copy_from_current),
                      change_note: v.change_note,
                    },
                  },
                  'Draft version created',
                );
                setSelected(null);
              }}
              onClose={() => setNewVersion(false)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

const sampling = (v: PlanVersion) =>
  `${label(v.sampling_method)}${
    v.sampling_method === 'fixed'
      ? ` ${v.sample_size}`
      : v.sampling_method === 'percent'
        ? ` ${v.sample_percent} %`
        : ''
  }, Ac ${v.acceptance_number}, ${label(v.frequency)}`;

function VersionTable({
  plan,
  selected,
  onSelect,
}: {
  plan: InspectionPlanDetail;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <Table fz="sm" highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Version</Table.Th>
          <Table.Th>Status</Table.Th>
          <Table.Th>Sampling</Table.Th>
          <Table.Th>Checkpoints</Table.Th>
          <Table.Th>Effective</Table.Th>
          <Table.Th>Change note</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {plan.versions.map((v) => (
          <Table.Tr
            key={v.id}
            style={{ cursor: 'pointer' }}
            bg={v.id === selected ? 'var(--mantine-color-blue-light)' : undefined}
            onClick={() => onSelect(v.id)}
          >
            <Table.Td>v{v.version_no}</Table.Td>
            <Table.Td>
              <QaBadge value={v.status} />
            </Table.Td>
            <Table.Td>{sampling(v)}</Table.Td>
            <Table.Td>{v.checkpoint_count}</Table.Td>
            <Table.Td>
              {v.effective_from ? dateTime(v.effective_from) : '–'}
              {v.effective_to ? ` → ${dateTime(v.effective_to)}` : ''}
            </Table.Td>
            <Table.Td>
              {v.rejection_reason ? `Rejected: ${v.rejection_reason}` : (v.change_note ?? '')}
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function VersionPanel({ plan, versionId }: { plan: InspectionPlanDetail; versionId: string }) {
  const version = usePlanVersion(versionId);
  const access = useAccess();
  const { run } = useQaRun();
  const [settings, setSettings] = useState(false);
  const v = version.data;
  const manage = access.canAny(QP.planManage);
  const approve = access.canAny(QP.planApprove);
  const actions: string[] = [];
  if (v?.status === 'draft' && manage) actions.push('submit');
  if (v?.status === 'pending_approval' && approve) actions.push('approve', 'reject');
  if (v?.status === 'active' && approve) actions.push('retire');
  return (
    <QueryState isLoading={version.isLoading} error={version.error}>
      {v && (
        <Card withBorder>
          <Stack>
            <Group justify="space-between">
              <Group gap="xs">
                <Text fw={600}>Version {v.version_no}</Text>
                <QaBadge value={v.status} />
                <Text size="sm" c="dimmed">
                  {sampling(v)}
                </Text>
              </Group>
              <Group gap="xs">
                {v.status === 'draft' && manage && (
                  <Button size="xs" variant="default" onClick={() => setSettings(true)}>
                    Sampling & instructions
                  </Button>
                )}
                <ActionBar
                  actions={actions}
                  onAction={(a, reason) =>
                    run(
                      {
                        path: `/plan-versions/${v.id}/${a}`,
                        body: a === 'submit' ? undefined : { reason },
                        version: v.version,
                      },
                      a === 'submit'
                        ? 'Submitted for approval'
                        : a === 'approve'
                          ? 'Version approved and active'
                          : `Version ${label(a)}ed`,
                    )
                  }
                />
              </Group>
            </Group>
            {v.status === 'pending_approval' && (
              <Text size="sm" c="dimmed">
                Someone other than the submitter approves. The approved version replaces v
                {plan.active_version_no ?? '–'} for new inspections; inspections already created
                keep their version.
              </Text>
            )}
            {v.instructions && (
              <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                {v.instructions}
              </Text>
            )}
            <CheckpointEditor
              versionId={v.id}
              version={v.version}
              checkpoints={v.checkpoints}
              editable={v.status === 'draft' && manage}
            />
          </Stack>
          {settings && (
            <FormModal
              title={`Version ${v.version_no}: sampling & instructions`}
              initial={{
                sampling_method: v.sampling_method,
                sample_size: v.sample_size,
                sample_percent: v.sample_percent === null ? null : Number(v.sample_percent),
                min_sample: v.min_sample,
                max_sample: v.max_sample,
                acceptance_number: v.acceptance_number,
                frequency: v.frequency,
                frequency_value: v.frequency_value,
                instructions: v.instructions,
                change_note: v.change_note,
              }}
              fields={[
                ...samplingFields,
                { name: 'change_note', label: 'Change note', kind: 'textarea' },
              ]}
              onSubmit={(values) =>
                run(
                  {
                    path: `/plan-versions/${v.id}`,
                    method: 'PATCH',
                    body: { ...settingsBody(values), change_note: values.change_note ?? null },
                    version: v.version,
                  },
                  'Version saved',
                )
              }
              onClose={() => setSettings(false)}
            />
          )}
        </Card>
      )}
    </QueryState>
  );
}

// -- checkpoint editor ---------------------------------------------------------------------------
const SPEC_KEYS = [
  'code',
  'name',
  'checkpoint_type_id',
  'stage',
  'description',
  'instructions',
  'measurement_method',
  'unit',
  'target_value',
  'lower_limit',
  'upper_limit',
  'lower_conditional_limit',
  'upper_conditional_limit',
  'decimals',
  'rounding_mode',
  'aggregate',
  'min_readings',
  'expected_boolean',
  'allowed_values',
  'criticality',
  'is_mandatory',
  'requires_evidence',
  'sample_scope',
  'instrument_type',
  'defect_code_id',
] as const;

type Spec = Pick<PlanCheckpoint, (typeof SPEC_KEYS)[number]> & { template_id?: string | null };

/** A checkpoint (plan or library) as input for a plan version. */
export const toInput = (c: Spec): PlanCheckpointInput => {
  const out: Record<string, unknown> = {};
  for (const k of SPEC_KEYS) out[k] = c[k];
  if (c.template_id) out.template_id = c.template_id;
  return out as PlanCheckpointInput;
};

/** Form values of a checkpoint: allowed values as "value = outcome" lines, booleans as strings. */
export const checkpointToForm = (c: Partial<Spec>): Record<string, unknown> => ({
  ...c,
  expected_boolean:
    c.expected_boolean === null || c.expected_boolean === undefined
      ? null
      : String(c.expected_boolean),
  allowed_values: (c.allowed_values ?? []).map((a) => `${a.value} = ${a.outcome}`).join('\n'),
});

export const checkpointFromForm = (v: Record<string, unknown>): PlanCheckpointInput => {
  const out: Record<string, unknown> = {};
  for (const k of SPEC_KEYS) if (k in v) out[k] = v[k];
  out.expected_boolean =
    v.expected_boolean === 'true' ? true : v.expected_boolean === 'false' ? false : null;
  out.allowed_values = String(v.allowed_values ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [value, outcome] = l.split('=').map((x) => x.trim());
      return { value, outcome: outcome || 'pass' };
    });
  for (const k of ['decimals', 'min_readings'] as const) if (out[k] === null) delete out[k];
  for (const k of ['rounding_mode', 'aggregate', 'criticality', 'sample_scope'] as const)
    if (!out[k]) delete out[k];
  out.is_mandatory = Boolean(v.is_mandatory);
  out.requires_evidence = Boolean(v.requires_evidence);
  return out as PlanCheckpointInput;
};

export const NEW_CHECKPOINT = {
  criticality: 'major',
  sample_scope: 'per_sample',
  is_mandatory: true,
  decimals: 3,
  aggregate: 'each',
  min_readings: 1,
  rounding_mode: 'half_up',
};

export const checkpointFields: FieldSpec[] = [
  { name: 'code', label: 'Code', kind: 'text', required: true },
  { name: 'name', label: 'Name', kind: 'text', required: true },
  {
    name: 'checkpoint_type_id',
    label: 'Checkpoint type',
    kind: 'custom',
    required: true,
    render: (v, set, error) => (
      <CheckpointTypePicker
        label="Checkpoint type"
        withAsterisk
        value={(v as string) ?? null}
        onChange={set}
        error={error}
      />
    ),
  },
  {
    name: 'criticality',
    label: 'Criticality',
    kind: 'select',
    data: opts(CheckpointCriticality.options),
  },
  {
    name: 'sample_scope',
    label: 'Recorded',
    kind: 'select',
    data: [
      { value: 'per_sample', label: 'per sample' },
      { value: 'once', label: 'once per inspection' },
    ],
  },
  { name: 'stage', label: 'Stage', kind: 'text' },
  { name: 'unit', label: 'Unit', kind: 'text' },
  { name: 'target_value', label: 'Target (numeric)', kind: 'text' },
  { name: 'lower_limit', label: 'Lower limit (LSL)', kind: 'text' },
  { name: 'upper_limit', label: 'Upper limit (USL)', kind: 'text' },
  {
    name: 'lower_conditional_limit',
    label: 'Lower conditional limit',
    kind: 'text',
    description:
      'Values between the conditional limits and the specification limits are conditional',
  },
  { name: 'upper_conditional_limit', label: 'Upper conditional limit', kind: 'text' },
  { name: 'decimals', label: 'Decimals', kind: 'number', min: 0, max: 8 },
  { name: 'rounding_mode', label: 'Rounding', kind: 'select', data: opts(RoundingMode.options) },
  {
    name: 'aggregate',
    label: 'Readings',
    kind: 'select',
    data: opts(Aggregate.options),
    description: 'each: every reading must conform; average: the mean must',
  },
  { name: 'min_readings', label: 'Minimum readings', kind: 'number', min: 1, max: 50 },
  {
    name: 'expected_boolean',
    label: 'Expected answer (yes/no)',
    kind: 'select',
    clearable: true,
    data: [
      { value: 'true', label: 'Yes' },
      { value: 'false', label: 'No' },
    ],
  },
  {
    name: 'allowed_values',
    label: 'Allowed values (categorical)',
    kind: 'textarea',
    description: 'One per line: value = pass | conditional | fail',
  },
  { name: 'instructions', label: 'Instructions', kind: 'textarea' },
  { name: 'measurement_method', label: 'Measurement method', kind: 'text' },
  { name: 'instrument_type', label: 'Instrument type', kind: 'text' },
  codeField('defect_code_id', 'defect', 'Defect code on failure'),
  { name: 'is_mandatory', label: 'Mandatory', kind: 'switch' },
  { name: 'requires_evidence', label: 'Requires evidence (photo, document)', kind: 'switch' },
];

function CheckpointEditor({
  versionId,
  version,
  checkpoints,
  editable,
}: {
  versionId: string;
  version: number;
  checkpoints: PlanCheckpoint[];
  editable: boolean;
}) {
  const { run } = useQaRun();
  const templates = useCheckpointTemplates('active');
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const list: PlanCheckpointInput[] = checkpoints.map(toInput);
  const save = (next: PlanCheckpointInput[], message: string) =>
    run(
      {
        path: `/plan-versions/${versionId}/checkpoints`,
        method: 'PUT',
        body: { checkpoints: next },
        version,
      },
      message,
    );
  const quietly = (p: Promise<unknown>) => void p.catch(() => undefined);
  const move = (index: number, delta: number) => {
    const next = [...list];
    const [c] = next.splice(index, 1);
    next.splice(index + delta, 0, c!);
    quietly(save(next, 'Order saved'));
  };
  return (
    <Stack>
      {editable && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add checkpoint
          </Button>
          <Select
            size="xs"
            w={320}
            searchable
            placeholder="Add from the checkpoint library"
            data={(templates.data?.items ?? []).map((t) => ({
              value: t.id,
              label: `${t.code} · ${t.name}`,
            }))}
            value={null}
            onChange={(id) => {
              const t = templates.data?.items.find((x) => x.id === id);
              if (t)
                quietly(
                  save(
                    [...list, { ...toInput(t), template_id: t.id }],
                    `Checkpoint ${t.code} added`,
                  ),
                );
            }}
          />
        </Group>
      )}
      {checkpoints.length === 0 ? (
        <Empty>
          No checkpoints yet{editable ? ': add them before submitting the version' : ''}.
        </Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>#</Table.Th>
              <Table.Th>Code</Table.Th>
              <Table.Th>Name</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Specification</Table.Th>
              <Table.Th>Criticality</Table.Th>
              <Table.Th>Scope</Table.Th>
              {editable && <Table.Th />}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {checkpoints.map((c, index) => (
              <Table.Tr key={c.id}>
                <Table.Td>{c.seq}</Table.Td>
                <Table.Td ff="monospace">{c.code}</Table.Td>
                <Table.Td>
                  {c.name}
                  {!c.is_mandatory && (
                    <Badge size="xs" variant="outline" ml={4}>
                      optional
                    </Badge>
                  )}
                </Table.Td>
                <Table.Td>{c.checkpoint_type_code}</Table.Td>
                <Table.Td>
                  <Text size="xs">{spec(c)}</Text>
                </Table.Td>
                <Table.Td>
                  <QaBadge value={c.criticality} />
                </Table.Td>
                <Table.Td>{label(c.sample_scope)}</Table.Td>
                {editable && (
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      >
                        ↑
                      </Button>
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        disabled={index === checkpoints.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        ↓
                      </Button>
                      <Button size="compact-xs" variant="light" onClick={() => setEditing(index)}>
                        Edit
                      </Button>
                      <Button
                        size="compact-xs"
                        variant="light"
                        color="red"
                        onClick={() =>
                          quietly(
                            save(
                              list.filter((_, n) => n !== index),
                              `Checkpoint ${c.code} removed`,
                            ),
                          )
                        }
                      >
                        Remove
                      </Button>
                    </Group>
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {editing !== null && (
        <FormModal
          title={
            editing === 'new' ? 'Add checkpoint' : `Checkpoint ${checkpoints[editing]?.code ?? ''}`
          }
          initial={editing === 'new' ? NEW_CHECKPOINT : checkpointToForm(checkpoints[editing]!)}
          fields={checkpointFields}
          onSubmit={(v) => {
            const entry = checkpointFromForm(v);
            const next =
              editing === 'new'
                ? [...list, entry]
                : list.map((c, n) =>
                    n === editing ? { ...entry, template_id: c.template_id ?? null } : c,
                  );
            return save(next, 'Checkpoints saved');
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// -- assignments ---------------------------------------------------------------------------------
function AssignmentsPanel({ plan }: { plan: InspectionPlanDetail }) {
  const access = useAccess();
  const { run } = useQaRun();
  const [adding, setAdding] = useState(false);
  const manage = access.canAny(QP.planManage);
  const rows = plan.assignments.filter((a) => a.status === 'active');
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        A plan applies when every kind of assignment it has matches the inspection (item, item type,
        operation, machine, supplier). When several plans match, the lower priority number wins and
        plant-specific assignments beat global ones.
      </Text>
      {manage && (
        <Group>
          <Button size="xs" onClick={() => setAdding(true)}>
            Add assignment
          </Button>
        </Group>
      )}
      {rows.length === 0 ? (
        <Empty>No assignments: the plan is only used when chosen explicitly.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Applies to</Table.Th>
              <Table.Th>Target</Table.Th>
              <Table.Th>Plant</Table.Th>
              <Table.Th>Priority</Table.Th>
              {manage && <Table.Th />}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((a) => (
              <Table.Tr key={a.id}>
                <Table.Td>{label(a.target_type)}</Table.Td>
                <Table.Td>{a.target_label}</Table.Td>
                <Table.Td>{a.site_id ? <PlantName siteId={a.site_id} /> : 'All plants'}</Table.Td>
                <Table.Td>{a.priority}</Table.Td>
                {manage && (
                  <Table.Td>
                    <Button
                      size="compact-xs"
                      variant="light"
                      color="red"
                      onClick={() =>
                        void run(
                          { path: `/plan-assignments/${a.id}/remove` },
                          'Assignment removed',
                        ).catch(() => undefined)
                      }
                    >
                      Remove
                    </Button>
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {adding && (
        <FormModal
          title="Add assignment"
          submitLabel="Add"
          initial={{ target_type: 'item', priority: 100 }}
          fields={[
            {
              name: 'target_type',
              label: 'Applies to',
              kind: 'select',
              data: opts(AssignmentTarget.options),
              required: true,
            },
            {
              name: 'target_id',
              label: 'Item / machine',
              kind: 'custom',
              render: (v, set, error, values) =>
                values.target_type === 'item' ? (
                  <InventoryItemPicker
                    label="Item"
                    value={(v as string) ?? null}
                    onChange={set}
                    error={error}
                  />
                ) : values.target_type === 'machine' ? (
                  <MachinePicker
                    label="Machine"
                    siteId={(values.site_id as string) ?? null}
                    value={(v as string) ?? null}
                    onChange={set}
                    error={error}
                  />
                ) : null,
            },
            {
              name: 'target_code',
              label: 'Code (item type, operation or supplier)',
              kind: 'text',
              description: 'For example raw, OP-20 or the supplier code',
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
            { name: 'priority', label: 'Priority', kind: 'number', min: 1, max: 999 },
          ]}
          onSubmit={(v) => {
            const byId = v.target_type === 'item' || v.target_type === 'machine';
            return run(
              {
                path: `/inspection-plans/${plan.id}/assignments`,
                body: {
                  ...v,
                  target_id: byId ? v.target_id : null,
                  target_code: byId ? null : v.target_code,
                  priority: v.priority ?? 100,
                },
              },
              'Assignment added',
            );
          }}
          onClose={() => setAdding(false)}
        />
      )}
    </Stack>
  );
}

// -- batches -------------------------------------------------------------------------------------
export function BatchesPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [sync, setSync] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [search] = useDebouncedValue(text, 250);
  const list = useBatches({ siteId, status, sync, q: search });
  const navigate = useNavigate();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Batch quality</Title>
        <PlantFilter value={siteId} onChange={setSiteId} />
      </Group>
      <Group align="flex-end">
        <Select
          label="Quality status"
          clearable
          data={opts(BatchQualityStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Inventory sync"
          clearable
          data={opts(['in_sync', 'pending', 'failed', 'diverged'])}
          value={sync}
          onChange={setSync}
        />
        <TextInput
          label="Search"
          placeholder="Lot, item or supplier"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No batches.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Lot</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th>Supplier</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Quality status</Table.Th>
                <Table.Th>Inventory</Table.Th>
                <Table.Th>Last inspection</Table.Th>
                <Table.Th>Open NCRs</Table.Th>
                <Table.Th>Updated</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((b) => (
                <Table.Tr
                  key={b.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/quality/batches/$lotId', params: { lotId: b.lot_id } })
                  }
                >
                  <Table.Td ff="monospace">{b.lot_number}</Table.Td>
                  <Table.Td>
                    <Text span ff="monospace" size="sm">
                      {b.item_code}
                    </Text>{' '}
                    <Text span size="xs" c="dimmed">
                      {b.item_name}
                    </Text>
                  </Table.Td>
                  <Table.Td>{b.supplier_code ?? '–'}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={b.site_id} />
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      <QaBadge value={b.quality_status} />
                      {b.plan_missing && (
                        <Badge size="xs" color="orange" variant="outline">
                          no plan
                        </Badge>
                      )}
                      {b.pending_approval_id && (
                        <Badge size="xs" color="orange" variant="outline">
                          approval
                        </Badge>
                      )}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {b.inventory_status ? <QaBadge value={b.inventory_status} /> : '–'}
                      {b.sync_status !== 'in_sync' && <QaBadge value={b.sync_status} size="xs" />}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {b.last_inspection_number ?? '–'}{' '}
                    {b.last_inspection_result && (
                      <QaBadge value={b.last_inspection_result} size="xs" />
                    )}
                  </Table.Td>
                  <Table.Td c={b.open_ncrs ? 'red' : undefined}>{b.open_ncrs}</Table.Td>
                  <Table.Td>{dateTime(b.updated_at)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
    </Stack>
  );
}

/** Decisions to offer from a batch status (the service enforces the rules and approvals). */
function batchActions(b: BatchQuality, can: (p: string) => boolean): string[] {
  const s = b.quality_status;
  const out: string[] = [];
  const releasable = [
    'accepted',
    'conditional_acceptance',
    'on_hold',
    'quarantined',
    'awaiting_inspection',
  ];
  if (can(QP.batchRelease) && releasable.includes(s)) out.push('release');
  if (can(QP.batchRelease) && ['awaiting_inspection', 'on_hold', 'quarantined'].includes(s))
    out.push('conditional-accept');
  if (can(QP.batchHold) && s !== 'on_hold') out.push('hold');
  if (can(QP.batchHold) && s !== 'quarantined') out.push('quarantine');
  if (can(QP.batchHold) && !['released', 'rejected', 'awaiting_inspection'].includes(s))
    out.push('awaiting-inspection');
  if (can(QP.batchReject) && !['released', 'rework_required'].includes(s)) out.push('rework');
  if (can(QP.batchReject) && s !== 'rejected') out.push('reject');
  return out;
}
const actionTitle = (a: string) => {
  const t = label(a.replace(/-/g, '_'));
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/** Backward and forward genealogy with each lot's quality state (§3, batch detail). */
function BatchTraceability({ lotId }: { lotId: string }) {
  const trace = useTraceability(lotId);
  const t = trace.data;
  const ids = t
    ? [t.lot.id, ...t.backward.map((n) => n.lot.id), ...t.forward.map((n) => n.lot.id)]
    : [];
  const summary = useLotQualitySummary(ids);
  const byLot = new Map((summary.data?.items ?? []).map((s) => [s.lot_id, s]));
  return (
    <QueryState isLoading={trace.isLoading} error={trace.error}>
      {t && (
        <Stack>
          {summary.error && (
            <Alert color="yellow">Quality status of related lots could not be loaded.</Alert>
          )}
          <TraceTable
            title="Backward (materials used)"
            nodes={t.backward}
            byLot={byLot}
            empty="No input lots recorded."
          />
          <TraceTable
            title="Forward (where used)"
            nodes={t.forward}
            byLot={byLot}
            empty="Not used in any other lot yet."
          />
        </Stack>
      )}
    </QueryState>
  );
}

function TraceTable({
  title,
  nodes,
  byLot,
  empty,
}: {
  title: string;
  nodes: TraceNode[];
  byLot: Map<string, LotQualitySummary>;
  empty: string;
}) {
  return (
    <Card withBorder>
      <Text fw={600} mb="xs">
        {title}
      </Text>
      {nodes.length === 0 ? (
        <Empty>{empty}</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Level</Table.Th>
              <Table.Th>Lot</Table.Th>
              <Table.Th>Item</Table.Th>
              <Table.Th>Order / supplier</Table.Th>
              <Table.Th>Qty</Table.Th>
              <Table.Th>Quality</Table.Th>
              <Table.Th>Inspections</Table.Th>
              <Table.Th>Open defects</Table.Th>
              <Table.Th>Open NCRs</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {nodes.map((n) => {
              const s = byLot.get(n.lot.id);
              const statuses = s?.statuses ?? [];
              return (
                <Table.Tr key={`${n.lot.id}:${n.via_lot_id ?? ''}`}>
                  <Table.Td>{n.depth}</Table.Td>
                  <Table.Td>
                    <BatchLink lotId={n.lot.id} number={n.lot.lot_number} />
                  </Table.Td>
                  <Table.Td>
                    {n.item.code} · {n.item.name}
                  </Table.Td>
                  <Table.Td>
                    {n.production_order_number ?? n.supplier_name ?? n.supplier_code ?? '–'}
                    {n.supplier_lot_number ? ` (${n.supplier_lot_number})` : ''}
                  </Table.Td>
                  <Table.Td>{n.quantity ?? '–'}</Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {statuses.length === 0 ? (
                        <QaBadge value={n.lot.quality_status} size="xs" />
                      ) : (
                        statuses.map((x) => (
                          <QaBadge key={x.site_id} value={x.quality_status} size="xs" />
                        ))
                      )}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {s ? (
                      <Text size="sm" c={s.failed_inspections > 0 ? 'red' : undefined}>
                        {s.inspections}
                        {s.failed_inspections > 0 ? ` (${s.failed_inspections} failed)` : ''}
                      </Text>
                    ) : (
                      '–'
                    )}
                  </Table.Td>
                  <Table.Td c={s && s.open_defects > 0 ? 'orange' : undefined}>
                    {s?.open_defects ?? '–'}
                  </Table.Td>
                  <Table.Td c={s && s.open_ncrs > 0 ? 'red' : undefined}>
                    {s?.open_ncrs ?? '–'}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
    </Card>
  );
}

export function BatchDetailPage() {
  const { lotId } = useParams({ strict: false }) as { lotId: string };
  const history = useBatchHistory(lotId);
  const access = useAccess();
  const { run, submit } = useQaRun();
  const [creating, setCreating] = useState(false);
  const [deciding, setDeciding] = useState<{ batch: BatchQuality; action: string } | null>(null);
  const h = history.data;
  return (
    <QueryState isLoading={history.isLoading} error={history.error}>
      {h && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={4}>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {h.lot.lot_number}
                </Title>
                {h.lot.inventory_status && <QaBadge value={h.lot.inventory_status} size="md" />}
              </Group>
              <Text c="dimmed" size="sm">
                {h.lot.item_code} · {h.lot.item_name}
                {h.lot.supplier_code ? ` · supplier ${h.lot.supplier_code}` : ''}
                {h.lot.supplier_lot_number ? ` (supplier lot ${h.lot.supplier_lot_number})` : ''}
                {h.lot.purchase_order_reference ? ` · PO ${h.lot.purchase_order_reference}` : ''}
              </Text>
            </Stack>
            <Group gap="xs">
              <LotStockLink lotId={h.lot.id} number="Stock & traceability" />
              {access.canAny(QP.inspCreate) && (
                <Button size="xs" variant="default" onClick={() => setCreating(true)}>
                  New inspection
                </Button>
              )}
            </Group>
          </Group>
          {h.batches.length === 0 && <Empty>No quality status recorded for this lot yet.</Empty>}
          {h.batches.map((b) => {
            const can = (p: string) => access.can(p, b.site_id);
            return (
              <Card key={b.id} withBorder>
                <Group justify="space-between" align="flex-start">
                  <Stack gap={4}>
                    <Group gap="xs">
                      <Text fw={600}>
                        <PlantName siteId={b.site_id} />
                      </Text>
                      <QaBadge value={b.quality_status} size="md" />
                      <Text size="xs" c="dimmed">
                        inventory
                      </Text>
                      {b.inventory_status ? <QaBadge value={b.inventory_status} /> : '–'}
                      <QaBadge value={b.sync_status} />
                    </Group>
                    {b.status_reason && <Text size="sm">{b.status_reason}</Text>}
                    {b.pending_approval_id && (
                      <Text size="sm" c="orange">
                        A decision is waiting for approval (see Approvals).
                      </Text>
                    )}
                  </Stack>
                  <Group gap="xs">
                    {['failed', 'pending'].includes(b.sync_status) && can(QP.batchHold) && (
                      <Button
                        size="xs"
                        variant="light"
                        color="orange"
                        onClick={() =>
                          void run(
                            { path: `/batches/${b.lot_id}/resend`, body: { site_id: b.site_id } },
                            'Instruction sent to inventory again',
                          ).catch(() => undefined)
                        }
                      >
                        Resend to inventory
                      </Button>
                    )}
                    {batchActions(b, can).map((a) => (
                      <Button
                        key={a}
                        size="xs"
                        variant={['release', 'conditional-accept'].includes(a) ? 'filled' : 'light'}
                        color={a === 'reject' ? 'red' : undefined}
                        onClick={() => setDeciding({ batch: b, action: a })}
                      >
                        {actionTitle(a)}
                      </Button>
                    ))}
                  </Group>
                </Group>
                {b.plan_missing && (
                  <Alert color="orange" mt="xs">
                    No inspection plan matched this lot when it was received. Create an inspection
                    with an explicit plan, or assign a plan to the item or supplier.
                  </Alert>
                )}
              </Card>
            );
          })}
          <Tabs defaultValue="decisions" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="decisions">Decisions ({h.decisions.length})</Tabs.Tab>
              <Tabs.Tab value="inspections">Inspections ({h.inspections.length})</Tabs.Tab>
              <Tabs.Tab value="defects">Defects ({h.defects.length})</Tabs.Tab>
              <Tabs.Tab value="ncrs">NCR & CAPA ({h.ncrs.length + h.capas.length})</Tabs.Tab>
              <Tabs.Tab value="trace">Traceability</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="trace" pt="md">
              <BatchTraceability lotId={lotId} />
            </Tabs.Panel>
            <Tabs.Panel value="decisions" pt="md">
              {h.decisions.length === 0 ? (
                <Empty>No decisions yet.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>When</Table.Th>
                      <Table.Th>Decision</Table.Th>
                      <Table.Th>From → to</Table.Th>
                      <Table.Th>Reason</Table.Th>
                      <Table.Th>Inventory instruction</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {h.decisions.map((d) => (
                      <Table.Tr key={d.id}>
                        <Table.Td>{dateTime(d.decided_at)}</Table.Td>
                        <Table.Td>{label(d.decision)}</Table.Td>
                        <Table.Td>
                          {label(d.from_status ?? '–')} → {label(d.to_status)}
                        </Table.Td>
                        <Table.Td>{d.reason}</Table.Td>
                        <Table.Td>
                          <Group gap={4}>
                            <QaBadge value={d.instruction_status} size="xs" />
                            {d.inventory_target && (
                              <Text size="xs">→ {label(d.inventory_target)}</Text>
                            )}
                            {d.instruction_attempts > 1 && (
                              <Text size="xs" c="dimmed">
                                {d.instruction_attempts} attempts
                              </Text>
                            )}
                          </Group>
                          {d.instruction_error && (
                            <Text size="xs" c="red">
                              {d.instruction_error_code}: {d.instruction_error}
                            </Text>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="inspections" pt="md">
              {h.inspections.length === 0 ? (
                <Empty>No inspections.</Empty>
              ) : (
                <Table fz="sm" striped>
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
                        <Table.Td>{dateTime(i.completed_at ?? i.created_at)}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="defects" pt="md">
              {h.defects.length === 0 ? (
                <Empty>No defects.</Empty>
              ) : (
                <Table fz="sm" striped>
                  <Table.Tbody>
                    {h.defects.map((d) => (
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
            </Tabs.Panel>
            <Tabs.Panel value="ncrs" pt="md">
              <Stack>
                {h.ncrs.length === 0 && h.capas.length === 0 && <Empty>No non-conformances.</Empty>}
                {h.ncrs.map((n) => (
                  <Group key={n.id} gap="xs">
                    <NcrLink id={n.id} number={n.ncr_number} />
                    <Text size="sm">{n.title}</Text>
                    <QaBadge value={n.severity} size="xs" />
                    <QaBadge value={n.status} size="xs" />
                  </Group>
                ))}
                {h.capas.map((c) => (
                  <Group key={c.id} gap="xs">
                    <CapaLink id={c.id} number={c.capa_number} />
                    <Text size="sm">{c.title}</Text>
                    <QaBadge value={c.status} size="xs" />
                  </Group>
                ))}
              </Stack>
            </Tabs.Panel>
          </Tabs>
          {deciding && (
            <FormModal
              title={`${actionTitle(deciding.action)}: lot ${h.lot.lot_number}`}
              submitLabel="Decide"
              color={deciding.action === 'reject' ? 'red' : undefined}
              fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
              onSubmit={async (v) => {
                const result = (await submit({
                  path: `/batches/${deciding.batch.lot_id}/${deciding.action}`,
                  body: {
                    site_id: deciding.batch.site_id,
                    reason: v.reason,
                    inspection_id: deciding.batch.last_inspection_id,
                  },
                  version: deciding.batch.version,
                })) as { pending_approval?: boolean } | null;
                notifySuccess(
                  result?.pending_approval
                    ? 'Decision requested: it takes effect once approved'
                    : 'Decision recorded; inventory is updated shortly',
                );
              }}
              onClose={() => setDeciding(null)}
            >
              <Text size="sm" c="dimmed">
                The decision sets the lot&apos;s quality status; inventory then applies the matching
                stock status. Release, reject and rework may need approval by someone else.
              </Text>
            </FormModal>
          )}
          {creating && (
            <NewInspectionModal
              siteId={h.batches[0]?.site_id ?? null}
              initial={{
                item_id: h.lot.item_id,
                lot_id: h.lot.id,
                supplier_code: h.lot.supplier_code,
                purchase_order_reference: h.lot.purchase_order_reference,
              }}
              onClose={() => setCreating(false)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}
