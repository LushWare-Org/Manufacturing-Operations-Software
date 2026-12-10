/**
 * Planning & Scheduling screens, part 2 (docs/DEV_SECTIONS/I §3): schedule revisions, planning
 * exceptions, capacity plans, resource availability, material planning, production priorities,
 * reports and planning settings.
 */
import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Group,
  Modal,
  MultiSelect,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { useParams, useSearch } from '@tanstack/react-router';
import {
  ExceptionStatus,
  ExceptionType,
  PriorityLevel,
  RevisionType,
  ScheduleRevisionStatus,
  type MaterialCheck,
  type OrderPriority,
  type PlanningException,
  type PlanningPolicy,
  type PriorityImpact,
  type ResourceAvailabilityCheck,
} from '@mom/contracts';
import type { ListSearch } from '../router';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  planPost,
  useCalendars,
  useCapacityPlan,
  useCapacityPlans,
  useCapacityProfiles,
  useChangeoverRules,
  useCompatibilityRules,
  useException,
  useExceptions,
  useGantt,
  useLaborRequirements,
  useMachineAvailability,
  useMaterialReadiness,
  useMaterialRequirements,
  usePlanningPolicy,
  usePlanningReport,
  usePlannableOrders,
  usePlanningResources,
  usePriorities,
  usePriorityHistory,
  useProcurementRequests,
  useProductionPlans,
  useReservations,
  useResourceConflicts,
  useRevision,
  useRevisions,
  useSchedule,
  useSchedules,
  useScheduleVersion,
  useSkillCoverage,
  useWorkforceAvailability,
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
  useOpenPlanDoc,
  usePlanRun,
  usePlantFilter,
  type FieldSpec,
  type PlanActionSpec,
} from '../components/PlanningParts';
import { InWorkflowNote } from '../components/InWorkflowNote';
import { QueryState } from '../components/QueryState';
import { ENGINE_HINT, engineLabel, engineOptions } from '../lib/approval-engine';
import { isoDay } from '../components/WorkforceParts';
import { ComparisonView, CreateRevisionModal, MaterialTable } from './PlanningPages';

const REVISION_ACTIONS: Record<string, PlanActionSpec> = {
  reschedule: { label: 'Reschedule again', permission: PP.REVISION_CREATE, color: 'gray' },
  simulate: { label: 'Validate', permission: PP.REVISION_CREATE, color: 'gray' },
  submit: { label: 'Submit', permission: PP.REVISION_CREATE },
  approve: { label: 'Approve', permission: PP.REVISION_APPROVE, color: 'teal' },
  reject: { label: 'Reject', permission: PP.REVISION_APPROVE, reason: 'required', color: 'red' },
  publish: {
    label: 'Publish',
    permission: PP.SCHEDULE_PUBLISH,
    color: 'teal',
    confirm: 'Publish the revised schedule? Production receives the changed operations.',
  },
  cancel: { label: 'Cancel', permission: PP.REVISION_CREATE, reason: 'required', color: 'red' },
};
const EXCEPTION_ACTIONS: Record<string, PlanActionSpec> = {
  acknowledge: { label: 'Acknowledge', permission: PP.EXCEPTION_MANAGE, reason: 'optional' },
  resolve: { label: 'Resolve', permission: PP.EXCEPTION_MANAGE, reason: 'required', color: 'teal' },
  dismiss: { label: 'Dismiss', permission: PP.EXCEPTION_MANAGE, reason: 'required', color: 'gray' },
};
/** The revision reason that matches an exception type. */
const REVISION_FOR: Record<string, string> = {
  machine_breakdown: 'machine_breakdown',
  machine_downtime: 'machine_breakdown',
  maintenance_conflict: 'maintenance',
  material_shortage: 'material_shortage',
  workforce_shortage: 'workforce_shortage',
  order_changed: 'quantity_change',
  order_cancelled: 'quantity_change',
  quality_hold: 'quality',
  schedule_delay: 'production_delay',
};

/** Start of today and the same time `days` later (ISO). */
function windowOf(days: number) {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + days * 86_400_000);
  return { from: from.toISOString(), to: to.toISOString() };
}

// == revisions ===================================================================================
export function RevisionsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const revisions = useRevisions({ siteId, status });
  const open = useOpenPlanDoc();
  const rows = revisions.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Schedule revisions</Title>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(ScheduleRevisionStatus.options)}
          value={status && !status.includes(',') ? status : null}
          onChange={setStatus}
        />
      </Group>
      <QueryState isLoading={revisions.isLoading} error={revisions.error}>
        {rows.length === 0 ? (
          <Empty>No revisions match.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Revision</Table.Th>
                <Table.Th>Schedule</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Impact</Table.Th>
                <Table.Th>Initiated</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('revision', r.id)}
                >
                  <Table.Td ff="monospace">{r.revision_number}</Table.Td>
                  <Table.Td ff="monospace">{r.schedule_number}</Table.Td>
                  <Table.Td>{label(r.revision_type)}</Table.Td>
                  <Table.Td>{r.reason}</Table.Td>
                  <Table.Td>
                    {r.impact
                      ? `${r.impact.changed_operations} ops · ${r.impact.orders_later} later · max ${minutes(r.impact.max_delay_minutes)}`
                      : '–'}
                  </Table.Td>
                  <Table.Td>
                    {label(r.initiated_kind)} · {dateTime(r.created_at)}
                  </Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={revisions} />
      </QueryState>
    </Stack>
  );
}

export function RevisionDetailPage() {
  const { revisionId } = useParams({ strict: false }) as { revisionId: string };
  const revision = useRevision(revisionId);
  const r = revision.data;
  const gantt = useGantt(r?.schedule_id ?? null, r?.proposed_version_id ?? null, 'machine');
  return (
    <QueryState isLoading={revision.isLoading} error={revision.error}>
      {r && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{r.revision_number}</Title>
                <PlanBadge value={r.status} size="md" />
              </Group>
              <Text size="sm" c="dimmed">
                {label(r.revision_type)} · {r.scope} · schedule{' '}
                <PlanLink type="schedule" id={r.schedule_id}>
                  {r.schedule_number}
                </PlanLink>{' '}
                · v{r.base_version.version_no} → v{r.proposed_version.version_no}
              </Text>
            </Stack>
            <PlanActionBar
              base={`/schedule-revisions/${r.id}`}
              actions={REVISION_ACTIONS}
              allowed={r.allowed_actions}
              siteId={r.site_id}
              version={r.version}
            />
          </Group>
          {r.status === 'pending_approval' && r.approval_engine === 'workflow' && (
            <InWorkflowNote />
          )}
          {r.rejected_reason && <Alert color="red">Rejected: {r.rejected_reason}</Alert>}
          <Card withBorder>
            <Facts
              rows={[
                ['Reason', r.reason],
                ['Requires approval', r.requires_approval ? 'Yes' : 'No'],
                ['Initiated', `${label(r.initiated_kind)} · ${dateTime(r.created_at)}`],
                ['Submitted', dateTime(r.submitted_at)],
                ['Approved', dateTime(r.approved_at)],
                ['Published', dateTime(r.published_at)],
                [
                  'Proposed version',
                  `${label(r.proposed_version.status)} · ${r.proposed_version.hard_conflicts} hard / ${r.proposed_version.soft_conflicts} soft conflicts`,
                ],
                [
                  'Exceptions',
                  r.exception_ids.length
                    ? r.exception_ids.map((id, i) => (
                        <PlanLink key={id} type="exception" id={id}>
                          {i > 0 ? ', ' : ''}#{i + 1}
                        </PlanLink>
                      ))
                    : '–',
                ],
              ]}
            />
          </Card>
          {r.impact && (
            <Card withBorder>
              <Title order={5} mb="xs">
                Impact
              </Title>
              <SimpleGrid cols={{ base: 2, md: 6 }} mb="sm">
                <Kpi label="Changed operations" value={r.impact.changed_operations} />
                <Kpi label="Orders affected" value={r.impact.orders_affected} />
                <Kpi label="Later" value={r.impact.orders_later} />
                <Kpi label="Earlier" value={r.impact.orders_earlier} />
                <Kpi
                  label="Newly late"
                  value={r.impact.newly_late_orders.length}
                  color={r.impact.newly_late_orders.length ? 'red' : undefined}
                  hint={r.impact.newly_late_orders.join(', ') || undefined}
                />
                <Kpi label="Max delay" value={minutes(r.impact.max_delay_minutes)} />
              </SimpleGrid>
              <ComparisonView
                comparison={{
                  summary: {
                    resources_changed: r.impact.resources_changed,
                    resolved_late_orders: r.impact.resolved_late_orders.length,
                  },
                  orders: r.impact.orders,
                  changes: r.changes,
                }}
              />
            </Card>
          )}
          <Card withBorder>
            <Title order={5} mb="xs">
              Proposed schedule
            </Title>
            <QueryState isLoading={gantt.isLoading} error={gantt.error}>
              {gantt.data && <GanttChart gantt={gantt.data} />}
            </QueryState>
          </Card>
        </Stack>
      )}
    </QueryState>
  );
}

