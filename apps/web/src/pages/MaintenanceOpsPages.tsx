/**
 * Maintenance Management, second part (docs/DEV_SECTIONS/F-maintenance-management.md §3):
 * preventive plans, schedules and calendar; procedures; breakdowns, defects, RCA; downtime;
 * repair history; costs; reports; configuration.
 */
import { useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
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
  ActionType,
  BreakdownMilestone,
  BreakdownSeverity,
  FailureCodeType,
  FindingSeverity,
  Frequency,
  OperationalImpact,
  PlanStatus,
  RcaMethod,
  ReportSource,
  TaskType,
  TriggerType,
  WorkOrderCategory,
  type BreakdownDetail,
  type PmPlanDetail,
  type ProcedureStepInput,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import {
  REPORTS,
  toCsv,
  useBreakdown,
  useBreakdowns,
  useDefects,
  useDowntime,
  useFailureCodes,
  useLaborRates,
  useMaintenancePolicy,
  useMaintenanceReport,
  useOccurrences,
  useOverduePm,
  usePlan,
  usePlans,
  useProcedure,
  useProcedures,
  useTeams,
  useUpcoming,
  useWorkOrderTypes,
  type ReportName,
} from '../api/maintenance';
import { InventoryItemPicker, LoadMore } from '../components/InventoryParts';
import { MachinePicker } from '../components/MachineParts';
import {
  BreakdownLink,
  DowntimeActions,
  DowntimeCard,
  DowntimeChangeModal,
  FailureCodePicker,
  MP,
  MachineLink,
  MachineMaintenancePanel,
  MntBadge,
  PriorityBadge,
  ProcedurePicker,
  RecordDowntimeModal,
  WorkOrderLink,
  WorkOrderTypePicker,
  day,
  isoDay,
  label,
  minutes,
  money,
  pct,
  useMntRun,
  type DowntimeChange,
} from '../components/MaintenanceParts';
import { PlantPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { ENGINE_HINT, engineLabel, engineOptions } from '../lib/approval-engine';
import {
  ActionBar,
  EmployeePicker,
  Empty,
  FormModal,
  PlantName,
  dateTime,
  type FieldSpec,
} from '../components/WorkforceParts';
import { NewWorkOrderModal, opts, usePlantFilter } from './MaintenancePages';

const cap = (s: string) => label(s).replace(/^./, (c) => c.toUpperCase());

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

const plantField: FieldSpec = {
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
const machineField: FieldSpec = {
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
};
const codeField = (
  name: string,
  codeType: 'category' | 'problem' | 'cause' | 'remedy',
  title: string,
): FieldSpec => ({
  name,
  label: title,
  kind: 'custom',
  render: (v, set, error) => (
    <FailureCodePicker
      codeType={codeType}
      label={title}
      value={(v as string) ?? null}
      onChange={set}
      error={error}
    />
  ),
});

// -- preventive ----------------------------------------------------------------------------------
export function PreventivePage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [tab, setTab] = useState<string | null>('plans');
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Preventive maintenance</Title>
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
      </Group>
      <Tabs value={tab} onChange={setTab} keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="plans">Plans</Tabs.Tab>
          <Tabs.Tab value="upcoming">Upcoming</Tabs.Tab>
          <Tabs.Tab value="overdue">Overdue</Tabs.Tab>
          <Tabs.Tab value="calendar">Calendar</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="plans" pt="md">
          <PlansTab siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="upcoming" pt="md">
          <UpcomingTab siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="overdue" pt="md">
          <OverdueTab siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="calendar" pt="md">
          <CalendarTab siteId={siteId} />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function PlansTab({ siteId }: { siteId: string | null }) {
  const [status, setStatus] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [q] = useDebouncedValue(text, 250);
  const [creating, setCreating] = useState(false);
  const plans = usePlans({ siteId, status, q });
  const access = useAccess();
  const navigate = useNavigate();
  const { submit } = useMntRun();
  const rows = plans.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Group align="flex-end">
          <Select
            label="Status"
            clearable
            data={opts(PlanStatus.options)}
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
        {access.canAny(MP.pmManage) && <Button onClick={() => setCreating(true)}>New plan</Button>}
      </Group>
      <QueryState isLoading={plans.isLoading} error={plans.error}>
        {rows.length === 0 ? (
          <Empty>No preventive plans.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Plan</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Estimate</Table.Th>
                <Table.Th>Machines</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((p) => (
                <Table.Tr
                  key={p.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/maintenance/preventive/$planId',
                      params: { planId: p.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{p.plan_number}</Table.Td>
                  <Table.Td>
                    {p.code} · {p.name}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={p.site_id} />
                  </Table.Td>
                  <Table.Td>{p.work_order_type.code}</Table.Td>
                  <Table.Td>
                    <PriorityBadge priority={p.priority} />
                  </Table.Td>
                  <Table.Td>{minutes(p.estimated_minutes)}</Table.Td>
                  <Table.Td>{p.schedule_count}</Table.Td>
                  <Table.Td>
                    <MntBadge value={p.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={plans} />
      </QueryState>
      {creating && (
        <FormModal
          title="New preventive plan"
          submitLabel="Create"
          fields={[
            plantField,
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            { name: 'description', label: 'Description', kind: 'textarea' },
            {
              name: 'work_order_type_id',
              label: 'Work order type',
              kind: 'custom',
              required: true,
              render: (v, set, error) => (
                <WorkOrderTypePicker
                  label="Work order type"
                  withAsterisk
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'procedure_id',
              label: 'Procedure',
              kind: 'custom',
              render: (v, set, error) => (
                <ProcedurePicker
                  label="Procedure"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'priority',
              label: 'Priority',
              kind: 'select',
              data: ['1', '2', '3', '4', '5'],
              clearable: true,
            },
            { name: 'estimated_minutes', label: 'Estimated minutes', kind: 'number', min: 0 },
            { name: 'requires_shutdown', label: 'Requires machine shutdown', kind: 'switch' },
            {
              name: 'planned_downtime_minutes',
              label: 'Planned downtime (minutes)',
              kind: 'number',
              min: 0,
            },
          ]}
          initial={{ site_id: siteId }}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const plan = (await submit(
              {
                path: '/preventive-plans',
                body: {
                  ...v,
                  priority: v.priority ? Number(v.priority) : null,
                  requires_shutdown: Boolean(v.requires_shutdown),
                },
              },
              'Plan created (draft) — add machines and activate it',
            )) as { id: string };
            void navigate({ to: '/maintenance/preventive/$planId', params: { planId: plan.id } });
          }}
        />
      )}
    </Stack>
  );
}

function UpcomingTab({ siteId }: { siteId: string | null }) {
  const [days, setDays] = useState('30');
  const upcoming = useUpcoming({ siteId, days: Number(days) });
  return (
    <Stack>
      <SegmentedControl
        w={300}
        value={days}
        onChange={setDays}
        data={[
          { value: '7', label: '7 days' },
          { value: '30', label: '30 days' },
          { value: '90', label: '90 days' },
        ]}
      />
      <QueryState isLoading={upcoming.isLoading} error={upcoming.error}>
        {(upcoming.data?.items ?? []).length === 0 ? (
          <Empty>Nothing due in this horizon.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Due</Table.Th>
                <Table.Th>Plan</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Meter</Table.Th>
                <Table.Th>Work order</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(upcoming.data?.items ?? []).map((u) => (
                <Table.Tr key={`${u.schedule_id}-${u.due_on ?? u.due_meter}`}>
                  <Table.Td>
                    {u.due_on ? day(u.due_on) : '–'}{' '}
                    {u.projected && (
                      <Badge size="xs" variant="outline">
                        projected
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {u.plan.code} · {u.plan.name}
                  </Table.Td>
                  <Table.Td>
                    <MachineLink machine={u.machine} />
                  </Table.Td>
                  <Table.Td>
                    {u.due_meter ? `${u.current_meter ?? '?'} / ${u.due_meter}` : '–'}
                  </Table.Td>
                  <Table.Td>
                    {u.occurrence?.work_order ? (
                      <Group gap={4}>
                        <WorkOrderLink
                          id={u.occurrence.work_order.id}
                          number={u.occurrence.work_order.wo_number}
                        />
                        <MntBadge value={u.occurrence.work_order.status} />
                      </Group>
                    ) : (
                      '–'
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Stack>
  );
}

function OverdueTab({ siteId }: { siteId: string | null }) {
  const overdue = useOverduePm(siteId);
  const access = useAccess();
  const { submit } = useMntRun();
  const [skipping, setSkipping] = useState<string | null>(null);
  return (
    <QueryState isLoading={overdue.isLoading} error={overdue.error}>
      {(overdue.data?.items ?? []).length === 0 ? (
        <Empty>No overdue preventive maintenance.</Empty>
      ) : (
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Due</Table.Th>
              <Table.Th>Window</Table.Th>
              <Table.Th>Plan</Table.Th>
              <Table.Th>Machine</Table.Th>
              <Table.Th>Work order</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(overdue.data?.items ?? []).map((o) => (
              <Table.Tr key={o.id}>
                <Table.Td c="red">{o.due_on ? day(o.due_on) : `@ ${o.due_meter}`}</Table.Td>
                <Table.Td>
                  {day(o.window_start)} – {day(o.window_end)}
                </Table.Td>
                <Table.Td>
                  {o.plan.code} · {o.plan.name}
                </Table.Td>
                <Table.Td>
                  <MachineLink machine={o.machine} />
                </Table.Td>
                <Table.Td>
                  {o.work_order && (
                    <Group gap={4}>
                      <WorkOrderLink id={o.work_order.id} number={o.work_order.wo_number} />
                      <MntBadge value={o.work_order.status} />
                    </Group>
                  )}
                </Table.Td>
                <Table.Td>
                  {access.can(MP.pmManage, o.machine.site_id) && (
                    <Button
                      size="xs"
                      variant="subtle"
                      color="red"
                      onClick={() => setSkipping(o.id)}
                    >
                      Skip
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {skipping && (
        <FormModal
          title="Skip this occurrence"
          color="red"
          submitLabel="Skip"
          fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
          onClose={() => setSkipping(null)}
          onSubmit={(v) =>
            submit({ path: `/occurrences/${skipping}/skip`, body: v }, 'Occurrence skipped')
          }
        />
      )}
    </QueryState>
  );
}

/** Month grid of due occurrences (generated) and projected due dates. */
function CalendarTab({ siteId }: { siteId: string | null }) {
  const [month, setMonth] = useState(() => isoDay().slice(0, 7));
  const first = new Date(`${month}-01T00:00:00`);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const occurrences = useOccurrences({ siteId, from: iso(first), to: iso(last) });
  const daysAhead = Math.max(
    1,
    Math.min(366, Math.ceil((last.getTime() - Date.now()) / 86_400_000) + 1),
  );
  const upcoming = useUpcoming({ siteId, days: daysAhead });
  const byDay = new Map<string, { key: string; text: string; status: string; woId?: string }[]>();
  for (const o of occurrences.data?.pages.flatMap((p) => p.items) ?? []) {
    if (!o.due_on) continue;
    byDay.set(o.due_on, [
      ...(byDay.get(o.due_on) ?? []),
      {
        key: o.id,
        text: `${o.machine.machine_code} · ${o.plan.code}`,
        status: o.is_overdue && o.status === 'open' ? 'overdue' : o.status,
        woId: o.work_order?.id,
      },
    ]);
  }
  for (const u of upcoming.data?.items ?? []) {
    if (!u.projected || !u.due_on || !u.due_on.startsWith(month)) continue;
    byDay.set(u.due_on, [
      ...(byDay.get(u.due_on) ?? []),
      {
        key: `${u.schedule_id}-p`,
        text: `${u.machine.machine_code} · ${u.plan.code}`,
        status: 'planned',
      },
    ]);
  }
  const navigate = useNavigate();
  const lead = (first.getDay() + 6) % 7;
  const cells = [
    ...Array(lead).fill(null),
    ...Array.from({ length: last.getDate() }, (_, i) => i + 1),
  ];
  const shift = (n: number) => {
    const d = new Date(first.getFullYear(), first.getMonth() + n, 1);
    setMonth(iso(d).slice(0, 7));
  };
  return (
    <Stack>
      <Group>
        <Button size="xs" variant="default" onClick={() => shift(-1)}>
          ‹
        </Button>
        <Text fw={600}>
          {first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
        </Text>
        <Button size="xs" variant="default" onClick={() => shift(1)}>
          ›
        </Button>
      </Group>
      <QueryState isLoading={occurrences.isLoading} error={occurrences.error}>
        <SimpleGrid cols={7} spacing={4}>
          {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
            <Text key={d} size="xs" c="dimmed" ta="center">
              {d}
            </Text>
          ))}
          {cells.map((n, i) => {
            const key = n ? `${month}-${String(n).padStart(2, '0')}` : `x${i}`;
            return (
              <Card key={key} withBorder padding={4} mih={80}>
                {n && (
                  <Stack gap={2}>
                    <Text size="xs" fw={600}>
                      {n}
                    </Text>
                    {(byDay.get(key) ?? []).map((e) => (
                      <Badge
                        key={e.key}
                        size="xs"
                        variant={e.status === 'planned' ? 'outline' : 'light'}
                        color={
                          e.status === 'overdue' || e.status === 'missed'
                            ? 'red'
                            : e.status === 'completed'
                              ? 'teal'
                              : 'blue'
                        }
                        style={{ cursor: e.woId ? 'pointer' : undefined, textTransform: 'none' }}
                        onClick={() =>
                          e.woId &&
                          void navigate({
                            to: '/maintenance/work-orders/$workOrderId',
                            params: { workOrderId: e.woId },
                          })
                        }
                      >
                        {e.text}
                      </Badge>
                    ))}
                  </Stack>
                )}
              </Card>
            );
          })}
        </SimpleGrid>
      </QueryState>
      <Text size="xs" c="dimmed">
        Outlined: projected due date (no work order yet). Work orders are generated by the scheduler
        once the plan's lead time is reached.
      </Text>
    </Stack>
  );
}

const SCHEDULE_FIELDS: FieldSpec[] = [
  {
    name: 'trigger_type',
    label: 'Trigger',
    kind: 'select',
    data: TriggerType.options,
    required: true,
  },
  {
    name: 'frequency',
    label: 'Frequency',
    kind: 'select',
    data: Frequency.options,
    clearable: true,
  },
  { name: 'interval_count', label: 'Every (count)', kind: 'number', min: 1 },
  { name: 'start_on', label: 'First due date (anchor)', kind: 'date' },
  {
    name: 'basis',
    label: 'Basis',
    kind: 'select',
    data: ['fixed', 'floating'],
    description: 'Floating: next due counts from the last completion',
  },
  { name: 'meter_id', label: 'Meter id (meter triggers)', kind: 'text' },
  { name: 'meter_interval', label: 'Meter interval', kind: 'text' },
  { name: 'meter_lead', label: 'Generate this much before (meter)', kind: 'text' },
  { name: 'meter_tolerance', label: 'Meter tolerance', kind: 'text' },
  { name: 'last_completed_meter', label: 'Meter at last maintenance', kind: 'text' },
  { name: 'tolerance_before_days', label: 'Tolerance before (days)', kind: 'number', min: 0 },
  { name: 'tolerance_after_days', label: 'Tolerance after (days)', kind: 'number', min: 0 },
  { name: 'lead_days', label: 'Generate days ahead', kind: 'number', min: 0 },
];

export function PlanDetailPage() {
  const { planId } = useParams({ strict: false }) as { planId: string };
  const plan = usePlan(planId);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [dialog, setDialog] = useState<'schedule' | 'parts' | 'edit' | null>(null);
  const p = plan.data;
  const canManage = p ? access.can(MP.pmManage, p.site_id) : false;
  const planActions = (x: PmPlanDetail) =>
    x.status === 'draft' || x.status === 'suspended'
      ? ['activate', 'retire']
      : x.status === 'active'
        ? ['suspend', 'retire']
        : [];
  return (
    <QueryState isLoading={plan.isLoading} error={plan.error}>
      {p && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2}>
                  {p.code} · {p.name}
                </Title>
                <MntBadge value={p.status} size="md" />
              </Group>
              <Text size="sm" c="dimmed">
                {p.plan_number} · <PlantName siteId={p.site_id} /> · {p.work_order_type.code}
              </Text>
            </div>
            {canManage && (
              <Group gap="xs">
                <Button size="xs" variant="default" onClick={() => setDialog('edit')}>
                  Edit
                </Button>
                <Button size="xs" variant="default" onClick={() => setDialog('parts')}>
                  Spare parts
                </Button>
                <Button size="xs" variant="default" onClick={() => setDialog('schedule')}>
                  Add machine
                </Button>
                <ActionBar
                  actions={planActions(p)}
                  reasonRequired={['retire']}
                  onAction={(a) =>
                    run(
                      { path: `/preventive-plans/${p.id}/${a}`, body: {}, version: p.version },
                      `Plan ${label(a)}d`,
                    )
                  }
                />
              </Group>
            )}
          </Group>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Description', p.description ?? '–'],
                  ['Procedure', p.procedure ? `${p.procedure.code} · ${p.procedure.name}` : '–'],
                  ['Priority', <PriorityBadge key="p" priority={p.priority} />],
                  ['Estimate', minutes(p.estimated_minutes)],
                  [
                    'Shutdown',
                    p.requires_shutdown ? `yes · ${minutes(p.planned_downtime_minutes)}` : 'no',
                  ],
                  [
                    'Required skills',
                    p.required_skills.map((s) => s.name ?? s.code ?? s.skill_id).join(', ') || '–',
                  ],
                ]}
              />
            </Card>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Spare parts per occurrence
              </Text>
              {p.parts.length === 0 ? (
                <Empty>None.</Empty>
              ) : (
                p.parts.map((x) => (
                  <Text key={x.id} size="sm">
                    {x.item.code} · {x.item.name} — {x.quantity} {x.uom}
                  </Text>
                ))
              )}
            </Card>
          </SimpleGrid>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Machines and schedules
            </Text>
            {p.schedules.length === 0 ? (
              <Empty>No machine scheduled yet.</Empty>
            ) : (
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Machine</Table.Th>
                    <Table.Th>Recurrence</Table.Th>
                    <Table.Th>Next due</Table.Th>
                    <Table.Th>Last done</Table.Th>
                    <Table.Th>Open</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {p.schedules.map((s) => (
                    <Table.Tr key={s.id}>
                      <Table.Td>
                        <MachineLink machine={s.machine} />
                      </Table.Td>
                      <Table.Td>
                        {s.trigger_type !== 'meter' && s.frequency
                          ? `every ${s.interval_count ?? 1} ${label(s.frequency)} (${s.basis})`
                          : ''}
                        {s.trigger_type !== 'calendar' && s.meter_interval
                          ? ` every ${s.meter_interval} ${s.meter?.unit ?? ''} ${s.meter?.code ?? ''}`
                          : ''}
                      </Table.Td>
                      <Table.Td>
                        {s.next_due_on ? day(s.next_due_on) : ''}
                        {s.next_due_meter
                          ? ` @ ${s.next_due_meter} (now ${s.meter?.lifetime_value ?? '?'})`
                          : ''}
                      </Table.Td>
                      <Table.Td>
                        {dateTime(s.last_completed_at)}{' '}
                        {s.last_completed_meter ? `@ ${s.last_completed_meter}` : ''}
                      </Table.Td>
                      <Table.Td>
                        {s.open_occurrence?.work_order && (
                          <Group gap={4}>
                            <WorkOrderLink
                              id={s.open_occurrence.work_order.id}
                              number={s.open_occurrence.work_order.wo_number}
                            />
                            {s.open_occurrence.is_overdue && <MntBadge value="overdue" />}
                          </Group>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <MntBadge value={s.status} />
                      </Table.Td>
                      <Table.Td>
                        {canManage && (
                          <Group gap={4}>
                            {s.status === 'active' &&
                              !s.open_occurrence &&
                              p.status === 'active' && (
                                <Button
                                  size="xs"
                                  variant="light"
                                  onClick={() =>
                                    void run(
                                      { path: `/schedules/${s.id}/generate`, body: {} },
                                      'Work order generated',
                                    ).catch(() => undefined)
                                  }
                                >
                                  Generate now
                                </Button>
                              )}
                            <Button
                              size="xs"
                              variant="subtle"
                              onClick={() =>
                                void run(
                                  {
                                    path: `/schedules/${s.id}/${s.status === 'active' ? 'suspend' : 'resume'}`,
                                    body: {},
                                    version: s.version,
                                  },
                                  `Schedule ${s.status === 'active' ? 'suspended' : 'resumed'}`,
                                ).catch(() => undefined)
                              }
                            >
                              {s.status === 'active' ? 'Suspend' : 'Resume'}
                            </Button>
                          </Group>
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
              Recent occurrences
            </Text>
            {p.recent_occurrences.length === 0 ? (
              <Empty>None generated yet.</Empty>
            ) : (
              <Table fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Due</Table.Th>
                    <Table.Th>Machine</Table.Th>
                    <Table.Th>Trigger</Table.Th>
                    <Table.Th>Work order</Table.Th>
                    <Table.Th>Completed</Table.Th>
                    <Table.Th>Status</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {p.recent_occurrences.map((o) => (
                    <Table.Tr key={o.id}>
                      <Table.Td>{o.due_on ? day(o.due_on) : `@ ${o.due_meter}`}</Table.Td>
                      <Table.Td>{o.machine.machine_code}</Table.Td>
                      <Table.Td>{label(o.trigger_reason)}</Table.Td>
                      <Table.Td>
                        {o.work_order && (
                          <WorkOrderLink id={o.work_order.id} number={o.work_order.wo_number} />
                        )}
                      </Table.Td>
                      <Table.Td>{dateTime(o.completed_at)}</Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          <MntBadge
                            value={o.is_overdue && o.status === 'open' ? 'overdue' : o.status}
                          />
                          {o.compliance && <MntBadge value={o.compliance} />}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
          {dialog === 'schedule' && (
            <FormModal
              title="Schedule a machine"
              fields={[
                {
                  name: 'machine_id',
                  label: 'Machine',
                  kind: 'custom',
                  required: true,
                  render: (v, set, error) => (
                    <MachinePicker
                      label="Machine"
                      withAsterisk
                      siteId={p.site_id}
                      value={(v as string) ?? null}
                      onChange={set}
                      error={error}
                    />
                  ),
                },
                ...SCHEDULE_FIELDS,
              ]}
              initial={{
                trigger_type: 'calendar',
                frequency: 'monthly',
                interval_count: 1,
                basis: 'fixed',
                start_on: isoDay(7),
              }}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/preventive-plans/${p.id}/schedules`,
                    body: Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null)),
                  },
                  'Machine scheduled',
                )
              }
            />
          )}
          {dialog === 'parts' && <PlanPartsModal plan={p} onClose={() => setDialog(null)} />}
          {dialog === 'edit' && (
            <FormModal
              title={`Edit ${p.code}`}
              fields={[
                { name: 'name', label: 'Name', kind: 'text', required: true },
                { name: 'description', label: 'Description', kind: 'textarea' },
                {
                  name: 'procedure_id',
                  label: 'Procedure',
                  kind: 'custom',
                  render: (v, set) => (
                    <ProcedurePicker
                      label="Procedure"
                      value={(v as string) ?? null}
                      onChange={set}
                    />
                  ),
                },
                {
                  name: 'priority',
                  label: 'Priority',
                  kind: 'select',
                  data: ['1', '2', '3', '4', '5'],
                },
                { name: 'estimated_minutes', label: 'Estimated minutes', kind: 'number', min: 0 },
                { name: 'requires_shutdown', label: 'Requires shutdown', kind: 'switch' },
                {
                  name: 'planned_downtime_minutes',
                  label: 'Planned downtime (minutes)',
                  kind: 'number',
                  min: 0,
                },
              ]}
              initial={{
                name: p.name,
                description: p.description ?? '',
                procedure_id: p.procedure?.id ?? null,
                priority: String(p.priority),
                estimated_minutes: p.estimated_minutes ?? '',
                requires_shutdown: p.requires_shutdown,
                planned_downtime_minutes: p.planned_downtime_minutes ?? '',
              }}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/preventive-plans/${p.id}`,
                    method: 'PATCH',
                    version: p.version,
                    body: {
                      ...v,
                      priority: v.priority ? Number(v.priority) : undefined,
                      requires_shutdown: Boolean(v.requires_shutdown),
                    },
                  },
                  'Plan updated',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function PlanPartsModal({ plan, onClose }: { plan: PmPlanDetail; onClose: () => void }) {
  const [lines, setLines] = useState(
    plan.parts.map((x) => ({
      key: x.id,
      item_id: x.item.id as string | null,
      label: `${x.item.code} · ${x.item.name}`,
      quantity: x.quantity,
    })),
  );
  const { submit } = useMntRun();
  return (
    <FormModal
      title="Spare parts per occurrence"
      fields={[]}
      onClose={onClose}
      onSubmit={() =>
        submit(
          {
            path: `/preventive-plans/${plan.id}/parts`,
            method: 'PUT',
            version: plan.version,
            body: {
              parts: lines
                .filter((l) => l.item_id)
                .map((l) => ({ item_id: l.item_id, quantity: l.quantity })),
            },
          },
          'Spare parts saved',
        )
      }
    >
      {lines.map((l, i) => (
        <Group key={l.key} align="flex-end">
          <InventoryItemPicker
            label="Item"
            style={{ flex: 1 }}
            value={l.item_id}
            selectedLabel={l.label}
            onChange={(v) => setLines((s) => s.map((x, j) => (j === i ? { ...x, item_id: v } : x)))}
          />
          <TextInput
            label="Quantity"
            w={110}
            value={l.quantity}
            onChange={(e) => {
              const v = e.currentTarget.value;
              setLines((s) => s.map((x, j) => (j === i ? { ...x, quantity: v } : x)));
            }}
          />
          <Button
            variant="subtle"
            color="red"
            onClick={() => setLines((s) => s.filter((_, j) => j !== i))}
          >
            Remove
          </Button>
        </Group>
      ))}
      <Button
        variant="default"
        onClick={() =>
          setLines((s) => [
            ...s,
            { key: String(Date.now()), item_id: null, label: '', quantity: '1' },
          ])
        }
      >
        Add line
      </Button>
    </FormModal>
  );
}

// -- procedures ----------------------------------------------------------------------------------
export function ProceduresPage() {
  const procedures = useProcedures(null);
  const access = useAccess();
  const navigate = useNavigate();
  const { submit } = useMntRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Maintenance procedures</Title>
        {access.canAny(MP.pmManage) && (
          <Button onClick={() => setCreating(true)}>New procedure</Button>
        )}
      </Group>
      <QueryState isLoading={procedures.isLoading} error={procedures.error}>
        {(procedures.data?.items ?? []).length === 0 ? (
          <Empty>
            No procedures. A procedure is a reusable checklist for plans and work orders.
          </Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Revision</Table.Th>
                <Table.Th>Steps</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(procedures.data?.items ?? []).map((p) => (
                <Table.Tr
                  key={p.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/maintenance/procedures/$procedureId',
                      params: { procedureId: p.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{p.code}</Table.Td>
                  <Table.Td>{p.name}</Table.Td>
                  <Table.Td>{p.revision}</Table.Td>
                  <Table.Td>{p.step_count}</Table.Td>
                  <Table.Td>
                    <MntBadge value={p.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New procedure"
          fields={[
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            { name: 'description', label: 'Description', kind: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const p = (await submit({ path: '/procedures', body: v }, 'Procedure created')) as {
              id: string;
            };
            void navigate({
              to: '/maintenance/procedures/$procedureId',
              params: { procedureId: p.id },
            });
          }}
        />
      )}
    </Stack>
  );
}

interface StepDraft {
  key: string;
  instruction: string;
  step_type: string;
  expected_value: string;
  unit: string;
  min_value: string;
  max_value: string;
  is_mandatory: boolean;
}

export function ProcedureDetailPage() {
  const { procedureId } = useParams({ strict: false }) as { procedureId: string };
  const procedure = useProcedure(procedureId);
  const access = useAccess();
  const { run } = useMntRun();
  const [steps, setSteps] = useState<StepDraft[] | null>(null);
  const p = procedure.data;
  const canManage = access.canAny(MP.pmManage);
  const edit = () =>
    p &&
    setSteps(
      p.steps.map((s) => ({
        key: s.id,
        instruction: s.instruction,
        step_type: s.step_type,
        expected_value: s.expected_value ?? '',
        unit: s.unit ?? '',
        min_value: s.min_value ?? '',
        max_value: s.max_value ?? '',
        is_mandatory: s.is_mandatory,
      })),
    );
  const save = async () => {
    if (!p || !steps) return;
    const body: ProcedureStepInput[] = steps.map((s) => ({
      instruction: s.instruction,
      step_type: s.step_type as ProcedureStepInput['step_type'],
      expected_value: s.expected_value || null,
      unit: s.unit || null,
      min_value: s.min_value || null,
      max_value: s.max_value || null,
      is_mandatory: s.is_mandatory,
    }));
    await run(
      {
        path: `/procedures/${p.id}/steps`,
        method: 'PUT',
        version: p.version,
        body: { steps: body },
      },
      'Steps saved',
    );
    setSteps(null);
  };
  const set = (i: number, patch: Partial<StepDraft>) =>
    setSteps((s) => (s ?? []).map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <QueryState isLoading={procedure.isLoading} error={procedure.error}>
      {p && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Group gap="xs">
                <Title order={2}>
                  {p.code} · {p.name}
                </Title>
                <MntBadge value={p.status} size="md" />
              </Group>
              <Text size="sm" c="dimmed">
                Revision {p.revision} · {p.description ?? ''}
              </Text>
            </div>
            {canManage && (
              <Group gap="xs">
                {!steps && (
                  <Button size="xs" variant="default" onClick={edit}>
                    Edit steps
                  </Button>
                )}
                <ActionBar
                  actions={
                    p.status === 'draft'
                      ? ['activate', 'retire']
                      : p.status === 'active'
                        ? ['retire']
                        : []
                  }
                  onAction={(a) =>
                    run(
                      { path: `/procedures/${p.id}/${a}`, body: {}, version: p.version },
                      `Procedure ${label(a)}d`,
                    )
                  }
                />
              </Group>
            )}
          </Group>
          {steps ? (
            <Stack>
              {steps.map((s, i) => (
                <Card key={s.key} withBorder padding="xs">
                  <Group align="flex-end" wrap="wrap">
                    <Text fw={600}>{i + 1}</Text>
                    <TextInput
                      label="Instruction"
                      style={{ flex: 1, minWidth: 260 }}
                      value={s.instruction}
                      onChange={(e) => set(i, { instruction: e.currentTarget.value })}
                    />
                    <Select
                      label="Type"
                      w={140}
                      data={opts(TaskType.options)}
                      value={s.step_type}
                      onChange={(v) => set(i, { step_type: v ?? 'action' })}
                    />
                    {s.step_type === 'measurement' && (
                      <>
                        <TextInput
                          label="Min"
                          w={80}
                          value={s.min_value}
                          onChange={(e) => set(i, { min_value: e.currentTarget.value })}
                        />
                        <TextInput
                          label="Max"
                          w={80}
                          value={s.max_value}
                          onChange={(e) => set(i, { max_value: e.currentTarget.value })}
                        />
                        <TextInput
                          label="Unit"
                          w={70}
                          value={s.unit}
                          onChange={(e) => set(i, { unit: e.currentTarget.value })}
                        />
                      </>
                    )}
                    {s.step_type === 'check' && (
                      <TextInput
                        label="Expected"
                        w={140}
                        value={s.expected_value}
                        onChange={(e) => set(i, { expected_value: e.currentTarget.value })}
                      />
                    )}
                    <Select
                      label="Mandatory"
                      w={100}
                      data={['yes', 'no']}
                      value={s.is_mandatory ? 'yes' : 'no'}
                      onChange={(v) => set(i, { is_mandatory: v === 'yes' })}
                    />
                    <Button
                      variant="subtle"
                      color="red"
                      onClick={() => setSteps((x) => (x ?? []).filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </Group>
                </Card>
              ))}
              <Group>
                <Button
                  variant="default"
                  onClick={() =>
                    setSteps((x) => [
                      ...(x ?? []),
                      {
                        key: String(Date.now()),
                        instruction: '',
                        step_type: 'action',
                        expected_value: '',
                        unit: '',
                        min_value: '',
                        max_value: '',
                        is_mandatory: true,
                      },
                    ])
                  }
                >
                  Add step
                </Button>
                <Button variant="default" onClick={() => setSteps(null)}>
                  Cancel
                </Button>
                <Button onClick={() => void save().catch(() => undefined)}>Save steps</Button>
              </Group>
            </Stack>
          ) : p.steps.length === 0 ? (
            <Empty>No steps yet.</Empty>
          ) : (
            <Table striped fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>#</Table.Th>
                  <Table.Th>Instruction</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Expected</Table.Th>
                  <Table.Th>Mandatory</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {p.steps.map((s) => (
                  <Table.Tr key={s.id}>
                    <Table.Td>{s.step_no}</Table.Td>
                    <Table.Td>{s.instruction}</Table.Td>
                    <Table.Td>{label(s.step_type)}</Table.Td>
                    <Table.Td>
                      {s.step_type === 'measurement'
                        ? `${s.min_value ?? ''}–${s.max_value ?? ''} ${s.unit ?? ''}`
                        : (s.expected_value ?? '–')}
                    </Table.Td>
                    <Table.Td>{s.is_mandatory ? 'yes' : 'no'}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- breakdowns and defects ----------------------------------------------------------------------
export function BreakdownsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [tab, setTab] = useState<string | null>('breakdowns');
  const [reporting, setReporting] = useState<'breakdown' | 'defect' | null>(null);
  const access = useAccess();
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Breakdowns & defects</Title>
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          {access.canAny(MP.bdReport) && (
            <>
              <Button color="red" onClick={() => setReporting('breakdown')}>
                Report breakdown
              </Button>
              <Button variant="default" onClick={() => setReporting('defect')}>
                Report defect
              </Button>
            </>
          )}
        </Group>
      </Group>
      <Tabs value={tab} onChange={setTab} keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="breakdowns">Breakdowns</Tabs.Tab>
          <Tabs.Tab value="defects">Defects</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="breakdowns" pt="md">
          <BreakdownList siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="defects" pt="md">
          <DefectList siteId={siteId} />
        </Tabs.Panel>
      </Tabs>
      {reporting === 'breakdown' && (
        <ReportBreakdownModal siteId={siteId} onClose={() => setReporting(null)} />
      )}
      {reporting === 'defect' && (
        <ReportDefectModal siteId={siteId} onClose={() => setReporting(null)} />
      )}
    </Stack>
  );
}

export function ReportBreakdownModal({
  siteId,
  machineId,
  initial,
  onCreated,
  onClose,
}: {
  siteId: string | null;
  machineId?: string | null;
  /** Extra prefilled values (e.g. title and symptoms from a quality defect). */
  initial?: Record<string, unknown>;
  /** Called with the new breakdown instead of opening it (e.g. to link it back). */
  onCreated?: (b: { id: string; breakdown_number: string }) => Promise<unknown> | void;
  onClose: () => void;
}) {
  const { submit } = useMntRun();
  const navigate = useNavigate();
  return (
    <FormModal
      title="Report a breakdown"
      submitLabel="Report"
      color="red"
      fields={[
        plantField,
        machineField,
        { name: 'title', label: 'What happened', kind: 'text', required: true },
        { name: 'symptoms', label: 'Symptoms', kind: 'textarea' },
        {
          name: 'severity',
          label: 'Severity',
          kind: 'select',
          data: BreakdownSeverity.options,
          required: true,
        },
        {
          name: 'operational_impact',
          label: 'Impact',
          kind: 'select',
          data: OperationalImpact.options,
          required: true,
        },
        codeField('category_code_id', 'category', 'Failure category'),
        { name: 'occurred_at', label: 'Occurred at', kind: 'datetime', required: true },
        { name: 'immediate_actions', label: 'Immediate actions taken', kind: 'textarea' },
        { name: 'source', label: 'Reported by', kind: 'select', data: ReportSource.options },
      ]}
      initial={{
        site_id: siteId,
        machine_id: machineId ?? null,
        severity: 'major',
        operational_impact: 'machine_stopped',
        source: 'operator',
        occurred_at: new Date(Date.now() - new Date().getTimezoneOffset() * 60_000)
          .toISOString()
          .slice(0, 16),
        ...initial,
      }}
      onClose={onClose}
      onSubmit={async (v) => {
        const b = (await submit({ path: '/breakdowns', body: v }, 'Breakdown reported')) as {
          id: string;
          breakdown_number: string;
        };
        if (onCreated) {
          await onCreated(b);
          return;
        }
        void navigate({
          to: '/maintenance/breakdowns/$breakdownId',
          params: { breakdownId: b.id },
        });
      }}
    />
  );
}

function ReportDefectModal({ siteId, onClose }: { siteId: string | null; onClose: () => void }) {
  const { submit } = useMntRun();
  return (
    <FormModal
      title="Report a defect"
      submitLabel="Report"
      fields={[
        plantField,
        machineField,
        { name: 'title', label: 'Defect', kind: 'text', required: true },
        { name: 'observations', label: 'Observations', kind: 'textarea' },
        { name: 'suspected_cause', label: 'Suspected cause', kind: 'textarea' },
        { name: 'severity', label: 'Severity', kind: 'select', data: FindingSeverity.options },
        {
          name: 'operational_impact',
          label: 'Impact',
          kind: 'select',
          data: OperationalImpact.options,
        },
        codeField('category_code_id', 'category', 'Failure category'),
      ]}
      initial={{ site_id: siteId, severity: 'medium', operational_impact: 'none' }}
      onClose={onClose}
      onSubmit={(v) => submit({ path: '/defects', body: v }, 'Defect reported')}
    />
  );
}

function BreakdownList({ siteId }: { siteId: string | null }) {
  const [status, setStatus] = useState<string | null>(null);
  const [open, setOpen] = useState('open');
  const [text, setText] = useState('');
  const [q] = useDebouncedValue(text, 250);
  const list = useBreakdowns({ siteId, status, open: open === 'open' && !status, q });
  const navigate = useNavigate();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group align="flex-end">
        <SegmentedControl
          value={open}
          onChange={setOpen}
          data={[
            { value: 'open', label: 'Active' },
            { value: 'all', label: 'All' },
          ]}
        />
        <Select
          label="Status"
          clearable
          data={opts(['reported', 'in_progress', 'restored', 'resolved', 'closed', 'cancelled'])}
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
          <Empty>No breakdowns.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Occurred</Table.Th>
                <Table.Th>Response</Table.Th>
                <Table.Th>Downtime</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((b) => (
                <Table.Tr
                  key={b.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/maintenance/breakdowns/$breakdownId',
                      params: { breakdownId: b.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{b.breakdown_number}</Table.Td>
                  <Table.Td>
                    <MachineLink machine={b.machine} />
                  </Table.Td>
                  <Table.Td>
                    {b.title}{' '}
                    {b.is_repeat && (
                      <Badge size="xs" color="red">
                        repeat
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <MntBadge value={b.severity} />
                  </Table.Td>
                  <Table.Td>{dateTime(b.occurred_at)}</Table.Td>
                  <Table.Td>{dateTime(b.response_at)}</Table.Td>
                  <Table.Td>{minutes(b.downtime_minutes)}</Table.Td>
                  <Table.Td>
                    <MntBadge value={b.status} />
                  </Table.Td>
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

function DefectList({ siteId }: { siteId: string | null }) {
  const [status, setStatus] = useState<string | null>('open,deferred');
  const list = useDefects({ siteId, status });
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [deciding, setDeciding] = useState<{
    id: string;
    version: number;
    action: 'defer' | 'reject';
  } | null>(null);
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Select
        label="Status"
        w={240}
        clearable
        data={[
          { value: 'open,deferred', label: 'Open or deferred' },
          ...opts(['open', 'work_order_created', 'deferred', 'rejected', 'resolved']),
        ]}
        value={status}
        onChange={setStatus}
      />
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No defects.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Defect</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Detected</Table.Th>
                <Table.Th>Work order</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td ff="monospace">{d.defect_number}</Table.Td>
                  <Table.Td>
                    <MachineLink machine={d.machine} />
                  </Table.Td>
                  <Table.Td>
                    {d.title}
                    {d.decision_note && (
                      <Text size="xs" c="dimmed">
                        {d.decision_note}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <MntBadge value={d.severity} />
                  </Table.Td>
                  <Table.Td>{dateTime(d.detected_at)}</Table.Td>
                  <Table.Td>
                    {d.work_order ? (
                      <WorkOrderLink id={d.work_order.id} number={d.work_order.wo_number} />
                    ) : (
                      '–'
                    )}
                  </Table.Td>
                  <Table.Td>
                    <MntBadge value={d.status} />
                  </Table.Td>
                  <Table.Td>
                    {access.can(MP.bdManage, d.site_id) &&
                      (d.status === 'open' || d.status === 'deferred') && (
                        <Group gap={4}>
                          <Button
                            size="xs"
                            variant="light"
                            onClick={() =>
                              void run(
                                { path: `/defects/${d.id}/create-work-order`, body: {} },
                                'Work order created',
                              ).catch(() => undefined)
                            }
                          >
                            Work order
                          </Button>
                          {d.status === 'open' && (
                            <Button
                              size="xs"
                              variant="subtle"
                              onClick={() =>
                                setDeciding({ id: d.id, version: d.version, action: 'defer' })
                              }
                            >
                              Defer
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="subtle"
                            color="red"
                            onClick={() =>
                              setDeciding({ id: d.id, version: d.version, action: 'reject' })
                            }
                          >
                            Reject
                          </Button>
                        </Group>
                      )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {deciding && (
        <FormModal
          title={`${cap(deciding.action)} defect`}
          submitLabel={cap(deciding.action)}
          fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
          onClose={() => setDeciding(null)}
          onSubmit={(v) =>
            submit(
              {
                path: `/defects/${deciding.id}/${deciding.action}`,
                body: v,
                version: deciding.version,
              },
              `Defect ${deciding.action === 'defer' ? 'deferred' : 'rejected'}`,
            )
          }
        />
      )}
    </Stack>
  );
}

export function BreakdownDetailPage() {
  const { breakdownId } = useParams({ strict: false }) as { breakdownId: string };
  const breakdown = useBreakdown(breakdownId);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [dialog, setDialog] = useState<string | null>(null);
  const b = breakdown.data;
  const can = (p: string) => (b ? access.can(p, b.site_id) : false);
  const actionPermission: Record<string, string> = {
    milestone: MP.bdManage,
    create_work_order: MP.bdManage,
    verify: MP.bdManage,
    resolve: MP.bdManage,
    close: MP.bdManage,
    cancel: MP.bdManage,
  };
  return (
    <QueryState isLoading={breakdown.isLoading} error={breakdown.error}>
      {b && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {b.breakdown_number}
                </Title>
                <MntBadge value={b.status} size="md" />
                <MntBadge value={b.severity} size="md" />
                {b.is_repeat && <Badge color="red">repeat failure</Badge>}
              </Group>
              <Text size="lg">{b.title}</Text>
              <Group gap="xs">
                <MachineLink machine={b.machine} />
                <Text size="sm" c="dimmed">
                  · impact {label(b.operational_impact)} · reported by {label(b.source)}
                </Text>
                {b.previous_breakdown && (
                  <Text size="sm">
                    previous:{' '}
                    <BreakdownLink
                      id={b.previous_breakdown.id}
                      number={b.previous_breakdown.breakdown_number}
                    />
                  </Text>
                )}
              </Group>
            </div>
            <Group gap="xs">
              {b.actions
                .filter((a) => can(actionPermission[a] ?? MP.bdManage))
                .map((a) =>
                  a === 'close' ? (
                    <Button
                      key={a}
                      size="xs"
                      onClick={() =>
                        void run(
                          { path: `/breakdowns/${b.id}/close`, body: {} },
                          'Breakdown closed',
                        ).catch(() => undefined)
                      }
                    >
                      Close
                    </Button>
                  ) : a === 'create_work_order' ? (
                    <Button
                      key={a}
                      size="xs"
                      variant="light"
                      onClick={() =>
                        void run(
                          { path: `/breakdowns/${b.id}/create-work-order`, body: {} },
                          'Corrective work order created',
                        ).catch(() => undefined)
                      }
                    >
                      Create work order
                    </Button>
                  ) : (
                    <Button
                      key={a}
                      size="xs"
                      variant={a === 'cancel' ? 'light' : 'filled'}
                      color={a === 'cancel' ? 'red' : undefined}
                      onClick={() => setDialog(a)}
                    >
                      {a === 'milestone'
                        ? 'Record milestone'
                        : a === 'verify'
                          ? 'Verify restoration'
                          : cap(a)}
                    </Button>
                  ),
                )}
              {can(MP.bdManage) && (
                <Button size="xs" variant="default" onClick={() => setDialog('rca')}>
                  Root cause analysis
                </Button>
              )}
              {can(MP.bdReport) && (
                <Button size="xs" variant="default" onClick={() => setDialog('note')}>
                  Note
                </Button>
              )}
            </Group>
          </Group>
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            <Card withBorder padding="sm">
              <Text size="xs" c="dimmed">
                Response
              </Text>
              <Text fw={700}>{minutes(b.durations.response_minutes)}</Text>
            </Card>
            <Card withBorder padding="sm">
              <Text size="xs" c="dimmed">
                Repair
              </Text>
              <Text fw={700}>{minutes(b.durations.repair_minutes)}</Text>
            </Card>
            <Card withBorder padding="sm">
              <Text size="xs" c="dimmed">
                Total (occurred → restored)
              </Text>
              <Text fw={700}>{minutes(b.durations.total_minutes)}</Text>
            </Card>
            <Card withBorder padding="sm">
              <Text size="xs" c="dimmed">
                Downtime
              </Text>
              <Text fw={700}>{minutes(b.downtime_minutes)}</Text>
            </Card>
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Milestones
              </Text>
              <Facts
                rows={[
                  ['Occurred', dateTime(b.occurred_at)],
                  ['Detected', dateTime(b.detected_at)],
                  ['Production interrupted', dateTime(b.production_interrupted_at)],
                  ['Reported', dateTime(b.reported_at)],
                  ['Technician arrived', dateTime(b.response_at)],
                  ['Repair started', dateTime(b.repair_started_at)],
                  ['Restored', dateTime(b.restored_at)],
                  [
                    'Verified',
                    b.verified_at
                      ? `${dateTime(b.verified_at)} · ${b.verification_notes ?? ''}`
                      : '–',
                  ],
                  ['Returned to operation', dateTime(b.returned_to_operation_at)],
                ]}
              />
            </Card>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Failure
              </Text>
              <Facts
                rows={[
                  ['Symptoms', b.symptoms ?? '–'],
                  [
                    'Category',
                    b.category_code ? `${b.category_code.code} · ${b.category_code.name}` : '–',
                  ],
                  [
                    'Problem',
                    b.problem_code ? `${b.problem_code.code} · ${b.problem_code.name}` : '–',
                  ],
                  ['Cause', b.cause_code ? `${b.cause_code.code} · ${b.cause_code.name}` : '–'],
                  ['Immediate actions', b.immediate_actions ?? '–'],
                  ['Resolution', b.resolution ?? '–'],
                  [
                    'Affected orders',
                    b.affected_orders.map((o) => o.order_number).join(', ') || '–',
                  ],
                  ...(b.cancel_reason
                    ? ([['Cancelled', b.cancel_reason]] as [string, string][])
                    : []),
                ]}
              />
            </Card>
          </SimpleGrid>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Work orders
            </Text>
            {b.work_orders.length === 0 ? (
              <Empty>No work order yet.</Empty>
            ) : (
              b.work_orders.map((w) => (
                <Group key={w.id} gap="xs">
                  <WorkOrderLink id={w.id} number={w.wo_number} />
                  <Text size="sm">{w.title}</Text>
                  <MntBadge value={w.status} />
                </Group>
              ))
            )}
          </Card>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Downtime
            </Text>
            {b.downtime.length === 0 ? (
              <Empty>No downtime recorded.</Empty>
            ) : (
              b.downtime.map((d) => <DowntimeCard key={d.id} d={d} />)
            )}
          </Card>
          <RcaSection b={b} />
          <Card withBorder>
            <Text fw={600} mb="xs">
              Timeline
            </Text>
            <Table fz="sm">
              <Table.Tbody>
                {b.events.map((e) => (
                  <Table.Tr key={e.id}>
                    <Table.Td w={170}>{dateTime(e.occurred_at)}</Table.Td>
                    <Table.Td>{label(e.milestone ?? e.event_type)}</Table.Td>
                    <Table.Td>{e.notes ?? ''}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Card>
          {dialog === 'milestone' && (
            <FormModal
              title="Record milestone"
              fields={[
                {
                  name: 'milestone',
                  label: 'Milestone',
                  kind: 'select',
                  data: BreakdownMilestone.options,
                  required: true,
                },
                { name: 'at', label: 'When', kind: 'datetime', required: true },
                { name: 'notes', label: 'Notes', kind: 'textarea' },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: `/breakdowns/${b.id}/milestones`, body: v }, 'Milestone recorded')
              }
            />
          )}
          {dialog === 'note' && (
            <FormModal
              title="Add note"
              fields={[{ name: 'notes', label: 'Note', kind: 'textarea', required: true }]}
              onClose={() => setDialog(null)}
              onSubmit={(v) => submit({ path: `/breakdowns/${b.id}/notes`, body: v }, 'Note added')}
            />
          )}
          {dialog === 'verify' && (
            <FormModal
              title="Verify restoration"
              submitLabel="Verify"
              fields={[
                {
                  name: 'verification_notes',
                  label: 'Verification (test run, checks)',
                  kind: 'textarea',
                  required: true,
                },
                {
                  name: 'returned_to_operation_at',
                  label: 'Returned to operation at (default now)',
                  kind: 'datetime',
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/breakdowns/${b.id}/verify`, body: v },
                  'Restoration verified, downtime ended',
                )
              }
            >
              <Text size="sm" c="dimmed">
                Must be someone other than the technician who did the repair.
              </Text>
            </FormModal>
          )}
          {dialog === 'resolve' && (
            <FormModal
              title="Resolve breakdown"
              fields={[
                { name: 'resolution', label: 'Resolution', kind: 'textarea', required: true },
                codeField('problem_code_id', 'problem', 'Problem'),
                codeField('cause_code_id', 'cause', 'Cause'),
              ]}
              initial={{
                problem_code_id: b.problem_code?.id ?? null,
                cause_code_id: b.cause_code?.id ?? null,
              }}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: `/breakdowns/${b.id}/resolve`, body: v }, 'Breakdown resolved')
              }
            />
          )}
          {dialog === 'cancel' && (
            <FormModal
              title="Cancel breakdown"
              color="red"
              submitLabel="Cancel breakdown"
              fields={[{ name: 'reason', label: 'Reason', kind: 'textarea', required: true }]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: `/breakdowns/${b.id}/cancel`, body: v }, 'Breakdown cancelled')
              }
            />
          )}
          {dialog === 'rca' && (
            <FormModal
              title="Start root cause analysis"
              fields={[
                {
                  name: 'method',
                  label: 'Method',
                  kind: 'select',
                  data: RcaMethod.options,
                  required: true,
                },
                {
                  name: 'problem_statement',
                  label: 'Problem statement',
                  kind: 'textarea',
                  required: true,
                },
                { name: 'root_cause', label: 'Root cause', kind: 'textarea' },
                codeField('cause_code_id', 'cause', 'Cause code'),
                { name: 'contributing_factors', label: 'Contributing factors', kind: 'textarea' },
              ]}
              initial={{ method: 'five_whys', problem_statement: b.title }}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: '/rca', body: { ...v, breakdown_id: b.id } }, 'Analysis started')
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function RcaSection({ b }: { b: BreakdownDetail }) {
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [adding, setAdding] = useState<string | null>(null);
  const canManage = access.can(MP.bdManage, b.site_id);
  if (b.analyses.length === 0) return null;
  return (
    <Card withBorder>
      <Text fw={600} mb="xs">
        Root cause analysis
      </Text>
      <Stack>
        {b.analyses.map((r) => (
          <Card key={r.id} withBorder padding="sm">
            <Group justify="space-between">
              <Group gap="xs">
                <Text fw={600}>{label(r.method)}</Text>
                <MntBadge value={r.status} />
              </Group>
              {canManage && (
                <Group gap={4}>
                  <Button size="xs" variant="default" onClick={() => setAdding(r.id)}>
                    Add action
                  </Button>
                  {r.status === 'draft' && (
                    <Button
                      size="xs"
                      onClick={() =>
                        void run(
                          { path: `/rca/${r.id}/complete`, body: {}, version: r.version },
                          'Analysis completed',
                        ).catch(() => undefined)
                      }
                    >
                      Complete
                    </Button>
                  )}
                </Group>
              )}
            </Group>
            <Facts
              rows={[
                ['Problem', r.problem_statement],
                ['Root cause', r.root_cause ?? '–'],
                ['Cause code', r.cause_code ? `${r.cause_code.code} · ${r.cause_code.name}` : '–'],
                ['Contributing factors', r.contributing_factors ?? '–'],
              ]}
            />
            {r.actions.length > 0 && (
              <Table fz="sm" mt="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Action</Table.Th>
                    <Table.Th>Type</Table.Th>
                    <Table.Th>Owner</Table.Th>
                    <Table.Th>Due</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {r.actions.map((a) => (
                    <Table.Tr key={a.id}>
                      <Table.Td>{a.description}</Table.Td>
                      <Table.Td>{label(a.action_type)}</Table.Td>
                      <Table.Td>{a.owner?.display_name ?? '–'}</Table.Td>
                      <Table.Td>{day(a.due_on)}</Table.Td>
                      <Table.Td>
                        <MntBadge value={a.status} />
                      </Table.Td>
                      <Table.Td>
                        {canManage && a.status === 'open' && (
                          <ActionBar
                            actions={['complete', 'cancel']}
                            onAction={(x, reason) =>
                              run(
                                {
                                  path: `/corrective-actions/${a.id}/${x}`,
                                  body: { reason },
                                  version: a.version,
                                },
                                `Action ${x === 'complete' ? 'completed' : 'cancelled'}`,
                              )
                            }
                          />
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
        ))}
      </Stack>
      {adding && (
        <FormModal
          title="Corrective / preventive action"
          fields={[
            { name: 'description', label: 'Action', kind: 'textarea', required: true },
            { name: 'action_type', label: 'Type', kind: 'select', data: ActionType.options },
            {
              name: 'owner_employee_id',
              label: 'Owner',
              kind: 'custom',
              render: (v, set) => (
                <EmployeePicker
                  label="Owner"
                  siteId={b.site_id}
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            { name: 'due_on', label: 'Due', kind: 'date' },
          ]}
          initial={{ action_type: 'corrective' }}
          onClose={() => setAdding(null)}
          onSubmit={(v) => submit({ path: `/rca/${adding}/actions`, body: v }, 'Action added')}
        />
      )}
    </Card>
  );
}

// -- downtime ------------------------------------------------------------------------------------
export function DowntimePage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [machineId, setMachineId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [planned, setPlanned] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [changing, setChanging] = useState<DowntimeChange | null>(null);
  const list = useDowntime({ siteId, machineId, status, planned });
  const access = useAccess();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Maintenance downtime</Title>
        {access.canAny(MP.dtRecord) && (
          <Button onClick={() => setRecording(true)}>Record downtime</Button>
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
          data={opts(['open', 'closed'])}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Planned"
          clearable
          data={[
            { value: 'true', label: 'Planned' },
            { value: 'false', label: 'Unplanned' },
          ]}
          value={planned}
          onChange={setPlanned}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No downtime events.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Linked</Table.Th>
                <Table.Th>Started</Table.Th>
                <Table.Th>Ended</Table.Th>
                <Table.Th>Duration</Table.Th>
                <Table.Th>Phase</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td ff="monospace">{d.downtime_number}</Table.Td>
                  <Table.Td>
                    <MachineLink machine={d.machine} />
                  </Table.Td>
                  <Table.Td>
                    {label(d.event_category)} {d.is_planned ? '(planned)' : ''}
                  </Table.Td>
                  <Table.Td>
                    {d.breakdown && (
                      <BreakdownLink id={d.breakdown.id} number={d.breakdown.breakdown_number} />
                    )}{' '}
                    {d.work_order && (
                      <WorkOrderLink id={d.work_order.id} number={d.work_order.wo_number} />
                    )}
                  </Table.Td>
                  <Table.Td>{dateTime(d.started_at)}</Table.Td>
                  <Table.Td>{dateTime(d.ended_at)}</Table.Td>
                  <Table.Td>{minutes(d.minutes)}</Table.Td>
                  <Table.Td>
                    {d.status === 'open' ? (
                      <MntBadge value={d.current_phase ?? 'open'} />
                    ) : (
                      <MntBadge value="closed" />
                    )}
                  </Table.Td>
                  <Table.Td>
                    <DowntimeActions d={d} onChange={setChanging} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {recording && (
        <RecordDowntimeModal
          siteId={siteId}
          machineId={machineId}
          onClose={() => setRecording(false)}
        />
      )}
      {changing && <DowntimeChangeModal change={changing} onClose={() => setChanging(null)} />}
    </Stack>
  );
}

// -- repair history ------------------------------------------------------------------------------
export function RepairHistoryPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [machineId, setMachineId] = useState<string | null>(null);
  const [creating, setCreating] = useState<'wo' | 'bd' | null>(null);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Repair history</Title>
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          <MachinePicker
            label="Machine"
            siteId={siteId}
            value={machineId}
            onChange={setMachineId}
            w={320}
          />
        </Group>
      </Group>
      {machineId ? (
        <MachineMaintenancePanel
          machineId={machineId}
          actions={
            <Group gap="xs">
              <Button size="xs" variant="default" onClick={() => setCreating('wo')}>
                New work order
              </Button>
              <Button size="xs" color="red" variant="light" onClick={() => setCreating('bd')}>
                Report breakdown
              </Button>
            </Group>
          }
        />
      ) : (
        <Empty>Choose a machine to see its maintenance history, failures, parts and costs.</Empty>
      )}
      {creating === 'wo' && (
        <NewWorkOrderModal
          initial={{ site_id: siteId, machine_id: machineId }}
          onClose={() => setCreating(null)}
        />
      )}
      {creating === 'bd' && (
        <ReportBreakdownModal
          siteId={siteId}
          machineId={machineId}
          onClose={() => setCreating(null)}
        />
      )}
    </Stack>
  );
}

// -- reports and costs ---------------------------------------------------------------------------
const GROUPS = ['machine', 'line', 'category', 'month', 'technician'];

function ReportView({ name, initialGroup }: { name: ReportName; initialGroup?: string }) {
  const [siteId, setSiteId] = usePlantFilter();
  const [machineId, setMachineId] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [from, setFrom] = useState(isoDay(-90));
  const [to, setTo] = useState(isoDay(0));
  const [group, setGroup] = useState<string | null>(initialGroup ?? null);
  const report = useMaintenanceReport(name, { siteId, machineId, category, from, to, group });
  const r = report.data;
  const policy = useMaintenancePolicy();
  const currency = policy.data?.currency_code ?? 'USD';
  const rows = (r?.rows ?? []) as Record<string, unknown>[];
  const columns = rows.length
    ? Object.keys(rows[0]!).filter((k) => k !== 'key' && k !== 'by_phase')
    : [];
  const cell = (k: string, v: unknown) => {
    if (v === null || v === undefined) return '–';
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return String(o.machine_code ?? o.display_name ?? o.code ?? JSON.stringify(o));
    }
    if (
      [
        'labor',
        'spare_parts',
        'consumables',
        'external',
        'total',
        'estimated',
        'variance',
      ].includes(k)
    )
      return money(String(v), currency);
    if (k.endsWith('_percent')) return pct(String(v));
    if (k.endsWith('_minutes')) return minutes(v as number);
    if (k.endsWith('_at')) return dateTime(String(v));
    return String(v);
  };
  const download = () => {
    const blob = new Blob([toCsv(rows)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}-${from}-${to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Stack>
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
          label="Category"
          clearable
          data={opts(WorkOrderCategory.options)}
          value={category}
          onChange={setCategory}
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
        {!['reliability', 'technicians', 'repeat-failures'].includes(name) && (
          <Select
            label="Group by"
            clearable
            data={opts(GROUPS)}
            value={group}
            onChange={setGroup}
          />
        )}
        <Button variant="default" disabled={!rows.length} onClick={download}>
          CSV
        </Button>
      </Group>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {r && (
          <Stack>
            <Text size="xs" c="dimmed">
              {r.definition}
            </Text>
            {Object.keys(r.totals).length > 0 && (
              <Group gap="lg">
                {Object.entries(r.totals).map(([k, v]) => (
                  <Text key={k} size="sm">
                    <Text span c="dimmed">
                      {label(k)}:
                    </Text>{' '}
                    <Text span fw={600}>
                      {cell(k, v)}
                    </Text>
                  </Text>
                ))}
              </Group>
            )}
            {rows.length === 0 ? (
              <Empty>No data for this selection.</Empty>
            ) : (
              <Table striped fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    {columns.map((c) => (
                      <Table.Th key={c}>{label(c)}</Table.Th>
                    ))}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {rows.map((row, i) => (
                    <Table.Tr key={String(row.key ?? i)}>
                      {columns.map((c) => (
                        <Table.Td key={c}>{cell(c, row[c])}</Table.Td>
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

export function MaintenanceReportsPage() {
  const [name, setName] = useState<ReportName>('reliability');
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Maintenance reports</Title>
        <Select
          w={380}
          value={name}
          onChange={(v) => v && setName(v as ReportName)}
          data={Object.entries(REPORTS).map(([value, r]) => ({ value, label: r.title }))}
        />
      </Group>
      <ReportView key={name} name={name} />
    </Stack>
  );
}

export function MaintenanceCostsPage() {
  return (
    <Stack>
      <Title order={2}>Maintenance costs</Title>
      <Text size="sm" c="dimmed">
        Labour from booked time × labour rates, spare parts and consumables at the value Inventory
        issued them at, external costs from cost entries; compared with the work order estimates.
      </Text>
      <ReportView name="maintenance-costs" initialGroup="machine" />
    </Stack>
  );
}

// -- configuration -------------------------------------------------------------------------------
export function MaintenanceSettingsPage() {
  const [tab, setTab] = useState<string | null>('policy');
  return (
    <Stack>
      <Title order={2}>Maintenance settings</Title>
      <Tabs value={tab} onChange={setTab} keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="types">Work order types</Tabs.Tab>
          <Tabs.Tab value="codes">Failure codes</Tabs.Tab>
          <Tabs.Tab value="rates">Labour rates</Tabs.Tab>
          <Tabs.Tab value="teams">Teams</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="md">
          <PolicyTab />
        </Tabs.Panel>
        <Tabs.Panel value="types" pt="md">
          <TypesTab />
        </Tabs.Panel>
        <Tabs.Panel value="codes" pt="md">
          <CodesTab />
        </Tabs.Panel>
        <Tabs.Panel value="rates" pt="md">
          <RatesTab />
        </Tabs.Panel>
        <Tabs.Panel value="teams" pt="md">
          <TeamsTab />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function PolicyTab() {
  const policy = useMaintenancePolicy();
  const access = useAccess();
  const { submit } = useMntRun();
  const [editing, setEditing] = useState(false);
  const p = policy.data;
  return (
    <QueryState isLoading={policy.isLoading} error={policy.error}>
      {p && (
        <Card withBorder maw={700}>
          <Facts
            rows={[
              ['Currency', p.currency_code],
              ['Start downtime on breakdown', p.auto_downtime_on_breakdown ? 'yes' : 'no'],
              ['Create work order on breakdown', p.auto_work_order_on_breakdown ? 'yes' : 'no'],
              ['Await parts on shortage', p.auto_await_parts ? 'yes' : 'no'],
              ['Repeat failure window', `${p.repeat_failure_window_days} days`],
              ['PM horizon', `${p.pm_horizon_days} days`],
              ['Approvals decided in', engineLabel(p.approval_engine, 'Maintenance')],
              [
                'Response targets',
                Object.entries(p.response_target_minutes)
                  .map(([k, v]) => `${k}: ${v} min`)
                  .join(', ') || '–',
              ],
            ]}
          />
          {access.canAny(MP.config) && (
            <Button mt="sm" size="xs" variant="default" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
          {editing && (
            <FormModal
              title="Maintenance policy"
              fields={[
                { name: 'currency_code', label: 'Currency (ISO)', kind: 'text', required: true },
                {
                  name: 'auto_downtime_on_breakdown',
                  label: 'Start downtime when a stopping breakdown is reported',
                  kind: 'switch',
                },
                {
                  name: 'auto_work_order_on_breakdown',
                  label: 'Create a breakdown work order automatically',
                  kind: 'switch',
                },
                {
                  name: 'auto_await_parts',
                  label: 'Move work orders to awaiting parts on reservation shortage',
                  kind: 'switch',
                },
                {
                  name: 'repeat_failure_window_days',
                  label: 'Repeat failure window (days)',
                  kind: 'number',
                  min: 1,
                  max: 365,
                },
                {
                  name: 'pm_horizon_days',
                  label: 'Preventive horizon (days)',
                  kind: 'number',
                  min: 1,
                  max: 365,
                },
                {
                  name: 'critical',
                  label: 'Response target critical (minutes)',
                  kind: 'number',
                  min: 1,
                },
                { name: 'major', label: 'Response target major (minutes)', kind: 'number', min: 1 },
                { name: 'minor', label: 'Response target minor (minutes)', kind: 'number', min: 1 },
                {
                  name: 'approval_engine',
                  label: 'Work order and cost adjustment approvals decided in',
                  kind: 'select',
                  data: engineOptions('Maintenance'),
                  required: true,
                  description: ENGINE_HINT,
                },
              ]}
              initial={{ ...p, ...p.response_target_minutes }}
              onClose={() => setEditing(false)}
              onSubmit={(v) =>
                submit(
                  {
                    path: '/policy',
                    method: 'PUT',
                    version: p.version,
                    body: {
                      currency_code: v.currency_code,
                      auto_downtime_on_breakdown: Boolean(v.auto_downtime_on_breakdown),
                      auto_work_order_on_breakdown: Boolean(v.auto_work_order_on_breakdown),
                      auto_await_parts: Boolean(v.auto_await_parts),
                      repeat_failure_window_days: v.repeat_failure_window_days,
                      pm_horizon_days: v.pm_horizon_days,
                      approval_engine: v.approval_engine,
                      response_target_minutes: Object.fromEntries(
                        ['critical', 'major', 'minor']
                          .filter((k) => typeof v[k] === 'number')
                          .map((k) => [k, v[k]]),
                      ),
                    },
                  },
                  'Policy saved',
                )
              }
            />
          )}
        </Card>
      )}
    </QueryState>
  );
}

function TypesTab() {
  const types = useWorkOrderTypes();
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [creating, setCreating] = useState(false);
  const canManage = access.canAny(MP.config);
  return (
    <Stack>
      {canManage && (
        <Group justify="flex-end">
          <Button
            size="xs"
            variant="default"
            onClick={() =>
              void run(
                { path: '/work-order-types/seed-defaults', body: {} },
                'Default types added',
              ).catch(() => undefined)
            }
          >
            Add defaults
          </Button>
          <Button size="xs" onClick={() => setCreating(true)}>
            New type
          </Button>
        </Group>
      )}
      <QueryState isLoading={types.isLoading} error={types.error}>
        {(types.data ?? []).length === 0 ? (
          <Empty>
            No work order types. Add the defaults (PM, CM, BD, INSP, CAL, IMP) to start.
          </Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Approval</Table.Th>
                <Table.Th>Inspection</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(types.data ?? []).map((t) => (
                <Table.Tr key={t.id}>
                  <Table.Td ff="monospace">{t.code}</Table.Td>
                  <Table.Td>{t.name}</Table.Td>
                  <Table.Td>{label(t.category)}</Table.Td>
                  <Table.Td>{t.requires_approval ? 'yes' : 'no'}</Table.Td>
                  <Table.Td>{t.requires_inspection ? 'yes' : 'no'}</Table.Td>
                  <Table.Td>
                    <PriorityBadge priority={t.default_priority} />
                  </Table.Td>
                  <Table.Td>
                    <MntBadge value={t.status} />
                  </Table.Td>
                  <Table.Td>
                    {canManage && (
                      <Button
                        size="xs"
                        variant="subtle"
                        onClick={() =>
                          void run(
                            {
                              path: `/work-order-types/${t.id}/${t.status === 'active' ? 'deactivate' : 'activate'}`,
                              body: {},
                              version: t.version,
                            },
                            'Type updated',
                          ).catch(() => undefined)
                        }
                      >
                        {t.status === 'active' ? 'Deactivate' : 'Activate'}
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New work order type"
          fields={[
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'category',
              label: 'Category',
              kind: 'select',
              data: WorkOrderCategory.options,
              required: true,
            },
            { name: 'requires_approval', label: 'Requires approval', kind: 'switch' },
            {
              name: 'requires_inspection',
              label: 'Requires inspection after completion',
              kind: 'switch',
            },
            {
              name: 'default_priority',
              label: 'Default priority',
              kind: 'select',
              data: ['1', '2', '3', '4', '5'],
            },
          ]}
          initial={{ default_priority: '3', category: 'corrective' }}
          onClose={() => setCreating(false)}
          onSubmit={(v) =>
            submit(
              {
                path: '/work-order-types',
                body: {
                  ...v,
                  requires_approval: Boolean(v.requires_approval),
                  requires_inspection: Boolean(v.requires_inspection),
                  default_priority: Number(v.default_priority ?? 3),
                },
              },
              'Type created',
            )
          }
        />
      )}
    </Stack>
  );
}

function CodesTab() {
  const [codeType, setCodeType] = useState<string | null>(null);
  const codes = useFailureCodes(codeType);
  const categories = useFailureCodes('category');
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [creating, setCreating] = useState(false);
  const canManage = access.canAny(MP.config);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Select
          label="Type"
          clearable
          placeholder="All"
          data={opts(FailureCodeType.options)}
          value={codeType}
          onChange={setCodeType}
        />
        {canManage && (
          <Group>
            <Button
              size="xs"
              variant="default"
              onClick={() =>
                void run(
                  { path: '/failure-codes/seed-defaults', body: {} },
                  'Default codes added',
                ).catch(() => undefined)
              }
            >
              Add defaults
            </Button>
            <Button size="xs" onClick={() => setCreating(true)}>
              New code
            </Button>
          </Group>
        )}
      </Group>
      <QueryState isLoading={codes.isLoading} error={codes.error}>
        {(codes.data ?? []).length === 0 ? (
          <Empty>No failure codes.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Type</Table.Th>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Parent</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(codes.data ?? []).map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td>{label(c.code_type)}</Table.Td>
                  <Table.Td ff="monospace">{c.code}</Table.Td>
                  <Table.Td>{c.name}</Table.Td>
                  <Table.Td>{c.parent_code ?? '–'}</Table.Td>
                  <Table.Td>
                    <MntBadge value={c.status} />
                  </Table.Td>
                  <Table.Td>
                    {canManage && (
                      <Button
                        size="xs"
                        variant="subtle"
                        onClick={() =>
                          void run(
                            {
                              path: `/failure-codes/${c.id}/${c.status === 'active' ? 'deactivate' : 'activate'}`,
                              body: {},
                              version: c.version,
                            },
                            'Code updated',
                          ).catch(() => undefined)
                        }
                      >
                        {c.status === 'active' ? 'Deactivate' : 'Activate'}
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New failure code"
          fields={[
            {
              name: 'code_type',
              label: 'Type',
              kind: 'select',
              data: FailureCodeType.options,
              required: true,
            },
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            { name: 'description', label: 'Description', kind: 'textarea' },
            {
              name: 'parent_id',
              label: 'Category (for problems)',
              kind: 'select',
              clearable: true,
              data: (categories.data ?? []).map((c) => ({
                value: c.id,
                label: `${c.code} · ${c.name}`,
              })),
            },
          ]}
          initial={{ code_type: codeType ?? 'problem' }}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/failure-codes', body: v }, 'Code created')}
        />
      )}
    </Stack>
  );
}

function RatesTab() {
  const rates = useLaborRates();
  const access = useAccess();
  const { submit } = useMntRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      {access.canAny(MP.config) && (
        <Group justify="flex-end">
          <Button size="xs" onClick={() => setCreating(true)}>
            New labour rate
          </Button>
        </Group>
      )}
      <Text size="xs" c="dimmed">
        The most specific valid rate applies: employee, then plant, then organization-wide.
      </Text>
      <QueryState isLoading={rates.isLoading} error={rates.error}>
        {(rates.data ?? []).length === 0 ? (
          <Empty>No labour rates: labour is recorded in minutes but not costed.</Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Applies to</Table.Th>
                <Table.Th ta="right">Hourly rate</Table.Th>
                <Table.Th>Valid</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(rates.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.name}</Table.Td>
                  <Table.Td>
                    {r.employee ? (
                      r.employee.display_name
                    ) : r.site_id ? (
                      <PlantName siteId={r.site_id} />
                    ) : (
                      'Organization'
                    )}
                  </Table.Td>
                  <Table.Td ta="right">{money(r.hourly_rate, r.currency_code)}</Table.Td>
                  <Table.Td>
                    {day(r.valid_from)} – {day(r.valid_to)}
                  </Table.Td>
                  <Table.Td>
                    <MntBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New labour rate"
          fields={[
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
              render: (v, set) => (
                <PlantPicker
                  label="Plant (empty: all plants)"
                  clearable
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            {
              name: 'employee_id',
              label: 'Employee',
              kind: 'custom',
              render: (v, set, _e, values) => (
                <EmployeePicker
                  label="Employee (optional)"
                  siteId={(values.site_id as string) ?? null}
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            { name: 'hourly_rate', label: 'Hourly rate', kind: 'text', required: true },
            { name: 'valid_from', label: 'Valid from', kind: 'date', required: true },
            { name: 'valid_to', label: 'Valid to', kind: 'date' },
          ]}
          initial={{ valid_from: isoDay(0) }}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/labor-rates', body: v }, 'Labour rate created')}
        />
      )}
    </Stack>
  );
}

function TeamsTab() {
  const teams = useTeams(null);
  const access = useAccess();
  const { run, submit } = useMntRun();
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState<{ id: string; siteId: string } | null>(null);
  const canManage = access.canAny(MP.config);
  return (
    <Stack>
      {canManage && (
        <Group justify="flex-end">
          <Button size="xs" onClick={() => setCreating(true)}>
            New team
          </Button>
        </Group>
      )}
      <QueryState isLoading={teams.isLoading} error={teams.error}>
        {(teams.data ?? []).length === 0 ? (
          <Empty>No maintenance teams.</Empty>
        ) : (
          (teams.data ?? []).map((t) => (
            <Card key={t.id} withBorder>
              <Group justify="space-between">
                <Group gap="xs">
                  <Text fw={600}>
                    {t.code} · {t.name}
                  </Text>
                  <Text size="sm" c="dimmed">
                    <PlantName siteId={t.site_id} /> · supervisor{' '}
                    {t.supervisor?.display_name ?? '–'}
                  </Text>
                  <MntBadge value={t.status} />
                </Group>
                {canManage && (
                  <Button
                    size="xs"
                    variant="default"
                    onClick={() => setAdding({ id: t.id, siteId: t.site_id })}
                  >
                    Add member
                  </Button>
                )}
              </Group>
              <Group gap="xs" mt="xs">
                {t.members.length === 0 && <Empty>No members.</Empty>}
                {t.members.map((m) => (
                  <Badge
                    key={m.id}
                    variant="light"
                    style={{ textTransform: 'none' }}
                    rightSection={
                      canManage ? (
                        <Text
                          span
                          size="xs"
                          style={{ cursor: 'pointer' }}
                          onClick={() =>
                            void run(
                              { path: `/teams/${t.id}/members/${m.id}/remove`, body: {} },
                              'Member removed',
                            ).catch(() => undefined)
                          }
                        >
                          ×
                        </Text>
                      ) : undefined
                    }
                  >
                    {m.display_name}
                  </Badge>
                ))}
              </Group>
            </Card>
          ))
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New team"
          fields={[
            plantField,
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'supervisor_employee_id',
              label: 'Supervisor',
              kind: 'custom',
              render: (v, set, _e, values) => (
                <EmployeePicker
                  label="Supervisor"
                  siteId={(values.site_id as string) ?? null}
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/teams', body: v }, 'Team created')}
        />
      )}
      {adding && (
        <FormModal
          title="Add team member"
          fields={[
            {
              name: 'employee_id',
              label: 'Employee',
              kind: 'custom',
              required: true,
              render: (v, set, error) => (
                <EmployeePicker
                  label="Employee"
                  withAsterisk
                  siteId={adding.siteId}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
          ]}
          onClose={() => setAdding(null)}
          onSubmit={(v) => submit({ path: `/teams/${adding.id}/members`, body: v }, 'Member added')}
        />
      )}
    </Stack>
  );
}

/** Alert shown when maintenance has no configuration yet. */
export function SetupHint() {
  const types = useWorkOrderTypes();
  if (types.isLoading || (types.data ?? []).length > 0) return null;
  return (
    <Alert color="blue" title="Set up maintenance">
      Add work order types and failure codes under Maintenance settings (the defaults are a good
      start).
    </Alert>
  );
}
