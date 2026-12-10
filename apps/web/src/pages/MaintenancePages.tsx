/**
 * Maintenance Management (docs/DEV_SECTIONS/F-maintenance-management.md §3): overview, work
 * orders (list, create, detail with lifecycle, tasks, technicians and labour, spare parts,
 * findings, costs, history) and technician assignments. Preventive maintenance, breakdowns,
 * downtime, reports and configuration live in MaintenanceOpsPages.
 */
import { useState } from 'react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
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
import {
  CostEntryCategory,
  FindingSeverity,
  FindingType,
  ComponentCondition,
  ComponentDisposition,
  MaintenanceWorkOrderStatus,
  TaskType,
  WorkOrderCategory,
  type DowntimeEvent,
  type MaintenanceWorkOrderAction,
  type MaintenanceWorkOrderDetail,
  type WorkOrderTask,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import {
  useAssignments,
  useDowntime,
  useMaintenanceDashboard,
  useWorkOrder,
  useWorkOrderCosts,
  useWorkOrderHistory,
  useWorkOrderLabor,
  useWorkOrderParts,
  useReserveForWorkOrder,
  useWorkOrders,
} from '../api/maintenance';
import { describeError } from '../api/client';
import { useSession } from '../api/session';
import { notifyError, notifySuccess } from '../lib/forms';
import { AttachedDocuments } from '../components/AttachedDocuments';
import { InventoryItemPicker, LoadMore } from '../components/InventoryParts';
import { MachinePicker } from '../components/MachineParts';
import {
  AssignTechnicianPanel,
  BreakdownLink,
  DowntimeActions,
  DowntimeCard,
  DowntimeChangeModal,
  FailureCodePicker,
  MP,
  MachineLink,
  MntBadge,
  PriorityBadge,
  ProcedurePicker,
  RecordDowntimeModal,
  TeamPicker,
  WorkOrderLink,
  WorkOrderTypePicker,
  day,
  label,
  minutes,
  money,
  pct,
  useMntRun,
  type DowntimeChange,
} from '../components/MaintenanceParts';
import { PlantPicker } from '../components/Pickers';
import { InWorkflowNote } from '../components/InWorkflowNote';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  EmployeePicker,
  Empty,
  FormModal,
  PlantName,
  Stat,
  dateTime,
  type FieldSpec,
  type FieldValues,
} from '../components/WorkforceParts';

export function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}
export const opts = (values: readonly string[]) =>
  values.map((v) => ({ value: v, label: label(v) }));
const PRIORITIES = ['1', '2', '3', '4', '5'].map((p) => ({ value: p, label: `P${p}` }));