// == exceptions ==================================================================================
export function ExceptionsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? 'open,acknowledged');
  const [type, setType] = useState<string | null>(search.view ?? null);
  const exceptions = useExceptions({ siteId, status, type });
  const open = useOpenPlanDoc();
  const rows = exceptions.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Planning exceptions</Title>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={[
            { value: 'open,acknowledged', label: 'Unresolved' },
            ...opts(ExceptionStatus.options),
          ]}
          value={status}
          onChange={setStatus}
        />
        <Select
          placeholder="Any type"
          clearable
          data={opts(ExceptionType.options)}
          value={type}
          onChange={setType}
        />
      </Group>
      <QueryState isLoading={exceptions.isLoading} error={exceptions.error}>
        {rows.length === 0 ? (
          <Empty>No exceptions match.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Message</Table.Th>
                <Table.Th>Resource / item</Table.Th>
                <Table.Th>Orders</Table.Th>
                <Table.Th>Raised</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((e) => (
                <Table.Tr
                  key={e.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('exception', e.id)}
                >
                  <Table.Td>
                    <PlanBadge value={e.severity} />
                  </Table.Td>
                  <Table.Td>{label(e.exception_type)}</Table.Td>
                  <Table.Td>{e.message}</Table.Td>
                  <Table.Td>{e.resource?.code ?? e.item?.code ?? '–'}</Table.Td>
                  <Table.Td>
                    {e.affected_orders.map((o) => o.order_number).join(', ') || '–'}
                  </Table.Td>
                  <Table.Td>{dateTime(e.created_at)}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={e.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={exceptions} />
      </QueryState>
    </Stack>
  );
}

export function ExceptionDetailPage() {
  const { exceptionId } = useParams({ strict: false }) as { exceptionId: string };
  const exception = useException(exceptionId);
  const e = exception.data;
  const access = useAccess();
  const [revising, setRevising] = useState(false);
  return (
    <QueryState isLoading={exception.isLoading} error={exception.error}>
      {e && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{label(e.exception_type)}</Title>
                <PlanBadge value={e.severity} size="md" />
                <PlanBadge value={e.status} size="md" />
              </Group>
              <Text>{e.message}</Text>
            </Stack>
            <PlanActionBar
              base={`/exceptions/${e.id}`}
              actions={EXCEPTION_ACTIONS}
              allowed={e.allowed_actions}
              siteId={e.site_id}
              version={e.version}
              extra={
                e.schedule_id &&
                !e.revision_id &&
                ['open', 'acknowledged'].includes(e.status) &&
                access.can(PP.REVISION_CREATE, e.site_id) ? (
                  <Button size="xs" onClick={() => setRevising(true)}>
                    Create revision
                  </Button>
                ) : null
              }
            />
          </Group>
          <Card withBorder>
            <Facts
              rows={[
                ['Plant', <PlantName key="s" siteId={e.site_id} />],
                [
                  'Source',
                  `${label(e.source_type)}${e.source_reference ? ` · ${e.source_reference}` : ''}`,
                ],
                ['Resource', e.resource ? `${e.resource.code} · ${e.resource.name}` : '–'],
                ['Item', e.item ? `${e.item.code} · ${e.item.name}` : '–'],
                [
                  'Window',
                  e.window_start ? `${dateTime(e.window_start)} – ${dateTime(e.window_end)}` : '–',
                ],
                [
                  'Schedule',
                  e.schedule_id ? (
                    <PlanLink key="s" type="schedule" id={e.schedule_id}>
                      open schedule
                    </PlanLink>
                  ) : (
                    '–'
                  ),
                ],
                ['Affected operations', e.affected_operation_ids.length],
                ['Affected orders', e.affected_orders.map((o) => o.order_number).join(', ') || '–'],
                [
                  'Revision',
                  e.revision_id ? (
                    <PlanLink key="r" type="revision" id={e.revision_id}>
                      open revision
                    </PlanLink>
                  ) : (
                    '–'
                  ),
                ],
                ['Raised', dateTime(e.created_at)],
                [
                  'Resolved',
                  e.resolved_at ? `${dateTime(e.resolved_at)} · ${e.resolution ?? ''}` : '–',
                ],
              ]}
            />
          </Card>
          {revising && e.schedule_id && (
            <ReviseFromException exception={e} onClose={() => setRevising(false)} />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function ReviseFromException({
  exception: e,
  onClose,
}: {
  exception: PlanningException;
  onClose: () => void;
}) {
  const schedule = useSchedule(e.schedule_id);
  const version = useScheduleVersion(schedule.data?.published_version_id ?? null);
  if (!schedule.data || (schedule.data.published_version_id && !version.data)) return null;
  const machine = ['machine', 'workstation'].includes(e.resource_type ?? '');
  return (
    <CreateRevisionModal
      scheduleId={schedule.data.id}
      siteId={e.site_id}
      operations={version.data?.operations ?? []}
      exceptionIds={[e.id]}
      defaults={{
        revision_type: REVISION_FOR[e.exception_type] ?? 'other',
        reason: e.message,
        operation_ids: e.affected_operation_ids,
        blocked:
          machine && e.resource
            ? { resource_id: e.resource.id, start_at: e.window_start, end_at: e.window_end }
            : null,
      }}
      onClose={onClose}
    />
  );
}

// == capacity plans ==============================================================================
export function CapacityPlansPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const plans = useCapacityPlans(siteId);
  const productionPlans = useProductionPlans({ siteId });
  const access = useAccess();
  const open = useOpenPlanDoc();
  const { submit } = usePlanRun();
  const [creating, setCreating] = useState(false);
  const rows = plans.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Capacity planning</Title>
        {access.canAny(PP.CAPACITY_CALCULATE) && (
          <Tooltip label="Choose a plant first" disabled={Boolean(siteId)}>
            <Button disabled={!siteId} onClick={() => setCreating(true)}>
              New capacity plan
            </Button>
          </Tooltip>
        )}
      </Group>
      <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
      <QueryState isLoading={plans.isLoading} error={plans.error}>
        {rows.length === 0 ? (
          <Empty>No capacity plans.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Window</Table.Th>
                <Table.Th>Utilization</Table.Th>
                <Table.Th>Overloaded</Table.Th>
                <Table.Th>Calculated</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((c) => (
                <Table.Tr
                  key={c.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('capacity', c.id)}
                >
                  <Table.Td ff="monospace">{c.capacity_plan_number}</Table.Td>
                  <Table.Td>{c.name}</Table.Td>
                  <Table.Td>{label(c.source_type)}</Table.Td>
                  <Table.Td>
                    {day(c.window_start)} – {day(c.window_end)} ({c.bucket})
                  </Table.Td>
                  <Table.Td>
                    <LoadBar value={c.summary?.utilization_pct ?? null} />
                  </Table.Td>
                  <Table.Td>{c.summary?.overloaded_resources ?? '–'}</Table.Td>
                  <Table.Td>{dateTime(c.last_calculated_at)}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={c.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={plans} />
      </QueryState>
      {creating && siteId && (
        <FieldsModal
          title="New capacity plan"
          submitLabel="Create and calculate"
          fields={[
            { name: 'name', label: 'Name', required: true },
            {
              name: 'source_type',
              label: 'Load from',
              type: 'select',
              required: true,
              initial: 'open_orders',
              options: [
                { value: 'open_orders', label: 'All open orders' },
                { value: 'plan', label: 'A production plan' },
              ],
            },
            {
              name: 'plan_id',
              label: 'Production plan',
              type: 'select',
              options: (productionPlans.data?.pages.flatMap((p) => p.items) ?? []).map((p) => ({
                value: p.id,
                label: `${p.plan_number} · ${p.name}`,
              })),
            },
            {
              name: 'bucket',
              label: 'Bucket',
              type: 'select',
              initial: 'day',
              options: opts(['day', 'week', 'month']),
            },
            {
              name: 'window_start',
              label: 'From',
              type: 'date',
              required: true,
              initial: isoDay(0),
            },
            { name: 'window_end', label: 'To', type: 'date', required: true, initial: isoDay(13) },
            { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const r = await submit(
              { path: '/capacity-plans', body: { ...v, site_id: siteId } },
              'Capacity plan created',
            );
            if (r.id) {
              await submit({ path: `/capacity-plans/${r.id}/calculate` });
              open('capacity', r.id);
            }
          }}
        />
      )}
    </Stack>
  );
}

export function CapacityPlanDetailPage() {
  const { capacityPlanId } = useParams({ strict: false }) as { capacityPlanId: string };
  const plan = useCapacityPlan(capacityPlanId);
  const c = plan.data;
  const access = useAccess();
  const { run, isPending } = usePlanRun();
  const labels = [...new Set((c?.buckets ?? []).map((b) => b.bucket_label))];
  return (
    <QueryState isLoading={plan.isLoading} error={plan.error}>
      {c && (
        <Stack>
          <Group justify="space-between">
            <Group gap="xs">
              <Title order={2}>
                {c.capacity_plan_number} · {c.name}
              </Title>
              <PlanBadge value={c.status} size="md" />
            </Group>
            {access.can(PP.CAPACITY_CALCULATE, c.site_id) && (
              <Button
                size="xs"
                loading={isPending}
                onClick={() =>
                  void run({ path: `/capacity-plans/${c.id}/calculate` }, 'Capacity recalculated')
                }
              >
                Recalculate
              </Button>
            )}
          </Group>
          <Text size="sm" c="dimmed">
            <PlantName siteId={c.site_id} /> · {label(c.source_type)} · {day(c.window_start)} –{' '}
            {day(c.window_end)} · calculated {dateTime(c.last_calculated_at)}
          </Text>
          {c.summary && (
            <SimpleGrid cols={{ base: 2, md: 6 }}>
              <Kpi label="Available" value={minutes(c.summary.available_minutes)} />
              <Kpi label="Committed" value={minutes(c.summary.committed_minutes)} />
              <Kpi label="Required" value={minutes(c.summary.required_minutes)} />
              <Kpi label="Utilization" value={pctOf(c.summary.utilization_pct)} />
              <Kpi
                label="Overloaded resources"
                value={c.summary.overloaded_resources}
                color={c.summary.overloaded_resources ? 'red' : undefined}
              />
              <Kpi label="Under-used resources" value={c.summary.underutilized_resources} />
            </SimpleGrid>
          )}
          <Card withBorder>
            <Title order={5} mb="xs">
              Load by resource and {c.bucket}
            </Title>
            <Table.ScrollContainer minWidth={700}>
              <Table fz="xs" withColumnBorders>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Resource</Table.Th>
                    <Table.Th>Total</Table.Th>
                    {labels.map((l) => (
                      <Table.Th key={l}>{l}</Table.Th>
                    ))}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {c.resources.map((r) => (
                    <Table.Tr key={r.resource_id}>
                      <Table.Td>
                        <Text size="xs" ff="monospace">
                          {r.resource_code}
                        </Text>
                        {r.is_bottleneck && <PlanBadge value="critical" size="xs" />}
                      </Table.Td>
                      <Table.Td>
                        <LoadBar value={r.utilization_pct} />
                      </Table.Td>
                      {labels.map((l) => {
                        const b = c.buckets.find(
                          (x) => x.resource_id === r.resource_id && x.bucket_label === l,
                        );
                        const u = b?.utilization_pct ? Number(b.utilization_pct) : null;
                        return (
                          <Tooltip
                            key={l}
                            disabled={!b}
                            label={
                              b
                                ? `available ${minutes(b.available_minutes)}, committed ${minutes(b.committed_minutes)}, required ${minutes(b.required_minutes)}`
                                : ''
                            }
                          >
                            <Table.Td
                              ta="center"
                              bg={
                                u === null
                                  ? undefined
                                  : u > 100
                                    ? 'red.2'
                                    : u > 85
                                      ? 'orange.1'
                                      : u > 0
                                        ? 'teal.0'
                                        : undefined
                              }
                            >
                              {u === null ? '–' : `${Math.round(u)}%`}
                            </Table.Td>
                          </Tooltip>
                        );
                      })}
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </Card>
        </Stack>
      )}
    </QueryState>
  );
}

// == resource availability =======================================================================
export function ResourceAvailabilityPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [days, setDays] = useState<number>(7);
  const [checking, setChecking] = useState(false);
  const access = useAccess();
  const w = windowOf(days);
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Resource availability</Title>
        {siteId && access.can(PP.RESOURCE_READ, siteId) && (
          <Button variant="default" onClick={() => setChecking(true)}>
            Check a window
          </Button>
        )}
      </Group>
      {checking && siteId && (
        <AvailabilityCheckModal siteId={siteId} window={w} onClose={() => setChecking(false)} />
      )}
      <Group>
        <PlantPicker placeholder="Choose a plant" value={siteId} onChange={setSiteId} />
        <Select
          w={140}
          data={[
            { value: '1', label: 'Today' },
            { value: '7', label: 'Next 7 days' },
            { value: '14', label: 'Next 14 days' },
          ]}
          value={String(days)}
          onChange={(v) => setDays(Number(v ?? 7))}
        />
      </Group>
      {!siteId ? (
        <Empty>Choose a plant.</Empty>
      ) : (
        <Tabs defaultValue={search.tab ?? 'machines'} keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="machines">Machines</Tabs.Tab>
            <Tabs.Tab value="workforce">Workforce</Tabs.Tab>
            <Tabs.Tab value="skills">Skill coverage</Tabs.Tab>
            <Tabs.Tab value="reservations">Reservations</Tabs.Tab>
            <Tabs.Tab value="conflicts">Conflicts</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="machines" pt="md">
            <MachineAvailability siteId={siteId} from={w.from} to={w.to} />
          </Tabs.Panel>
          <Tabs.Panel value="workforce" pt="md">
            <WorkforceView siteId={siteId} from={w.from} to={w.to} />
          </Tabs.Panel>
          <Tabs.Panel value="skills" pt="md">
            <SkillsView siteId={siteId} from={w.from} to={w.to} />
          </Tabs.Panel>
          <Tabs.Panel value="reservations" pt="md">
            <ReservationsView siteId={siteId} />
          </Tabs.Panel>
          <Tabs.Panel value="conflicts" pt="md">
            <ConflictsView siteId={siteId} />
          </Tabs.Panel>
        </Tabs>
      )}
    </Stack>
  );
}

/** A `datetime-local` value (local time, minutes) for a moment. */
function localInput(at: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Is one machine, workstation, work center or employee free for a window? Asks planning (shift
 * calendar, maintenance, downtime, other schedules' reservations, roster and absences); stores
 * nothing.
 */
function AvailabilityCheckModal({
  siteId,
  window: w,
  onClose,
}: {
  siteId: string;
  /** The page's window: its employees are the ones listed. */
  window: { from: string; to: string };
  onClose: () => void;
}) {
  const start = new Date();
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const [from, setFrom] = useState(localInput(start));
  const [to, setTo] = useState(localInput(new Date(start.getTime() + 2 * 3_600_000)));
  const [choice, setChoice] = useState<string | null>(null);
  const [result, setResult] = useState<ResourceAvailabilityCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resources = usePlanningResources(siteId);
  const people = useWorkforceAvailability(siteId, w.from, w.to);
  // `type:id`, so one list holds equipment and people.
  const data = [
    ...(resources.data ?? []).map((r) => ({
      value: `${r.resource_type}:${r.id}`,
      label: `${r.code} · ${r.name} (${label(r.resource_type)})`,
    })),
    ...(people.data ?? []).map((e) => ({
      value: `employee:${e.employee_id}`,
      label: `${e.employee_number} · ${e.display_name} (employee)`,
    })),
  ];
  const go = async () => {
    const [resourceType, resourceId] = choice!.split(':');
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(
        await planPost<ResourceAvailabilityCheck>('/resource-availability/check', {
          site_id: siteId,
          resource_type: resourceType,
          resource_id: resourceId,
          start_at: new Date(from).toISOString(),
          end_at: new Date(to).toISOString(),
        }),
      );
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="Check availability for a window" size="lg">
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Select
          label="Machine, workstation, work center or employee"
          searchable
          data={data}
          value={choice}
          onChange={(v) => {
            setChoice(v);
            setResult(null);
          }}
          nothingFoundMessage="Nothing in this plant"
        />
        <Group grow>
          <TextInput
            type="datetime-local"
            label="From"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
          />
          <TextInput
            type="datetime-local"
            label="To"
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
          />
        </Group>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Close
          </Button>
          <Button loading={busy} disabled={!choice || !from || !to} onClick={() => void go()}>
            Check
          </Button>
        </Group>
        {result &&
          (result.available ? (
            <Alert color="teal" title="Available">
              Free for the whole window.
            </Alert>
          ) : (
            <Alert color="orange" title="Not available">
              <Stack gap={4}>
                {result.reasons.map((r, i) => (
                  <Text key={i} size="sm">
                    {r.message}
                    {r.start && r.end && (
                      <Text span size="xs" c="dimmed">
                        {' '}
                        ({dateTime(r.start)} → {dateTime(r.end)})
                      </Text>
                    )}
                  </Text>
                ))}
              </Stack>
            </Alert>
          ))}
      </Stack>
    </Modal>
  );
}

function MachineAvailability({ siteId, from, to }: { siteId: string; from: string; to: string }) {
  const list = useMachineAvailability(siteId, from, to);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>No machines in this plant.</Empty>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Resource</Table.Th>
              <Table.Th>Work center</Table.Th>
              <Table.Th>Live status</Table.Th>
              <Table.Th>Working</Table.Th>
              <Table.Th>Reserved</Table.Th>
              <Table.Th>Free</Table.Th>
              <Table.Th>Load</Table.Th>
              <Table.Th>Maintenance</Table.Th>
              <Table.Th>Downtime</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td>
                  <Text size="sm" ff="monospace" span>
                    {r.code}
                  </Text>{' '}
                  <Text size="xs" c="dimmed" span>
                    {r.name}
                  </Text>
                </Table.Td>
                <Table.Td>{r.work_center?.code ?? '–'}</Table.Td>
                <Table.Td>
                  <PlanBadge value={r.live_status ?? r.lifecycle_status} />
                  {r.down_since && (
                    <Text size="xs" c="red">
                      down since {dateTime(r.down_since)}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>{minutes(r.working_minutes)}</Table.Td>
                <Table.Td>{minutes(r.reserved_minutes)}</Table.Td>
                <Table.Td>{minutes(r.free_minutes)}</Table.Td>
                <Table.Td>
                  <LoadBar
                    value={
                      r.working_minutes
                        ? ((r.reserved_minutes * 100) / r.working_minutes).toFixed(1)
                        : null
                    }
                  />
                </Table.Td>
                <Table.Td>
                  {r.maintenance.length
                    ? r.maintenance.map((m) => `${m.number} (${dateTime(m.start)})`).join(', ')
                    : '–'}
                </Table.Td>
                <Table.Td>{r.downtime.length || '–'}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

function WorkforceView({ siteId, from, to }: { siteId: string; from: string; to: string }) {
  const list = useWorkforceAvailability(siteId, from, to);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>
          No planning profiles yet. Workforce publishes skills, rosters and absences to planning.
        </Empty>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Employee</Table.Th>
              <Table.Th>Skills</Table.Th>
              <Table.Th>Certifications</Table.Th>
              <Table.Th>Shifts</Table.Th>
              <Table.Th>Rostered</Table.Th>
              <Table.Th>Assigned</Table.Th>
              <Table.Th>Absent</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((e) => (
              <Table.Tr key={e.employee_id}>
                <Table.Td>
                  {e.display_name}{' '}
                  <Text size="xs" c="dimmed" span>
                    {e.employee_number}
                  </Text>
                </Table.Td>
                <Table.Td>
                  {e.skills.map((s) => `${s.skill_code} L${s.level}`).join(', ') || '–'}
                </Table.Td>
                <Table.Td>{e.certifications.map((c) => c.code).join(', ') || '–'}</Table.Td>
                <Table.Td>{e.shifts.length}</Table.Td>
                <Table.Td>{minutes(e.rostered_minutes)}</Table.Td>
                <Table.Td>{minutes(e.assigned_minutes)}</Table.Td>
                <Table.Td>
                  {e.unavailable.map((u) => `${label(u.type)} ${day(u.start)}`).join(', ') || '–'}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

function SkillsView({ siteId, from, to }: { siteId: string; from: string; to: string }) {
  const list = useSkillCoverage(siteId, from, to);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>No labour requirements are configured (Settings → Labour requirements).</Empty>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Work center</Table.Th>
              <Table.Th>Operation</Table.Th>
              <Table.Th>Skill</Table.Th>
              <Table.Th>Certification</Table.Th>
              <Table.Th>Headcount</Table.Th>
              <Table.Th>Qualified people</Table.Th>
              <Table.Th>Qualified rostered time</Table.Th>
              <Table.Th>Coverage</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((s) => (
              <Table.Tr key={s.requirement_id}>
                <Table.Td>{s.work_center.code}</Table.Td>
                <Table.Td>{s.operation_code ?? 'any'}</Table.Td>
                <Table.Td>{s.skill_code ? `${s.skill_code} ≥ ${s.min_level}` : '–'}</Table.Td>
                <Table.Td>{s.certification_code ?? '–'}</Table.Td>
                <Table.Td>{s.headcount}</Table.Td>
                <Table.Td>{s.qualified_employees}</Table.Td>
                <Table.Td>{minutes(s.qualified_rostered_minutes)}</Table.Td>
                <Table.Td>
                  <PlanBadge value={s.status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

function ReservationsView({ siteId }: { siteId: string }) {
  const list = useReservations({ siteId, status: 'active' });
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>No active reservations (nothing published).</Empty>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Resource</Table.Th>
              <Table.Th>Start</Table.Th>
              <Table.Th>End</Table.Th>
              <Table.Th>Order</Table.Th>
              <Table.Th>Operation</Table.Th>
              <Table.Th>Schedule</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td ff="monospace">{r.resource.code}</Table.Td>
                <Table.Td>{dateTime(r.start_at)}</Table.Td>
                <Table.Td>{dateTime(r.end_at)}</Table.Td>
                <Table.Td ff="monospace">{r.order_number ?? '–'}</Table.Td>
                <Table.Td>{r.operation_code ?? '–'}</Table.Td>
                <Table.Td>
                  <PlanLink type="schedule" id={r.schedule_id}>
                    {r.schedule_number} v{r.version_no}
                  </PlanLink>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

function ConflictsView({ siteId }: { siteId: string }) {
  const list = useResourceConflicts(siteId);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>No conflicts on published or in-flight schedule versions.</Empty>
      ) : (
        <Table striped>
          <Table.Tbody>
            {(list.data ?? []).map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td>
                  <PlanBadge value={c.severity} />
                </Table.Td>
                <Table.Td>{label(c.conflict_type)}</Table.Td>
                <Table.Td>{c.message}</Table.Td>
                <Table.Td>
                  <PlanBadge value={c.version_status} />
                </Table.Td>
                <Table.Td>
                  <PlanLink type="schedule" id={c.schedule_id}>
                    schedule
                  </PlanLink>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

// == material planning ===========================================================================
export function MaterialPlanningPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const [siteId, setSiteId] = usePlantFilter();
  const [planId, setPlanId] = useState<string | null>(null);
  const plans = useProductionPlans({ siteId });
  const [checking, setChecking] = useState(false);
  const access = useAccess();
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Material planning</Title>
        {siteId && access.can(PP.MATERIAL_READ, siteId) && (
          <Button variant="default" onClick={() => setChecking(true)}>
            Check orders
          </Button>
        )}
      </Group>
      {checking && siteId && (
        <MaterialCheckModal siteId={siteId} onClose={() => setChecking(false)} />
      )}
      <Group>
        <PlantPicker placeholder="Choose a plant" value={siteId} onChange={setSiteId} />
        <Select
          placeholder="All open orders"
          clearable
          disabled={!siteId}
          data={(plans.data?.pages.flatMap((p) => p.items) ?? []).map((p) => ({
            value: p.id,
            label: `${p.plan_number} · ${p.name}`,
          }))}
          value={planId}
          onChange={setPlanId}
        />
      </Group>
      {!siteId ? (
        <Empty>Choose a plant.</Empty>
      ) : (
        <Tabs defaultValue={search.tab ?? 'requirements'} keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="requirements">Requirements</Tabs.Tab>
            <Tabs.Tab value="shortages">Shortages</Tabs.Tab>
            <Tabs.Tab value="readiness">Order readiness</Tabs.Tab>
            <Tabs.Tab value="requests">Procurement requests</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="requirements" pt="md">
            <Requirements siteId={siteId} planId={planId} shortOnly={false} />
          </Tabs.Panel>
          <Tabs.Panel value="shortages" pt="md">
            <Requirements siteId={siteId} planId={planId} shortOnly />
          </Tabs.Panel>
          <Tabs.Panel value="readiness" pt="md">
            <Readiness siteId={siteId} planId={planId} />
          </Tabs.Panel>
          <Tabs.Panel value="requests" pt="md">
            <ProcurementRequests siteId={siteId} />
          </Tabs.Panel>
        </Tabs>
      )}
    </Stack>
  );
}

function Requirements({
  siteId,
  planId,
  shortOnly,
}: {
  siteId: string;
  planId: string | null;
  shortOnly: boolean;
}) {
  const list = useMaterialRequirements(siteId, planId);
  const access = useAccess();
  const { submit } = usePlanRun();
  const [requesting, setRequesting] = useState<{
    item_id: string;
    item: string;
    quantity: string;
    need_date: string | null;
    orders: string[];
  } | null>(null);
  const lines = (list.data ?? []).filter(
    (m) => !shortOnly || m.status === 'short' || m.status === 'partial',
  );
  const canRequest = access.can(PP.MATERIAL_REQUEST, siteId);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      <Stack>
        <MaterialTable lines={lines} />
        {canRequest && lines.some((m) => Number(m.shortage_quantity) > 0) && (
          <Card withBorder>
            <Text size="sm" fw={600} mb="xs">
              Ask procurement for short items
            </Text>
            <Group gap="xs">
              {lines
                .filter((m) => Number(m.shortage_quantity) > 0)
                .map((m) => (
                  <Button
                    key={m.item.id}
                    size="xs"
                    variant="light"
                    onClick={() =>
                      setRequesting({
                        item_id: m.item.id,
                        item: m.item.code,
                        quantity: m.shortage_quantity,
                        need_date: m.need_date,
                        orders: m.orders.map((o) => o.production_order_id),
                      })
                    }
                  >
                    {m.item.code}: {q(m.shortage_quantity, m.uom)}
                  </Button>
                ))}
            </Group>
          </Card>
        )}
      </Stack>
      {requesting && (
        <FieldsModal
          title={`Request procurement of ${requesting.item}`}
          submitLabel="Send request"
          fields={[
            {
              name: 'quantity',
              label: 'Quantity',
              type: 'decimal',
              required: true,
              initial: requesting.quantity,
            },
            {
              name: 'need_date',
              label: 'Needed by',
              type: 'date',
              initial: requesting.need_date?.slice(0, 10) ?? null,
            },
            { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
          ]}
          onClose={() => setRequesting(null)}
          onSubmit={(v) =>
            submit(
              {
                path: '/material-planning/procurement-requests',
                body: {
                  ...v,
                  site_id: siteId,
                  item_id: requesting.item_id,
                  plan_id: planId,
                  production_order_ids: requesting.orders.slice(0, 200),
                },
              },
              'Request sent to procurement',
            )
          }
        />
      )}
    </QueryState>
  );
}

function Readiness({ siteId, planId }: { siteId: string; planId: string | null }) {
  const r = useMaterialReadiness(siteId, planId);
  return (
    <QueryState isLoading={r.isLoading} error={r.error}>
      {r.data && (
        <Stack>
          <Group>
            <Kpi label="Orders ready" value={pctOf(r.data.readiness_pct)} />
            <Kpi label="Stock as of" value={dateTime(r.data.as_of)} />
          </Group>
          <ReadinessTable orders={r.data.orders} />
        </Stack>
      )}
    </QueryState>
  );
}

function ReadinessTable({ orders }: { orders: MaterialCheck['readiness'] }) {
  if (orders.length === 0) return <Empty>No open orders.</Empty>;
  return (
    <Table striped>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Order</Table.Th>
          <Table.Th>Item</Table.Th>
          <Table.Th>Lines ready</Table.Th>
          <Table.Th>Readiness</Table.Th>
          <Table.Th>Ready date</Table.Th>
          <Table.Th>Status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {orders.map((o) => (
          <Table.Tr key={o.production_order_id}>
            <Table.Td ff="monospace">{o.order_number}</Table.Td>
            <Table.Td>{o.item?.code ?? '–'}</Table.Td>
            <Table.Td>
              {o.ready_lines}/{o.lines}
            </Table.Td>
            <Table.Td>
              <LoadBar value={o.readiness_pct} />
            </Table.Td>
            <Table.Td>{day(o.ready_date)}</Table.Td>
            <Table.Td>
              <PlanBadge value={o.status} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/**
 * Material for orders the planner picks (a what-if before putting them in a plan): requirements,
 * shortages and readiness against current stock and incoming supply. Stores nothing.
 */
function MaterialCheckModal({ siteId, onClose }: { siteId: string; onClose: () => void }) {
  const orders = usePlannableOrders(siteId, { includePlanned: true });
  const [chosen, setChosen] = useState<string[]>([]);
  const [result, setResult] = useState<MaterialCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(
        await planPost<MaterialCheck>('/material-planning/check', {
          site_id: siteId,
          production_order_ids: chosen,
        }),
      );
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="Check material for orders" size="xl">
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group align="flex-end">
          <MultiSelect
            flex={1}
            label="Production orders"
            searchable
            data={(orders.data ?? []).map((o) => ({
              value: o.id,
              label: `${o.order_number} · ${o.item?.code ?? '–'} · ${q(o.remaining_quantity, o.uom)}`,
            }))}
            value={chosen}
            onChange={(v) => {
              setChosen(v);
              setResult(null);
            }}
            nothingFoundMessage="No open orders in this plant"
          />
          <Button loading={busy} disabled={chosen.length === 0} onClick={() => void go()}>
            Check
          </Button>
        </Group>
        {result && (
          <>
            <Group>
              <Kpi label="Orders ready" value={pctOf(result.readiness_pct)} />
              <Kpi label="Stock as of" value={dateTime(result.as_of)} />
            </Group>
            <ReadinessTable orders={result.readiness} />
            <MaterialTable lines={result.materials} />
          </>
        )}
      </Stack>
    </Modal>
  );
}

function ProcurementRequests({ siteId }: { siteId: string }) {
  const list = useProcurementRequests(siteId);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      {(list.data ?? []).length === 0 ? (
        <Empty>No procurement requests from planning.</Empty>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Request</Table.Th>
              <Table.Th>Item</Table.Th>
              <Table.Th>Quantity</Table.Th>
              <Table.Th>Needed by</Table.Th>
              <Table.Th>Requested</Table.Th>
              <Table.Th>Status</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td ff="monospace">{r.request_number}</Table.Td>
                <Table.Td>{r.item.code}</Table.Td>
                <Table.Td>{q(r.quantity, r.uom)}</Table.Td>
                <Table.Td>{day(r.need_date)}</Table.Td>
                <Table.Td>{dateTime(r.requested_at)}</Table.Td>
                <Table.Td>
                  <PlanBadge value={r.status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

// == priorities ==================================================================================
export function PrioritiesPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [level, setLevel] = useState<string | null>(null);
  const [overridden, setOverridden] = useState(false);
  const list = usePriorities(siteId, { level, overridden: overridden || undefined });
  const access = useAccess();
  const { run, isPending } = usePlanRun();
  const [editing, setEditing] = useState<{ p: OrderPriority; mode: 'override' | 'set' } | null>(
    null,
  );
  const [history, setHistory] = useState<OrderPriority | null>(null);
  const [simulating, setSimulating] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Production priorities</Title>
        <Group gap="xs">
          {siteId && access.can(PP.SCHEDULE_READ, siteId) && (
            <Button variant="default" onClick={() => setSimulating(true)}>
              Simulate impact
            </Button>
          )}
          {access.can(PP.PRIORITY_CHANGE) && (
            <Button
              loading={isPending}
              onClick={() =>
                void run({ path: '/production-priorities/recalculate' }, 'Priorities recalculated')
              }
            >
              Recalculate
            </Button>
          )}
        </Group>
      </Group>
      <Group>
        <PlantPicker placeholder="Choose a plant" value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any level"
          clearable
          data={opts(PriorityLevel.options)}
          value={level}
          onChange={setLevel}
        />
        <Switch
          label="Overridden only"
          checked={overridden}
          onChange={(e) => setOverridden(e.currentTarget.checked)}
        />
      </Group>
      {!siteId ? (
        <Empty>Choose a plant.</Empty>
      ) : (
        <QueryState isLoading={list.isLoading} error={list.error}>
          {(list.data ?? []).length === 0 ? (
            <Empty>No open orders.</Empty>
          ) : (
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Order</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Due</Table.Th>
                  <Table.Th>Level</Table.Th>
                  <Table.Th>Calculated</Table.Th>
                  <Table.Th>Score</Table.Th>
                  <Table.Th>Customer</Table.Th>
                  <Table.Th>Escalation</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(list.data ?? []).map((p) => (
                  <Table.Tr key={p.production_order.id}>
                    <Table.Td ff="monospace">{p.production_order.order_number}</Table.Td>
                    <Table.Td>{p.production_order.item?.code ?? '–'}</Table.Td>
                    <Table.Td>{day(p.due_date)}</Table.Td>
                    <Table.Td>
                      <PlanBadge value={p.priority_level} />
                      {p.manual_override && (
                        <Tooltip label={p.override_reason ?? ''}>
                          <Text size="xs" c="orange">
                            overridden
                          </Text>
                        </Tooltip>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <PlanBadge value={p.calculated_level} size="xs" />
                    </Table.Td>
                    <Table.Td>
                      <Tooltip
                        multiline
                        w={240}
                        label={Object.entries(p.factors)
                          .map(([k, v]) => `${label(k)}: ${v}`)
                          .join(' · ')}
                      >
                        <Text size="sm">{Number(p.effective_score).toFixed(1)}</Text>
                      </Tooltip>
                    </Table.Td>
                    <Table.Td>{p.customer_importance}</Table.Td>
                    <Table.Td>{p.escalation_level || '–'}</Table.Td>
                    <Table.Td>
                      <Group gap={4} justify="flex-end" wrap="nowrap">
                        <Button size="compact-xs" variant="subtle" onClick={() => setHistory(p)}>
                          History
                        </Button>
                        {access.can(PP.PRIORITY_CHANGE, siteId) && (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            onClick={() => setEditing({ p, mode: 'set' })}
                          >
                            Edit
                          </Button>
                        )}
                        {access.can(PP.PRIORITY_OVERRIDE, siteId) && (
                          <Button
                            size="compact-xs"
                            variant="light"
                            onClick={() => setEditing({ p, mode: 'override' })}
                          >
                            Override
                          </Button>
                        )}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
      )}
      {editing && (
        <PriorityModal priority={editing.p} mode={editing.mode} onClose={() => setEditing(null)} />
      )}
      {history && <PriorityHistoryModal priority={history} onClose={() => setHistory(null)} />}
      {simulating && siteId && (
        <ImpactModal
          siteId={siteId}
          orders={list.data ?? []}
          onClose={() => setSimulating(false)}
        />
      )}
    </Stack>
  );
}

function PriorityModal({
  priority: p,
  mode,
  onClose,
}: {
  priority: OrderPriority;
  mode: 'override' | 'set';
  onClose: () => void;
}) {
  const { submit } = usePlanRun();
  const fields: FieldSpec[] =
    mode === 'override'
      ? [
          {
            name: 'priority_level',
            label: 'Level',
            type: 'select',
            options: opts(PriorityLevel.options),
            required: true,
            initial: p.priority_level,
          },
          { name: 'reason', label: 'Reason', type: 'textarea', required: true, wide: true },
          ...(p.manual_override
            ? [
                {
                  name: 'clear',
                  label: 'Remove the override (back to the calculated level)',
                  type: 'checkbox' as const,
                },
              ]
            : []),
        ]
      : [
          {
            name: 'priority_level',
            label: 'Base level',
            type: 'select',
            options: opts(PriorityLevel.options),
            initial: p.priority_level,
          },
          {
            name: 'customer_importance',
            label: 'Customer importance (1–5)',
            type: 'int',
            initial: String(p.customer_importance),
          },
          { name: 'due_date', label: 'Due date', type: 'date', initial: p.due_date },
          { name: 'reason', label: 'Reason', type: 'textarea', wide: true },
        ];
  return (
    <FieldsModal
      title={`${mode === 'override' ? 'Override priority of' : 'Priority of'} ${p.production_order.order_number}`}
      fields={fields}
      onClose={onClose}
      onSubmit={(v) =>
        mode === 'override'
          ? submit(
              { path: `/production-orders/${p.production_order.id}/priority`, body: v },
              'Priority overridden',
            )
          : submit(
              {
                path: '/production-priorities',
                body: { ...v, production_order_id: p.production_order.id },
              },
              'Priority saved',
            )
      }
    />
  );
}

function PriorityHistoryModal({
  priority: p,
  onClose,
}: {
  priority: OrderPriority;
  onClose: () => void;
}) {
  const history = usePriorityHistory(p.production_order.id);
  return (
    <Modal
      opened
      onClose={onClose}
      title={`Priority history ${p.production_order.order_number}`}
      size="lg"
    >
      <QueryState isLoading={history.isLoading} error={history.error}>
        {(history.data ?? []).length === 0 ? (
          <Empty>No changes recorded.</Empty>
        ) : (
          <Table>
            <Table.Tbody>
              {(history.data ?? []).map((h) => (
                <Table.Tr key={h.id}>
                  <Table.Td>{dateTime(h.changed_at)}</Table.Td>
                  <Table.Td>
                    {h.from_level ? label(h.from_level) : '–'} → {label(h.to_level)}
                  </Table.Td>
                  <Table.Td>{label(h.source)}</Table.Td>
                  <Table.Td>{h.reason ?? ''}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Modal>
  );
}

/** What-if: how a priority change would move a published schedule (nothing is stored). */
function ImpactModal({
  siteId,
  orders,
  onClose,
}: {
  siteId: string;
  orders: OrderPriority[];
  onClose: () => void;
}) {
  const schedules = useSchedules({ siteId, status: 'published' });
  const [scheduleId, setScheduleId] = useState<string | null>(null);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [level, setLevel] = useState<string | null>('critical');
  const [result, setResult] = useState<PriorityImpact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(
        await planPost<PriorityImpact>('/priority-impact-analysis', {
          schedule_id: scheduleId,
          changes: [{ production_order_id: orderId, priority_level: level }],
        }),
      );
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="Priority impact analysis" size="xl">
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group grow align="flex-end">
          <Select
            label="Published schedule"
            data={(schedules.data?.pages.flatMap((p) => p.items) ?? []).map((s) => ({
              value: s.id,
              label: `${s.schedule_number} · ${s.name}`,
            }))}
            value={scheduleId}
            onChange={setScheduleId}
          />
          <Select
            label="Order"
            searchable
            data={orders.map((o) => ({
              value: o.production_order.id,
              label: o.production_order.order_number,
            }))}
            value={orderId}
            onChange={setOrderId}
          />
          <Select
            label="New level"
            data={opts(PriorityLevel.options)}
            value={level}
            onChange={setLevel}
          />
          <Button
            loading={busy}
            disabled={!scheduleId || !orderId || !level}
            onClick={() => void go()}
          >
            Simulate
          </Button>
        </Group>
        {result && (
          <>
            {result.displaced_orders.length > 0 && (
              <Alert color="orange">
                Orders pushed later: {result.displaced_orders.join(', ')}
              </Alert>
            )}
            <ComparisonView comparison={result.comparison} />
          </>
        )}
      </Stack>
    </Modal>
  );
}

// == reports =====================================================================================
const REPORT_TABS = [
  ['kpis', 'All KPIs'],
  ['schedule-adherence', 'Adherence'],
  ['utilization', 'Utilization'],
  ['revisions', 'Stability & revisions'],
] as const;

export function PlanningReportsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [from, setFrom] = useState(isoDay(-28));
  const [to, setTo] = useState(isoDay(0));
  const [report, setReport] = useState<string>('kpis');
  const data = usePlanningReport(report, { siteId, from, to });
  const r = data.data;
  const unit = (v: string | null, u: string) =>
    v === null ? '–' : u === '%' ? pctOf(v) : u === 'min' ? minutes(v) : u === 'ms' ? `${v} ms` : v;
  return (
    <Stack>
      <Title order={2}>Planning reports</Title>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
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
      </Group>
      <Tabs value={report} onChange={(v) => setReport(v ?? 'kpis')}>
        <Tabs.List>
          {REPORT_TABS.map(([k, l]) => (
            <Tabs.Tab key={k} value={k}>
              {l}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>
      <QueryState isLoading={data.isLoading} error={data.error}>
        {r && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              {r.kpis.map((k) => (
                <Tooltip key={k.key} multiline w={300} label={k.formula}>
                  <div>
                    <Kpi
                      label={k.label}
                      value={unit(k.value, k.unit)}
                      hint={
                        k.numerator !== null && k.denominator !== null
                          ? `${k.numerator} / ${k.denominator}`
                          : undefined
                      }
                    />
                  </div>
                </Tooltip>
              ))}
            </SimpleGrid>
            {r.weekly.length > 0 && (
              <Card withBorder>
                <Title order={5} mb="xs">
                  By week
                </Title>
                <Table.ScrollContainer minWidth={600}>
                  <Table fz="sm">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Week</Table.Th>
                        {r.kpis.map((k) => (
                          <Table.Th key={k.key}>{k.label}</Table.Th>
                        ))}
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {r.weekly.map((w) => (
                        <Table.Tr key={w.week}>
                          <Table.Td>{day(w.week)}</Table.Td>
                          {r.kpis.map((k) => (
                            <Table.Td key={k.key}>{unit(w.values[k.key] ?? null, k.unit)}</Table.Td>
                          ))}
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              </Card>
            )}
            {r.revision_reasons.length > 0 && (
              <Card withBorder>
                <Title order={5} mb="xs">
                  Revision reasons
                </Title>
                <Table>
                  <Table.Tbody>
                    {r.revision_reasons.map((x) => (
                      <Table.Tr key={x.revision_type}>
                        <Table.Td>{label(x.revision_type)}</Table.Td>
                        <Table.Td ta="right">{x.count}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Card>
            )}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// == settings ====================================================================================
export function PlanningSettingsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  return (
    <Stack>
      <Title order={2}>Planning settings</Title>
      <Tabs defaultValue="policy" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="calendars">Calendars</Tabs.Tab>
          <Tabs.Tab value="profiles">Capacity profiles</Tabs.Tab>
          <Tabs.Tab value="compat">Machine compatibility</Tabs.Tab>
          <Tabs.Tab value="labor">Labour requirements</Tabs.Tab>
          <Tabs.Tab value="changeover">Changeovers</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="md">
          <PolicyView />
        </Tabs.Panel>
        {(['calendars', 'profiles', 'compat', 'labor', 'changeover'] as const).map((t) => (
          <Tabs.Panel key={t} value={t} pt="md">
            <Stack>
              <PlantPicker placeholder="Choose a plant" value={siteId} onChange={setSiteId} />
              {!siteId ? (
                <Empty>Choose a plant.</Empty>
              ) : t === 'calendars' ? (
                <CalendarsView siteId={siteId} />
              ) : t === 'profiles' ? (
                <ProfilesView siteId={siteId} />
              ) : (
                <RulesView siteId={siteId} kind={t} />
              )}
            </Stack>
          </Tabs.Panel>
        ))}
      </Tabs>
    </Stack>
  );
}

function PolicyView() {
  const policy = usePlanningPolicy();
  const access = useAccess();
  const [editing, setEditing] = useState(false);
  const { submit } = usePlanRun();
  const p = policy.data;
  return (
    <QueryState isLoading={policy.isLoading} error={policy.error}>
      {p && (
        <Stack>
          <Card withBorder>
            <Facts
              rows={[
                [
                  'Default strategy',
                  `${p.default_strategy.direction}, ${p.default_strategy.capacity_mode}, ${label(p.default_strategy.dispatch_rule)}; material ${p.default_strategy.material_mode}, labour ${p.default_strategy.labor_mode}`,
                ],
                ['Default horizon', `${p.default_horizon_days} days`],
                ['Frozen window', `${p.frozen_window_hours} h`],
                ['Plan approval', p.require_plan_approval ? 'Required' : 'Not required'],
                ['Version approval', p.require_version_approval ? 'Required' : 'Not required'],
                [
                  'Revisions needing approval',
                  p.revision_types_requiring_approval.map(label).join(', ') || 'none',
                ],
                ['Submitter cannot approve', p.sod_submitter_cannot_approve ? 'Yes' : 'No'],
                ['Plan and revision approvals', engineLabel(p.approval_engine, 'Planning')],
                ['Assumed repair time', `${p.assumed_repair_hours} h`],
                [
                  'Escalation',
                  `${p.escalation_days} days before due, below ${p.escalation_progress_below_pct} % done`,
                ],
                ['Bottleneck threshold', `${p.bottleneck_threshold_pct} %`],
                ['Under-used threshold', `${p.underutilized_threshold_pct} %`],
                ['Adherence tolerance', `${p.adherence_tolerance_minutes} min`],
                [
                  'Priority weights',
                  Object.entries(p.priority_weights)
                    .map(([k, v]) => `${label(k)} ${v}`)
                    .join(' · '),
                ],
              ]}
            />
          </Card>
          {access.can(PP.CONFIG_MANAGE) && (
            <Group>
              <Button onClick={() => setEditing(true)}>Edit policy</Button>
            </Group>
          )}
          {editing && (
            <PolicyModal
              policy={p}
              onClose={() => setEditing(false)}
              onSubmit={(body) =>
                submit({ path: '/policy', method: 'PUT', body, version: p.version }, 'Policy saved')
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

function PolicyModal({
  policy: p,
  onClose,
  onSubmit,
}: {
  policy: PlanningPolicy;
  onClose: () => void;
  onSubmit: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const [v, setV] = useState({
    dispatch_rule: p.default_strategy.dispatch_rule as string,
    material_mode: p.default_strategy.material_mode as string,
    labor_mode: p.default_strategy.labor_mode as string,
    default_horizon_days: p.default_horizon_days,
    frozen_window_hours: p.frozen_window_hours,
    require_plan_approval: p.require_plan_approval,
    require_version_approval: p.require_version_approval,
    sod_submitter_cannot_approve: p.sod_submitter_cannot_approve,
    approval_engine: p.approval_engine as string,
    revision_types_requiring_approval: p.revision_types_requiring_approval as string[],
    assumed_repair_hours: p.assumed_repair_hours,
    bottleneck_threshold_pct: p.bottleneck_threshold_pct,
    adherence_tolerance_minutes: p.adherence_tolerance_minutes,
    escalation_days: p.escalation_days,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => setV((s) => ({ ...s, [k]: x }));
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const { dispatch_rule, material_mode, labor_mode, ...rest } = v;
      await onSubmit({
        ...rest,
        default_strategy: { ...p.default_strategy, dispatch_rule, material_mode, labor_mode },
      });
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const num = (k: keyof typeof v, title: string) => (
    <NumberInput
      label={title}
      value={v[k] as number}
      onChange={(n) => set(k, Number(n) as never)}
    />
  );
  return (
    <Modal opened onClose={onClose} title="Planning policy" size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <SimpleGrid cols={3}>
          <Select
            label="Dispatch rule"
            data={opts(['priority', 'edd', 'fcfs', 'spt', 'lpt', 'critical_ratio', 'bottleneck'])}
            value={v.dispatch_rule}
            onChange={(x) => set('dispatch_rule', x ?? 'priority')}
          />
          <Select
            label="Material"
            data={opts(['hard', 'warn', 'ignore'])}
            value={v.material_mode}
            onChange={(x) => set('material_mode', x ?? 'warn')}
          />
          <Select
            label="Labour"
            data={opts(['hard', 'warn', 'ignore'])}
            value={v.labor_mode}
            onChange={(x) => set('labor_mode', x ?? 'warn')}
          />
        </SimpleGrid>
        <SimpleGrid cols={3}>
          {num('default_horizon_days', 'Horizon (days)')}
          {num('frozen_window_hours', 'Frozen window (h)')}
          {num('assumed_repair_hours', 'Assumed repair (h)')}
          {num('bottleneck_threshold_pct', 'Bottleneck at (%)')}
          {num('adherence_tolerance_minutes', 'Adherence tolerance (min)')}
          {num('escalation_days', 'Escalate days before due')}
        </SimpleGrid>
        <Switch
          label="Plans need approval"
          checked={v.require_plan_approval}
          onChange={(e) => set('require_plan_approval', e.currentTarget.checked)}
        />
        <Switch
          label="Schedule versions need approval"
          checked={v.require_version_approval}
          onChange={(e) => set('require_version_approval', e.currentTarget.checked)}
        />
        <Switch
          label="Submitter cannot approve"
          checked={v.sod_submitter_cannot_approve}
          onChange={(e) => set('sod_submitter_cannot_approve', e.currentTarget.checked)}
        />
        <Select
          label="Plan and revision approvals decided in"
          description={`${ENGINE_HINT} Schedule versions are always approved in Planning.`}
          allowDeselect={false}
          data={engineOptions('Planning')}
          value={v.approval_engine}
          onChange={(x) => x && set('approval_engine', x)}
        />
        <Select
          label="Add revision type needing approval"
          data={opts(
            RevisionType.options.filter((t) => !v.revision_types_requiring_approval.includes(t)),
          )}
          value={null}
          onChange={(x) =>
            x &&
            set('revision_types_requiring_approval', [...v.revision_types_requiring_approval, x])
          }
        />
        <Group gap={4}>
          {v.revision_types_requiring_approval.map((t) => (
            <Button
              key={t}
              size="compact-xs"
              variant="light"
              onClick={() =>
                set(
                  'revision_types_requiring_approval',
                  v.revision_types_requiring_approval.filter((x) => x !== t),
                )
              }
            >
              {label(t)} ×
            </Button>
          ))}
        </Group>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button loading={busy} onClick={() => void go()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function CalendarsView({ siteId }: { siteId: string }) {
  const calendars = useCalendars(siteId);
  const access = useAccess();
  const { submit } = usePlanRun();
  const [dialog, setDialog] = useState<{ kind: 'new' } | { kind: 'exception'; id: string } | null>(
    null,
  );
  const canManage = access.can(PP.CONFIG_MANAGE, siteId);
  return (
    <QueryState isLoading={calendars.isLoading} error={calendars.error}>
      <Stack>
        {canManage && (
          <Group>
            <Button size="xs" onClick={() => setDialog({ kind: 'new' })}>
              New calendar
            </Button>
          </Group>
        )}
        {(calendars.data ?? []).length === 0 && (
          <Empty>
            No working calendar: the scheduler treats resources as available around the clock.
          </Empty>
        )}
        {(calendars.data ?? []).map((c) => (
          <Card key={c.id} withBorder>
            <Group justify="space-between">
              <Group gap="xs">
                <Text fw={600}>
                  {c.code} · {c.name}
                </Text>
                {c.is_default && <PlanBadge value="default" />}
                <PlanBadge value={c.status} />
              </Group>
              <Group gap="xs">
                <Text size="sm" c="dimmed">
                  {c.time_zone} · {minutes(c.weekly_minutes)} per week
                </Text>
                {canManage && (
                  <Button
                    size="compact-xs"
                    variant="light"
                    onClick={() => setDialog({ kind: 'exception', id: c.id })}
                  >
                    Add exception
                  </Button>
                )}
              </Group>
            </Group>
            <Group gap="xs" mt="xs">
              {c.shifts.map((s) => (
                <PlanBadge
                  key={s.id}
                  value={`${DAYS[s.day_of_week]} ${s.shift_code} ${s.start_time}-${s.end_time}`}
                />
              ))}
            </Group>
            {c.exceptions.length > 0 && (
              <Table fz="xs" mt="xs">
                <Table.Tbody>
                  {c.exceptions.map((x) => (
                    <Table.Tr key={x.id}>
                      <Table.Td>{day(x.exception_date)}</Table.Td>
                      <Table.Td>{label(x.exception_type)}</Table.Td>
                      <Table.Td>{x.start_time ? `${x.start_time}-${x.end_time}` : ''}</Table.Td>
                      <Table.Td>{x.reason ?? ''}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Card>
        ))}
      </Stack>
      {dialog?.kind === 'new' && (
        <FieldsModal
          title="New working calendar"
          submitLabel="Create"
          intro={
            <Text size="sm" c="dimmed">
              The calendar starts with one shift on the chosen weekdays; add exceptions (holidays,
              extra shifts) afterwards.
            </Text>
          }
          fields={[
            { name: 'code', label: 'Code', required: true },
            { name: 'name', label: 'Name', required: true },
            { name: 'start_time', label: 'Shift start (HH:MM)', required: true, initial: '06:00' },
            { name: 'end_time', label: 'Shift end (HH:MM)', required: true, initial: '22:00' },
            { name: 'break_minutes', label: 'Break (min)', type: 'int', initial: '30' },
            {
              name: 'days',
              label: 'Days',
              type: 'select',
              initial: '1-5',
              options: [
                { value: '1-5', label: 'Monday – Friday' },
                { value: '1-6', label: 'Monday – Saturday' },
                { value: '1-7', label: 'Every day' },
              ],
            },
            { name: 'is_default', label: 'Default calendar of the plant', type: 'checkbox' },
          ]}
          onClose={() => setDialog(null)}
          onSubmit={(v) => {
            const last = Number(String(v.days ?? '1-5').split('-')[1]);
            return submit(
              {
                path: '/calendars',
                body: {
                  site_id: siteId,
                  code: v.code,
                  name: v.name,
                  is_default: Boolean(v.is_default),
                  shifts: Array.from({ length: last }, (_, i) => ({
                    day_of_week: i + 1,
                    shift_code: 'S1',
                    start_time: v.start_time,
                    end_time: v.end_time,
                    break_minutes: v.break_minutes ?? 0,
                  })),
                },
              },
              'Calendar created',
            );
          }}
        />
      )}
      {dialog?.kind === 'exception' && (
        <FieldsModal
          title="Calendar exception"
          fields={[
            { name: 'exception_date', label: 'Date', type: 'date', required: true },
            {
              name: 'exception_type',
              label: 'Type',
              type: 'select',
              required: true,
              initial: 'closed',
              options: opts(['closed', 'custom_hours', 'extra_shift']),
            },
            { name: 'start_time', label: 'Start (HH:MM)' },
            { name: 'end_time', label: 'End (HH:MM)' },
            { name: 'reason', label: 'Reason', wide: true },
          ]}
          onClose={() => setDialog(null)}
          onSubmit={(v) =>
            submit({ path: `/calendars/${dialog.id}/exceptions`, body: v }, 'Exception added')
          }
        />
      )}
    </QueryState>
  );
}

function ProfilesView({ siteId }: { siteId: string }) {
  const profiles = useCapacityProfiles(siteId);
  const resources = usePlanningResources(siteId);
  const calendars = useCalendars(siteId);
  const access = useAccess();
  const { submit } = usePlanRun();
  const [creating, setCreating] = useState(false);
  return (
    <QueryState isLoading={profiles.isLoading} error={profiles.error}>
      <Stack>
        {access.can(PP.CONFIG_MANAGE, siteId) && (
          <Group>
            <Button size="xs" onClick={() => setCreating(true)}>
              New capacity profile
            </Button>
          </Group>
        )}
        <Text size="sm" c="dimmed">
          Without a profile a resource has 1 unit at 100 % efficiency on the plant&apos;s default
          calendar.
        </Text>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Resource</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Calendar</Table.Th>
              <Table.Th>Units</Table.Th>
              <Table.Th>Efficiency</Table.Th>
              <Table.Th>Target</Table.Th>
              <Table.Th>Schedulable</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(profiles.data ?? []).map((p) => (
              <Table.Tr key={p.id}>
                <Table.Td>{p.resource.code}</Table.Td>
                <Table.Td>{label(p.resource_type)}</Table.Td>
                <Table.Td>{p.calendar?.code ?? 'plant default'}</Table.Td>
                <Table.Td>{p.capacity_units}</Table.Td>
                <Table.Td>{pctOf(p.efficiency_pct)}</Table.Td>
                <Table.Td>{pctOf(p.utilization_target_pct)}</Table.Td>
                <Table.Td>{p.is_schedulable ? 'Yes' : 'No'}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Stack>
      {creating && (
        <FieldsModal
          title="Capacity profile"
          fields={[
            {
              name: 'resource_id',
              label: 'Resource',
              type: 'select',
              required: true,
              options: (resources.data ?? []).map((r) => ({
                value: r.id,
                label: `${r.code} · ${r.name} (${label(r.resource_type)})`,
              })),
            },
            {
              name: 'calendar_id',
              label: 'Calendar',
              type: 'select',
              options: (calendars.data ?? []).map((c) => ({ value: c.id, label: c.code })),
            },
            { name: 'capacity_units', label: 'Parallel units', type: 'int', initial: '1' },
            { name: 'efficiency_pct', label: 'Efficiency %', type: 'decimal', initial: '100' },
            {
              name: 'utilization_target_pct',
              label: 'Utilization target %',
              type: 'decimal',
              initial: '85',
            },
            { name: 'is_schedulable', label: 'Schedulable', type: 'checkbox', initial: true },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) =>
            submit(
              {
                path: '/capacity-profiles',
                body: {
                  ...v,
                  site_id: siteId,
                  resource_type: (resources.data ?? []).find((r) => r.id === v.resource_id)
                    ?.resource_type,
                },
              },
              'Capacity profile saved',
            )
          }
        />
      )}
    </QueryState>
  );
}

function RulesView({ siteId, kind }: { siteId: string; kind: 'compat' | 'labor' | 'changeover' }) {
  const compat = useCompatibilityRules(kind === 'compat' ? siteId : null);
  const labor = useLaborRequirements(kind === 'labor' ? siteId : null);
  const changeovers = useChangeoverRules(kind === 'changeover' ? siteId : null);
  const resources = usePlanningResources(siteId);
  const access = useAccess();
  const { submit } = usePlanRun();
  const [creating, setCreating] = useState(false);
  const machines = (resources.data ?? [])
    .filter((r) => r.resource_type !== 'work_center')
    .map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` }));
  const centers = (resources.data ?? [])
    .filter((r) => r.resource_type === 'work_center')
    .map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` }));
  const query = kind === 'compat' ? compat : kind === 'labor' ? labor : changeovers;
  const fields: Record<typeof kind, FieldSpec[]> = {
    compat: [
      { name: 'machine_id', label: 'Machine', type: 'select', required: true, options: machines },
      {
        name: 'rule_type',
        label: 'Rule',
        type: 'select',
        required: true,
        initial: 'preferred',
        options: opts(['allowed', 'preferred', 'excluded']),
      },
      { name: 'work_center_id', label: 'Work center', type: 'select', options: centers },
      { name: 'operation_code', label: 'Operation code' },
      { name: 'item_id', label: 'Item', type: 'item' },
      { name: 'rate_factor', label: 'Speed factor', type: 'decimal', initial: '1' },
      { name: 'setup_minutes', label: 'Setup (min)', type: 'decimal' },
      { name: 'reason', label: 'Reason', wide: true },
    ],
    labor: [
      {
        name: 'work_center_id',
        label: 'Work center',
        type: 'select',
        required: true,
        options: centers,
      },
      { name: 'operation_code', label: 'Operation code' },
      { name: 'skill_code', label: 'Skill code' },
      { name: 'min_level', label: 'Minimum level', type: 'int', initial: '1' },
      { name: 'certification_code', label: 'Certification code' },
      { name: 'headcount', label: 'Headcount', type: 'int', initial: '1' },
      { name: 'is_mandatory', label: 'Mandatory', type: 'checkbox', initial: true },
    ],
    changeover: [
      { name: 'work_center_id', label: 'Work center', type: 'select', options: centers },
      { name: 'from_item_id', label: 'From item', type: 'item' },
      { name: 'to_item_id', label: 'To item', type: 'item' },
      { name: 'setup_minutes', label: 'Setup (min)', type: 'decimal', required: true },
      { name: 'notes', label: 'Notes', wide: true },
    ],
  };
  const path = {
    compat: '/compatibility-rules',
    labor: '/labor-requirements',
    changeover: '/changeover-rules',
  }[kind];
  return (
    <QueryState isLoading={query.isLoading} error={query.error}>
      <Stack>
        {access.can(PP.CONFIG_MANAGE, siteId) && (
          <Group>
            <Button size="xs" onClick={() => setCreating(true)}>
              New rule
            </Button>
          </Group>
        )}
        {kind === 'compat' && (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Rule</Table.Th>
                <Table.Th>Work center</Table.Th>
                <Table.Th>Operation</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th>Speed</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(compat.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.machine.code}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.rule_type} />
                  </Table.Td>
                  <Table.Td>{r.work_center?.code ?? 'any'}</Table.Td>
                  <Table.Td>{r.operation_code ?? 'any'}</Table.Td>
                  <Table.Td>{r.item?.code ?? 'any'}</Table.Td>
                  <Table.Td>× {r.rate_factor}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {kind === 'labor' && (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Work center</Table.Th>
                <Table.Th>Operation</Table.Th>
                <Table.Th>Skill</Table.Th>
                <Table.Th>Certification</Table.Th>
                <Table.Th>Headcount</Table.Th>
                <Table.Th>Mandatory</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(labor.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.work_center.code}</Table.Td>
                  <Table.Td>{r.operation_code ?? 'any'}</Table.Td>
                  <Table.Td>{r.skill_code ? `${r.skill_code} ≥ ${r.min_level}` : '–'}</Table.Td>
                  <Table.Td>{r.certification_code ?? '–'}</Table.Td>
                  <Table.Td>{r.headcount}</Table.Td>
                  <Table.Td>{r.is_mandatory ? 'Yes' : 'No'}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {kind === 'changeover' && (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Work center</Table.Th>
                <Table.Th>From item</Table.Th>
                <Table.Th>To item</Table.Th>
                <Table.Th>Setup</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(changeovers.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.work_center?.code ?? 'any'}</Table.Td>
                  <Table.Td>{r.from_item?.code ?? 'any'}</Table.Td>
                  <Table.Td>{r.to_item?.code ?? 'any'}</Table.Td>
                  <Table.Td>{minutes(r.setup_minutes)}</Table.Td>
                  <Table.Td>
                    <PlanBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {(query.data ?? []).length === 0 && <Empty>No rules yet.</Empty>}
      </Stack>
      {creating && (
        <FieldsModal
          title="New rule"
          fields={fields[kind]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path, body: { ...v, site_id: siteId } }, 'Rule saved')}
        />
      )}
    </QueryState>
  );
}
