/**
 * Planning & Scheduling screens, part 1 (docs/DEV_SECTIONS/I §3): overview dashboard, production
 * plans (orders, evaluation, scenarios, progress), scheduling runs and production schedules with
 * the Gantt chart, version workflow and manual adjustments.
 */
import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  ScrollArea,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import {
  DispatchRule,
  HorizonType,
  PriorityLevel,
  ProductionPlanStatus,
  ProductionScheduleStatus,
  RevisionType,
  RunStatus,
  type CreateRunBody,
  type PlanEvaluation,
  type PlanOrderInput,
  type ProductionPlanDetail,
  type ScheduledOperation,
  type ScheduleVersionDetail,
} from '@mom/contracts';
import type { ListSearch } from '../router';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useGantt,
  usePlanComparison,
  usePlannableOrders,
  usePlanningDashboard,
  usePlanProgress,
  usePlanVersions,
  useProductionPlan,
  useProductionPlans,
  useRun,
  useRuns,
  useSchedule,
  useScheduleActuals,
  useSchedules,
  useScheduleVersion,
  useVersionComparison,
} from '../api/planning';
import { PlantPicker } from '../components/Pickers';
import {
  day,
  dateTime,
  Empty,
  Facts,
  FieldsModal,
  GanttChart,
  Kpi,
  label,
  LoadBar,
  LoadMore,
  minutes,
  opts,
  pctOf,
  PlanActionBar,
  PlanBadge,
  PlanLink,
  PlantName,
  PP,
  q,
  ResourcePicker,
  toLocalInput,
  useOpenPlanDoc,
  usePlanRun,
  usePlantFilter,
  type PlanActionSpec,
} from '../components/PlanningParts';
import { InWorkflowNote } from '../components/InWorkflowNote';
import { QueryState } from '../components/QueryState';

const PLAN_ACTIONS: Record<string, PlanActionSpec> = {
  submit: { label: 'Submit', permission: PP.PLAN_MANAGE },
  return: { label: 'Return', permission: PP.PLAN_APPROVE, reason: 'required', color: 'orange' },
  approve: { label: 'Approve', permission: PP.PLAN_APPROVE, color: 'teal' },
  release: { label: 'Release', permission: PP.PLAN_APPROVE, color: 'cyan' },
  suspend: { label: 'Suspend', permission: PP.PLAN_MANAGE, reason: 'required', color: 'orange' },
  resume: { label: 'Resume', permission: PP.PLAN_MANAGE },
  complete: {
    label: 'Complete',
    permission: PP.PLAN_MANAGE,
    confirm: 'Mark the plan completed?',
  },
  cancel: { label: 'Cancel plan', permission: PP.PLAN_MANAGE, reason: 'required', color: 'red' },
};
const SCHEDULE_ACTIONS: Record<string, PlanActionSpec> = {
  lock: { label: 'Lock', permission: PP.SCHEDULE_LOCK, reason: 'required' },
  unlock: { label: 'Unlock', permission: PP.SCHEDULE_LOCK },
  archive: {
    label: 'Archive',
    permission: PP.SCHEDULE_PUBLISH,
    confirm: 'Archive the schedule? Its reservations are released.',
  },
  cancel: {
    label: 'Cancel schedule',
    permission: PP.SCHEDULE_PUBLISH,
    reason: 'required',
    color: 'red',
  },
};
const VERSION_ACTIONS: Record<string, PlanActionSpec> = {
  simulate: { label: 'Validate', permission: PP.SCHEDULE_CREATE, color: 'gray' },
  submit: { label: 'Submit for approval', permission: PP.SCHEDULE_CREATE },
  return: { label: 'Return', permission: PP.SCHEDULE_APPROVE, reason: 'required', color: 'orange' },
  approve: { label: 'Approve', permission: PP.SCHEDULE_APPROVE, color: 'teal' },
  reject: { label: 'Reject', permission: PP.SCHEDULE_APPROVE, reason: 'required', color: 'red' },
  publish: {
    label: 'Publish',
    permission: PP.SCHEDULE_PUBLISH,
    color: 'teal',
    confirm:
      'Publish this version? It replaces the published one, reserves its resources and is sent to production.',
  },
  discard: { label: 'Discard', permission: PP.SCHEDULE_CREATE, reason: 'optional', color: 'red' },
};

