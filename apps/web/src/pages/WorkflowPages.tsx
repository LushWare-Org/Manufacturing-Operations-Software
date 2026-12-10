/**
 * Workflow & Approval Management screens for day-to-day work (docs/DEV_SECTIONS/J §10):
 * overview, my tasks, approval requests and their detail, production change requests,
 * history and reports. Configuration screens live in WorkflowAdminPages.
 */
import { useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  NumberInput,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
  Modal,
} from '@mantine/core';
import { useParams, useSearch } from '@tanstack/react-router';
import {
  WfCategory,
  WfChangeCategory,
  WfChangeStatus,
  WfPriority,
  WfRequestStatus,
  WfRisk,
  WfSourceModule,
  WF_AUTOMATIC_CHANGES,
  WF_MANUAL_CHANGE_REASON,
  type WfChangeRequest,
  type WfEscalation,
  type WfRequest,
  type WfTask,
  type WfWorkstationAssignment,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSession } from '../api/session';
import {
  useWfActivity,
  useWfChange,
  useWfChanges,
  useWfDashboard,
  useWfDefinitions,
  useWfKpis,
  useWfNotifications,
  useWfRequest,
  useWfRequestHistory,
  useWfRequests,
  useWfTasks,
} from '../api/workflow';
import {
  DefinitionRevisionSelect,
  MachineAssignmentsInput,
} from '../components/ChangeProposalFields';
import { PlantPicker, ProductionOrderPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { FlowDiagram } from '../components/WorkflowFlow';
import {
  ActivityList,
  dateTime,
  Empty,
  Facts,
  FieldsModal,
  hoursText,
  Kpi,
  label,
  LoadMore,
  money,
  opts,
  PlantName,
  StageTimeline,
  TaskDecisionPanel,
  useOpenWf,
  usePlantFilter,
  useWfRun,
  WfActionBar,
  WfBadge,
  WfLink,
  who,
  WP,
  type WfActionSpec,
} from '../components/WorkflowParts';
import type { ListSearch } from '../router';

const REQUEST_ACTIONS: Record<string, WfActionSpec> = {
  submit: { label: 'Submit', permission: null },
  withdraw: { label: 'Withdraw', permission: null, reason: 'optional', color: 'red' },
  cancel: {
    label: 'Cancel request',
    permission: WP.REQUEST_MANAGE,
    reason: 'required',
    color: 'red',
  },
};

const CHANGE_ACTIONS: Record<string, WfActionSpec> = {
  submit: { label: 'Submit for approval', permission: WP.CHANGE_CREATE },
  cancel: { label: 'Cancel', permission: WP.CHANGE_CREATE, reason: 'required', color: 'red' },
  execute: { label: 'Send to production', permission: WP.CHANGE_EXECUTE },
  close: { label: 'Close', permission: WP.CHANGE_EXECUTE, reason: 'optional' },
};

const OPEN = 'submitted,pending,in_progress,escalated';

// -- overview ------------------------------------------------------------------------------------
export function WorkflowOverviewPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [category, setCategory] = useState<string | null>(null);
  const dashboard = useWfDashboard({ siteId, category });
  const notifications = useWfNotifications();
  const open = useOpenWf();
  const d = dashboard.data;
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Workflow &amp; approvals</Title>
        <Group>
          <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
          <Select
            placeholder="Any category"
            clearable
            data={opts(WfCategory.options)}
            value={category}
            onChange={setCategory}
          />
        </Group>
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Kpi
                label="My pending tasks"
                value={d.my_tasks.pending}
                hint={`${d.my_tasks.overdue} overdue`}
                color={d.my_tasks.overdue ? 'red' : undefined}
              />
              <Kpi
                label="Pending requests"
                value={d.requests.pending}
                hint={`${d.requests.overdue} overdue`}
              />
              <Kpi
                label="Escalated"
                value={d.requests.escalated}
                color={d.requests.escalated ? 'orange' : undefined}
              />
              <Kpi
                label="Open exceptions"
                value={d.exceptions.open}
                hint={`${d.exceptions.critical} critical`}
                color={d.exceptions.critical ? 'red' : undefined}
              />
              <Kpi
                label="Failed workflows"
                value={d.instances.failed}
                color={d.instances.failed ? 'red' : undefined}
                hint={`${d.instances.running} running`}
              />
              <Kpi
                label="Avg. turnaround"
                value={hoursText(d.average_turnaround_hours)}
                hint={`${d.requests.approved} approved · ${d.requests.rejected} rejected`}
              />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, lg: 2 }}>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Recent requests
                </Text>
                {d.recent.length === 0 ? (
                  <Empty>No requests yet.</Empty>
                ) : (
                  <RequestTable rows={d.recent} onOpen={(id) => open('request', id)} compact />
                )}
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Critical exceptions
                </Text>
                {d.critical_exceptions.length === 0 ? (
                  <Empty>No critical exceptions open.</Empty>
                ) : (
                  <Table highlightOnHover>
                    <Table.Tbody>
                      {d.critical_exceptions.map((e) => (
                        <Table.Tr
                          key={e.id}
                          style={{ cursor: 'pointer' }}
                          onClick={() => open('exception', e.id)}
                        >
                          <Table.Td ff="monospace">{e.exception_number}</Table.Td>
                          <Table.Td>{e.title}</Table.Td>
                          <Table.Td>
                            <WfBadge value={e.status} />
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  By category
                </Text>
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Category</Table.Th>
                      <Table.Th>Pending</Table.Th>
                      <Table.Th>Decided</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {d.by_category.map((c) => (
                      <Table.Tr key={c.category}>
                        <Table.Td>{label(c.category)}</Table.Td>
                        <Table.Td>{c.pending}</Table.Td>
                        <Table.Td>{c.decided}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  My notifications
                </Text>
                {(notifications.data ?? []).length === 0 ? (
                  <Empty>Nothing new.</Empty>
                ) : (
                  <Stack gap={6}>
                    {notifications.data!.slice(0, 8).map((n) => (
                      <Paper key={n.id} withBorder p="xs">
                        <Text size="sm" fw={500}>
                          {n.title}
                        </Text>
                        <Text size="xs" c="dimmed">
                          {dateTime(n.created_at)}
                          {n.body ? ` · ${n.body}` : ''}
                        </Text>
                      </Paper>
                    ))}
                  </Stack>
                )}
              </Card>
            </SimpleGrid>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

// -- my tasks ------------------------------------------------------------------------------------
export function MyTasksPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const access = useAccess();
  const [scope, setScope] = useState<'mine' | 'all'>(search.view === 'all' ? 'all' : 'mine');
  const [status, setStatus] = useState<string | null>(search.status ?? 'pending');
  const [overdue, setOverdue] = useState(false);
  const [siteId, setSiteId] = usePlantFilter();
  const tasks = useWfTasks({ scope, status, siteId, overdue });
  const rows = tasks.data?.pages.flatMap((p) => p.items) ?? [];
  const [selected, setSelected] = useState<string[]>([]);
  const [bulk, setBulk] = useState(false);
  const [openTask, setOpenTask] = useState<WfTask | null>(null);
  const open = useOpenWf();
  const bulkable = rows.filter((t) => t.allow_bulk && t.allowed_actions.includes('approve'));
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>{scope === 'mine' ? 'My approval tasks' : 'All approval tasks'}</Title>
        {selected.length > 0 && (
          <Button color="teal" onClick={() => setBulk(true)}>
            Approve {selected.length} selected
          </Button>
        )}
      </Group>
      <Group>
        {access.canAny(WP.REQUEST_MANAGE) && (
          <Select
            data={[
              { value: 'mine', label: 'Assigned to me' },
              { value: 'all', label: 'All tasks' },
            ]}
            value={scope}
            onChange={(v) => setScope((v as 'mine' | 'all') ?? 'mine')}
          />
        )}
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts([
            'pending',
            'waiting',
            'completed',
            'delegated',
            'reassigned',
            'expired',
            'cancelled',
          ])}
          value={status}
          onChange={setStatus}
        />
        <Checkbox
          label="Overdue only"
          checked={overdue}
          onChange={(e) => setOverdue(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={tasks.isLoading} error={tasks.error}>
        {rows.length === 0 ? (
          <Empty>
            No tasks match. Tasks appear here when a workflow assigns you, your role or someone you
            act for.
          </Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th w={30}>
                  <Checkbox
                    aria-label="Select all for bulk approval"
                    disabled={bulkable.length === 0}
                    checked={bulkable.length > 0 && selected.length === bulkable.length}
                    onChange={(e) =>
                      setSelected(e.currentTarget.checked ? bulkable.map((t) => t.id) : [])
                    }
                  />
                </Table.Th>
                <Table.Th>Request</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Stage</Table.Th>
                <Table.Th>Requester</Table.Th>
                <Table.Th>Amount</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((t) => (
                <Table.Tr key={t.id} style={{ cursor: 'pointer' }} onClick={() => setOpenTask(t)}>
                  <Table.Td onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      aria-label={`Select ${t.request_number}`}
                      disabled={!bulkable.includes(t)}
                      checked={selected.includes(t.id)}
                      onChange={(e) =>
                        setSelected((s) =>
                          e.currentTarget.checked ? [...s, t.id] : s.filter((x) => x !== t.id),
                        )
                      }
                    />
                  </Table.Td>
                  <Table.Td>
                    <WfLink type="request" id={t.request_id}>
                      {t.request_number}
                    </WfLink>
                  </Table.Td>
                  <Table.Td>
                    <Group gap={6}>
                      <Text size="sm">{t.request_title}</Text>
                      {t.request_priority !== 'normal' && (
                        <WfBadge value={t.request_priority} size="xs" />
                      )}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {t.stage_name}
                    {t.delegated_from && (
                      <Text size="xs" c="dimmed">
                        for {t.delegated_from.name}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>{who(t.requester)}</Table.Td>
                  <Table.Td>{t.amount ? money(t.amount, t.currency ?? 'USD') : '–'}</Table.Td>
                  <Table.Td c={t.overdue ? 'red' : undefined}>{dateTime(t.due_at)}</Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      <WfBadge value={t.status} />
                      {t.escalation_level > 0 && (
                        <Badge size="xs" color="orange">
                          L{t.escalation_level}
                        </Badge>
                      )}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={tasks} />
      </QueryState>
      {openTask && (
        <Modal
          opened
          size="lg"
          onClose={() => setOpenTask(null)}
          title={`${openTask.request_number} · ${openTask.stage_name}`}
          centered
        >
          <Stack>
            <Facts
              rows={[
                ['Request', openTask.request_title],
                ['Category', label(openTask.request_category)],
                [
                  'Source',
                  `${label(openTask.source.module)}${openTask.source.reference ? ` · ${openTask.source.reference}` : ''}`,
                ],
                ['Requester', who(openTask.requester)],
                [
                  'Amount',
                  openTask.amount ? money(openTask.amount, openTask.currency ?? 'USD') : '–',
                ],
                [
                  'Assigned to',
                  openTask.assignee
                    ? who(openTask.assignee)
                    : `Role ${openTask.assignee_role_code}`,
                ],
                ['Due', dateTime(openTask.due_at)],
                ['Instructions', openTask.instructions ?? '–'],
              ]}
            />
            <TaskDecisionPanel task={openTask} />
            <Group justify="flex-end">
              <Button variant="default" onClick={() => open('request', openTask.request_id)}>
                Open request
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {bulk && (
        <BulkApproveModal
          ids={selected}
          onClose={() => setBulk(false)}
          onDone={() => setSelected([])}
        />
      )}
    </Stack>
  );
}

function BulkApproveModal({
  ids,
  onClose,
  onDone,
}: {
  ids: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { submit } = useWfRun();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal opened onClose={onClose} title={`Approve ${ids.length} tasks`} centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm">
          Every task is checked again on the server (assignment, separation of duties, authority).
          If any one is refused, none is approved.
        </Text>
        <Textarea
          label="Comment"
          autosize
          minRows={2}
          value={comment}
          onChange={(e) => setComment(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button
            color="teal"
            loading={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              submit(
                {
                  path: '/tasks/bulk-approve',
                  body: { task_ids: ids, comment: comment.trim() || null },
                },
                `${ids.length} tasks approved`,
              )
                .then(() => {
                  onDone();
                  onClose();
                })
                .catch((e: unknown) => setError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          >
            Approve all
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- requests ------------------------------------------------------------------------------------
function RequestTable({
  rows,
  onOpen,
  compact,
}: {
  rows: WfRequest[];
  onOpen: (id: string) => void;
  compact?: boolean;
}) {
  return (
    <Table striped highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Number</Table.Th>
          <Table.Th>Title</Table.Th>
          {!compact && <Table.Th>Category</Table.Th>}
          {!compact && <Table.Th>Source</Table.Th>}
          {!compact && <Table.Th>Requester</Table.Th>}
          <Table.Th>Stage</Table.Th>
          <Table.Th>Status</Table.Th>
          {!compact && <Table.Th>Submitted</Table.Th>}
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((r) => (
          <Table.Tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(r.id)}>
            <Table.Td ff="monospace">{r.request_number}</Table.Td>
            <Table.Td>
              <Group gap={6}>
                <Text size="sm">{r.title}</Text>
                {r.emergency && (
                  <Badge size="xs" color="red">
                    emergency
                  </Badge>
                )}
              </Group>
            </Table.Td>
            {!compact && <Table.Td>{label(r.category)}</Table.Td>}
            {!compact && (
              <Table.Td>
                {label(r.source.module)}
                {r.source.reference ? ` · ${r.source.reference}` : ''}
              </Table.Td>
            )}
            {!compact && <Table.Td>{who(r.requester)}</Table.Td>}
            <Table.Td>{r.current_stage ?? '–'}</Table.Td>
            <Table.Td>
              <WfBadge value={r.status} />
            </Table.Td>
            {!compact && <Table.Td>{dateTime(r.submitted_at)}</Table.Td>}
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function RequestsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const access = useAccess();
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? OPEN);
  const [category, setCategory] = useState<string | null>(null);
  const [module, setModule] = useState<string | null>(null);
  const [mine, setMine] = useState(search.view === 'mine');
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const requests = useWfRequests({ siteId, status, category, module, mine, q });
  const rows = requests.data?.pages.flatMap((p) => p.items) ?? [];
  const open = useOpenWf();
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Approval requests</Title>
        {access.canAny(WP.REQUEST_CREATE) && (
          <Button onClick={() => setCreating(true)}>New request</Button>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Number or title"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={[{ value: OPEN, label: 'Open' }, ...opts(WfRequestStatus.options)]}
          value={status}
          onChange={setStatus}
        />
        <Select
          placeholder="Any category"
          clearable
          data={opts(WfCategory.options)}
          value={category}
          onChange={setCategory}
        />
        <Select
          placeholder="Any module"
          clearable
          data={opts(WfSourceModule.options)}
          value={module}
          onChange={setModule}
        />
        <Checkbox
          label="My requests"
          checked={mine}
          onChange={(e) => setMine(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={requests.isLoading} error={requests.error}>
        {rows.length === 0 ? (
          <Empty>No requests match.</Empty>
        ) : (
          <RequestTable rows={rows} onOpen={(id) => open('request', id)} />
        )}
        <LoadMore query={requests} />
      </QueryState>
      {creating && <NewRequestModal onClose={() => setCreating(false)} />}
    </Stack>
  );
}

function NewRequestModal({ onClose }: { onClose: () => void }) {
  const { submit } = useWfRun();
  const session = useSession();
  const open = useOpenWf();
  const definitions = useWfDefinitions({ status: 'active' });
  return (
    <FieldsModal
      title="New approval request"
      submitLabel="Create"
      intro={
        <Text size="sm" c="dimmed">
          Without a workflow, the best active workflow for the category and plant is chosen when you
          submit.
        </Text>
      }
      fields={[
        {
          name: 'site_id',
          label: 'Plant',
          type: 'plant',
          required: true,
          initial: session.siteId || null,
        },
        { name: 'title', label: 'Title', required: true, wide: true },
        { name: 'description', label: 'Description', type: 'textarea' },
        {
          name: 'category',
          label: 'Category',
          type: 'select',
          options: opts(WfCategory.options),
          initial: 'general',
          required: true,
        },
        { name: 'request_type', label: 'Request type', initial: 'general', required: true },
        {
          name: 'priority',
          label: 'Priority',
          type: 'select',
          options: opts(WfPriority.options),
          initial: 'normal',
          required: true,
        },
        {
          name: 'definition_code',
          label: 'Workflow',
          type: 'select',
          options: (definitions.data?.items ?? []).map((d) => ({
            value: d.code,
            label: `${d.name} (${d.code})`,
          })),
          description: 'Optional',
        },
        { name: 'amount', label: 'Amount', type: 'decimal' },
        { name: 'currency', label: 'Currency', description: 'ISO code, e.g. USD' },
        { name: 'due_at', label: 'Needed by', type: 'datetime' },
        { name: 'emergency', label: 'Emergency', type: 'checkbox' },
        { name: 'submit', label: 'Submit now', type: 'checkbox', initial: true },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const created = await submit({ path: '/requests', body: v }, 'Request created');
        if (created.id) open('request', created.id);
      }}
    />
  );
}

export function RequestDetailPage() {
  const { requestId } = useParams({ strict: false }) as { requestId: string };
  const request = useWfRequest(requestId);
  const history = useWfRequestHistory(requestId);
  const access = useAccess();
  const session = useSession();
  const { run } = useWfRun();
  const [tab, setTab] = useState<string | null>('approval');
  const [comment, setComment] = useState('');
  const [recording, setRecording] = useState(false);
  const r = request.data;
  const states = useMemo(() => {
    const out: Record<string, string> = {};
    if (!r) return out;
    for (const s of [...r.stages].sort((a, b) => a.entered_at.localeCompare(b.entered_at)))
      out[s.node_key] = s.status === 'active' ? 'active' : (s.outcome ?? s.status);
    return out;
  }, [r]);
  const isRequester = r?.requester.id === session.user?.id;
  return (
    <QueryState isLoading={request.isLoading} error={request.error}>
      {r && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{r.request_number}</Title>
                <WfBadge value={r.status} size="md" />
                {r.emergency && <Badge color="red">emergency</Badge>}
                {r.escalation_level > 0 && (
                  <Badge color="orange">escalation L{r.escalation_level}</Badge>
                )}
              </Group>
              <Text>{r.title}</Text>
            </Stack>
            <WfActionBar
              base={`/requests/${r.id}`}
              actions={REQUEST_ACTIONS}
              allowed={r.allowed_actions}
              siteId={r.site_id}
              version={r.version}
              extra={
                <>
                  {r.instance?.status === 'failed' && access.can(WP.REQUEST_MANAGE, r.site_id) && (
                    <Button
                      size="xs"
                      color="orange"
                      onClick={() =>
                        void run({ path: `/requests/${r.id}/retry` }, 'Workflow restarted')
                      }
                    >
                      Retry workflow
                    </Button>
                  )}
                  {r.execution_status === 'pending' &&
                    r.source.module !== 'workflow' &&
                    access.can(WP.REQUEST_MANAGE, r.site_id) && (
                      <Button size="xs" variant="light" onClick={() => setRecording(true)}>
                        Record execution
                      </Button>
                    )}
                </>
              }
            />
          </Group>
          {r.instance?.status === 'failed' && (
            <Alert color="red" title="The workflow failed">
              {String(
                (r.instance.error as { message?: string } | null)?.message ??
                  'See the workflow exception for details.',
              )}{' '}
              Approval was not granted; an administrator can retry once the cause is fixed.
            </Alert>
          )}
          {r.status === 'returned' && isRequester && (
            <Alert color="orange" title="Returned for changes">
              {r.outcome_reason ?? 'An approver asked for changes.'} Update the request and submit
              it again.
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Plant', <PlantName key="p" siteId={r.site_id} />],
                  ['Category', `${label(r.category)} · ${r.request_type}`],
                  ['Priority', <WfBadge key="pr" value={r.priority} />],
                  [
                    'Source',
                    `${label(r.source.module)}${r.source.type ? ` · ${label(r.source.type)}` : ''}${r.source.reference ? ` · ${r.source.reference}` : ''}`,
                  ],
                  [
                    'Requester',
                    `${who(r.requester)}${r.requester_kind !== 'user' ? ` (${r.requester_kind})` : ''}`,
                  ],
                  ['Amount', r.amount ? money(r.amount, r.currency ?? 'USD') : '–'],
                ]}
              />
            </Card>
            <Card withBorder>
              <Facts
                rows={[
                  [
                    'Workflow',
                    r.definition ? `${r.definition.name} v${r.definition.version_no}` : '–',
                  ],
                  ['Current stage', r.current_stage ?? '–'],
                  ['Submitted', dateTime(r.submitted_at)],
                  ['Due', dateTime(r.due_at)],
                  [
                    'Outcome',
                    r.outcome
                      ? `${label(r.outcome)} ${dateTime(r.outcome_at)}${r.outcome_reason ? ` — ${r.outcome_reason}` : ''}`
                      : '–',
                  ],
                  [
                    'Execution',
                    r.execution_status === 'not_required'
                      ? 'Not required'
                      : `${label(r.execution_status)}${r.execution_reference ? ` · ${r.execution_reference}` : ''}`,
                  ],
                ]}
              />
            </Card>
          </SimpleGrid>
          {r.description && <Text size="sm">{r.description}</Text>}
          <Tabs value={tab} onChange={setTab}>
            <Tabs.List>
              <Tabs.Tab value="approval">
                Approval ({r.tasks.filter((t) => t.status === 'pending').length} open)
              </Tabs.Tab>
              <Tabs.Tab value="flow">Flow</Tabs.Tab>
              <Tabs.Tab value="decisions">Decisions ({r.decisions.length})</Tabs.Tab>
              <Tabs.Tab value="comments">Comments ({r.comments.length})</Tabs.Tab>
              <Tabs.Tab value="escalations">Escalations ({r.escalations.length})</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="approval" pt="md">
              <SimpleGrid cols={{ base: 1, lg: 2 }}>
                <Card withBorder>
                  <Text fw={600} mb="xs">
                    Stages
                  </Text>
                  {r.stages.length === 0 ? (
                    <Empty>Not started.</Empty>
                  ) : (
                    <StageTimeline stages={r.stages} />
                  )}
                </Card>
                <Stack>
                  {r.tasks.length === 0 && <Empty>No approval tasks.</Empty>}
                  {r.tasks.map((t) => (
                    <Card withBorder key={t.id}>
                      <Group justify="space-between" mb={4}>
                        <Text fw={600} size="sm">
                          {t.stage_name}
                          {t.stage_mode ? ` · ${label(t.stage_mode)}` : ''}
                        </Text>
                        <WfBadge value={t.decision ?? t.status} />
                      </Group>
                      <Text size="xs" c="dimmed">
                        {t.assignee ? who(t.assignee) : `Role ${t.assignee_role_code}`}
                        {t.delegated_from ? ` (delegated by ${t.delegated_from.name})` : ''}
                        {t.decided_by
                          ? ` · decided by ${t.decided_by.name} ${dateTime(t.decided_at)}`
                          : t.due_at
                            ? ` · due ${dateTime(t.due_at)}`
                            : ''}
                        {t.overdue ? ' · overdue' : ''}
                      </Text>
                      {t.status === 'pending' && (
                        <Stack mt="xs">
                          <TaskDecisionPanel task={t} compact />
                        </Stack>
                      )}
                    </Card>
                  ))}
                </Stack>
              </SimpleGrid>
            </Tabs.Panel>
            <Tabs.Panel value="flow" pt="md">
              {r.graph ? (
                <FlowDiagram
                  nodes={r.graph.nodes}
                  transitions={r.graph.transitions}
                  states={states}
                />
              ) : (
                <Empty>No workflow yet.</Empty>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="decisions" pt="md">
              {r.decisions.length === 0 ? (
                <Empty>No decisions yet.</Empty>
              ) : (
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>When</Table.Th>
                      <Table.Th>Decision</Table.Th>
                      <Table.Th>By</Table.Th>
                      <Table.Th>Comment / reason</Table.Th>
                      <Table.Th>Authority</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {r.decisions.map((d) => (
                      <Table.Tr key={d.id}>
                        <Table.Td>{dateTime(d.decided_at)}</Table.Td>
                        <Table.Td>
                          <WfBadge value={d.decision_type} />
                          {d.sod_override && (
                            <Badge ml={4} size="xs" color="red">
                              SoD override
                            </Badge>
                          )}
                        </Table.Td>
                        <Table.Td>
                          {who(d.decided_by)}
                          {d.on_behalf_of ? ` for ${d.on_behalf_of.name}` : ''}
                          {d.target_user ? ` → ${d.target_user.name}` : ''}
                        </Table.Td>
                        <Table.Td>
                          {[d.reason, d.comment].filter(Boolean).join(' — ') || '–'}
                        </Table.Td>
                        <Table.Td>
                          {d.authority
                            ? `${String(d.authority.source ?? '')} ${String(d.authority.max_amount ?? '')} ${String(d.authority.currency ?? '')}`.trim() ||
                              '–'
                            : '–'}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="comments" pt="md">
              <Stack>
                {r.comments.map((c) => (
                  <Paper key={c.id} withBorder p="sm">
                    <Group gap="xs">
                      <Text size="sm" fw={600}>
                        {who(c.author)}
                      </Text>
                      {c.kind !== 'comment' && <WfBadge value={c.kind} size="xs" />}
                      {c.author_kind === 'agent' && (
                        <Badge size="xs" color="violet">
                          AI advisory
                        </Badge>
                      )}
                      <Text size="xs" c="dimmed">
                        {dateTime(c.created_at)}
                      </Text>
                    </Group>
                    <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                      {c.body}
                    </Text>
                  </Paper>
                ))}
                <Textarea
                  placeholder="Add a comment"
                  autosize
                  minRows={2}
                  value={comment}
                  onChange={(e) => setComment(e.currentTarget.value)}
                />
                <Group justify="flex-end">
                  <Button
                    size="xs"
                    disabled={!comment.trim()}
                    onClick={() =>
                      void run(
                        { path: `/requests/${r.id}/comments`, body: { body: comment.trim() } },
                        'Comment added',
                      ).then(() => setComment(''))
                    }
                  >
                    Comment
                  </Button>
                </Group>
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="escalations" pt="md">
              <EscalationRows items={r.escalations} />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <QueryState isLoading={history.isLoading} error={history.error}>
                <ActivityList items={history.data ?? []} />
              </QueryState>
            </Tabs.Panel>
          </Tabs>
          {recording && (
            <FieldsModal
              title="Record execution"
              fields={[
                {
                  name: 'status',
                  label: 'Result',
                  type: 'select',
                  options: opts(['executed', 'failed']),
                  required: true,
                  initial: 'executed',
                },
                { name: 'reference', label: 'Reference' },
                { name: 'details', label: 'Details', type: 'textarea' },
              ]}
              onClose={() => setRecording(false)}
              onSubmit={(v) =>
                run({ path: `/requests/${r.id}/execution`, body: v }, 'Execution recorded')
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

export function EscalationRows({
  items,
  showTarget,
}: {
  items: WfEscalation[];
  showTarget?: boolean;
}) {
  const { run } = useWfRun();
  if (items.length === 0) return <Empty>No escalations.</Empty>;
  return (
    <Table>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Number</Table.Th>
          {showTarget && <Table.Th>Concerning</Table.Th>}
          <Table.Th>Level</Table.Th>
          <Table.Th>Action</Table.Th>
          <Table.Th>Reason</Table.Th>
          <Table.Th>Recipients</Table.Th>
          <Table.Th>Triggered</Table.Th>
          <Table.Th>Status</Table.Th>
          <Table.Th />
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {items.map((e) => (
          <Table.Tr key={e.id}>
            <Table.Td ff="monospace">{e.escalation_number}</Table.Td>
            {showTarget && (
              <Table.Td>
                {e.request_id ? (
                  <WfLink type="request" id={e.request_id}>
                    {e.request_number}
                  </WfLink>
                ) : e.exception_id ? (
                  <WfLink type="exception" id={e.exception_id}>
                    {e.exception_number}
                  </WfLink>
                ) : (
                  '–'
                )}
              </Table.Td>
            )}
            <Table.Td>L{e.level}</Table.Td>
            <Table.Td>{label(e.action)}</Table.Td>
            <Table.Td>{e.reason}</Table.Td>
            <Table.Td>
              {e.recipients.map((u) => u.name).join(', ') || (e.recipient_role_code ?? '–')}
            </Table.Td>
            <Table.Td>{dateTime(e.triggered_at)}</Table.Td>
            <Table.Td>
              <WfBadge value={e.status} />
            </Table.Td>
            <Table.Td>
              {e.status === 'active' && (
                <Button
                  size="compact-xs"
                  variant="light"
                  onClick={() =>
                    void run(
                      { path: `/escalations/${e.id}/acknowledge`, version: e.version },
                      'Acknowledged',
                    )
                  }
                >
                  Acknowledge
                </Button>
              )}
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

// -- production change requests ------------------------------------------------------------------
export function ChangeRequestsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const access = useAccess();
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? null);
  const [category, setCategory] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const changes = useWfChanges({ siteId, status, category });
  const rows = changes.data?.pages.flatMap((p) => p.items) ?? [];
  const open = useOpenWf();
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Production change requests</Title>
        {access.canAny(WP.CHANGE_CREATE) && (
          <Button onClick={() => setCreating(true)}>New change request</Button>
        )}
      </Group>
      <Text size="sm" c="dimmed">
        Approval does not change the order. After approval, quantity, date, priority and
        cancellation changes are sent to Production, which applies them under its own rules and
        reports the result; other changes are carried out and recorded by hand.
      </Text>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(WfChangeStatus.options)}
          value={status}
          onChange={setStatus}
        />
        <Select
          placeholder="Any change"
          clearable
          data={opts(WfChangeCategory.options)}
          value={category}
          onChange={setCategory}
        />
      </Group>
      <QueryState isLoading={changes.isLoading} error={changes.error}>
        {rows.length === 0 ? (
          <Empty>No change requests match.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Order</Table.Th>
                <Table.Th>Change</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Risk</Table.Th>
                <Table.Th>Requested by</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Execution</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((c) => (
                <Table.Tr
                  key={c.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('change', c.id)}
                >
                  <Table.Td ff="monospace">{c.change_number}</Table.Td>
                  <Table.Td ff="monospace">{c.production_order.order_number}</Table.Td>
                  <Table.Td>{label(c.change_category)}</Table.Td>
                  <Table.Td>{c.title}</Table.Td>
                  <Table.Td>
                    <WfBadge value={c.risk} />
                  </Table.Td>
                  <Table.Td>{who(c.requested_by)}</Table.Td>
                  <Table.Td>
                    <WfBadge value={c.status} />
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={c.execution_status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={changes} />
      </QueryState>
      {creating && <ChangeFormModal onClose={() => setCreating(false)} />}
    </Stack>
  );
}

/** Create a change request, or edit a draft / returned one. */
function ChangeFormModal({ change, onClose }: { change?: WfChangeRequest; onClose: () => void }) {
  const { submit } = useWfRun();
  const session = useSession();
  const open = useOpenWf();
  const pv = (change?.proposed_values ?? {}) as Record<string, string | number | null | undefined>;
  const [siteId, setSiteId] = useState<string | null>(change?.site_id ?? (session.siteId || null));
  const [orderId, setOrderId] = useState<string | null>(change?.production_order.id ?? null);
  const [category, setCategory] = useState<string | null>(change?.change_category ?? 'quantity');
  const [title, setTitle] = useState(change?.title ?? '');
  const [reason, setReason] = useState(change?.reason ?? '');
  const [quantity, setQuantity] = useState<string | number>(pv.planned_quantity ?? '');
  const [start, setStart] = useState(toLocal(pv.planned_start_at as string | null | undefined));
  const [end, setEnd] = useState(toLocal(pv.planned_end_at as string | null | undefined));
  const [priority, setPriority] = useState<string | number>(pv.priority ?? '');
  const [details, setDetails] = useState((pv.description as string | undefined) ?? '');
  const [bomId, setBomId] = useState<string | null>((pv.bom_id as string | undefined) ?? null);
  const [routingId, setRoutingId] = useState<string | null>(
    (pv.routing_id as string | undefined) ?? null,
  );
  const [assignments, setAssignments] = useState<WfWorkstationAssignment[]>(
    ((change?.proposed_values as { assignments?: WfWorkstationAssignment[] } | undefined)
      ?.assignments ?? []) as WfWorkstationAssignment[],
  );
  const changeOrderId = change?.production_order.id ?? orderId;
  const changeSiteId = change?.site_id ?? siteId;
  const [impact, setImpact] = useState(change?.business_impact ?? '');
  const [risk, setRisk] = useState<string | null>(change?.risk ?? 'medium');
  const [submitNow, setSubmitNow] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const automatic = WF_AUTOMATIC_CHANGES.includes(category as never);

  const proposed = () => {
    const out: Record<string, unknown> = {};
    if (category === 'quantity' && quantity !== '') out.planned_quantity = String(quantity);
    if (category === 'schedule' || category === 'dates') {
      if (start) out.planned_start_at = new Date(start).toISOString();
      if (end) out.planned_end_at = new Date(end).toISOString();
    }
    if (category === 'priority' && priority !== '') out.priority = Number(priority);
    if (category === 'bom' && bomId) out.bom_id = bomId;
    if (category === 'routing' && routingId) out.routing_id = routingId;
    if (category === 'machine') {
      const complete = assignments.filter((a) => a.work_order_id && a.workstation_id);
      if (complete.length > 0) out.assignments = complete;
    }
    if (!automatic && details.trim()) out.description = details.trim();
    return out;
  };
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      if (change) {
        await submit(
          {
            path: `/change-requests/${change.id}`,
            method: 'PATCH',
            version: change.version,
            body: {
              title,
              reason,
              proposed_values: proposed(),
              business_impact: impact || null,
              risk,
            },
          },
          'Change request updated',
        );
      } else {
        const created = await submit(
          {
            path: '/change-requests',
            body: {
              production_order_id: orderId,
              change_category: category,
              title,
              reason,
              proposed_values: proposed(),
              business_impact: impact || null,
              risk,
              submit: submitNow,
            },
          },
          submitNow ? 'Change request submitted' : 'Change request saved',
        );
        if (created.id) open('change', created.id);
      }
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={change ? `Edit ${change.change_number}` : 'New production change request'}
      size="lg"
      centered
    >
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        {!change && (
          <SimpleGrid cols={2}>
            <PlantPicker
              label="Plant"
              required
              value={siteId}
              onChange={(v) => {
                setSiteId(v);
                setOrderId(null);
              }}
            />
            <ProductionOrderPicker
              label="Production order"
              required
              siteId={siteId}
              value={orderId}
              onChange={setOrderId}
            />
          </SimpleGrid>
        )}
        <SimpleGrid cols={2}>
          <Select
            label="Change"
            required
            disabled={Boolean(change)}
            data={opts(WfChangeCategory.options)}
            value={category}
            onChange={setCategory}
          />
          <Select label="Risk" data={opts(WfRisk.options)} value={risk} onChange={setRisk} />
        </SimpleGrid>
        <TextInput
          label="Title"
          required
          value={title}
          onChange={(e) => setTitle(e.currentTarget.value)}
        />
        <Textarea
          label="Reason"
          required
          autosize
          minRows={2}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        {category === 'quantity' && (
          <NumberInput
            label="New planned quantity"
            required
            min={0}
            value={quantity}
            onChange={setQuantity}
          />
        )}
        {(category === 'schedule' || category === 'dates') && (
          <SimpleGrid cols={2}>
            <TextInput
              label="New planned start"
              type="datetime-local"
              value={start}
              onChange={(e) => setStart(e.currentTarget.value)}
            />
            <TextInput
              label="New planned end"
              type="datetime-local"
              value={end}
              onChange={(e) => setEnd(e.currentTarget.value)}
            />
          </SimpleGrid>
        )}
        {category === 'priority' && (
          <NumberInput
            label="New priority (1 = highest)"
            required
            min={1}
            max={999}
            value={priority}
            onChange={setPriority}
          />
        )}
        {category === 'cancellation' && (
          <Alert color="orange">
            After approval, Production cancels the order if it has no recorded production.
          </Alert>
        )}
        {(category === 'bom' || category === 'routing') && (
          <DefinitionRevisionSelect
            kind={category}
            orderId={changeOrderId}
            value={category === 'bom' ? bomId : routingId}
            onChange={category === 'bom' ? setBomId : setRoutingId}
          />
        )}
        {category === 'machine' && (
          <MachineAssignmentsInput
            orderId={changeOrderId}
            siteId={changeSiteId}
            value={assignments}
            onChange={setAssignments}
          />
        )}
        {automatic && category !== 'cancellation' && (
          <Text size="xs" c="dimmed">
            After approval, Production applies this change automatically under its own rules and
            reports the result here.
          </Text>
        )}
        {!automatic && (
          <Textarea
            label="Proposed change"
            description={`${WF_MANUAL_CHANGE_REASON[category as WfChangeCategory] ?? ''} Carried out by hand after approval and recorded on the change request.`.trim()}
            required
            autosize
            minRows={3}
            value={details}
            onChange={(e) => setDetails(e.currentTarget.value)}
          />
        )}
        <Textarea
          label="Business impact"
          autosize
          minRows={2}
          value={impact}
          onChange={(e) => setImpact(e.currentTarget.value)}
        />
        {!change && (
          <Checkbox
            label="Submit for approval now"
            checked={submitNow}
            onChange={(e) => setSubmitNow(e.currentTarget.checked)}
          />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!title.trim() || !reason.trim() || (!change && !orderId)}
            onClick={() => void go()}
          >
            {change ? 'Save' : submitNow ? 'Submit' : 'Save draft'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

const toLocal = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const valueText = (v: unknown) =>
  v === null || v === undefined || v === ''
    ? '–'
    : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)
      ? dateTime(v)
      : typeof v === 'object'
        ? JSON.stringify(v)
        : String(v);

export function ChangeRequestDetailPage() {
  const { changeId } = useParams({ strict: false }) as { changeId: string };
  const change = useWfChange(changeId);
  const activity = useWfActivity({ subjectId: changeId });
  const access = useAccess();
  const { submit } = useWfRun();
  const [editing, setEditing] = useState(false);
  const [manual, setManual] = useState(false);
  const c = change.data;
  const keys = c
    ? [...new Set([...Object.keys(c.current_values), ...Object.keys(c.proposed_values)])]
    : [];
  return (
    <QueryState isLoading={change.isLoading} error={change.error}>
      {c && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{c.change_number}</Title>
                <WfBadge value={c.status} size="md" />
                <WfBadge value={c.execution_mode} size="md" />
              </Group>
              <Text>{c.title}</Text>
            </Stack>
            <WfActionBar
              base={`/change-requests/${c.id}`}
              actions={CHANGE_ACTIONS}
              allowed={c.allowed_actions.filter(
                (a) => !(a === 'execute' && c.execution_mode === 'manual'),
              )}
              siteId={c.site_id}
              version={c.version}
              extra={
                <>
                  {['draft', 'returned'].includes(c.status) &&
                    access.can(WP.CHANGE_CREATE, c.site_id) && (
                      <Button size="xs" variant="default" onClick={() => setEditing(true)}>
                        Edit
                      </Button>
                    )}
                  {c.allowed_actions.includes('execute') &&
                    c.execution_mode === 'manual' &&
                    access.can(WP.CHANGE_EXECUTE, c.site_id) && (
                      <Button size="xs" onClick={() => setManual(true)}>
                        Record execution
                      </Button>
                    )}
                </>
              }
            />
          </Group>
          {c.status === 'execution_failed' && (
            <Alert color="red" title="Production could not apply the change">
              {String(
                c.execution_result?.error_message ??
                  c.execution_result?.error_code ??
                  'See the history.',
              )}
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Plant', <PlantName key="p" siteId={c.site_id} />],
                  [
                    'Order',
                    `${c.production_order.order_number} (${label(c.production_order.status ?? 'unknown')})`,
                  ],
                  ['Change', label(c.change_category)],
                  ['Risk', <WfBadge key="r" value={c.risk} />],
                  ['Requested by', who(c.requested_by)],
                  [
                    'Approval',
                    c.approval_request_id ? (
                      <WfLink key="a" type="request" id={c.approval_request_id}>
                        {c.approval_request_number}
                      </WfLink>
                    ) : (
                      '–'
                    ),
                  ],
                ]}
              />
            </Card>
            <Card withBorder>
              <Facts
                rows={[
                  ['Reason', c.reason],
                  ['Business impact', c.business_impact ?? '–'],
                  ['Execution', label(c.execution_status)],
                  ['Sent to production', dateTime(c.execution_requested_at)],
                  ['Executed', dateTime(c.executed_at)],
                ]}
              />
            </Card>
          </SimpleGrid>
          <Card withBorder>
            <Text fw={600} mb="xs">
              Current and proposed
            </Text>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Field</Table.Th>
                  <Table.Th>Current</Table.Th>
                  <Table.Th>Proposed</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {keys.map((k) => (
                  <Table.Tr key={k}>
                    <Table.Td>{label(k)}</Table.Td>
                    <Table.Td>{valueText(c.current_values[k])}</Table.Td>
                    <Table.Td fw={600}>{valueText(c.proposed_values[k])}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Card>
          {c.assessment && (
            <Card withBorder>
              <Text fw={600} mb="xs">
                Impact assessment ({dateTime(c.assessment.assessed_at)})
              </Text>
              {c.assessment.checks.length === 0 ? (
                <Empty>No concerns found.</Empty>
              ) : (
                <Stack gap={4}>
                  {c.assessment.checks.map((x) => (
                    <Alert
                      key={x.code}
                      p="xs"
                      color={
                        x.severity === 'blocking'
                          ? 'red'
                          : x.severity === 'warning'
                            ? 'orange'
                            : 'blue'
                      }
                    >
                      {x.message}
                    </Alert>
                  ))}
                </Stack>
              )}
            </Card>
          )}
          <Card withBorder>
            <Text fw={600} mb="xs">
              History
            </Text>
            <QueryState isLoading={activity.isLoading} error={activity.error}>
              <ActivityList items={activity.data?.pages.flatMap((p) => p.items) ?? []} />
            </QueryState>
          </Card>
          {editing && <ChangeFormModal change={c} onClose={() => setEditing(false)} />}
          {manual && (
            <FieldsModal
              title="Record execution"
              fields={[
                {
                  name: 'result',
                  label: 'Result',
                  type: 'select',
                  options: opts(['executed', 'failed']),
                  required: true,
                  initial: 'executed',
                },
                {
                  name: 'reference',
                  label: 'Reference',
                  description: 'e.g. the engineering change or document number',
                },
                { name: 'reason', label: 'Notes', type: 'textarea' },
              ]}
              onClose={() => setManual(false)}
              onSubmit={(v) =>
                submit(
                  { path: `/change-requests/${c.id}/execute`, version: c.version, body: v },
                  'Execution recorded',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- history -------------------------------------------------------------------------------------
export function WorkflowHistoryPage() {
  const [type, setType] = useState<string | null>(null);
  const activity = useWfActivity({ type });
  const rows = activity.data?.pages.flatMap((p) => p.items) ?? [];
  const open = useOpenWf();
  return (
    <Stack>
      <Title order={2}>Workflow history</Title>
      <Text size="sm" c="dimmed">
        Every submission, decision, delegation, escalation, override and execution — who acted, for
        whom and when.
      </Text>
      <Group>
        <TextInput
          placeholder="Activity type, e.g. task.approved"
          value={type ?? ''}
          onChange={(e) => setType(e.currentTarget.value || null)}
        />
      </Group>
      <QueryState isLoading={activity.isLoading} error={activity.error}>
        {rows.length === 0 ? (
          <Empty>No activity.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Activity</Table.Th>
                <Table.Th>Summary</Table.Th>
                <Table.Th>Actor</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a) => (
                <Table.Tr
                  key={a.id}
                  style={{ cursor: a.request_id ? 'pointer' : undefined }}
                  onClick={() => a.request_id && open('request', a.request_id)}
                >
                  <Table.Td>{dateTime(a.occurred_at)}</Table.Td>
                  <Table.Td ff="monospace" fz="xs">
                    {a.activity_type}
                  </Table.Td>
                  <Table.Td>{a.summary}</Table.Td>
                  <Table.Td>
                    {a.actor?.name ?? 'System'}
                    {a.actor_kind === 'agent' && (
                      <Badge ml={4} size="xs" color="violet">
                        agent
                      </Badge>
                    )}
                    {a.on_behalf_of ? ` for ${a.on_behalf_of.name}` : ''}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={activity} />
      </QueryState>
    </Stack>
  );
}

// -- reports -------------------------------------------------------------------------------------
const isoDaysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

export function WorkflowReportsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [days, setDays] = useState<string | null>('30');
  const from = useMemo(() => isoDaysAgo(Number(days ?? 30)), [days]);
  const report = useWfKpis({ siteId, from });
  const r = report.data;
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Workflow reports</Title>
        <Group>
          <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
          <Select
            data={[
              { value: '7', label: 'Last 7 days' },
              { value: '30', label: 'Last 30 days' },
              { value: '90', label: 'Last 90 days' },
              { value: '365', label: 'Last year' },
            ]}
            value={days}
            onChange={setDays}
          />
        </Group>
      </Group>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {r && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 5 }}>
              {r.kpis.map((k) => (
                <Paper key={k.key} withBorder p="sm" title={k.formula}>
                  <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
                    {k.label}
                  </Text>
                  <Text size="xl" fw={700}>
                    {k.value === null
                      ? '–'
                      : `${k.value}${k.unit && k.unit !== 'count' ? ` ${k.unit}` : ''}`}
                  </Text>
                  <Text size="xs" c="dimmed" lineClamp={2}>
                    {k.formula}
                  </Text>
                </Paper>
              ))}
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, lg: 2 }}>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Time per stage
                </Text>
                <SimpleTable
                  head={['Stage', 'Average', 'Decisions']}
                  rows={r.stage_times.map((s) => [s.stage, hoursText(s.average_hours), s.count])}
                />
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Approver workload
                </Text>
                <SimpleTable
                  head={['Approver', 'Open', 'Overdue']}
                  rows={r.workload.map((w) => [w.user.name, w.open_tasks, w.overdue])}
                />
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Exceptions by category
                </Text>
                <SimpleTable
                  head={['Category', 'Count']}
                  rows={r.exceptions_by_category.map((e) => [label(e.category), e.count])}
                />
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Root causes
                </Text>
                <SimpleTable
                  head={['Root cause', 'Count']}
                  rows={r.root_causes.map((e) => [label(e.root_cause_category), e.count])}
                />
              </Card>
            </SimpleGrid>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

function SimpleTable({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  if (rows.length === 0) return <Empty>No data in this period.</Empty>;
  return (
    <Table>
      <Table.Thead>
        <Table.Tr>
          {head.map((h) => (
            <Table.Th key={h}>{h}</Table.Th>
          ))}
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((row, i) => (
          <Table.Tr key={i}>
            {row.map((v, j) => (
              <Table.Td key={j}>{v}</Table.Td>
            ))}
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}