// -- overview ------------------------------------------------------------------------------------
export function MaintenanceDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [days, setDays] = useState('30');
  const dashboard = useMaintenanceDashboard(siteId, Number(days));
  const navigate = useNavigate();
  const d = dashboard.data;
  const toList = (search: Record<string, string>) =>
    void navigate({ to: '/maintenance/work-orders', search });
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Maintenance</Title>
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
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
        </Group>
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Stat label="Active work orders" value={d.active_work_orders} />
              <Stat
                label="Awaiting assignment"
                value={d.awaiting_assignment}
                color={d.awaiting_assignment ? 'yellow.8' : undefined}
              />
              <Stat label="In progress" value={d.in_progress} />
              <Stat
                label="Awaiting parts"
                value={d.awaiting_parts}
                color={d.awaiting_parts ? 'orange' : undefined}
              />
              <Stat
                label="Overdue work orders"
                value={d.overdue_work_orders}
                color={d.overdue_work_orders ? 'red' : undefined}
              />
              <Stat
                label="Open breakdowns"
                value={d.open_breakdowns}
                color={d.open_breakdowns ? 'red' : undefined}
              />
              <Stat label="Upcoming preventive" value={d.upcoming_preventive} hint="next 14 days" />
              <Stat
                label="Overdue preventive"
                value={d.overdue_preventive}
                color={d.overdue_preventive ? 'red' : undefined}
              />
              <Stat label="Machines under maintenance" value={d.machines_under_maintenance} />
              <Stat
                label="Downtime"
                value={minutes(d.downtime_minutes)}
                hint={`unplanned ${minutes(d.unplanned_downtime_minutes)}`}
              />
              <Stat
                label="Maintenance spend"
                value={d.expenditure === null ? 'hidden' : money(d.expenditure, d.currency_code)}
              />
              <Stat
                label="PM compliance"
                value={pct(d.pm_compliance_percent)}
                hint={`MTTR ${minutes(d.mttr_minutes)}`}
              />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Work orders by status
                </Text>
                {Object.keys(d.by_status).length === 0 && <Empty>No work orders.</Empty>}
                {Object.entries(d.by_status).map(([status, n]) => (
                  <Group
                    key={status}
                    justify="space-between"
                    style={{ cursor: 'pointer' }}
                    onClick={() => toList({ status })}
                  >
                    <MntBadge value={status} />
                    <Text size="sm" fw={600}>
                      {n}
                    </Text>
                  </Group>
                ))}
                <Text fw={600} mt="md" mb="xs">
                  Open by priority
                </Text>
                <Group>
                  {Object.entries(d.by_priority).map(([p, n]) => (
                    <Group key={p} gap={4}>
                      <PriorityBadge priority={Number(p)} />
                      <Text size="sm">{n}</Text>
                    </Group>
                  ))}
                </Group>
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Recent breakdowns
                </Text>
                {d.recent_breakdowns.length === 0 ? (
                  <Empty>No breakdowns in this period.</Empty>
                ) : (
                  <Table fz="sm" highlightOnHover>
                    <Table.Tbody>
                      {d.recent_breakdowns.map((b) => (
                        <Table.Tr key={b.id}>
                          <Table.Td style={{ whiteSpace: 'nowrap' }}>
                            <BreakdownLink id={b.id} number={b.breakdown_number} />
                          </Table.Td>
                          <Table.Td>
                            <MachineLink machine={b.machine} />
                          </Table.Td>
                          <Table.Td>{b.title}</Table.Td>
                          <Table.Td style={{ whiteSpace: 'nowrap', minWidth: 120 }}>
                            <Stack gap={4} align="flex-start">
                              <MntBadge value={b.severity} />
                              <MntBadge value={b.status} />
                            </Stack>
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Overdue work orders
              </Text>
              {d.overdue.length === 0 ? (
                <Empty>Nothing overdue.</Empty>
              ) : (
                <WorkOrderTable rows={d.overdue} />
              )}
            </Card>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- work orders ---------------------------------------------------------------------------------
type WoRow = Parameters<typeof WorkOrderTable>[0]['rows'][number];
export function WorkOrderTable({
  rows,
}: {
  rows: {
    id: string;
    wo_number: string;
    title: string;
    machine: Parameters<typeof MachineLink>[0]['machine'];
    category: string;
    priority: number;
    status: string;
    material_status: string;
    planned_start_at: string | null;
    planned_end_at: string | null;
    is_overdue: boolean;
    technicians: { id: string; display_name: string }[];
    site_id: string;
  }[];
}) {
  const navigate = useNavigate();
  return (
    <Table striped highlightOnHover fz="sm">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Number</Table.Th>
          <Table.Th>Title</Table.Th>
          <Table.Th>Machine</Table.Th>
          <Table.Th>Category</Table.Th>
          <Table.Th>Priority</Table.Th>
          <Table.Th>Planned</Table.Th>
          <Table.Th>Technicians</Table.Th>
          <Table.Th>Parts</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((w: WoRow) => (
          <Table.Tr
            key={w.id}
            style={{ cursor: 'pointer' }}
            onClick={() =>
              void navigate({
                to: '/maintenance/work-orders/$workOrderId',
                params: { workOrderId: w.id },
              })
            }
          >
            <Table.Td ff="monospace">{w.wo_number}</Table.Td>
            <Table.Td>{w.title}</Table.Td>
            <Table.Td>
              <MachineLink machine={w.machine} />
            </Table.Td>
            <Table.Td>{label(w.category)}</Table.Td>
            <Table.Td>
              <PriorityBadge priority={w.priority} />
            </Table.Td>
            <Table.Td>
              <Text size="sm" c={w.is_overdue ? 'red' : undefined}>
                {w.planned_end_at ? dateTime(w.planned_end_at) : '–'}
                {w.is_overdue ? ' · overdue' : ''}
              </Text>
            </Table.Td>
            <Table.Td>{w.technicians.map((t) => t.display_name).join(', ') || '–'}</Table.Td>
            <Table.Td>
              {w.material_status === 'none' ? '–' : <MntBadge value={w.material_status} />}
            </Table.Td>
            <Table.Td>
              <MntBadge value={w.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function WorkOrdersPage() {
  const search = useSearch({ strict: false }) as { status?: string };
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const [priority, setPriority] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [machineId, setMachineId] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const [overdue, setOverdue] = useState(false);
  const [unassigned, setUnassigned] = useState(false);
  const [text, setText] = useState('');
  const [q] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const access = useAccess();
  const list = useWorkOrders({
    siteId,
    status,
    priority,
    category,
    machineId,
    open: status ? null : open,
    overdue,
    unassigned,
    q,
  });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Maintenance work orders</Title>
        {access.canAny(MP.woCreate) && (
          <Button onClick={() => setCreating(true)}>New work order</Button>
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
        <MachinePicker label="Machine" siteId={siteId} value={machineId} onChange={setMachineId} />
        <Select
          label="Status"
          clearable
          data={opts(MaintenanceWorkOrderStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Priority"
          clearable
          data={PRIORITIES}
          value={priority}
          onChange={setPriority}
          w={110}
        />
        <Select
          label="Category"
          clearable
          data={opts(WorkOrderCategory.options)}
          value={category}
          onChange={setCategory}
        />
        <TextInput
          label="Search"
          placeholder="Number or title"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <Group>
        <Checkbox
          label="Open only"
          checked={open}
          disabled={Boolean(status)}
          onChange={(e) => setOpen(e.currentTarget.checked)}
        />
        <Checkbox
          label="Overdue"
          checked={overdue}
          onChange={(e) => setOverdue(e.currentTarget.checked)}
        />
        <Checkbox
          label="Unassigned"
          checked={unassigned}
          onChange={(e) => setUnassigned(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? <Empty>No work orders match.</Empty> : <WorkOrderTable rows={rows} />}
        <LoadMore query={list} />
      </QueryState>
      {creating && (
        <NewWorkOrderModal
          initial={{ site_id: siteId, machine_id: machineId }}
          onClose={() => setCreating(false)}
        />
      )}
    </Stack>
  );
}

/** Create a work order (draft, or submitted right away). */
export function NewWorkOrderModal({
  initial,
  onClose,
}: {
  initial: { site_id?: string | null; machine_id?: string | null };
  onClose: () => void;
}) {
  const { submit } = useMntRun();
  const navigate = useNavigate();
  const fields: FieldSpec[] = [
    {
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
    },
    {
      name: 'machine_id',
      label: 'Machine',
      kind: 'custom',
      required: true,
      render: (v, set, error, values) => (
        <MachinePicker
          label="Machine"
          withAsterisk
          siteId={(values.site_id as string) ?? null}
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    {
      name: 'work_order_type_id',
      label: 'Type',
      kind: 'custom',
      required: true,
      render: (v, set, error) => (
        <WorkOrderTypePicker
          label="Type"
          withAsterisk
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    { name: 'title', label: 'Title', kind: 'text', required: true },
    { name: 'description', label: 'Description', kind: 'textarea' },
    {
      name: 'priority',
      label: 'Priority (default from type)',
      kind: 'select',
      data: PRIORITIES,
      clearable: true,
    },
    { name: 'planned_start_at', label: 'Planned start', kind: 'datetime' },
    { name: 'planned_end_at', label: 'Planned end', kind: 'datetime' },
    { name: 'estimated_minutes', label: 'Estimated minutes', kind: 'number', min: 0 },
    {
      name: 'procedure_id',
      label: 'Procedure',
      kind: 'custom',
      render: (v, set, error) => (
        <ProcedurePicker
          label="Procedure"
          description="Its steps become the work order checklist"
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    {
      name: 'team_id',
      label: 'Team',
      kind: 'custom',
      render: (v, set, error, values) => (
        <TeamPicker
          label="Team"
          siteId={(values.site_id as string) ?? null}
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    { name: 'requires_shutdown', label: 'Requires machine shutdown', kind: 'switch' },
    { name: 'submit', label: 'Submit for approval right away', kind: 'switch' },
  ];
  return (
    <FormModal
      title="New maintenance work order"
      submitLabel="Create"
      fields={fields}
      initial={{ ...initial, submit: true, requires_shutdown: false }}
      onClose={onClose}
      onSubmit={async (v: FieldValues) => {
        const wo = (await submit(
          {
            path: '/work-orders',
            body: {
              ...v,
              priority: v.priority ? Number(v.priority) : null,
              submit: Boolean(v.submit),
              requires_shutdown: Boolean(v.requires_shutdown),
            },
          },
          'Work order created',
        )) as { id: string };
        void navigate({
          to: '/maintenance/work-orders/$workOrderId',
          params: { workOrderId: wo.id },
        });
      }}
    />
  );
}

// -- work order detail ---------------------------------------------------------------------------
const ACTION_PERMISSION: Record<MaintenanceWorkOrderAction, string> = {
  submit: MP.woCreate,
  approve: MP.woApprove,
  reject: MP.woApprove,
  plan: MP.woPlan,
  schedule: MP.woPlan,
  start: MP.woExecute,
  hold: MP.woExecute,
  resume: MP.woExecute,
  await_parts: MP.woExecute,
  complete: MP.woExecute,
  inspect: MP.woInspect,
  close: MP.woClose,
  reopen: MP.woReopen,
  cancel: MP.woPlan,
};
/** Actions that open a form before running. */
const FORM_ACTIONS = new Set([
  'plan',
  'schedule',
  'hold',
  'await_parts',
  'complete',
  'inspect',
  'reopen',
]);

function actionFields(action: string, wo: MaintenanceWorkOrderDetail): FieldSpec[] {
  switch (action) {
    case 'plan':
    case 'schedule':
      return [
        {
          name: 'planned_start_at',
          label: 'Planned start',
          kind: 'datetime',
          required: action === 'schedule',
        },
        {
          name: 'planned_end_at',
          label: 'Planned end',
          kind: 'datetime',
          required: action === 'schedule',
        },
        {
          name: 'team_id',
          label: 'Team',
          kind: 'custom',
          render: (v, set, error) => (
            <TeamPicker
              label="Team"
              siteId={wo.site_id}
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
      ];
    case 'hold':
      return [{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }];
    case 'await_parts':
    case 'reopen':
      return [{ name: 'reason', label: 'Reason', kind: 'textarea', required: action === 'reopen' }];
    case 'complete':
      return [
        { name: 'completion_notes', label: 'Work performed', kind: 'textarea', required: true },
        {
          name: 'problem_code_id',
          label: 'Problem',
          kind: 'custom',
          render: (v, set, error) => (
            <FailureCodePicker
              codeType="problem"
              label="Problem"
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        {
          name: 'cause_code_id',
          label: 'Cause',
          kind: 'custom',
          render: (v, set, error) => (
            <FailureCodePicker
              codeType="cause"
              label="Cause"
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        {
          name: 'remedy_code_id',
          label: 'Remedy',
          kind: 'custom',
          render: (v, set, error) => (
            <FailureCodePicker
              codeType="remedy"
              label="Remedy"
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        { name: 'unresolved_issues', label: 'Unresolved issues', kind: 'textarea' },
        { name: 'at', label: 'Completed at (default now)', kind: 'datetime' },
      ];
    case 'inspect':
      return [
        { name: 'passed', label: 'Inspection passed', kind: 'switch' },
        { name: 'inspection_notes', label: 'Inspection notes', kind: 'textarea' },
      ];
    default:
      return [];
  }
}

export function WorkOrderDetailPage() {
  const { workOrderId } = useParams({ strict: false }) as { workOrderId: string };
  const wo = useWorkOrder(workOrderId);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [form, setForm] = useState<string | null>(null);
  const [assigning, setAssigning] = useState(false);
  const [tab, setTab] = useState<string | null>('overview');
  const w = wo.data;
  const path = (action: string) => `/work-orders/${workOrderId}/${action.replaceAll('_', '-')}`;
  const allowed = w ? w.actions.filter((a) => access.can(ACTION_PERMISSION[a], w.site_id)) : [];
  return (
    <QueryState isLoading={wo.isLoading} error={wo.error}>
      {w && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {w.wo_number}
                </Title>
                <MntBadge value={w.status} size="md" />
                <PriorityBadge priority={w.priority} />
                {w.is_overdue && <MntBadge value="overdue" size="md" />}
              </Group>
              <Text size="lg">{w.title}</Text>
              <Group gap="xs">
                <MachineLink machine={w.machine} />
                <Text size="sm" c="dimmed">
                  · {w.work_order_type.code} · {label(w.category)} · source {label(w.source_type)}
                </Text>
                {w.breakdown && (
                  <BreakdownLink id={w.breakdown.id} number={w.breakdown.breakdown_number} />
                )}
              </Group>
            </div>
            <Group gap="xs">
              {access.can(MP.assign, w.site_id) &&
                [
                  'approved',
                  'planned',
                  'scheduled',
                  'assigned',
                  'in_progress',
                  'on_hold',
                  'awaiting_parts',
                ].includes(w.status) && (
                  <Button size="xs" variant="light" onClick={() => setAssigning(true)}>
                    Assign technician
                  </Button>
                )}
              <ActionBar
                actions={allowed}
                reasonRequired={['reject', 'cancel']}
                confirm={{ close: 'Close this work order? Costs and history become final.' }}
                skip={[...FORM_ACTIONS]}
                onAction={(a, reason) =>
                  run(
                    { path: path(a), body: { reason }, version: w.version },
                    `${w.wo_number}: ${label(a)} done`,
                  )
                }
              />
              {allowed
                .filter((a) => FORM_ACTIONS.has(a))
                .map((a) => (
                  <Button key={a} size="xs" variant="filled" onClick={() => setForm(a)}>
                    {label(a).replace(/^./, (c) => c.toUpperCase())}
                  </Button>
                ))}
            </Group>
          </Group>
          {w.status === 'submitted' && w.approval_engine === 'workflow' && <InWorkflowNote />}
          {w.hold_reason && (w.status === 'on_hold' || w.status === 'awaiting_parts') && (
            <Alert color="yellow">On hold: {w.hold_reason}</Alert>
          )}
          {w.open_downtime && (
            <Alert color="orange">
              The machine has open maintenance downtime for this work. The work order closes once
              the downtime has ended (verify the breakdown, or end the downtime).
            </Alert>
          )}
          <Tabs value={tab} onChange={setTab} keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="tasks">Tasks ({w.tasks.length})</Tabs.Tab>
              <Tabs.Tab value="labor">Technicians & labour</Tabs.Tab>
              <Tabs.Tab value="parts">Spare parts</Tabs.Tab>
              <Tabs.Tab value="findings">Findings & components</Tabs.Tab>
              {access.can(MP.dtRead, w.site_id) && <Tabs.Tab value="downtime">Downtime</Tabs.Tab>}
              {access.can(MP.costRead, w.site_id) && <Tabs.Tab value="costs">Costs</Tabs.Tab>}
              {access.can('organization.document.read', w.site_id) && (
                <Tabs.Tab value="documents">Documents</Tabs.Tab>
              )}
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="overview" pt="md">
              <WoOverview wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="tasks" pt="md">
              <WoTasks wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="labor" pt="md">
              <WoLabor wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="parts" pt="md">
              <WoParts wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="findings" pt="md">
              <WoFindings wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="downtime" pt="md">
              <WoDowntime wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="costs" pt="md">
              <WoCosts wo={w} />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="maintenance_work_order"
                entityId={w.id}
                siteId={w.site_id}
                metadata={{ wo_number: w.wo_number, machine_code: w.machine.machine_code }}
                hint="Photos, service reports, manuals and certificates for this work order. They also appear under Documents."
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <WoHistory id={w.id} />
            </Tabs.Panel>
          </Tabs>
          {form && (
            <FormModal
              title={`${label(form).replace(/^./, (c) => c.toUpperCase())} ${w.wo_number}`}
              submitLabel={label(form).replace(/^./, (c) => c.toUpperCase())}
              fields={actionFields(form, w)}
              initial={
                form === 'complete'
                  ? {
                      completion_notes: w.completion_notes ?? '',
                      problem_code_id: w.problem_code?.id ?? null,
                      cause_code_id: w.cause_code?.id ?? null,
                      remedy_code_id: w.remedy_code?.id ?? null,
                    }
                  : form === 'inspect'
                    ? { passed: true }
                    : {}
              }
              onClose={() => setForm(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: path(form),
                    body: form === 'inspect' ? { ...v, passed: Boolean(v.passed) } : v,
                    version: w.version,
                  },
                  `${w.wo_number}: ${label(form)} done`,
                )
              }
            />
          )}
          {assigning && (
            <Modal
              opened
              onClose={() => setAssigning(false)}
              title={`Assign technician · ${w.wo_number}`}
              size="lg"
              centered
            >
              <AssignTechnicianPanel wo={w} onDone={() => setAssigning(false)} />
            </Modal>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <Table withRowBorders={false} verticalSpacing={2} fz="sm">
      <Table.Tbody>
        {rows.map(([k, v]) => (
          <Table.Tr key={k}>
            <Table.Td c="dimmed" w={190}>
              {k}
            </Table.Td>
            <Table.Td>{v}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function WoOverview({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const access = useAccess();
  const [editing, setEditing] = useState(false);
  const { submit } = useMntRun();
  const editable =
    !['completed', 'closed', 'cancelled'].includes(wo.status) && access.can(MP.woPlan, wo.site_id);
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }}>
      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Planning</Text>
          {editable && (
            <Button size="xs" variant="default" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </Group>
        <Facts
          rows={[
            ['Plant', <PlantName key="p" siteId={wo.site_id} />],
            ['Type', `${wo.work_order_type.code} · ${wo.work_order_type.name}`],
            ['Team', wo.team ? `${wo.team.code} · ${wo.team.name}` : '–'],
            ['Planned', `${dateTime(wo.planned_start_at)} → ${dateTime(wo.planned_end_at)}`],
            ['Estimated', minutes(wo.estimated_minutes)],
            ['Actual', `${dateTime(wo.actual_start_at)} → ${dateTime(wo.actual_end_at)}`],
            ['Requires shutdown', wo.requires_shutdown ? 'yes' : 'no'],
            [
              'Approval / inspection',
              `${wo.requires_approval ? 'approval' : 'no approval'} · ${wo.requires_inspection ? 'inspection' : 'no inspection'}`,
            ],
            [
              'Required skills',
              wo.required_skills.map((s) => s.name ?? s.code ?? s.skill_id).join(', ') || '–',
            ],
            ['Spare parts', <MntBadge key="m" value={wo.material_status} />],
            ['Requested', dateTime(wo.requested_at)],
            ['Approved', dateTime(wo.approved_at)],
          ]}
        />
      </Card>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Work
        </Text>
        <Facts
          rows={[
            ['Description', wo.description ?? '–'],
            ['Instructions', wo.instructions ?? '–'],
            [
              'Problem',
              wo.problem_code ? `${wo.problem_code.code} · ${wo.problem_code.name}` : '–',
            ],
            ['Cause', wo.cause_code ? `${wo.cause_code.code} · ${wo.cause_code.name}` : '–'],
            ['Remedy', wo.remedy_code ? `${wo.remedy_code.code} · ${wo.remedy_code.name}` : '–'],
            ['Completion notes', wo.completion_notes ?? '–'],
            ['Unresolved issues', wo.unresolved_issues ?? '–'],
            ['Completed', dateTime(wo.completed_at)],
            [
              'Inspected',
              wo.inspected_at ? `${dateTime(wo.inspected_at)} · ${wo.inspection_notes ?? ''}` : '–',
            ],
            ['Closed', dateTime(wo.closed_at)],
            ['Reopened', String(wo.reopen_count)],
            ...(wo.cancel_reason
              ? ([['Cancel reason', wo.cancel_reason]] as [string, string][])
              : []),
          ]}
        />
      </Card>
      {editing && (
        <FormModal
          title={`Edit ${wo.wo_number}`}
          fields={[
            { name: 'title', label: 'Title', kind: 'text', required: true },
            { name: 'description', label: 'Description', kind: 'textarea' },
            { name: 'instructions', label: 'Instructions', kind: 'textarea' },
            { name: 'priority', label: 'Priority', kind: 'select', data: PRIORITIES },
            { name: 'estimated_minutes', label: 'Estimated minutes', kind: 'number', min: 0 },
            { name: 'requires_shutdown', label: 'Requires machine shutdown', kind: 'switch' },
          ]}
          initial={{
            title: wo.title,
            description: wo.description ?? '',
            instructions: wo.instructions ?? '',
            priority: String(wo.priority),
            estimated_minutes: wo.estimated_minutes ?? '',
            requires_shutdown: wo.requires_shutdown,
          }}
          onClose={() => setEditing(false)}
          onSubmit={(v) =>
            submit(
              {
                path: `/work-orders/${wo.id}`,
                method: 'PATCH',
                version: wo.version,
                body: {
                  title: v.title,
                  description: v.description,
                  instructions: v.instructions,
                  priority: v.priority ? Number(v.priority) : undefined,
                  estimated_minutes: v.estimated_minutes ?? null,
                  requires_shutdown: Boolean(v.requires_shutdown),
                },
              },
              'Work order updated',
            )
          }
        />
      )}
    </SimpleGrid>
  );
}

function taskRange(t: WorkOrderTask) {
  if (t.task_type !== 'measurement') return t.expected_value ?? '';
  const range = [t.min_value, t.max_value].every((x) => x !== null)
    ? `${t.min_value}–${t.max_value}`
    : t.min_value !== null
      ? `≥ ${t.min_value}`
      : t.max_value !== null
        ? `≤ ${t.max_value}`
        : '';
  return `${range} ${t.unit ?? ''}`.trim();
}

function WoTasks({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const access = useAccess();
  const { submit } = useMntRun();
  const [recording, setRecording] = useState<WorkOrderTask | null>(null);
  const [adding, setAdding] = useState(false);
  const canExecute =
    access.can(MP.woExecute, wo.site_id) &&
    ['in_progress', 'assigned', 'on_hold', 'awaiting_parts'].includes(wo.status);
  const canPlan =
    access.can(MP.woPlan, wo.site_id) && !['completed', 'closed', 'cancelled'].includes(wo.status);
  return (
    <Stack>
      {canPlan && (
        <Group justify="flex-end">
          <Button size="xs" variant="default" onClick={() => setAdding(true)}>
            Add task
          </Button>
        </Group>
      )}
      {wo.tasks.length === 0 ? (
        <Empty>No tasks. Add tasks or create the work order from a procedure.</Empty>
      ) : (
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>#</Table.Th>
              <Table.Th>Task</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Expected</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Result</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {wo.tasks.map((t) => (
              <Table.Tr key={t.id}>
                <Table.Td>{t.seq}</Table.Td>
                <Table.Td>
                  {t.description}
                  {t.is_mandatory && (
                    <Text span c="red" size="xs">
                      {' '}
                      *
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>{label(t.task_type)}</Table.Td>
                <Table.Td>{taskRange(t) || '–'}</Table.Td>
                <Table.Td>
                  <MntBadge value={t.status} />
                </Table.Td>
                <Table.Td>
                  {t.result && <MntBadge value={t.result} />} {t.measured_value ?? ''}{' '}
                  <Text span size="xs" c="dimmed">
                    {t.result_notes ?? ''}
                  </Text>
                </Table.Td>
                <Table.Td>
                  {canExecute && (
                    <Button size="xs" variant="light" onClick={() => setRecording(t)}>
                      Record
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {recording && (
        <FormModal
          title={`Task ${recording.seq}: ${recording.description}`}
          fields={[
            {
              name: 'status',
              label: 'Status',
              kind: 'select',
              data: ['done', 'skipped', 'not_applicable'],
              required: true,
            },
            ...(recording.task_type === 'measurement'
              ? ([
                  {
                    name: 'measured_value',
                    label: `Measured value ${recording.unit ?? ''}`,
                    kind: 'text',
                  },
                ] as FieldSpec[])
              : recording.task_type === 'check'
                ? ([
                    {
                      name: 'result',
                      label: 'Result',
                      kind: 'select',
                      data: ['pass', 'fail'],
                      clearable: true,
                    },
                  ] as FieldSpec[])
                : []),
            { name: 'result_notes', label: 'Notes', kind: 'textarea' },
          ]}
          initial={{ status: 'done' }}
          onClose={() => setRecording(null)}
          onSubmit={(v) =>
            submit(
              {
                path: `/work-order-tasks/${recording.id}/record`,
                body: v,
                version: recording.version,
              },
              'Task recorded',
            )
          }
        />
      )}
      {adding && (
        <FormModal
          title="Add task"
          fields={[
            { name: 'instruction', label: 'Task', kind: 'textarea', required: true },
            {
              name: 'step_type',
              label: 'Type',
              kind: 'select',
              data: TaskType.options,
              required: true,
            },
            { name: 'expected_value', label: 'Expected', kind: 'text' },
            { name: 'unit', label: 'Unit', kind: 'text' },
            { name: 'min_value', label: 'Minimum', kind: 'text' },
            { name: 'max_value', label: 'Maximum', kind: 'text' },
            { name: 'estimated_minutes', label: 'Estimated minutes', kind: 'number', min: 0 },
            { name: 'is_mandatory', label: 'Mandatory', kind: 'switch' },
          ]}
          initial={{ step_type: 'action', is_mandatory: true }}
          onClose={() => setAdding(false)}
          onSubmit={(v) =>
            submit(
              {
                path: `/work-orders/${wo.id}/tasks`,
                body: { tasks: [{ ...v, is_mandatory: Boolean(v.is_mandatory) }] },
              },
              'Task added',
            )
          }
        />
      )}
    </Stack>
  );
}

function WoLabor({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const labor = useWorkOrderLabor(wo.id);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [recording, setRecording] = useState(false);
  const [voiding, setVoiding] = useState<{ id: string; version: number } | null>(null);
  const l = labor.data;
  return (
    <Stack>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Technicians (assigned in Workforce)
        </Text>
        {wo.assignments.length === 0 ? (
          <Empty>No technician assigned yet.</Empty>
        ) : (
          <Table fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Technician</Table.Th>
                <Table.Th>Role</Table.Th>
                <Table.Th>Planned</Table.Th>
                <Table.Th>Accepted / arrived</Table.Th>
                <Table.Th>Actual</Table.Th>
                <Table.Th>Worked</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {wo.assignments.map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td>
                    {a.employee.display_name}{' '}
                    <Text span size="xs" c="dimmed">
                      {a.employee.employee_number}
                    </Text>
                  </Table.Td>
                  <Table.Td>{label(a.assignment_role)}</Table.Td>
                  <Table.Td>
                    {dateTime(a.planned_start_at)} → {dateTime(a.planned_end_at)}
                  </Table.Td>
                  <Table.Td>
                    {dateTime(a.accepted_at)} / {dateTime(a.arrived_at)}
                  </Table.Td>
                  <Table.Td>
                    {dateTime(a.actual_start_at)} → {dateTime(a.actual_end_at)}
                  </Table.Td>
                  <Table.Td>{minutes(a.worked_minutes)}</Table.Td>
                  <Table.Td>
                    <MntBadge value={a.status} />
                    {a.qualification_status && a.qualification_status !== 'qualified' && (
                      <MntBadge value={a.qualification_status} />
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {a.actions.map((x) => (
                        <Button
                          key={x}
                          size="xs"
                          variant="light"
                          onClick={() =>
                            void run(
                              { path: `/assignments/${a.id}/${x}`, body: {} },
                              `${label(x)} recorded`,
                            ).catch(() => undefined)
                          }
                        >
                          {x === 'accept' ? 'Accept' : 'Arrived'}
                        </Button>
                      ))}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <Text size="xs" c="dimmed" mt="xs">
          Start, pause and completion are recorded in Workforce (My work); completed assignments
          book their worked time here once.
        </Text>
      </Card>
      <QueryState isLoading={labor.isLoading} error={labor.error}>
        {l && (
          <Card withBorder>
            <Group justify="space-between" mb="xs">
              <Text fw={600}>
                Labour · planned {minutes(l.planned_minutes)} · actual {minutes(l.actual_minutes)}
              </Text>
              {access.can(MP.laborRecord, wo.site_id) &&
                !['draft', 'submitted', 'closed', 'cancelled'].includes(wo.status) && (
                  <Button size="xs" variant="default" onClick={() => setRecording(true)}>
                    Book labour
                  </Button>
                )}
            </Group>
            {l.entries.length === 0 ? (
              <Empty>No labour booked.</Empty>
            ) : (
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Date</Table.Th>
                    <Table.Th>Technician</Table.Th>
                    <Table.Th>Source</Table.Th>
                    <Table.Th>Time</Table.Th>
                    <Table.Th>Type</Table.Th>
                    <Table.Th>Cost</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {l.entries.map((e) => (
                    <Table.Tr key={e.id} style={{ opacity: e.status === 'voided' ? 0.5 : 1 }}>
                      <Table.Td>{day(e.work_date)}</Table.Td>
                      <Table.Td>{e.employee.display_name}</Table.Td>
                      <Table.Td>{label(e.source)}</Table.Td>
                      <Table.Td>{minutes(e.minutes)}</Table.Td>
                      <Table.Td>{label(e.labor_type)}</Table.Td>
                      <Table.Td>
                        {e.cost === null ? 'no rate' : money(e.cost, e.currency_code)}
                      </Table.Td>
                      <Table.Td>
                        <MntBadge value={e.status} />
                        {e.void_reason && (
                          <Text size="xs" c="dimmed">
                            {e.void_reason}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        {e.status === 'active' && access.can(MP.laborManage, wo.site_id) && (
                          <Button
                            size="xs"
                            variant="subtle"
                            color="red"
                            onClick={() => setVoiding({ id: e.id, version: e.version })}
                          >
                            Void
                          </Button>
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
        )}
      </QueryState>
      {recording && (
        <FormModal
          title="Book labour"
          fields={[
            {
              name: 'employee_id',
              label: 'Technician',
              kind: 'custom',
              required: true,
              render: (v, set, error) => (
                <EmployeePicker
                  label="Technician"
                  withAsterisk
                  siteId={wo.site_id}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            { name: 'work_date', label: 'Date', kind: 'date' },
            { name: 'started_at', label: 'From', kind: 'datetime' },
            { name: 'ended_at', label: 'To', kind: 'datetime' },
            { name: 'minutes', label: 'Or minutes', kind: 'number', min: 1 },
            { name: 'labor_type', label: 'Type', kind: 'select', data: ['regular', 'overtime'] },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          initial={{ labor_type: 'regular' }}
          onClose={() => setRecording(false)}
          onSubmit={(v) =>
            submit({ path: `/work-orders/${wo.id}/labor`, body: v }, 'Labour booked')
          }
        />
      )}
      {voiding && (
        <FormModal
          title="Void labour entry"
          color="red"
          submitLabel="Void"
          fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
          onClose={() => setVoiding(null)}
          onSubmit={(v) =>
            submit(
              { path: `/labor/${voiding.id}/void`, body: v, version: voiding.version },
              'Labour entry voided',
            )
          }
        />
      )}
    </Stack>
  );
}

function WoParts({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const parts = useWorkOrderParts(wo.id);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [adding, setAdding] = useState(false);
  const reserve = useReserveForWorkOrder();
  const navigate = useNavigate();
  const p = parts.data;
  const canPlan =
    access.can(MP.materialPlan, wo.site_id) &&
    !['completed', 'closed', 'cancelled'].includes(wo.status);
  // Still to reserve per item: required − open reservations − already consumed.
  const toReserve = (p?.summary ?? [])
    .map((s) => ({
      item_id: s.item.id,
      quantity: Number(s.required) - Number(s.reserved) - Math.max(Number(s.consumed), 0),
    }))
    .filter((l) => l.quantity > 0);
  const canReserve =
    canPlan && access.can('inventory.reservation.create', wo.site_id) && toReserve.length > 0;
  const reserveNow = async () => {
    try {
      const r = await reserve.mutateAsync({
        site_id: wo.site_id,
        reference_type: 'maintenance_work_order',
        reference_id: wo.id,
        reference_number: wo.wo_number,
        machine_id: wo.machine.id,
        priority: wo.priority,
        required_date: wo.planned_start_at ? wo.planned_start_at.slice(0, 10) : null,
        submit: true,
        lines: toReserve.map((l) => ({ item_id: l.item_id, quantity: String(l.quantity) })),
      });
      notifySuccess(`Reservation ${r.reservation_number} created in Inventory`);
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <QueryState isLoading={parts.isLoading} error={parts.error}>
      {p && (
        <Stack>
          <Group justify="space-between">
            <Group gap="xs">
              <Text fw={600}>Material status</Text>
              <MntBadge value={p.material_status} />
            </Group>
            <Group gap="xs">
              {canReserve && (
                <Button size="xs" loading={reserve.isPending} onClick={() => void reserveNow()}>
                  Reserve in Inventory
                </Button>
              )}
              {canPlan && (
                <Button size="xs" variant="default" onClick={() => setAdding(true)}>
                  Add spare part
                </Button>
              )}
            </Group>
          </Group>
          <Text size="xs" c="dimmed">
            Requirements are reserved and issued in Inventory (reference: this work order). Stock
            never moves from here; issued quantities and their value come back from Inventory.
          </Text>
          <Card withBorder>
            <Text fw={600} mb="xs">
              By item
            </Text>
            {p.summary.length === 0 ? (
              <Empty>No spare parts required.</Empty>
            ) : (
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Item</Table.Th>
                    <Table.Th ta="right">Required</Table.Th>
                    <Table.Th ta="right">Reserved</Table.Th>
                    <Table.Th ta="right">Shortage</Table.Th>
                    <Table.Th ta="right">Issued</Table.Th>
                    <Table.Th ta="right">Returned</Table.Th>
                    <Table.Th ta="right">Consumed</Table.Th>
                    <Table.Th ta="right">Value</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {p.summary.map((s) => (
                    <Table.Tr key={s.item.id}>
                      <Table.Td>
                        <Text span ff="monospace" size="sm">
                          {s.item.code}
                        </Text>{' '}
                        {s.item.name}
                      </Table.Td>
                      <Table.Td ta="right">
                        {s.required} {s.item.base_uom}
                      </Table.Td>
                      <Table.Td ta="right">{s.reserved}</Table.Td>
                      <Table.Td ta="right" c={Number(s.shortage) > 0 ? 'red' : undefined}>
                        {s.shortage}
                      </Table.Td>
                      <Table.Td ta="right">{s.issued}</Table.Td>
                      <Table.Td ta="right">{s.returned}</Table.Td>
                      <Table.Td ta="right">{s.consumed}</Table.Td>
                      <Table.Td ta="right">{s.value === null ? '–' : s.value}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Requirements
              </Text>
              {p.requirements.length === 0 ? (
                <Empty>None.</Empty>
              ) : (
                <Table fz="sm">
                  <Table.Tbody>
                    {p.requirements.map((r) => (
                      <Table.Tr key={r.id}>
                        <Table.Td>{r.line_no}</Table.Td>
                        <Table.Td>
                          {r.item.code} · {r.item.name}
                        </Table.Td>
                        <Table.Td>
                          {r.quantity} {r.uom}
                        </Table.Td>
                        <Table.Td>
                          {label(r.source)}
                          {r.is_emergency ? ' · emergency' : ''}
                        </Table.Td>
                        <Table.Td>
                          {canPlan && (
                            <Button
                              size="xs"
                              variant="subtle"
                              color="red"
                              onClick={() =>
                                void run(
                                  { path: `/spare-parts/${r.id}/remove`, body: {} },
                                  'Spare part removed',
                                ).catch(() => undefined)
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
            </Card>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Inventory reservations
              </Text>
              {p.reservations.length === 0 ? (
                <Empty>No reservation yet.</Empty>
              ) : (
                p.reservations.map((r) => (
                  <Group key={r.reservation_id} justify="space-between">
                    <Text
                      size="sm"
                      ff="monospace"
                      c="blue"
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        void navigate({
                          to: '/inventory/reservations/$reservationId',
                          params: { reservationId: r.reservation_id },
                        })
                      }
                    >
                      {r.reservation_number ?? r.reservation_id.slice(0, 8)}
                    </Text>
                    <Group gap={4}>
                      <MntBadge value={r.status} />
                      {r.has_shortage && <MntBadge value="shortage" />}
                    </Group>
                  </Group>
                ))
              )}
            </Card>
          </SimpleGrid>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Stock transactions
            </Text>
            {p.transactions.length === 0 ? (
              <Empty>Nothing issued yet.</Empty>
            ) : (
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>When</Table.Th>
                    <Table.Th>Movement</Table.Th>
                    <Table.Th>Item</Table.Th>
                    <Table.Th ta="right">Quantity</Table.Th>
                    <Table.Th ta="right">Value</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {p.transactions.map((t) => (
                    <Table.Tr key={t.id}>
                      <Table.Td>{dateTime(t.occurred_at)}</Table.Td>
                      <Table.Td ff="monospace">
                        {t.movement_number} {t.is_reversal ? '(reversal)' : ''}
                      </Table.Td>
                      <Table.Td>
                        {t.item.code} · {t.item.name}
                      </Table.Td>
                      <Table.Td ta="right">
                        {t.quantity} {t.uom}
                      </Table.Td>
                      <Table.Td ta="right">{t.value ?? '–'}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          {adding && (
            <FormModal
              title="Add spare part"
              fields={[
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
                { name: 'quantity', label: 'Quantity', kind: 'text', required: true },
                { name: 'uom', label: 'Unit (default: base unit)', kind: 'text' },
                { name: 'is_emergency', label: 'Emergency', kind: 'switch' },
                { name: 'notes', label: 'Notes', kind: 'textarea' },
              ]}
              onClose={() => setAdding(false)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/work-orders/${wo.id}/spare-parts`,
                    body: { ...v, is_emergency: Boolean(v.is_emergency) },
                  },
                  'Spare part added',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function WoFindings({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const access = useAccess();
  const { submit } = useMntRun();
  const [dialog, setDialog] = useState<'finding' | 'component' | 'comment' | null>(null);
  const canExecute =
    access.can(MP.woExecute, wo.site_id) && !['closed', 'cancelled'].includes(wo.status);
  return (
    <Stack>
      {canExecute && (
        <Group justify="flex-end">
          <Button size="xs" variant="default" onClick={() => setDialog('finding')}>
            Add finding
          </Button>
          <Button size="xs" variant="default" onClick={() => setDialog('component')}>
            Record component replacement
          </Button>
          <Button size="xs" variant="default" onClick={() => setDialog('comment')}>
            Comment
          </Button>
        </Group>
      )}
      <Card withBorder>
        <Text fw={600} mb="xs">
          Findings
        </Text>
        {wo.findings.length === 0 ? (
          <Empty>No findings.</Empty>
        ) : (
          <Table fz="sm">
            <Table.Tbody>
              {wo.findings.map((f) => (
                <Table.Tr key={f.id}>
                  <Table.Td>{dateTime(f.recorded_at)}</Table.Td>
                  <Table.Td>{label(f.finding_type)}</Table.Td>
                  <Table.Td>{f.severity ? <MntBadge value={f.severity} /> : '–'}</Table.Td>
                  <Table.Td>
                    {f.description}
                    {f.component ? ` · ${f.component}` : ''}
                    {f.failure_code ? ` · ${f.failure_code.code}` : ''}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Component replacements
        </Text>
        {wo.components.length === 0 ? (
          <Empty>No components replaced.</Empty>
        ) : (
          <Table fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Component</Table.Th>
                <Table.Th>Removed</Table.Th>
                <Table.Th>Installed</Table.Th>
                <Table.Th>Condition</Table.Th>
                <Table.Th>Disposition</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {wo.components.map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td>
                    {c.component} × {c.quantity}
                  </Table.Td>
                  <Table.Td>
                    {c.removed_item?.code ?? '–'} {c.removed_serial ? `SN ${c.removed_serial}` : ''}
                  </Table.Td>
                  <Table.Td>
                    {c.installed_item?.code ?? '–'}{' '}
                    {c.installed_serial ? `SN ${c.installed_serial}` : ''}
                  </Table.Td>
                  <Table.Td>{label(c.removed_condition)}</Table.Td>
                  <Table.Td>{label(c.disposition)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Comments
        </Text>
        {wo.comments.length === 0 ? (
          <Empty>No comments.</Empty>
        ) : (
          wo.comments.map((c) => (
            <Text key={c.id} size="sm">
              <Text span c="dimmed" size="xs">
                {dateTime(c.created_at)}
              </Text>{' '}
              {c.body}
            </Text>
          ))
        )}
      </Card>
      {dialog === 'finding' && (
        <FormModal
          title="Add finding"
          fields={[
            {
              name: 'finding_type',
              label: 'Type',
              kind: 'select',
              data: FindingType.options,
              required: true,
            },
            { name: 'description', label: 'Description', kind: 'textarea', required: true },
            {
              name: 'severity',
              label: 'Severity',
              kind: 'select',
              data: FindingSeverity.options,
              clearable: true,
            },
            { name: 'component', label: 'Component', kind: 'text' },
            {
              name: 'failure_code_id',
              label: 'Failure code',
              kind: 'custom',
              render: (v, set, error) => (
                <FailureCodePicker
                  codeType="problem"
                  label="Failure code"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
          ]}
          initial={{ finding_type: 'observation' }}
          onClose={() => setDialog(null)}
          onSubmit={(v) =>
            submit({ path: `/work-orders/${wo.id}/findings`, body: v }, 'Finding added')
          }
        />
      )}
      {dialog === 'component' && (
        <FormModal
          title="Component replacement"
          fields={[
            { name: 'component', label: 'Component', kind: 'text', required: true },
            {
              name: 'removed_item_id',
              label: 'Removed item',
              kind: 'custom',
              render: (v, set) => (
                <InventoryItemPicker
                  label="Removed item"
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            { name: 'removed_serial', label: 'Removed serial', kind: 'text' },
            {
              name: 'installed_item_id',
              label: 'Installed item',
              kind: 'custom',
              render: (v, set) => (
                <InventoryItemPicker
                  label="Installed item"
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            { name: 'installed_serial', label: 'Installed serial', kind: 'text' },
            { name: 'quantity', label: 'Quantity', kind: 'text' },
            {
              name: 'removed_condition',
              label: 'Condition of removed part',
              kind: 'select',
              data: ComponentCondition.options,
              required: true,
            },
            {
              name: 'disposition',
              label: 'Disposition',
              kind: 'select',
              data: ComponentDisposition.options,
            },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          initial={{ quantity: '1', disposition: 'scrap', removed_condition: 'worn' }}
          onClose={() => setDialog(null)}
          onSubmit={(v) =>
            submit(
              { path: `/work-orders/${wo.id}/component-replacements`, body: v },
              'Component replacement recorded',
            )
          }
        />
      )}
      {dialog === 'comment' && (
        <FormModal
          title="Comment"
          fields={[{ name: 'body', label: 'Comment', kind: 'textarea', required: true }]}
          onClose={() => setDialog(null)}
          onSubmit={(v) =>
            submit({ path: `/work-orders/${wo.id}/comments`, body: v }, 'Comment added')
          }
        />
      )}
    </Stack>
  );
}

function WoCosts({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const access = useAccess();
  const costs = useWorkOrderCosts(wo.id, access.can(MP.costRead, wo.site_id));
  const { run, submit } = useMntRun();
  const [recording, setRecording] = useState<{ adjusts?: string } | null>(null);
  const [estimating, setEstimating] = useState(false);
  const c = costs.data;
  const canRecord = access.can(MP.costRecord, wo.site_id) && wo.status !== 'cancelled';
  const canApprove = access.can(MP.costApprove, wo.site_id);
  return (
    <QueryState isLoading={costs.isLoading} error={costs.error}>
      {c && (
        <Stack>
          <Group justify="space-between">
            <Text fw={600}>
              Actual {money(c.actual_total, c.currency_code)} · estimated{' '}
              {money(c.estimated_total, c.currency_code)} · variance{' '}
              {money(c.variance, c.currency_code)}
            </Text>
            {canRecord && (
              <Group gap="xs">
                <Button size="xs" variant="default" onClick={() => setEstimating(true)}>
                  Set estimates
                </Button>
                <Button size="xs" variant="default" onClick={() => setRecording({})}>
                  Record cost
                </Button>
              </Group>
            )}
          </Group>
          {c.labor_minutes_without_rate > 0 && (
            <Alert color="yellow">
              {minutes(c.labor_minutes_without_rate)} of labour have no labour rate and are not
              costed. Add a labour rate under Maintenance settings.
            </Alert>
          )}
          {Number(c.pending_adjustments) !== 0 && (
            <Alert color="orange">
              Adjustments of {money(c.pending_adjustments, c.currency_code)} await approval by
              someone else.
            </Alert>
          )}
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Category</Table.Th>
                <Table.Th ta="right">Estimated</Table.Th>
                <Table.Th ta="right">Actual</Table.Th>
                <Table.Th ta="right">Variance</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {c.lines.map((l) => (
                <Table.Tr key={l.category}>
                  <Table.Td>{label(l.category)}</Table.Td>
                  <Table.Td ta="right">{money(l.estimated, c.currency_code)}</Table.Td>
                  <Table.Td ta="right">{money(l.actual, c.currency_code)}</Table.Td>
                  <Table.Td ta="right" c={Number(l.variance) > 0 ? 'red' : undefined}>
                    {money(l.variance, c.currency_code)}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Cost entries (external, consumables, adjustments)
            </Text>
            {c.entries.length === 0 ? (
              <Empty>No cost entries.</Empty>
            ) : (
              <Table fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Date</Table.Th>
                    <Table.Th>Category</Table.Th>
                    <Table.Th>Description</Table.Th>
                    <Table.Th ta="right">Amount</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {c.entries.map((e) => (
                    <Table.Tr key={e.id}>
                      <Table.Td>{day(e.incurred_on)}</Table.Td>
                      <Table.Td>{label(e.category)}</Table.Td>
                      <Table.Td>
                        {e.description}
                        {e.supplier ? ` · ${e.supplier}` : ''}
                        {e.adjusts_entry_id ? ' (adjustment)' : ''}
                      </Table.Td>
                      <Table.Td ta="right">{money(e.amount, e.currency_code)}</Table.Td>
                      <Table.Td>
                        <MntBadge value={e.status} />
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          {e.status === 'pending_approval' && e.approval_engine === 'workflow' && (
                            <InWorkflowNote compact />
                          )}
                          {e.status === 'pending_approval' &&
                            e.approval_engine !== 'workflow' &&
                            canApprove && (
                              <>
                                <Button
                                  size="xs"
                                  variant="light"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: `/cost-entries/${e.id}/approve`,
                                        body: {},
                                        version: e.version,
                                      },
                                      'Adjustment approved',
                                    ).catch(() => undefined)
                                  }
                                >
                                  Approve
                                </Button>
                                <Button
                                  size="xs"
                                  variant="light"
                                  color="red"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: `/cost-entries/${e.id}/reject`,
                                        body: {},
                                        version: e.version,
                                      },
                                      'Adjustment rejected',
                                    ).catch(() => undefined)
                                  }
                                >
                                  Reject
                                </Button>
                              </>
                            )}
                          {(e.status === 'recorded' || e.status === 'approved') &&
                            canRecord &&
                            !e.adjusts_entry_id && (
                              <Button
                                size="xs"
                                variant="subtle"
                                onClick={() => setRecording({ adjusts: e.id })}
                              >
                                Adjust
                              </Button>
                            )}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          {recording && (
            <FormModal
              title={recording.adjusts ? 'Adjust cost entry (needs approval)' : 'Record cost'}
              fields={[
                {
                  name: 'category',
                  label: 'Category',
                  kind: 'select',
                  data: CostEntryCategory.options,
                  required: true,
                },
                { name: 'description', label: 'Description', kind: 'text', required: true },
                {
                  name: 'amount',
                  label: recording.adjusts ? 'Amount (negative reduces)' : 'Amount',
                  kind: 'text',
                  required: true,
                },
                { name: 'supplier', label: 'Supplier / contractor', kind: 'text' },
                { name: 'external_reference', label: 'Invoice / reference', kind: 'text' },
                { name: 'incurred_on', label: 'Incurred on', kind: 'date' },
              ]}
              initial={{
                category: recording.adjusts
                  ? c.entries.find((e) => e.id === recording.adjusts)?.category
                  : 'contractor',
              }}
              onClose={() => setRecording(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/work-orders/${wo.id}/costs`,
                    body: { ...v, adjusts_entry_id: recording.adjusts ?? null },
                  },
                  'Cost recorded',
                )
              }
            />
          )}
          {estimating && (
            <FormModal
              title="Cost estimates"
              fields={c.lines.map((l) => ({
                name: l.category,
                label: label(l.category),
                kind: 'text' as const,
              }))}
              initial={Object.fromEntries(
                c.lines.map((l) => [l.category, l.estimated === '0' ? '' : l.estimated]),
              )}
              onClose={() => setEstimating(false)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/work-orders/${wo.id}/cost-estimates`,
                    method: 'PUT',
                    body: {
                      estimates: Object.entries(v)
                        .filter(([, amount]) => amount !== null && amount !== '')
                        .map(([category, amount]) => ({ category, amount })),
                    },
                  },
                  'Estimates saved',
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
 * Downtime of this work order: events linked to it and, for breakdown work, those of its
 * breakdown (the same set that keeps the work order from closing while one is open).
 */
function WoDowntime({ wo }: { wo: MaintenanceWorkOrderDetail }) {
  const access = useAccess();
  const [recording, setRecording] = useState(false);
  const [changing, setChanging] = useState<DowntimeChange | null>(null);
  const own = useDowntime({ workOrderId: wo.id });
  const viaBreakdown = useDowntime({
    breakdownId: wo.breakdown?.id ?? null,
    enabled: Boolean(wo.breakdown),
  });
  const byId = new Map<string, DowntimeEvent>();
  for (const q of [own, viaBreakdown]) {
    for (const d of q.data?.pages.flatMap((p) => p.items) ?? []) byId.set(d.id, d);
  }
  const events = [...byId.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
  const total = (planned: boolean) =>
    events.filter((d) => d.is_planned === planned).reduce((s, d) => s + d.minutes, 0);
  const open = events.filter((d) => d.status === 'open').length;
  const canRecord =
    access.can(MP.dtRecord, wo.site_id) && wo.status !== 'closed' && wo.status !== 'cancelled';
  return (
    <Stack>
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Stat label="Events" value={events.length} />
        <Stat label="Open" value={open} color={open > 0 ? 'red' : undefined} />
        <Stat label="Planned downtime" value={minutes(total(true))} />
        <Stat label="Unplanned downtime" value={minutes(total(false))} />
      </SimpleGrid>
      <Card withBorder>
        <Group justify="space-between" mb="sm">
          <Text fw={600}>Downtime events</Text>
          {canRecord && (
            <Button size="xs" onClick={() => setRecording(true)} disabled={open > 0}>
              Start downtime
            </Button>
          )}
        </Group>
        {canRecord && open > 0 && (
          <Text size="xs" c="dimmed" mb="sm">
            The machine is already down for this work: change the phase or end the open event.
          </Text>
        )}
        <QueryState
          isLoading={own.isLoading || (Boolean(wo.breakdown) && viaBreakdown.isLoading)}
          error={own.error ?? viaBreakdown.error}
        >
          {events.length === 0 ? (
            <Empty>
              No downtime recorded for this work order.
              {wo.requires_shutdown ? ' The work needs the machine shut down.' : ''}
            </Empty>
          ) : (
            events.map((d) => (
              <DowntimeCard
                key={d.id}
                d={d}
                actions={<DowntimeActions d={d} onChange={setChanging} />}
              />
            ))
          )}
          <LoadMore query={own} />
        </QueryState>
      </Card>
      {recording && <RecordDowntimeModal workOrder={wo} onClose={() => setRecording(false)} />}
      {changing && <DowntimeChangeModal change={changing} onClose={() => setChanging(null)} />}
    </Stack>
  );
}

function WoHistory({ id }: { id: string }) {
  const history = useWorkOrderHistory(id);
  return (
    <QueryState isLoading={history.isLoading} error={history.error}>
      {(history.data ?? []).length === 0 ? (
        <Empty>No transitions yet.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              <Table.Th>Action</Table.Th>
              <Table.Th>From → to</Table.Th>
              <Table.Th>By</Table.Th>
              <Table.Th>Reason</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(history.data ?? []).map((t) => (
              <Table.Tr key={t.id}>
                <Table.Td>{dateTime(t.occurred_at)}</Table.Td>
                <Table.Td>{label(t.action)}</Table.Td>
                <Table.Td>
                  {t.from_state ? label(t.from_state) : '–'} → <MntBadge value={t.to_state} />
                </Table.Td>
                <Table.Td>{String(t.actor.name ?? t.actor.type ?? '–')}</Table.Td>
                <Table.Td>{t.reason ?? ''}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

// -- technician assignments ----------------------------------------------------------------------
export function AssignmentsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [view, setView] = useState<'mine' | 'board' | 'unassigned'>('mine');
  const mine = useAssignments({ mine: true, status: 'planned,in_progress,paused' });
  const board = useAssignments({ siteId, status: 'planned,in_progress,paused' });
  const unassigned = useWorkOrders({ siteId, open: true, unassigned: true });
  const { run } = useMntRun();
  const navigate = useNavigate();
  const list = view === 'mine' ? mine : board;
  const byTech = new Map<string, NonNullable<typeof board.data>['items']>();
  for (const a of list.data?.items ?? []) {
    const key = `${a.employee.display_name} · ${a.employee.employee_number}`;
    byTech.set(key, [...(byTech.get(key) ?? []), a]);
  }
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Technician assignments</Title>
        <Group align="flex-end">
          <SegmentedControl
            value={view}
            onChange={(v) => setView(v as typeof view)}
            data={[
              { value: 'mine', label: 'My work' },
              { value: 'board', label: 'By technician' },
              { value: 'unassigned', label: 'Unassigned work' },
            ]}
          />
          {view !== 'mine' && (
            <PlantPicker
              label="Plant"
              placeholder="All plants"
              clearable
              value={siteId}
              onChange={setSiteId}
            />
          )}
        </Group>
      </Group>
      {view === 'unassigned' ? (
        <QueryState isLoading={unassigned.isLoading} error={unassigned.error}>
          {(unassigned.data?.pages.flatMap((p) => p.items) ?? []).length === 0 ? (
            <Empty>Every open work order has a technician.</Empty>
          ) : (
            <WorkOrderTable rows={unassigned.data?.pages.flatMap((p) => p.items) ?? []} />
          )}
          <LoadMore query={unassigned} />
        </QueryState>
      ) : (
        <QueryState isLoading={list.isLoading} error={list.error}>
          {byTech.size === 0 && (
            <Empty>
              {view === 'mine'
                ? 'No maintenance work assigned to you (your user must be linked to an employee).'
                : 'No open assignments.'}
            </Empty>
          )}
          {[...byTech.entries()].map(([tech, assignments]) => (
            <Card key={tech} withBorder>
              <Text fw={600} mb="xs">
                {tech}
              </Text>
              <Table fz="sm" highlightOnHover>
                <Table.Tbody>
                  {assignments.map((a) => (
                    <Table.Tr
                      key={a.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        void navigate({
                          to: '/maintenance/work-orders/$workOrderId',
                          params: { workOrderId: a.work_order_id },
                        })
                      }
                    >
                      <Table.Td>
                        <WorkOrderLink id={a.work_order_id} number={a.wo_number} />
                      </Table.Td>
                      <Table.Td>{label(a.assignment_role)}</Table.Td>
                      <Table.Td>
                        {dateTime(a.planned_start_at)} → {dateTime(a.planned_end_at)}
                      </Table.Td>
                      <Table.Td>
                        <MntBadge value={a.status} />
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          {a.actions.map((x) => (
                            <Button
                              key={x}
                              size="xs"
                              variant="light"
                              onClick={(e) => {
                                e.stopPropagation();
                                void run(
                                  { path: `/assignments/${a.id}/${x}`, body: {} },
                                  `${label(x)} recorded`,
                                ).catch(() => undefined);
                              }}
                            >
                              {x === 'accept' ? 'Accept' : 'Arrived'}
                            </Button>
                          ))}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          ))}
        </QueryState>
      )}
    </Stack>
  );
}