// == overview ====================================================================================
export function PlanningDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const dashboard = usePlanningDashboard(siteId);
  const navigate = useNavigate();
  const go = (to: string, search: ListSearch = {}) => void navigate({ to, search } as never);
  const d = dashboard.data;
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Planning & scheduling</Title>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Kpi
                label="Active plans"
                value={d.active_plans}
                onClick={() => go('/planning/plans', { status: 'released,active' })}
              />
              <Kpi
                label="Approved plans"
                value={d.approved_plans}
                onClick={() => go('/planning/plans', { status: 'approved' })}
              />
              <Kpi
                label="Orders awaiting scheduling"
                value={d.orders_awaiting_scheduling}
                color={d.orders_awaiting_scheduling ? 'orange' : undefined}
              />
              <Kpi label="Scheduled orders" value={d.scheduled_orders} />
              <Kpi
                label="Published schedules"
                value={d.published_schedules}
                onClick={() => go('/planning/schedules', { status: 'published' })}
              />
              <Kpi
                label="Revisions pending"
                value={d.revisions_pending}
                onClick={() => go('/planning/revisions', { status: 'draft,pending_approval' })}
              />
              <Kpi label="Machine utilization (7 d)" value={pctOf(d.machine_utilization_pct)} />
              <Kpi label="Workforce utilization (7 d)" value={pctOf(d.workforce_utilization_pct)} />
              <Kpi
                label="Material readiness"
                value={pctOf(d.material_readiness_pct)}
                onClick={() => go('/planning/materials')}
              />
              <Kpi
                label="Material shortages"
                value={d.material_shortages}
                color={d.material_shortages ? 'red' : undefined}
                onClick={() => go('/planning/materials', { tab: 'shortages' })}
              />
              <Kpi
                label="Open exceptions"
                value={d.open_exceptions}
                color={d.open_exceptions ? 'red' : undefined}
                onClick={() => go('/planning/exceptions', { status: 'open,acknowledged' })}
              />
              <Kpi
                label="Open conflicts"
                value={d.open_conflicts}
                color={d.open_conflicts ? 'orange' : undefined}
                onClick={() => go('/planning/resources', { tab: 'conflicts' })}
              />
              <Kpi
                label="Overdue orders"
                value={d.overdue_orders}
                color={d.overdue_orders ? 'red' : undefined}
                onClick={() => go('/planning/priorities')}
              />
              <Kpi
                label="Orders at risk"
                value={d.orders_at_risk}
                color={d.orders_at_risk ? 'orange' : undefined}
                onClick={() => go('/planning/priorities')}
              />
              <Kpi
                label="Scheduling runs (7 d)"
                value={d.runs_last_7_days}
                onClick={() => go('/planning/runs')}
              />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Bottlenecks (next 7 days)
                </Title>
                {d.bottlenecks.length === 0 ? (
                  <Empty>No resource is above the bottleneck threshold.</Empty>
                ) : (
                  <Table>
                    <Table.Tbody>
                      {d.bottlenecks.map((b) => (
                        <Table.Tr key={b.resource_id}>
                          <Table.Td ff="monospace">{b.resource_code}</Table.Td>
                          <Table.Td>
                            <LoadBar value={b.utilization_pct} />
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Open exceptions by type
                </Title>
                {Object.keys(d.exceptions_by_type).length === 0 ? (
                  <Empty>No open exceptions.</Empty>
                ) : (
                  <Table>
                    <Table.Tbody>
                      {Object.entries(d.exceptions_by_type).map(([type, n]) => (
                        <Table.Tr
                          key={type}
                          style={{ cursor: 'pointer' }}
                          onClick={() =>
                            void navigate({
                              to: '/planning/exceptions',
                              search: { status: 'open,acknowledged', view: type },
                            } as never)
                          }
                        >
                          <Table.Td>{label(type)}</Table.Td>
                          <Table.Td ta="right">{n}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                Upcoming operations
              </Title>
              {d.upcoming.length === 0 ? (
                <Empty>No published operation starts soon.</Empty>
              ) : (
                <Table striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Start</Table.Th>
                      <Table.Th>End</Table.Th>
                      <Table.Th>Order</Table.Th>
                      <Table.Th>Operation</Table.Th>
                      <Table.Th>Resource</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {d.upcoming.map((u) => (
                      <Table.Tr key={u.scheduled_operation_id}>
                        <Table.Td>{dateTime(u.start_at)}</Table.Td>
                        <Table.Td>{dateTime(u.end_at)}</Table.Td>
                        <Table.Td ff="monospace">{u.order_number}</Table.Td>
                        <Table.Td>{u.operation_code ?? '–'}</Table.Td>
                        <Table.Td>{u.resource?.code ?? '–'}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Card>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

// == production plans ============================================================================
export function ProductionPlansPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const [text, setText] = useState('');
  const [term] = useDebouncedValue(text, 250);
  const [scenarios, setScenarios] = useState(false);
  const [creating, setCreating] = useState(false);
  const plans = useProductionPlans({ siteId, status, q: term, scenarios });
  const access = useAccess();
  const open = useOpenPlanDoc();
  const { submit } = usePlanRun();
  const rows = plans.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Production plans</Title>
        {access.canAny(PP.PLAN_MANAGE) && (
          <Button onClick={() => setCreating(true)}>New plan</Button>
        )}
      </Group>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(ProductionPlanStatus.options)}
          value={status && !status.includes(',') ? status : null}
          onChange={setStatus}
        />
        <TextInput
          placeholder="Search number or name"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <Switch
          label="Scenarios"
          checked={scenarios}
          onChange={(e) => setScenarios(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={plans.isLoading} error={plans.error}>
        {rows.length === 0 ? (
          <Empty>No production plans match.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Plan</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Period</Table.Th>
                <Table.Th>Horizon</Table.Th>
                <Table.Th>Orders</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Rev.</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((p) => (
                <Table.Tr
                  key={p.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('plan', p.id)}
                >
                  <Table.Td ff="monospace">{p.plan_number}</Table.Td>
                  <Table.Td>
                    {p.name}
                    {p.scenario_name && (
                      <Text size="xs" c="dimmed">
                        Scenario: {p.scenario_name}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={p.site_id} />
                  </Table.Td>
                  <Table.Td>
                    {day(p.period_start)} – {day(p.period_end)}
                  </Table.Td>
                  <Table.Td>{label(p.horizon_type)}</Table.Td>
                  <Table.Td>{p.order_count}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={p.priority_level} />
                  </Table.Td>
                  <Table.Td>{p.revision_no}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={p.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={plans} />
      </QueryState>
      {creating && (
        <FieldsModal
          title="New production plan"
          submitLabel="Create"
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            { name: 'name', label: 'Name', required: true },
            {
              name: 'horizon_type',
              label: 'Horizon',
              type: 'select',
              options: opts(HorizonType.options),
              initial: 'weekly',
              required: true,
            },
            {
              name: 'priority_level',
              label: 'Priority',
              type: 'select',
              options: opts(PriorityLevel.options),
              initial: 'normal',
              required: true,
            },
            { name: 'period_start', label: 'Period start', type: 'date', required: true },
            { name: 'period_end', label: 'Period end', type: 'date', required: true },
            { name: 'description', label: 'Description', type: 'textarea', wide: true },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const r = await submit({ path: '/production-plans', body: v }, 'Plan created');
            if (r.id) open('plan', r.id);
          }}
        />
      )}
    </Stack>
  );
}

export function ProductionPlanDetailPage() {
  const { planId } = useParams({ strict: false }) as { planId: string };
  const plan = useProductionPlan(planId);
  const p = plan.data;
  const access = useAccess();
  const navigate = useNavigate();
  const { run, submit, isPending } = usePlanRun();
  const [editing, setEditing] = useState<'orders' | 'header' | 'scenario' | 'schedule' | null>(
    null,
  );
  const canManage = Boolean(p && access.can(PP.PLAN_MANAGE, p.site_id));
  const editable = Boolean(p && ['draft', 'approved'].includes(p.status));
  return (
    <QueryState isLoading={plan.isLoading} error={plan.error}>
      {p && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>
                  {p.plan_number} · {p.name}
                </Title>
                <PlanBadge value={p.status} size="md" />
                {p.is_scenario && <PlanBadge value="scenario" size="md" />}
              </Group>
              <Text c="dimmed" size="sm">
                <PlantName siteId={p.site_id} /> · {day(p.period_start)} – {day(p.period_end)} ·
                revision {p.revision_no}
              </Text>
            </Stack>
            <PlanActionBar
              base={`/production-plans/${p.id}`}
              actions={PLAN_ACTIONS}
              allowed={p.allowed_actions}
              siteId={p.site_id}
              version={p.version}
              extra={
                <>
                  {canManage && editable && (
                    <Button size="xs" variant="default" onClick={() => setEditing('header')}>
                      Edit
                    </Button>
                  )}
                  {access.can(PP.CAPACITY_CALCULATE, p.site_id) && p.order_count > 0 && (
                    <Button
                      size="xs"
                      variant="default"
                      loading={isPending}
                      onClick={() =>
                        void run(
                          { path: `/production-plans/${p.id}/evaluate` },
                          'Capacity and materials evaluated',
                        )
                      }
                    >
                      Evaluate
                    </Button>
                  )}
                  {access.can(PP.SCHEDULE_CREATE, p.site_id) &&
                    !p.is_scenario &&
                    ['approved', 'released', 'active'].includes(p.status) && (
                      <Button size="xs" onClick={() => setEditing('schedule')}>
                        Generate schedule
                      </Button>
                    )}
                </>
              }
            />
          </Group>
          {p.status === 'submitted' && p.approval_engine === 'workflow' && <InWorkflowNote />}
          {p.status_reason && (
            <Alert color="orange" title="Reason">
              {p.status_reason}
            </Alert>
          )}
          <Tabs defaultValue="orders" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="orders">Orders ({p.orders.length})</Tabs.Tab>
              <Tabs.Tab value="evaluation">Capacity & materials</Tabs.Tab>
              <Tabs.Tab value="progress">Progress</Tabs.Tab>
              <Tabs.Tab value="scenarios">Scenarios ({p.scenarios.length})</Tabs.Tab>
              <Tabs.Tab value="schedules">Schedules ({p.schedules.length})</Tabs.Tab>
              <Tabs.Tab value="details">Details</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="orders" pt="md">
              <Stack>
                {canManage && editable && (
                  <Group>
                    <Button size="xs" variant="default" onClick={() => setEditing('orders')}>
                      Choose orders
                    </Button>
                  </Group>
                )}
                <PlanOrdersTable plan={p} />
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="evaluation" pt="md">
              {p.latest_evaluation ? (
                <EvaluationView evaluation={p.latest_evaluation} revisionNo={p.revision_no} />
              ) : (
                <Empty>
                  Not evaluated yet. Evaluate the plan to check capacity, materials and labour.
                </Empty>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="progress" pt="md">
              <PlanProgressView planId={p.id} />
            </Tabs.Panel>
            <Tabs.Panel value="scenarios" pt="md">
              <ScenariosView plan={p} onCreate={() => setEditing('scenario')} />
            </Tabs.Panel>
            <Tabs.Panel value="schedules" pt="md">
              {p.schedules.length === 0 ? (
                <Empty>No schedule has been generated from this plan.</Empty>
              ) : (
                <Table>
                  <Table.Tbody>
                    {p.schedules.map((s) => (
                      <Table.Tr key={s.id}>
                        <Table.Td>
                          <PlanLink type="schedule" id={s.id}>
                            {s.schedule_number}
                          </PlanLink>
                        </Table.Td>
                        <Table.Td>
                          <PlanBadge value={s.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="details" pt="md">
              <Facts
                rows={[
                  ['Horizon', label(p.horizon_type)],
                  ['Priority', <PlanBadge key="p" value={p.priority_level} />],
                  ['Description', p.description ?? '–'],
                  ['Assumptions', p.assumptions.length ? p.assumptions.join('; ') : '–'],
                  ['Planned quantity', q(p.total_planned_quantity)],
                  ['Submitted', p.submitted_at ? dateTime(p.submitted_at) : '–'],
                  ['Approved', p.approved_at ? dateTime(p.approved_at) : '–'],
                  ['Released', p.released_at ? dateTime(p.released_at) : '–'],
                  ['Created', dateTime(p.created_at)],
                ]}
              />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <PlanHistory planId={p.id} />
            </Tabs.Panel>
          </Tabs>
          {editing === 'header' && (
            <FieldsModal
              title="Edit plan"
              fields={[
                { name: 'name', label: 'Name', required: true, initial: p.name },
                {
                  name: 'priority_level',
                  label: 'Priority',
                  type: 'select',
                  options: opts(PriorityLevel.options),
                  initial: p.priority_level,
                },
                {
                  name: 'period_start',
                  label: 'Period start',
                  type: 'date',
                  initial: p.period_start,
                },
                { name: 'period_end', label: 'Period end', type: 'date', initial: p.period_end },
                {
                  name: 'description',
                  label: 'Description',
                  type: 'textarea',
                  wide: true,
                  initial: p.description,
                },
                ...(p.status === 'approved'
                  ? [
                      {
                        name: 'change_reason',
                        label: 'Change reason (the plan returns to draft as a new revision)',
                        type: 'textarea' as const,
                        required: true,
                        wide: true,
                      },
                    ]
                  : []),
              ]}
              onClose={() => setEditing(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/production-plans/${p.id}`,
                    method: 'PATCH',
                    body: v,
                    version: p.version,
                  },
                  'Plan updated',
                )
              }
            />
          )}
          {editing === 'orders' && <ChooseOrdersModal plan={p} onClose={() => setEditing(null)} />}
          {editing === 'scenario' && (
            <FieldsModal
              title="New scenario"
              submitLabel="Create"
              fields={[
                { name: 'scenario_name', label: 'Scenario name', required: true },
                {
                  name: 'copy_orders',
                  label: "Copy the plan's orders",
                  type: 'checkbox',
                  initial: true,
                },
              ]}
              onClose={() => setEditing(null)}
              onSubmit={async (v) => {
                const r = await submit(
                  { path: `/production-plans/${p.id}/scenarios`, body: v },
                  'Scenario created',
                );
                if (r.id)
                  void navigate({ to: '/planning/plans/$planId', params: { planId: r.id } });
              }}
            />
          )}
          {editing === 'schedule' && (
            <RunModal
              title="Generate schedule"
              path={`/production-plans/${p.id}/generate-schedule`}
              defaults={{
                horizon_start: `${p.period_start}T00:00`,
                horizon_end: `${p.period_end}T23:59`,
              }}
              onClose={() => setEditing(null)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function PlanOrdersTable({ plan }: { plan: ProductionPlanDetail }) {
  if (plan.orders.length === 0) return <Empty>No orders in this plan yet.</Empty>;
  return (
    <Table striped>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>#</Table.Th>
          <Table.Th>Order</Table.Th>
          <Table.Th>Item</Table.Th>
          <Table.Th>Planned</Table.Th>
          <Table.Th>Remaining</Table.Th>
          <Table.Th>Due</Table.Th>
          <Table.Th>Priority</Table.Th>
          <Table.Th>Scheduled end</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {plan.orders.map((o) => (
          <Table.Tr key={o.id}>
            <Table.Td>{o.sequence}</Table.Td>
            <Table.Td ff="monospace">{o.production_order.order_number}</Table.Td>
            <Table.Td>{o.production_order.item?.code ?? '–'}</Table.Td>
            <Table.Td>{q(o.planned_quantity, o.uom)}</Table.Td>
            <Table.Td>{q(o.remaining_quantity, o.uom)}</Table.Td>
            <Table.Td>{day(o.due_date)}</Table.Td>
            <Table.Td>
              <PlanBadge value={o.priority_level ?? plan.priority_level} />
            </Table.Td>
            <Table.Td>{dateTime(o.scheduled_end_at)}</Table.Td>
            <Table.Td>
              <PlanBadge value={o.production_order.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** Pick the plannable orders of the plan's plant (and quantities / priorities). */
function ChooseOrdersModal({ plan, onClose }: { plan: ProductionPlanDetail; onClose: () => void }) {
  const [text, setText] = useState('');
  const [term] = useDebouncedValue(text, 250);
  const orders = usePlannableOrders(plan.site_id, { q: term });
  const [chosen, setChosen] = useState<Map<string, PlanOrderInput>>(
    () =>
      new Map(
        plan.orders.map((o) => [
          o.production_order.id,
          {
            production_order_id: o.production_order.id,
            planned_quantity: o.planned_quantity,
            priority_level: o.priority_level,
            due_date: o.due_date,
          },
        ]),
      ),
  );
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { submit, isPending } = usePlanRun();
  const known = new Set(plan.orders.map((o) => o.production_order.id));
  const fetched = orders.data ?? [];
  const list: {
    id: string;
    order_number: string;
    item_code: string | null;
    remaining_quantity: string;
    uom: string;
    committed_plan: string | null;
  }[] = [
    ...plan.orders
      .filter((o) => !fetched.some((x) => x.id === o.production_order.id))
      .map((o) => ({
        id: o.production_order.id,
        order_number: o.production_order.order_number,
        item_code: o.production_order.item?.code ?? null,
        remaining_quantity: o.remaining_quantity,
        uom: o.uom,
        committed_plan: null,
      })),
    ...fetched.map((o) => ({
      id: o.id,
      order_number: o.order_number,
      item_code: o.item?.code ?? null,
      remaining_quantity: o.remaining_quantity,
      uom: o.uom,
      committed_plan:
        o.committed_plan && o.committed_plan.id !== plan.id ? o.committed_plan.plan_number : null,
    })),
  ];
  const toggle = (id: string, on: boolean, remaining: string) =>
    setChosen((m) => {
      const next = new Map(m);
      if (on) next.set(id, { production_order_id: id, planned_quantity: remaining });
      else next.delete(id);
      return next;
    });
  const save = async () => {
    setError(null);
    try {
      await submit(
        {
          path: `/production-plans/${plan.id}/orders`,
          method: 'PUT',
          version: plan.version,
          body: {
            orders: [...chosen.values()].map((o, i) => ({ ...o, sequence: (i + 1) * 10 })),
            change_reason: reason.trim() || null,
          },
        },
        'Plan orders saved',
      );
      onClose();
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Choose production orders" size="xl" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <TextInput
          placeholder="Search order number"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <ScrollArea h={380}>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th />
                <Table.Th>Order</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th>Remaining</Table.Th>
                <Table.Th>Planned qty</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Note</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {list.map((o) => {
                const c = chosen.get(o.id);
                return (
                  <Table.Tr key={o.id}>
                    <Table.Td>
                      <Checkbox
                        checked={Boolean(c)}
                        onChange={(e) =>
                          toggle(o.id, e.currentTarget.checked, o.remaining_quantity)
                        }
                      />
                    </Table.Td>
                    <Table.Td ff="monospace">{o.order_number}</Table.Td>
                    <Table.Td>{o.item_code ?? '–'}</Table.Td>
                    <Table.Td>{q(o.remaining_quantity, o.uom)}</Table.Td>
                    <Table.Td w={130}>
                      <NumberInput
                        size="xs"
                        disabled={!c}
                        min={0}
                        value={c?.planned_quantity ?? ''}
                        onChange={(n) =>
                          setChosen((m) =>
                            new Map(m).set(o.id, { ...c!, planned_quantity: String(n) }),
                          )
                        }
                      />
                    </Table.Td>
                    <Table.Td w={130}>
                      <Select
                        size="xs"
                        disabled={!c}
                        clearable
                        placeholder="Plan's"
                        data={opts(PriorityLevel.options)}
                        value={c?.priority_level ?? null}
                        onChange={(v) =>
                          setChosen((m) =>
                            new Map(m).set(o.id, {
                              ...c!,
                              priority_level: (v as PriorityLevel | null) ?? null,
                            }),
                          )
                        }
                      />
                    </Table.Td>
                    <Table.Td>
                      {o.committed_plan && !known.has(o.id) ? (
                        <Text size="xs" c="orange">
                          In {o.committed_plan}
                        </Text>
                      ) : null}
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
          {list.length === 0 && <Empty>No plannable orders in this plant.</Empty>}
        </ScrollArea>
        {plan.status === 'approved' && (
          <Textarea
            label="Change reason (the plan returns to draft as a new revision)"
            required
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
          />
        )}
        <Group justify="space-between">
          <Text size="sm" c="dimmed">
            {chosen.size} order(s) chosen
          </Text>
          <Group>
            <Button variant="default" onClick={onClose}>
              Back
            </Button>
            <Button
              loading={isPending}
              disabled={plan.status === 'approved' && !reason.trim()}
              onClick={() => void save()}
            >
              Save orders
            </Button>
          </Group>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Capacity load, material readiness, labour and issues of a plan evaluation. */
export function EvaluationView({
  evaluation: e,
  revisionNo,
}: {
  evaluation: PlanEvaluation;
  revisionNo?: number;
}) {
  const s = e.summary;
  return (
    <Stack>
      {revisionNo !== undefined && e.plan_revision_no !== revisionNo && (
        <Alert color="yellow">
          This evaluation is of revision {e.plan_revision_no}; the plan has changed since. Evaluate
          again.
        </Alert>
      )}
      <SimpleGrid cols={{ base: 2, md: 4, lg: 6 }}>
        <Kpi
          label="Feasible"
          value={s.feasible ? 'Yes' : 'No'}
          color={s.feasible ? 'teal' : 'red'}
        />
        <Kpi label="Required" value={minutes(s.required_minutes)} />
        <Kpi label="Available" value={minutes(s.available_minutes)} />
        <Kpi label="Utilization" value={pctOf(s.capacity_utilization_pct)} />
        <Kpi label="Material readiness" value={pctOf(s.material_readiness_pct)} />
        <Kpi
          label="Labour shortage"
          value={minutes(s.labor_shortage_minutes)}
          color={Number(s.labor_shortage_minutes) > 0 ? 'orange' : undefined}
        />
      </SimpleGrid>
      <Text size="xs" c="dimmed">
        Evaluated {dateTime(e.evaluated_at)} · {s.orders} orders · {s.operations} operations
      </Text>
      {e.issues.length > 0 && (
        <Card withBorder>
          <Title order={5} mb="xs">
            Issues
          </Title>
          <Stack gap={4}>
            {e.issues.map((i, n) => (
              <Group key={`${i.code}-${n}`} gap="xs" wrap="nowrap">
                <PlanBadge value={i.severity} />
                <Text size="sm">{i.message}</Text>
              </Group>
            ))}
          </Stack>
        </Card>
      )}
      <Card withBorder>
        <Title order={5} mb="xs">
          Resource load
        </Title>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Resource</Table.Th>
              <Table.Th>Available</Table.Th>
              <Table.Th>Committed</Table.Th>
              <Table.Th>This plan</Table.Th>
              <Table.Th>Load</Table.Th>
              <Table.Th>Overloaded days</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {e.capacity.map((r) => (
              <Table.Tr key={r.resource_id}>
                <Table.Td>
                  <Text size="sm" ff="monospace" span>
                    {r.resource_code}
                  </Text>{' '}
                  {r.is_bottleneck && <PlanBadge value="critical" size="xs" />}
                </Table.Td>
                <Table.Td>{minutes(r.available_minutes)}</Table.Td>
                <Table.Td>{minutes(r.committed_minutes)}</Table.Td>
                <Table.Td>{minutes(r.required_minutes)}</Table.Td>
                <Table.Td>
                  <LoadBar value={r.utilization_pct} />
                </Table.Td>
                <Table.Td>{r.overloaded_buckets}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>
      <Card withBorder>
        <Title order={5} mb="xs">
          Materials
        </Title>
        <MaterialTable lines={e.materials} />
      </Card>
      {e.labor.length > 0 && (
        <Card withBorder>
          <Title order={5} mb="xs">
            Labour
          </Title>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Work center</Table.Th>
                <Table.Th>Skill</Table.Th>
                <Table.Th>Certification</Table.Th>
                <Table.Th>Required</Table.Th>
                <Table.Th>Qualified people</Table.Th>
                <Table.Th>Available</Table.Th>
                <Table.Th>Shortage</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {e.labor.map((l, i) => (
                <Table.Tr key={i}>
                  <Table.Td>{l.work_center?.code ?? '–'}</Table.Td>
                  <Table.Td>{l.skill_code ? `${l.skill_code} ≥ ${l.min_level}` : '–'}</Table.Td>
                  <Table.Td>{l.certification_code ?? '–'}</Table.Td>
                  <Table.Td>{minutes(l.required_minutes)}</Table.Td>
                  <Table.Td>{l.qualified_employees}</Table.Td>
                  <Table.Td>{minutes(l.available_minutes)}</Table.Td>
                  <Table.Td c={Number(l.shortage_minutes) > 0 ? 'red' : undefined}>
                    {minutes(l.shortage_minutes)}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      )}
    </Stack>
  );
}

export function MaterialTable({ lines }: { lines: PlanEvaluation['materials'] }) {
  if (lines.length === 0) return <Empty>No material requirements (no BOM on the orders).</Empty>;
  return (
    <Table striped>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Item</Table.Th>
          <Table.Th>Required</Table.Th>
          <Table.Th>Available</Table.Th>
          <Table.Th>Incoming</Table.Th>
          <Table.Th>Shortage</Table.Th>
          <Table.Th>Need date</Table.Th>
          <Table.Th>Ready date</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {lines.map((m) => (
          <Table.Tr key={m.item.id}>
            <Table.Td>
              <Text size="sm" ff="monospace" span>
                {m.item.code}
              </Text>{' '}
              <Text size="xs" c="dimmed" span>
                {m.item.name}
              </Text>
            </Table.Td>
            <Table.Td>{q(m.required_quantity, m.uom)}</Table.Td>
            <Table.Td>{q(m.available_quantity, m.uom)}</Table.Td>
            <Table.Td>{q(m.incoming_quantity, m.uom)}</Table.Td>
            <Table.Td c={Number(m.shortage_quantity) > 0 ? 'red' : undefined}>
              {q(m.shortage_quantity, m.uom)}
            </Table.Td>
            <Table.Td>{day(m.need_date)}</Table.Td>
            <Table.Td>{day(m.ready_date)}</Table.Td>
            <Table.Td>
              <PlanBadge value={m.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function PlanProgressView({ planId }: { planId: string }) {
  const progress = usePlanProgress(planId);
  const d = progress.data;
  return (
    <QueryState isLoading={progress.isLoading} error={progress.error}>
      {d && (
        <Stack>
          <Group>
            <Kpi label="Planned" value={q(d.planned_quantity)} />
            <Kpi label="Finished" value={q(d.finished_good_quantity)} />
            <Kpi label="Progress" value={pctOf(d.progress_pct)} />
          </Group>
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Order</Table.Th>
                <Table.Th>Planned</Table.Th>
                <Table.Th>Finished</Table.Th>
                <Table.Th>Progress</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Scheduled end</Table.Th>
                <Table.Th>Actual end</Table.Th>
                <Table.Th>On time</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {d.orders.map((o) => (
                <Table.Tr key={o.production_order_id}>
                  <Table.Td ff="monospace">{o.order_number}</Table.Td>
                  <Table.Td>{q(o.planned_quantity)}</Table.Td>
                  <Table.Td>{q(o.finished_good_quantity)}</Table.Td>
                  <Table.Td>
                    <LoadBar value={o.progress_pct} />
                  </Table.Td>
                  <Table.Td>{day(o.due_date)}</Table.Td>
                  <Table.Td>{dateTime(o.scheduled_end_at)}</Table.Td>
                  <Table.Td>{dateTime(o.actual_end_at)}</Table.Td>
                  <Table.Td>
                    {o.on_time === null ? '–' : o.on_time ? 'Yes' : <Text c="red">No</Text>}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Stack>
      )}
    </QueryState>
  );
}

function ScenariosView({ plan, onCreate }: { plan: ProductionPlanDetail; onCreate: () => void }) {
  const access = useAccess();
  const [other, setOther] = useState<string | null>(null);
  const cmp = usePlanComparison(plan.id, other);
  const c = cmp.data;
  return (
    <Stack>
      <Group>
        {!plan.is_scenario && access.can(PP.PLAN_MANAGE, plan.site_id) && (
          <Button size="xs" variant="default" onClick={onCreate}>
            New scenario
          </Button>
        )}
        <Select
          placeholder="Compare with a scenario"
          clearable
          data={plan.scenarios.map((s) => ({
            value: s.id,
            label: `${s.plan_number} · ${s.scenario_name ?? ''}`,
          }))}
          value={other}
          onChange={setOther}
        />
      </Group>
      {plan.scenarios.length === 0 && <Empty>No scenarios of this plan.</Empty>}
      {plan.scenarios.length > 0 && !other && (
        <Table>
          <Table.Tbody>
            {plan.scenarios.map((s) => (
              <Table.Tr key={s.id}>
                <Table.Td>
                  <PlanLink type="plan" id={s.id}>
                    {s.plan_number}
                  </PlanLink>
                </Table.Td>
                <Table.Td>{s.scenario_name}</Table.Td>
                <Table.Td>
                  <PlanBadge value={s.status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <QueryState isLoading={cmp.isLoading && Boolean(other)} error={cmp.error}>
        {c && other && (
          <Stack>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th />
                  <Table.Th>{c.base.plan.plan_number}</Table.Th>
                  <Table.Th>{c.other.plan.plan_number}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(
                  [
                    ['Orders', (x: typeof c.base) => x.plan.order_count],
                    ['Planned quantity', (x: typeof c.base) => q(x.plan.total_planned_quantity)],
                    [
                      'Feasible',
                      (x: typeof c.base) =>
                        x.evaluation ? (x.evaluation.summary.feasible ? 'Yes' : 'No') : '–',
                    ],
                    [
                      'Utilization',
                      (x: typeof c.base) => pctOf(x.evaluation?.summary.capacity_utilization_pct),
                    ],
                    [
                      'Material readiness',
                      (x: typeof c.base) => pctOf(x.evaluation?.summary.material_readiness_pct),
                    ],
                    [
                      'Overloaded resources',
                      (x: typeof c.base) => x.evaluation?.summary.overloaded_resources ?? '–',
                    ],
                  ] as const
                ).map(([k, f]) => (
                  <Table.Tr key={k}>
                    <Table.Td c="dimmed">{k}</Table.Td>
                    <Table.Td>{f(c.base)}</Table.Td>
                    <Table.Td>{f(c.other)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            <Text size="sm">
              Only in base: {c.orders_only_in_base.join(', ') || '–'} · Only in scenario:{' '}
              {c.orders_only_in_other.join(', ') || '–'}
            </Text>
            {c.quantity_differences.length > 0 && (
              <Text size="sm">
                Quantity differences:{' '}
                {c.quantity_differences
                  .map((d) => `${d.order_number} ${q(d.base)} → ${q(d.other)}`)
                  .join('; ')}
              </Text>
            )}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

function PlanHistory({ planId }: { planId: string }) {
  const versions = usePlanVersions(planId);
  return (
    <QueryState isLoading={versions.isLoading} error={versions.error}>
      {(versions.data ?? []).length === 0 ? (
        <Empty>No revisions recorded.</Empty>
      ) : (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Revision</Table.Th>
              <Table.Th>Reason</Table.Th>
              <Table.Th>Orders</Table.Th>
              <Table.Th>At</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(versions.data ?? []).map((v) => (
              <Table.Tr key={v.id}>
                <Table.Td>{v.revision_no}</Table.Td>
                <Table.Td>{v.reason ?? '–'}</Table.Td>
                <Table.Td>
                  {Array.isArray(v.snapshot.orders) ? v.snapshot.orders.length : '–'}
                </Table.Td>
                <Table.Td>{dateTime(v.created_at)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

// == scheduling runs =============================================================================
/** Starts a scheduling run (horizon, strategy) and opens it. */
function RunModal({
  title,
  path,
  defaults,
  extraBody,
  onClose,
}: {
  title: string;
  path: string;
  defaults: { horizon_start?: string; horizon_end?: string; site_id?: string | null };
  extraBody?: Partial<CreateRunBody>;
  onClose: () => void;
}) {
  const open = useOpenPlanDoc();
  const { submit } = usePlanRun();
  return (
    <FieldsModal
      title={title}
      submitLabel="Run scheduler"
      intro={
        <Text size="sm" c="dimmed">
          The scheduler places every operation on a compatible resource within working time,
          material readiness and labour, and produces a draft version to review before publishing.
        </Text>
      }
      fields={[
        ...(defaults.site_id !== undefined
          ? [
              {
                name: 'site_id',
                label: 'Plant',
                type: 'plant' as const,
                required: true,
                initial: defaults.site_id,
              },
            ]
          : []),
        { name: 'name', label: 'Schedule name' },
        {
          name: 'horizon_start',
          label: 'Horizon start',
          type: 'datetime',
          initial: defaults.horizon_start ?? null,
        },
        {
          name: 'horizon_end',
          label: 'Horizon end',
          type: 'datetime',
          initial: defaults.horizon_end ?? null,
        },
        {
          name: 'direction',
          label: 'Direction',
          type: 'select',
          options: opts(['forward', 'backward']),
          initial: 'forward',
        },
        {
          name: 'capacity_mode',
          label: 'Capacity',
          type: 'select',
          options: [
            { value: 'finite', label: 'finite' },
            { value: 'infinite', label: 'infinite (load analysis only)' },
          ],
          initial: 'finite',
        },
        {
          name: 'dispatch_rule',
          label: 'Dispatch rule',
          type: 'select',
          options: opts(DispatchRule.options),
          initial: 'priority',
        },
        {
          name: 'material_mode',
          label: 'Material constraint',
          type: 'select',
          options: opts(['hard', 'warn', 'ignore']),
          initial: 'warn',
        },
        {
          name: 'labor_mode',
          label: 'Labour constraint',
          type: 'select',
          options: opts(['hard', 'warn', 'ignore']),
          initial: 'warn',
        },
        {
          name: 'minimize_changeovers',
          label: 'Minimize changeovers',
          type: 'checkbox',
          initial: true,
        },
        { name: 'async', label: 'Run in the background', type: 'checkbox', initial: false },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const strategy = Object.fromEntries(
          (
            [
              'direction',
              'capacity_mode',
              'dispatch_rule',
              'material_mode',
              'labor_mode',
              'minimize_changeovers',
            ] as const
          )
            .filter((k) => v[k] !== undefined && v[k] !== null)
            .map((k) => [k, v[k]]),
        );
        const r = await submit(
          {
            path,
            body: {
              ...extraBody,
              ...(v.site_id ? { site_id: v.site_id } : {}),
              name: v.name ?? null,
              horizon_start: v.horizon_start ?? null,
              horizon_end: v.horizon_end ?? null,
              strategy,
              async: Boolean(v.async),
            },
          },
          'Scheduling run started',
        );
        if (r.id) open('run', r.id);
      }}
    />
  );
}

export function SchedulingRunsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const runs = useRuns({ siteId, status });
  const access = useAccess();
  const open = useOpenPlanDoc();
  const [creating, setCreating] = useState(false);
  const rows = runs.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Scheduling runs</Title>
        {access.canAny(PP.SCHEDULE_CREATE) && (
          <Button onClick={() => setCreating(true)}>Schedule open orders</Button>
        )}
      </Group>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(RunStatus.options)}
          value={status}
          onChange={setStatus}
        />
      </Group>
      <QueryState isLoading={runs.isLoading} error={runs.error}>
        {rows.length === 0 ? (
          <Empty>No scheduling runs.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Run</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Horizon</Table.Th>
                <Table.Th>Rule</Table.Th>
                <Table.Th>Scheduled</Table.Th>
                <Table.Th>Unscheduled</Table.Th>
                <Table.Th>Feasible</Table.Th>
                <Table.Th>Duration</Table.Th>
                <Table.Th>Requested</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('run', r.id)}
                >
                  <Table.Td ff="monospace">{r.run_number}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={r.site_id} />
                  </Table.Td>
                  <Table.Td>
                    {dateTime(r.horizon_start)} – {dateTime(r.horizon_end)}
                  </Table.Td>
                  <Table.Td>{label(r.strategy.dispatch_rule)}</Table.Td>
                  <Table.Td>{r.scheduled_count}</Table.Td>
                  <Table.Td c={r.unscheduled_count ? 'red' : undefined}>
                    {r.unscheduled_count}
                  </Table.Td>
                  <Table.Td>{r.is_feasible === null ? '–' : r.is_feasible ? 'Yes' : 'No'}</Table.Td>
                  <Table.Td>{r.duration_ms === null ? '–' : `${r.duration_ms} ms`}</Table.Td>
                  <Table.Td>{dateTime(r.requested_at)}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={runs} />
      </QueryState>
      {creating && (
        <RunModal
          title="Schedule open orders"
          path="/scheduling-runs"
          defaults={{ site_id: siteId }}
          onClose={() => setCreating(false)}
        />
      )}
    </Stack>
  );
}

export function SchedulingRunDetailPage() {
  const { runId } = useParams({ strict: false }) as { runId: string };
  const run = useRun(runId);
  const r = run.data;
  const access = useAccess();
  const { run: exec, isPending } = usePlanRun();
  const open = useOpenPlanDoc();
  return (
    <QueryState isLoading={run.isLoading} error={run.error}>
      {r && (
        <Stack>
          <Group justify="space-between">
            <Group gap="xs">
              <Title order={2}>{r.run_number}</Title>
              <PlanBadge value={r.status} size="md" />
            </Group>
            <Group gap="xs">
              {r.status === 'queued' && access.can(PP.SCHEDULE_CREATE, r.site_id) && (
                <Button
                  size="xs"
                  color="red"
                  variant="light"
                  loading={isPending}
                  onClick={() =>
                    void exec({ path: `/scheduling-runs/${r.id}/cancel` }, 'Run cancelled')
                  }
                >
                  Cancel run
                </Button>
              )}
              {r.schedule_id && (
                <Button size="xs" onClick={() => open('schedule', r.schedule_id!)}>
                  Open schedule
                </Button>
              )}
            </Group>
          </Group>
          {r.error_message && (
            <Alert color="red" title={r.error_code ?? 'Failed'}>
              {r.error_message}
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Plant', <PlantName key="s" siteId={r.site_id} />],
                  ['Horizon', `${dateTime(r.horizon_start)} – ${dateTime(r.horizon_end)}`],
                  [
                    'Plan',
                    r.plan_id ? (
                      <PlanLink key="p" type="plan" id={r.plan_id}>
                        open plan
                      </PlanLink>
                    ) : (
                      '–'
                    ),
                  ],
                  [
                    'Strategy',
                    `${r.strategy.direction}, ${r.strategy.capacity_mode} capacity, ${label(r.strategy.dispatch_rule)}; material ${r.strategy.material_mode}, labour ${r.strategy.labor_mode}`,
                  ],
                  ['Requested', dateTime(r.requested_at)],
                  ['Finished', dateTime(r.finished_at)],
                  ['Duration', r.duration_ms === null ? '–' : `${r.duration_ms} ms`],
                ]}
              />
            </Card>
            {r.summary && (
              <Card withBorder>
                <Facts
                  rows={[
                    ['Operations', `${r.summary.scheduled} of ${r.summary.operations} scheduled`],
                    ['Makespan', minutes(r.summary.makespan_minutes)],
                    ['Late orders', r.summary.late_orders],
                    ['Total tardiness', minutes(r.summary.total_tardiness_minutes)],
                    [
                      'Changeovers',
                      `${r.summary.changeovers} (${minutes(r.summary.setup_minutes)})`,
                    ],
                    [
                      'Conflicts',
                      `${r.summary.hard_conflicts} hard · ${r.summary.soft_conflicts} soft`,
                    ],
                  ]}
                />
              </Card>
            )}
          </SimpleGrid>
          {r.diagnostics && (
            <>
              {r.diagnostics.warnings.length > 0 && (
                <Alert color="yellow" title="Warnings">
                  {r.diagnostics.warnings.map((w) => (
                    <Text key={w} size="sm">
                      {w}
                    </Text>
                  ))}
                </Alert>
              )}
              {r.diagnostics.unscheduled.length > 0 && (
                <Card withBorder>
                  <Title order={5} mb="xs">
                    Not scheduled
                  </Title>
                  <Table>
                    <Table.Tbody>
                      {r.diagnostics.unscheduled.map((u) => (
                        <Table.Tr key={`${u.production_order_id}-${u.op_key}`}>
                          <Table.Td ff="monospace">{u.order_number}</Table.Td>
                          <Table.Td>{u.operation_code ?? u.op_key}</Table.Td>
                          <Table.Td>
                            <PlanBadge value={u.reason_code.toLowerCase()} />
                          </Table.Td>
                          <Table.Td>{u.reason}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Card>
              )}
              {r.diagnostics.bottlenecks.length > 0 && (
                <Card withBorder>
                  <Title order={5} mb="xs">
                    Bottlenecks
                  </Title>
                  {r.diagnostics.bottlenecks.map((b) => (
                    <Group key={b.resource_id}>
                      <Text ff="monospace" size="sm" w={120}>
                        {b.resource_code}
                      </Text>
                      <LoadBar value={b.utilization_pct} />
                    </Group>
                  ))}
                </Card>
              )}
            </>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// == production schedules ========================================================================
export function SchedulesPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const [text, setText] = useState('');
  const [term] = useDebouncedValue(text, 250);
  const schedules = useSchedules({ siteId, status, q: term });
  const open = useOpenPlanDoc();
  const rows = schedules.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Production schedules</Title>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(ProductionScheduleStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          placeholder="Search number or name"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={schedules.isLoading} error={schedules.error}>
        {rows.length === 0 ? (
          <Empty>
            No schedules. Generate one from an approved plan or from the scheduling runs screen.
          </Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Schedule</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Plan</Table.Th>
                <Table.Th>Horizon</Table.Th>
                <Table.Th>Published</Table.Th>
                <Table.Th>Exceptions</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((s) => (
                <Table.Tr
                  key={s.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('schedule', s.id)}
                >
                  <Table.Td ff="monospace">{s.schedule_number}</Table.Td>
                  <Table.Td>
                    {s.name} {s.is_locked && <PlanBadge value="locked" size="xs" />}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={s.site_id} />
                  </Table.Td>
                  <Table.Td>{s.plan?.plan_number ?? '–'}</Table.Td>
                  <Table.Td>
                    {dateTime(s.horizon_start)} – {dateTime(s.horizon_end)}
                  </Table.Td>
                  <Table.Td>{s.published_version_no ? `v${s.published_version_no}` : '–'}</Table.Td>
                  <Table.Td c={s.open_exceptions ? 'red' : undefined}>{s.open_exceptions}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={s.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={schedules} />
      </QueryState>
    </Stack>
  );
}

export function ScheduleDetailPage() {
  const { scheduleId } = useParams({ strict: false }) as { scheduleId: string };
  const schedule = useSchedule(scheduleId);
  const s = schedule.data;
  const access = useAccess();
  const navigate = useNavigate();
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState('machine');
  const [selectedBar, setSelectedBar] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'revision' | 'rerun' | null>(null);
  const versionId = picked ?? s?.latest_version_id ?? null;
  const version = useScheduleVersion(versionId);
  const gantt = useGantt(s?.id ?? null, versionId, view);
  const v = version.data;
  const selectedOp = v?.operations.find((o) => o.id === selectedBar) ?? null;
  const { run: move } = usePlanRun();
  const draggable = Boolean(
    s && v && v.status === 'draft' && !s.is_locked && access.can(PP.SCHEDULE_CREATE, s.site_id),
  );
  /** A bar dropped on the Gantt chart: new start, and a new machine when dropped on its row. */
  const onMove = (barId: string, startIso: string, rowKey: string) => {
    if (!v) return;
    const bar = gantt.data?.bars.find((x) => x.id === barId);
    const body: Record<string, unknown> = { start_at: startIso };
    if (view === 'machine' && bar && rowKey !== bar.row_key) {
      const [resourceType, resourceId, slot] = rowKey.split(':');
      Object.assign(body, {
        resource_type: resourceType,
        resource_id: resourceId,
        slot_no: Number(slot) || 1,
      });
    }
    setSelectedBar(barId);
    void move(
      { path: `/scheduled-operations/${barId}`, method: 'PATCH', version: v.version, body },
      'Operation moved; the version was validated again',
    ).catch(() => undefined);
  };
  return (
    <QueryState isLoading={schedule.isLoading} error={schedule.error}>
      {s && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>
                  {s.schedule_number} · {s.name}
                </Title>
                <PlanBadge value={s.status} size="md" />
                {s.is_locked && <PlanBadge value="locked" size="md" />}
              </Group>
              <Text size="sm" c="dimmed">
                <PlantName siteId={s.site_id} /> · {dateTime(s.horizon_start)} –{' '}
                {dateTime(s.horizon_end)}
                {s.plan && (
                  <>
                    {' · plan '}
                    <PlanLink type="plan" id={s.plan.id}>
                      {s.plan.plan_number}
                    </PlanLink>
                  </>
                )}
              </Text>
              {s.lock_reason && (
                <Text size="sm" c="orange">
                  Locked: {s.lock_reason}
                </Text>
              )}
            </Stack>
            <PlanActionBar
              base={`/schedules/${s.id}`}
              actions={SCHEDULE_ACTIONS}
              allowed={s.allowed_actions}
              siteId={s.site_id}
              version={s.version}
              extra={
                <>
                  {s.status === 'published' && access.can(PP.REVISION_CREATE, s.site_id) && (
                    <Button size="xs" onClick={() => setDialog('revision')}>
                      Revise schedule
                    </Button>
                  )}
                  {s.status === 'draft' && access.can(PP.SCHEDULE_CREATE, s.site_id) && (
                    <Button size="xs" variant="default" onClick={() => setDialog('rerun')}>
                      Run again
                    </Button>
                  )}
                </>
              }
            />
          </Group>
          {s.open_exceptions > 0 && (
            <Alert
              color="red"
              style={{ cursor: 'pointer' }}
              onClick={() =>
                void navigate({
                  to: '/planning/exceptions',
                  search: { status: 'open,acknowledged' },
                } as never)
              }
            >
              {s.open_exceptions} open exception(s) affect this schedule.
            </Alert>
          )}
          <Card withBorder>
            <Group justify="space-between" mb="sm">
              <Group>
                <Select
                  label="Version"
                  data={s.versions.map((x) => ({
                    value: x.id,
                    label: `v${x.version_no} · ${label(x.status)}${x.id === s.published_version_id ? ' (published)' : ''}`,
                  }))}
                  value={versionId}
                  onChange={(x) => {
                    setPicked(x);
                    setSelectedBar(null);
                  }}
                />
                {v && (
                  <Stack gap={0}>
                    <Text size="xs" c="dimmed">
                      Status
                    </Text>
                    <Group gap={4}>
                      <PlanBadge value={v.status} />
                      {v.analysis_only && <PlanBadge value="analysis_only" />}
                      {!v.is_feasible && <PlanBadge value="infeasible" />}
                    </Group>
                  </Stack>
                )}
              </Group>
              {v && (
                <PlanActionBar
                  base={`/schedule-versions/${v.id}`}
                  actions={VERSION_ACTIONS}
                  allowed={v.allowed_actions}
                  siteId={s.site_id}
                  version={v.version}
                />
              )}
            </Group>
            {v?.status_reason && (
              <Text size="sm" c="orange" mb="xs">
                {v.status_reason}
              </Text>
            )}
            {v?.metrics && (
              <SimpleGrid cols={{ base: 2, md: 6 }} mb="sm">
                <Kpi label="Operations" value={`${v.metrics.scheduled}/${v.metrics.operations}`} />
                <Kpi label="Makespan" value={minutes(v.metrics.makespan_minutes)} />
                <Kpi
                  label="Late orders"
                  value={v.metrics.late_orders}
                  color={v.metrics.late_orders ? 'orange' : undefined}
                />
                <Kpi label="Changeovers" value={v.metrics.changeovers} />
                <Kpi
                  label="Hard conflicts"
                  value={v.hard_conflicts}
                  color={v.hard_conflicts ? 'red' : undefined}
                />
                <Kpi label="Soft conflicts" value={v.soft_conflicts} />
              </SimpleGrid>
            )}
            <SegmentedControl
              mb="sm"
              size="xs"
              value={view}
              onChange={setView}
              data={[
                { value: 'machine', label: 'By machine' },
                { value: 'work_center', label: 'By work center' },
                { value: 'order', label: 'By order' },
                { value: 'employee', label: 'By employee' },
              ]}
            />
            {draggable && (
              <Text size="xs" c="dimmed" mb={4}>
                Drag a bar to move the operation; drop it on another machine&apos;s row to reassign
                it (by machine view). Successors that would start too early move with it.
              </Text>
            )}
            <QueryState isLoading={gantt.isLoading} error={gantt.error}>
              {gantt.data && (
                <GanttChart
                  gantt={gantt.data}
                  selected={selectedBar}
                  onSelect={setSelectedBar}
                  onMove={draggable ? onMove : undefined}
                />
              )}
            </QueryState>
          </Card>
          {selectedOp && v && (
            <OperationPanel
              op={selectedOp}
              version={v}
              siteId={s.site_id}
              editable={v.status === 'draft' && !s.is_locked}
              onClose={() => setSelectedBar(null)}
            />
          )}
          <Tabs defaultValue="operations" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="operations">Operations</Tabs.Tab>
              <Tabs.Tab value="conflicts">Conflicts ({v?.conflicts.length ?? 0})</Tabs.Tab>
              <Tabs.Tab value="compare">Compare</Tabs.Tab>
              <Tabs.Tab value="actuals">Plan vs actual</Tabs.Tab>
              <Tabs.Tab value="revisions">Revisions ({s.revisions.length})</Tabs.Tab>
              <Tabs.Tab value="versions">Versions ({s.versions.length})</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="operations" pt="md">
              {v && <OperationsTable version={v} onSelect={setSelectedBar} />}
            </Tabs.Panel>
            <Tabs.Panel value="conflicts" pt="md">
              {v && v.conflicts.length === 0 && <Empty>No conflicts in this version.</Empty>}
              {v && v.conflicts.length > 0 && (
                <Table>
                  <Table.Tbody>
                    {v.conflicts.map((c) => (
                      <Table.Tr
                        key={c.id}
                        style={{ cursor: c.scheduled_operation_id ? 'pointer' : undefined }}
                        onClick={() =>
                          c.scheduled_operation_id && setSelectedBar(c.scheduled_operation_id)
                        }
                      >
                        <Table.Td>
                          <PlanBadge value={c.severity} />
                        </Table.Td>
                        <Table.Td>{label(c.conflict_type)}</Table.Td>
                        <Table.Td>{c.message}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="compare" pt="md">
              <CompareVersions
                versions={s.versions.map((x) => ({ id: x.id, no: x.version_no }))}
                defaultBase={s.published_version_id ?? s.original_version_id}
                defaultTarget={versionId}
              />
            </Tabs.Panel>
            <Tabs.Panel value="actuals" pt="md">
              <ActualsView scheduleId={s.id} />
            </Tabs.Panel>
            <Tabs.Panel value="revisions" pt="md">
              {s.revisions.length === 0 ? (
                <Empty>No revisions.</Empty>
              ) : (
                <Table>
                  <Table.Tbody>
                    {s.revisions.map((r) => (
                      <Table.Tr key={r.id}>
                        <Table.Td>
                          <PlanLink type="revision" id={r.id}>
                            {r.revision_number}
                          </PlanLink>
                        </Table.Td>
                        <Table.Td>{label(r.revision_type)}</Table.Td>
                        <Table.Td>{r.reason}</Table.Td>
                        <Table.Td>{dateTime(r.created_at)}</Table.Td>
                        <Table.Td>
                          <PlanBadge value={r.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="versions" pt="md">
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Version</Table.Th>
                    <Table.Th>Kind</Table.Th>
                    <Table.Th>Operations</Table.Th>
                    <Table.Th>Feasible</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th>Published</Table.Th>
                    <Table.Th>Status</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {s.versions.map((x) => (
                    <Table.Tr
                      key={x.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setPicked(x.id)}
                    >
                      <Table.Td>v{x.version_no}</Table.Td>
                      <Table.Td>{label(x.kind)}</Table.Td>
                      <Table.Td>{x.operation_count}</Table.Td>
                      <Table.Td>{x.is_feasible ? 'Yes' : 'No'}</Table.Td>
                      <Table.Td>{dateTime(x.created_at)}</Table.Td>
                      <Table.Td>{dateTime(x.published_at)}</Table.Td>
                      <Table.Td>
                        <PlanBadge value={x.status} />
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Tabs.Panel>
          </Tabs>
          {dialog === 'revision' && (
            <CreateRevisionModal
              scheduleId={s.id}
              siteId={s.site_id}
              operations={v?.operations ?? []}
              onClose={() => setDialog(null)}
            />
          )}
          {dialog === 'rerun' && (
            <RunModal
              title="Run the scheduler again"
              path="/scheduling-runs"
              extraBody={{ schedule_id: s.id, plan_id: s.plan?.id ?? null, site_id: s.site_id }}
              defaults={{
                horizon_start: toLocalInput(s.horizon_start) ?? undefined,
                horizon_end: toLocalInput(s.horizon_end) ?? undefined,
              }}
              onClose={() => setDialog(null)}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function OperationsTable({
  version,
  onSelect,
}: {
  version: ScheduleVersionDetail;
  onSelect: (id: string) => void;
}) {
  if (version.operations.length === 0) return <Empty>No operations.</Empty>;
  return (
    <Table striped highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Order</Table.Th>
          <Table.Th>Operation</Table.Th>
          <Table.Th>Resource</Table.Th>
          <Table.Th>Start</Table.Th>
          <Table.Th>End</Table.Th>
          <Table.Th>Setup + run</Table.Th>
          <Table.Th>Late</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {version.operations.map((o) => (
          <Table.Tr key={o.id} style={{ cursor: 'pointer' }} onClick={() => onSelect(o.id)}>
            <Table.Td ff="monospace">{o.order_number}</Table.Td>
            <Table.Td>
              {o.operation_code ?? o.op_key} · {o.name} {o.is_pinned && '📌'}
            </Table.Td>
            <Table.Td>{o.resource?.code ?? '–'}</Table.Td>
            <Table.Td>{dateTime(o.start_at)}</Table.Td>
            <Table.Td>{dateTime(o.end_at)}</Table.Td>
            <Table.Td>
              {minutes(
                Number(o.setup_minutes) + Number(o.changeover_minutes) + Number(o.run_minutes),
              )}
            </Table.Td>
            <Table.Td c={o.late_minutes > 0 ? 'orange' : undefined}>
              {o.late_minutes > 0 ? minutes(o.late_minutes) : '–'}
            </Table.Td>
            <Table.Td>
              <PlanBadge value={o.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** Why an operation sits where it is, and (on a draft) a manual move / reassign / pin. */
function OperationPanel({
  op,
  version,
  siteId,
  editable,
  onClose,
}: {
  op: ScheduledOperation;
  version: ScheduleVersionDetail;
  siteId: string;
  editable: boolean;
  onClose: () => void;
}) {
  const access = useAccess();
  const { submit, isPending } = usePlanRun();
  const [start, setStart] = useState(toLocalInput(op.start_at) ?? '');
  const [resource, setResource] = useState<string | null>(op.resource?.id ?? null);
  const [resourceType, setResourceType] = useState<string | null>(op.resource_type);
  const [pinned, setPinned] = useState(op.is_pinned);
  const [cascade, setCascade] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canEdit = editable && access.can(PP.SCHEDULE_CREATE, siteId);
  const save = async () => {
    setError(null);
    try {
      await submit(
        {
          path: `/scheduled-operations/${op.id}`,
          method: 'PATCH',
          version: version.version,
          body: {
            ...(start && start !== toLocalInput(op.start_at)
              ? { start_at: new Date(start).toISOString() }
              : {}),
            ...(resource && resource !== op.resource?.id
              ? { resource_id: resource, resource_type: resourceType }
              : {}),
            is_pinned: pinned,
            cascade,
          },
        },
        'Operation moved; the version was validated again',
      );
    } catch (e) {
      setError(describeError(e));
    }
  };
  const ex = op.explanation;
  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <Title order={5}>
          {op.order_number} · {op.operation_code ?? op.op_key} {op.name}
        </Title>
        <Button size="xs" variant="subtle" onClick={onClose}>
          Close
        </Button>
      </Group>
      <SimpleGrid cols={{ base: 1, md: 2 }}>
        <Stack gap="xs">
          <Facts
            rows={[
              ['Item', op.item ? `${op.item.code} · ${op.item.name}` : '–'],
              ['Resource', op.resource ? `${op.resource.code} · ${op.resource.name}` : '–'],
              ['Planned', `${dateTime(op.start_at)} – ${dateTime(op.end_at)}`],
              [
                'Durations',
                `setup ${minutes(op.setup_minutes)}, changeover ${minutes(op.changeover_minutes)}, run ${minutes(op.run_minutes)}`,
              ],
              ['Quantity', q(op.quantity)],
              ['Due', dateTime(op.due_at)],
              ['Material ready', dateTime(op.material_ready_at)],
              ['Priority', op.priority_level ? label(op.priority_level) : '–'],
              ['Labour', op.labor.map((l) => l.display_name).join(', ') || '–'],
              [
                'Actual',
                op.actual
                  ? `${label(op.actual.status)} · ${dateTime(op.actual.actual_start_at)} – ${dateTime(op.actual.actual_end_at)}`
                  : '–',
              ],
              ['Flags', op.constraint_flags.map(label).join(', ') || '–'],
            ]}
          />
        </Stack>
        <Stack gap="xs">
          {ex && (
            <Card withBorder bg="var(--app-surface-2)">
              <Text size="sm" fw={600}>
                Why here
              </Text>
              <Text size="sm">
                Starts at {dateTime(op.start_at)} because of: <b>{label(ex.start_reason)}</b> —{' '}
                {ex.start_detail}
              </Text>
              <Text size="sm">
                Resource: {ex.chosen ?? '–'} — {ex.chosen_reason}
              </Text>
              {ex.candidates.length > 0 && (
                <Table fz="xs" mt={4}>
                  <Table.Tbody>
                    {ex.candidates.map((c) => (
                      <Table.Tr key={c.resource_id}>
                        <Table.Td ff="monospace">{c.resource_code}</Table.Td>
                        <Table.Td>{label(c.outcome)}</Table.Td>
                        <Table.Td>{dateTime(c.earliest_finish)}</Table.Td>
                        <Table.Td>{c.note ?? ''}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
              {ex.constraints.length > 0 && (
                <Text size="xs" c="dimmed">
                  Constraints: {ex.constraints.join('; ')}
                </Text>
              )}
            </Card>
          )}
          {canEdit && (
            <Card withBorder>
              <Stack gap="xs">
                <Text size="sm" fw={600}>
                  Adjust
                </Text>
                {error && <Alert color="red">{error}</Alert>}
                <TextInput
                  type="datetime-local"
                  label="Start"
                  value={start}
                  onChange={(e) => setStart(e.currentTarget.value)}
                />
                <ResourcePicker
                  siteId={siteId}
                  value={resource}
                  types={['machine', 'workstation']}
                  onChange={(id, r) => {
                    setResource(id);
                    setResourceType(r?.resource_type ?? null);
                  }}
                />
                <Checkbox
                  label="Pin (the scheduler keeps it here on reruns)"
                  checked={pinned}
                  onChange={(e) => setPinned(e.currentTarget.checked)}
                />
                <Checkbox
                  label="Move successors that would start before this ends"
                  checked={cascade}
                  onChange={(e) => setCascade(e.currentTarget.checked)}
                />
                <Group justify="flex-end">
                  <Button size="xs" loading={isPending} onClick={() => void save()}>
                    Apply
                  </Button>
                </Group>
              </Stack>
            </Card>
          )}
        </Stack>
      </SimpleGrid>
    </Card>
  );
}

function CompareVersions({
  versions,
  defaultBase,
  defaultTarget,
}: {
  versions: { id: string; no: number }[];
  defaultBase: string | null;
  defaultTarget: string | null;
}) {
  const [base, setBase] = useState<string | null>(defaultBase);
  const [target, setTarget] = useState<string | null>(defaultTarget);
  const cmp = useVersionComparison(base !== target ? base : null, target);
  const data = versions.map((v) => ({ value: v.id, label: `v${v.no}` }));
  const c = cmp.data;
  return (
    <Stack>
      <Group>
        <Select label="Base" data={data} value={base} onChange={setBase} />
        <Select label="Target" data={data} value={target} onChange={setTarget} />
      </Group>
      {base === target && <Empty>Choose two different versions.</Empty>}
      <QueryState isLoading={cmp.isLoading && base !== target} error={cmp.error}>
        {c && <ComparisonView comparison={c} />}
      </QueryState>
    </Stack>
  );
}

export function ComparisonView({
  comparison: c,
}: {
  comparison: {
    summary: Record<string, number>;
    orders: {
      production_order_id: string;
      order_number: string;
      base_end_at: string | null;
      target_end_at: string | null;
      delta_minutes: number | null;
      due_at: string | null;
      late_in_base: boolean;
      late_in_target: boolean;
    }[];
    changes: {
      op_key: string;
      production_order_id: string;
      order_number: string;
      operation_code: string | null;
      change_type: string;
      start_shift_minutes: number | null;
    }[];
  };
}) {
  return (
    <Stack>
      <Group>
        {Object.entries(c.summary).map(([k, n]) => (
          <Kpi key={k} label={label(k)} value={n} />
        ))}
      </Group>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Order</Table.Th>
            <Table.Th>Base end</Table.Th>
            <Table.Th>New end</Table.Th>
            <Table.Th>Shift</Table.Th>
            <Table.Th>Due</Table.Th>
            <Table.Th>Late</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {c.orders.map((o) => (
            <Table.Tr key={o.production_order_id}>
              <Table.Td ff="monospace">{o.order_number}</Table.Td>
              <Table.Td>{dateTime(o.base_end_at)}</Table.Td>
              <Table.Td>{dateTime(o.target_end_at)}</Table.Td>
              <Table.Td
                c={
                  o.delta_minutes && o.delta_minutes > 0
                    ? 'orange'
                    : o.delta_minutes
                      ? 'teal'
                      : undefined
                }
              >
                {o.delta_minutes === null ? '–' : minutes(o.delta_minutes)}
              </Table.Td>
              <Table.Td>{dateTime(o.due_at)}</Table.Td>
              <Table.Td>
                {o.late_in_base ? 'was late' : ''}
                {o.late_in_base && o.late_in_target ? ', ' : ''}
                {o.late_in_target ? (
                  <Text span c="red" size="sm">
                    late
                  </Text>
                ) : (
                  ''
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {c.changes.length > 0 && (
        <Table fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Order</Table.Th>
              <Table.Th>Operation</Table.Th>
              <Table.Th>Change</Table.Th>
              <Table.Th>Start shift</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {c.changes.map((x) => (
              <Table.Tr key={`${x.production_order_id}-${x.op_key}-${x.change_type}`}>
                <Table.Td ff="monospace">{x.order_number}</Table.Td>
                <Table.Td>{x.operation_code ?? x.op_key}</Table.Td>
                <Table.Td>
                  <PlanBadge value={x.change_type} />
                </Table.Td>
                <Table.Td>
                  {x.start_shift_minutes === null ? '–' : minutes(x.start_shift_minutes)}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}

function ActualsView({ scheduleId }: { scheduleId: string }) {
  const actuals = useScheduleActuals(scheduleId);
  const a = actuals.data;
  return (
    <QueryState isLoading={actuals.isLoading} error={actuals.error}>
      {a && !a.version_id && <Empty>Nothing published yet.</Empty>}
      {a?.version_id && (
        <Stack>
          <Kpi label="Schedule adherence" value={pctOf(a.adherence_pct)} />
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Order</Table.Th>
                <Table.Th>Operation</Table.Th>
                <Table.Th>Planned start</Table.Th>
                <Table.Th>Actual start</Table.Th>
                <Table.Th>Deviation</Table.Th>
                <Table.Th>Planned end</Table.Th>
                <Table.Th>Actual end</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {a.operations.map((o) => (
                <Table.Tr key={o.scheduled_operation_id}>
                  <Table.Td ff="monospace">{o.order_number}</Table.Td>
                  <Table.Td>{o.operation_code ?? '–'}</Table.Td>
                  <Table.Td>{dateTime(o.planned_start_at)}</Table.Td>
                  <Table.Td>{dateTime(o.actual_start_at)}</Table.Td>
                  <Table.Td c={o.adherent === false ? 'red' : undefined}>
                    {o.start_deviation_minutes === null ? '–' : minutes(o.start_deviation_minutes)}
                  </Table.Td>
                  <Table.Td>{dateTime(o.planned_end_at)}</Table.Td>
                  <Table.Td>{dateTime(o.actual_end_at)}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={o.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Stack>
      )}
    </QueryState>
  );
}

/** Starts a revision of a published schedule (partial or full, with blocked resources). */
export function CreateRevisionModal({
  scheduleId,
  siteId,
  operations,
  exceptionIds = [],
  defaults = {},
  onClose,
}: {
  scheduleId: string;
  siteId: string;
  operations: ScheduledOperation[];
  exceptionIds?: string[];
  defaults?: {
    revision_type?: string;
    reason?: string;
    operation_ids?: string[];
    blocked?: { resource_id: string; start_at: string | null; end_at: string | null } | null;
  };
  onClose: () => void;
}) {
  const open = useOpenPlanDoc();
  const { submit, isPending } = usePlanRun();
  const [type, setType] = useState<string | null>(defaults.revision_type ?? 'manual');
  const [scope, setScope] = useState('partial');
  const [reason, setReason] = useState(defaults.reason ?? '');
  const [ops, setOps] = useState<string[]>(defaults.operation_ids ?? []);
  const [blockId, setBlockId] = useState<string | null>(defaults.blocked?.resource_id ?? null);
  const [blockFrom, setBlockFrom] = useState(toLocalInput(defaults.blocked?.start_at) ?? '');
  const [blockTo, setBlockTo] = useState(toLocalInput(defaults.blocked?.end_at) ?? '');
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setError(null);
    try {
      const r = await submit(
        {
          path: `/schedules/${scheduleId}/revisions`,
          body: {
            revision_type: type,
            scope,
            reason,
            exception_ids: exceptionIds,
            operation_ids: scope === 'partial' ? ops : [],
            blocked_resources:
              blockId && blockFrom && blockTo
                ? [
                    {
                      resource_id: blockId,
                      start_at: new Date(blockFrom).toISOString(),
                      end_at: new Date(blockTo).toISOString(),
                    },
                  ]
                : [],
          },
        },
        'Revision created; review the proposed version',
      );
      onClose();
      if (r.id) open('revision', r.id);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Revise schedule" size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm" c="dimmed">
          A revision reschedules from the published version: operations already started and those
          inside the frozen window stay, the rest move around the change. Nothing changes on the
          floor until the revision is published.
        </Text>
        <Group grow>
          <Select
            label="Reason type"
            required
            data={opts(RevisionType.options)}
            value={type}
            onChange={setType}
          />
          <Select
            label="Scope"
            data={[
              { value: 'partial', label: 'Partial (affected operations and successors)' },
              { value: 'full', label: 'Full (everything not frozen)' },
            ]}
            value={scope}
            onChange={(v) => setScope(v ?? 'partial')}
          />
        </Group>
        <Textarea
          label="Reason"
          required
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        {scope === 'partial' && (
          <Select
            label="Add operations to reschedule"
            searchable
            data={operations
              .filter((o) => !ops.includes(o.id))
              .map((o) => ({
                value: o.id,
                label: `${o.order_number} · ${o.operation_code ?? o.op_key} (${o.resource?.code ?? '–'})`,
              }))}
            value={null}
            onChange={(v) => v && setOps([...ops, v])}
          />
        )}
        {ops.length > 0 && (
          <Text size="sm">
            {ops.length} operation(s) chosen{' '}
            <Button size="compact-xs" variant="subtle" onClick={() => setOps([])}>
              clear
            </Button>
          </Text>
        )}
        <Text size="sm" fw={600}>
          Resource unavailable (optional)
        </Text>
        <ResourcePicker
          siteId={siteId}
          value={blockId}
          types={['machine', 'workstation']}
          onChange={(id) => setBlockId(id)}
        />
        <Group grow>
          <TextInput
            type="datetime-local"
            label="From"
            value={blockFrom}
            onChange={(e) => setBlockFrom(e.currentTarget.value)}
          />
          <TextInput
            type="datetime-local"
            label="To"
            value={blockTo}
            onChange={(e) => setBlockTo(e.currentTarget.value)}
          />
        </Group>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button loading={isPending} disabled={!type || !reason.trim()} onClick={() => void go()}>
            Create revision
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
