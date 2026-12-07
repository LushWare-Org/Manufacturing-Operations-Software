/**
 * Building blocks of the maintenance screens (docs/DEV_SECTIONS/F-maintenance-management.md §3):
 * status badges, links, pickers, the command runner, the technician assignment dialog and the
 * machine maintenance panel (timeline + KPIs) shown on the machine page and in repair history.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
  type SelectProps,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import {
  DowntimeCategory,
  DowntimePhase,
  type DowntimeEvent,
  type FailureCodeType,
  type MachineSummary,
  type MaintenanceWorkOrder,
  type MaintenanceWorkOrderDetail,
  type WorkOrderCategory,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useAssignTechnician,
  useEquipmentHistory,
  useEquipmentSummary,
  useFailureCodes,
  useMntCommand,
  useProcedures,
  useTeams,
  useWorkOrderTypes,
  useWorkOrders,
  type MntCommand,
} from '../api/maintenance';
import { useQualificationCheck } from '../api/workforce';
import { notifyError, notifySuccess } from '../lib/forms';
import { getDisplayLocale } from '../lib/preferences';
import { MachinePicker } from './MachineParts';
import { PlantPicker } from './Pickers';
import { QueryState } from './QueryState';
import {
  EmployeePicker,
  Empty,
  FormModal,
  type FieldSpec,
  Stat,
  dateTime,
  fromLocalInput,
  label,
  toLocalInput,
} from './WorkforceParts';

export { label };

/** Permissions checked by the screens (the service re-checks every request). */
export const MP = {
  woRead: 'maintenance.work_order.read',
  woCreate: 'maintenance.work_order.create',
  woApprove: 'maintenance.work_order.approve',
  woPlan: 'maintenance.work_order.plan',
  woExecute: 'maintenance.work_order.execute',
  woInspect: 'maintenance.work_order.inspect',
  woClose: 'maintenance.work_order.close',
  woReopen: 'maintenance.work_order.reopen',
  pmRead: 'maintenance.preventive.read',
  pmManage: 'maintenance.preventive.manage',
  bdRead: 'maintenance.breakdown.read',
  bdReport: 'maintenance.breakdown.report',
  bdManage: 'maintenance.breakdown.manage',
  dtRead: 'maintenance.downtime.read',
  dtRecord: 'maintenance.downtime.record',
  laborRecord: 'maintenance.labor.record',
  laborManage: 'maintenance.labor.manage',
  materialPlan: 'maintenance.material.plan',
  costRead: 'maintenance.cost.read',
  costRecord: 'maintenance.cost.record',
  costApprove: 'maintenance.cost.approve',
  reportRead: 'maintenance.report.read',
  config: 'maintenance.config.manage',
  assign: 'workforce.task_assignment.create',
} as const;

// -- badges --------------------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  // work orders
  draft: 'gray',
  submitted: 'blue',
  approved: 'cyan',
  planned: 'indigo',
  scheduled: 'indigo',
  assigned: 'violet',
  in_progress: 'grape',
  on_hold: 'yellow',
  awaiting_parts: 'orange',
  awaiting_inspection: 'pink',
  completed: 'teal',
  closed: 'dark',
  cancelled: 'gray',
  // materials
  none: 'gray',
  pending: 'blue',
  shortage: 'red',
  reserved: 'teal',
  issued: 'green',
  // breakdowns / defects / downtime
  reported: 'red',
  restored: 'yellow',
  resolved: 'teal',
  open: 'red',
  work_order_created: 'violet',
  deferred: 'yellow',
  rejected: 'gray',
  // severity / impact
  minor: 'yellow',
  major: 'orange',
  critical: 'red',
  low: 'gray',
  medium: 'yellow',
  high: 'orange',
  // preventive
  active: 'teal',
  suspended: 'yellow',
  retired: 'gray',
  missed: 'red',
  skipped: 'gray',
  on_time: 'teal',
  early: 'cyan',
  late: 'orange',
  overdue: 'red',
  // costs / labour
  recorded: 'blue',
  pending_approval: 'orange',
  voided: 'gray',
  inactive: 'gray',
  done: 'teal',
  not_applicable: 'gray',
  pass: 'teal',
  fail: 'red',
};

export function MntBadge({ value, size = 'sm' }: { value: string; size?: 'xs' | 'sm' | 'md' }) {
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

const PRIORITY_COLORS = ['', 'red', 'orange', 'yellow', 'blue', 'gray'];
export function PriorityBadge({ priority }: { priority: number }) {
  return (
    <Badge color={PRIORITY_COLORS[priority] ?? 'gray'} variant="filled" radius="sm" size="sm">
      P{priority}
    </Badge>
  );
}

// -- formatting ----------------------------------------------------------------------------------
export const day = (iso: string | null | undefined) =>
  iso
    ? new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).toLocaleDateString(getDisplayLocale())
    : '–';
export function money(value: string | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined) return '–';
  return Number(value).toLocaleString(getDisplayLocale(), {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  });
}
/** 135 → "2 h 15 min". */
export function minutes(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '–';
  const m = Math.round(Number(value));
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
export const pct = (value: string | null | undefined) =>
  value === null || value === undefined ? '–' : `${value} %`;
/** Local yyyy-mm-dd of today offset by `days`. */
export function isoDay(days = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// -- links ---------------------------------------------------------------------------------------
export function MachineLink({ machine }: { machine: MachineSummary }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({ to: '/machines/$machineId', params: { machineId: machine.id } });
      }}
    >
      <Text span ff="monospace" size="sm">
        {machine.machine_code}
      </Text>{' '}
      <Text span size="xs" c="dimmed">
        {machine.name}
      </Text>
    </Anchor>
  );
}

export function WorkOrderLink({ id, number }: { id: string; number: string }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({ to: '/maintenance/work-orders/$workOrderId', params: { workOrderId: id } });
      }}
    >
      {number}
    </Anchor>
  );
}

export function BreakdownLink({ id, number }: { id: string; number: string }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({ to: '/maintenance/breakdowns/$breakdownId', params: { breakdownId: id } });
      }}
    >
      {number}
    </Anchor>
  );
}

// -- command runner ------------------------------------------------------------------------------
/** Runs a maintenance command with uniform success / error notifications. */
export function useMntRun() {
  const command = useMntCommand();
  const run = async (c: MntCommand, success?: string) => {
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
  const submit = async (c: MntCommand, success?: string) => {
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

export function WorkOrderTypePicker(props: PickerProps) {
  const types = useWorkOrderTypes();
  return (
    <Select
      searchable
      placeholder="Work order type"
      {...props}
      data={(types.data ?? [])
        .filter((t) => t.status === 'active')
        .map((t) => ({ value: t.id, label: `${t.code} · ${t.name}` }))}
    />
  );
}

/** Failure codes of one type; problems can be narrowed to a category (their parent). */
export function FailureCodePicker({
  codeType,
  parentId,
  ...props
}: PickerProps & { codeType: FailureCodeType; parentId?: string | null }) {
  const codes = useFailureCodes(codeType);
  const list = (codes.data ?? []).filter(
    (c) => c.status === 'active' && (!parentId || !c.parent_id || c.parent_id === parentId),
  );
  return (
    <Select
      searchable
      clearable
      placeholder={label(codeType)}
      {...props}
      data={list.map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

export function TeamPicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const teams = useTeams(siteId);
  return (
    <Select
      clearable
      placeholder="Team"
      {...props}
      data={(teams.data ?? [])
        .filter((t) => t.status === 'active')
        .map((t) => ({ value: t.id, label: `${t.code} · ${t.name}` }))}
    />
  );
}

export function ProcedurePicker(props: PickerProps) {
  const procedures = useProcedures('active');
  return (
    <Select
      searchable
      clearable
      placeholder="Procedure (checklist)"
      {...props}
      data={(procedures.data?.items ?? []).map((p) => ({
        value: p.id,
        label: `${p.code} · ${p.name} (rev ${p.revision}, ${p.step_count} steps)`,
      }))}
    />
  );
}

// -- technician assignment (workforce) -----------------------------------------------------------
/**
 * Assign a technician through Workforce: qualified and available technicians for the machine in
 * the planned window are suggested; Workforce enforces qualifications (override with a reason).
 */
export function AssignTechnicianPanel({
  wo,
  onDone,
}: {
  wo: MaintenanceWorkOrderDetail;
  onDone: () => void;
}) {
  const start0 = wo.planned_start_at ?? new Date().toISOString();
  const end0 =
    wo.planned_end_at ??
    new Date(new Date(start0).getTime() + (wo.estimated_minutes ?? 120) * 60_000).toISOString();
  const [employeeId, setEmployeeId] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>('technician');
  const [start, setStart] = useState(toLocalInput(start0));
  const [end, setEnd] = useState(toLocalInput(end0));
  const [override, setOverride] = useState('');
  const [error, setError] = useState<string | null>(null);
  const check = useQualificationCheck();
  const assign = useAssignTechnician();
  const from = fromLocalInput(start);
  const to = fromLocalInput(end);

  useEffect(() => {
    if (!from || !to) return;
    check.mutate({
      site_id: wo.site_id,
      target_type: 'machine',
      target_id: wo.machine.id,
      assignment_role: role,
      from,
      to,
      only_available: true,
    });
  }, [from, to, role]);

  const submit = async () => {
    if (!employeeId || !from || !to) {
      setError('Choose a technician and the planned window');
      return;
    }
    setError(null);
    try {
      await assign.mutateAsync({
        site_id: wo.site_id,
        employee_id: employeeId,
        task_source: 'maintenance',
        external_reference: wo.id,
        machine_id: wo.machine.id,
        required_skills: wo.required_skills.map((s) => ({
          skill_id: s.skill_id,
          min_level_rank: s.min_level_rank ?? null,
        })),
        assignment_role: (role ?? 'technician') as never,
        responsibility: `${wo.wo_number} · ${wo.title}`.slice(0, 500),
        planned_start_at: from,
        planned_end_at: to,
        override_reason: override.trim() || null,
      });
      notifySuccess('Assignment sent to Workforce — the work order updates when it is confirmed');
      onDone();
    } catch (e) {
      setError(describeError(e));
    }
  };

  const qualified = check.data?.results ?? [];
  return (
    <Stack>
      {wo.required_skills.length > 0 && (
        <Text size="sm">
          Required skills:{' '}
          {wo.required_skills
            .map(
              (s) =>
                `${s.name ?? s.code ?? s.skill_id}${s.min_level_rank ? ` ≥ ${s.min_level_rank}` : ''}`,
            )
            .join(', ')}
        </Text>
      )}
      <Group grow>
        <TextInput
          type="datetime-local"
          label="Planned start"
          value={start}
          onChange={(e) => setStart(e.currentTarget.value)}
        />
        <TextInput
          type="datetime-local"
          label="Planned end"
          value={end}
          onChange={(e) => setEnd(e.currentTarget.value)}
        />
        <Select
          label="Role"
          value={role}
          onChange={setRole}
          data={['technician', 'assistant', 'inspector', 'supervisor', 'trainee'].map((r) => ({
            value: r,
            label: label(r),
          }))}
        />
      </Group>
      <Card withBorder padding="sm">
        <Text size="sm" fw={600} mb={4}>
          Qualified and available for {wo.machine.machine_code}
        </Text>
        {check.isPending && <Text size="sm">Checking…</Text>}
        {check.error && (
          <Text size="sm" c="red">
            {describeError(check.error)}
          </Text>
        )}
        {!check.isPending && !check.error && qualified.length === 0 && (
          <Empty>Nobody is qualified and available in this window.</Empty>
        )}
        <Group gap="xs">
          {qualified.map((r) => (
            <Button
              key={r.employee.id}
              size="xs"
              variant={employeeId === r.employee.id ? 'filled' : 'light'}
              onClick={() => setEmployeeId(r.employee.id)}
            >
              {r.employee.display_name} · {r.employee.employee_number}
            </Button>
          ))}
        </Group>
      </Card>
      <EmployeePicker
        label="Technician"
        siteId={wo.site_id}
        value={employeeId}
        onChange={setEmployeeId}
        description="Or search any active employee of the plant"
      />
      <Textarea
        label="Override reason"
        description="Only when assigning someone not qualified (needs the override permission)"
        value={override}
        onChange={(e) => setOverride(e.currentTarget.value)}
      />
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>
          Cancel
        </Button>
        <Button loading={assign.isPending} onClick={() => void submit()}>
          Assign
        </Button>
      </Group>
    </Stack>
  );
}

// -- machine maintenance panel -------------------------------------------------------------------
const KINDS = [
  'work_order',
  'breakdown',
  'defect',
  'downtime',
  'material',
  'labor',
  'component',
  'finding',
  'preventive',
];

/** KPIs and the consolidated maintenance timeline of one machine. */
export function MachineMaintenancePanel({
  machineId,
  actions,
}: {
  machineId: string;
  actions?: ReactNode;
}) {
  const [kind, setKind] = useState<string | null>(null);
  const summary = useEquipmentSummary(machineId);
  const history = useEquipmentHistory(machineId, kind);
  const access = useAccess();
  const navigate = useNavigate();
  const s = summary.data;
  const open = (kindOf: string, id: string) => {
    if (
      kindOf === 'work_order' ||
      kindOf === 'material' ||
      kindOf === 'labor' ||
      kindOf === 'component' ||
      kindOf === 'finding'
    )
      void navigate({ to: '/maintenance/work-orders/$workOrderId', params: { workOrderId: id } });
    if (kindOf === 'breakdown')
      void navigate({ to: '/maintenance/breakdowns/$breakdownId', params: { breakdownId: id } });
  };
  return (
    <Stack>
      <QueryState isLoading={summary.isLoading} error={summary.error}>
        {s && (
          <SimpleGrid cols={{ base: 2, sm: 4, lg: 8 }}>
            <Stat label="Open work orders" value={s.open_work_orders} />
            <Stat
              label="Open breakdowns"
              value={s.open_breakdowns}
              color={s.open_breakdowns ? 'red' : undefined}
            />
            <Stat label="Failures" value={s.reliability.failures} hint="last 90 days" />
            <Stat
              label="MTBF"
              value={s.reliability.mtbf_hours ? `${s.reliability.mtbf_hours} h` : '–'}
            />
            <Stat
              label="MTTR"
              value={minutes(s.reliability.mttr_repair_minutes)}
              hint={`total ${minutes(s.reliability.mttr_total_minutes)}`}
            />
            <Stat label="Availability" value={pct(s.reliability.availability_percent)} />
            <Stat
              label="Next preventive"
              value={
                s.next_preventive
                  ? s.next_preventive.due_on
                    ? day(s.next_preventive.due_on)
                    : `@ ${s.next_preventive.due_meter ?? '–'}`
                  : '–'
              }
              hint={s.next_preventive?.plan.name}
            />
            <Stat
              label="Maintenance cost"
              value={s.cost_total === null ? 'hidden' : money(s.cost_total, s.currency_code)}
            />
          </SimpleGrid>
        )}
      </QueryState>
      <Group justify="space-between" align="flex-end">
        <Select
          label="Show"
          placeholder="Everything"
          clearable
          value={kind}
          onChange={setKind}
          data={KINDS.map((k) => ({ value: k, label: label(k) }))}
        />
        {access.canAny(MP.woRead) && actions}
      </Group>
      <QueryState isLoading={history.isLoading} error={history.error}>
        {(history.data?.items ?? []).length === 0 ? (
          <Empty>No maintenance history yet.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Kind</Table.Th>
                <Table.Th>Reference</Table.Th>
                <Table.Th>What</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(history.data?.items ?? []).map((e, i) => (
                <Table.Tr
                  key={`${e.kind}-${e.reference_id}-${i}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open(e.kind, e.reference_id)}
                >
                  <Table.Td>{dateTime(e.at)}</Table.Td>
                  <Table.Td>{label(e.kind)}</Table.Td>
                  <Table.Td ff="monospace">{e.reference_number ?? '–'}</Table.Td>
                  <Table.Td>
                    <Text size="sm">{e.title}</Text>
                    {e.detail && (
                      <Text size="xs" c="dimmed">
                        {e.detail}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>{e.status ? <MntBadge value={e.status} /> : '–'}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Stack>
  );
}

// -- downtime ------------------------------------------------------------------------------------
const PHASE_COLORS: Record<string, string> = {
  waiting_technician: 'var(--mantine-color-red-6)',
  diagnosis: 'var(--mantine-color-orange-6)',
  repair: 'var(--mantine-color-grape-6)',
  waiting_parts: 'var(--mantine-color-yellow-6)',
  inspection_testing: 'var(--mantine-color-cyan-6)',
  planned_maintenance: 'var(--mantine-color-blue-6)',
  other: 'var(--mantine-color-gray-6)',
};

/** One downtime event: number, status, span and a bar of its phases (width ∝ minutes). */
export function DowntimeCard({ d, actions }: { d: DowntimeEvent; actions?: ReactNode }) {
  const total = Math.max(
    1,
    d.intervals.reduce((s, i) => s + i.minutes, 0),
  );
  return (
    <Stack gap={4} mb="sm">
      <Group gap="xs" justify="space-between">
        <Group gap="xs">
          <Text size="sm" ff="monospace">
            {d.downtime_number}
          </Text>
          <MntBadge value={d.status === 'open' ? (d.current_phase ?? 'open') : 'closed'} />
          <Text size="sm">
            {dateTime(d.started_at)} → {dateTime(d.ended_at)} · {minutes(d.minutes)}{' '}
            {d.is_planned ? '(planned)' : '(unplanned)'} · {label(d.event_category)}
          </Text>
          {d.breakdown && (
            <BreakdownLink id={d.breakdown.id} number={d.breakdown.breakdown_number} />
          )}
        </Group>
        {actions}
      </Group>
      <div style={{ display: 'flex', height: 14, borderRadius: 4, overflow: 'hidden' }}>
        {d.intervals.map((i) => (
          <div
            key={i.id}
            title={`${label(i.phase)}: ${minutes(i.minutes)}`}
            style={{
              width: `${(i.minutes / total) * 100}%`,
              minWidth: 2,
              background: PHASE_COLORS[i.phase] ?? 'gray',
            }}
          />
        ))}
      </div>
      <Text size="xs" c="dimmed">
        {d.intervals.map((i) => `${label(i.phase)} ${minutes(i.minutes)}`).join(' · ')}
        {d.reason ? ` — ${d.reason}` : ''}
      </Text>
    </Stack>
  );
}

export interface DowntimeChange {
  id: string;
  version: number;
  mode: 'phase' | 'end';
}

/** Phase / End buttons of an open downtime event the user may record. */
export function DowntimeActions({
  d,
  onChange,
}: {
  d: DowntimeEvent;
  onChange: (c: DowntimeChange) => void;
}) {
  const access = useAccess();
  if (d.status !== 'open' || !access.can(MP.dtRecord, d.site_id)) return null;
  return (
    <Group gap={4}>
      <Button
        size="xs"
        variant="light"
        onClick={() => onChange({ id: d.id, version: d.version, mode: 'phase' })}
      >
        Phase
      </Button>
      <Button
        size="xs"
        variant="light"
        color="red"
        onClick={() => onChange({ id: d.id, version: d.version, mode: 'end' })}
      >
        End
      </Button>
    </Group>
  );
}

/** Switch the phase of an open downtime event, or end it. */
export function DowntimeChangeModal({
  change,
  onClose,
}: {
  change: DowntimeChange;
  onClose: () => void;
}) {
  const { submit } = useMntRun();
  return (
    <FormModal
      title={change.mode === 'phase' ? 'Change phase' : 'End downtime'}
      fields={[
        ...(change.mode === 'phase'
          ? ([
              {
                name: 'phase',
                label: 'Phase',
                kind: 'select',
                data: DowntimePhase.options,
                required: true,
              },
            ] as FieldSpec[])
          : []),
        { name: 'at', label: 'When (default now)', kind: 'datetime' },
        { name: 'notes', label: 'Notes', kind: 'textarea' },
      ]}
      onClose={onClose}
      onSubmit={(v) =>
        submit(
          {
            path: `/downtime-events/${change.id}/${change.mode}`,
            body: v,
            version: change.version,
          },
          change.mode === 'phase' ? 'Phase changed' : 'Downtime ended',
        )
      }
    />
  );
}

/** Work orders of one machine that downtime can still be linked to (not closed or cancelled). */
export function WorkOrderPicker({
  siteId,
  machineId,
  ...props
}: PickerProps & { siteId?: string | null; machineId: string | null }) {
  const list = useWorkOrders({ siteId, machineId }, Boolean(machineId));
  const items = (list.data?.pages.flatMap((p) => p.items) ?? []).filter(
    (w) => w.status !== 'closed' && w.status !== 'cancelled',
  );
  return (
    <Select
      searchable
      clearable
      disabled={!machineId}
      placeholder={machineId ? 'Work order' : 'Choose the machine first'}
      nothingFoundMessage="No open work orders for this machine"
      {...props}
      data={items.map((w) => ({
        value: w.id,
        label: `${w.wo_number} · ${w.title} (${label(w.status)})`,
      }))}
    />
  );
}

const DOWNTIME_CATEGORY: Partial<Record<WorkOrderCategory, DowntimeCategory>> = {
  preventive: 'preventive',
  corrective: 'corrective',
  breakdown: 'breakdown',
  inspection: 'inspection',
  calibration: 'inspection',
};

/**
 * Record a downtime event. With `workOrder` the plant, machine and work order are fixed (the
 * work order's own downtime); otherwise they are chosen, the work order optionally.
 */
export function RecordDowntimeModal({
  workOrder,
  siteId,
  machineId,
  onClose,
}: {
  workOrder?: MaintenanceWorkOrder;
  siteId?: string | null;
  machineId?: string | null;
  onClose: () => void;
}) {
  const { submit } = useMntRun();
  const planned = workOrder ? workOrder.category !== 'breakdown' : true;
  const fields: FieldSpec[] = [
    ...(workOrder
      ? []
      : ([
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
            name: 'work_order_id',
            label: 'Work order',
            kind: 'custom',
            render: (v, set, error, values) => (
              <WorkOrderPicker
                label="Work order"
                description="Optional: the work this downtime is for"
                siteId={(values.site_id as string) ?? null}
                machineId={(values.machine_id as string) ?? null}
                value={(v as string) ?? null}
                onChange={set}
                error={error}
              />
            ),
          },
        ] as FieldSpec[])),
    { name: 'is_planned', label: 'Planned', kind: 'switch' },
    {
      name: 'event_category',
      label: 'Category',
      kind: 'select',
      data: DowntimeCategory.options,
      required: true,
    },
    { name: 'phase', label: 'Phase', kind: 'select', data: DowntimePhase.options, required: true },
    { name: 'started_at', label: 'Started', kind: 'datetime', required: true },
    { name: 'ended_at', label: 'Ended (leave empty if still down)', kind: 'datetime' },
    { name: 'reason', label: 'Reason', kind: 'text' },
  ];
  return (
    <FormModal
      title={workOrder ? `Downtime · ${workOrder.wo_number}` : 'Record maintenance downtime'}
      submitLabel={workOrder ? 'Start downtime' : 'Save'}
      fields={fields}
      initial={
        workOrder
          ? {
              is_planned: planned,
              event_category: DOWNTIME_CATEGORY[workOrder.category] ?? 'other',
              phase: planned ? 'planned_maintenance' : 'repair',
              started_at: toLocalInput(),
              reason: workOrder.title,
            }
          : {
              site_id: siteId ?? null,
              machine_id: machineId ?? null,
              is_planned: true,
              event_category: 'preventive',
              phase: 'planned_maintenance',
            }
      }
      onClose={onClose}
      onSubmit={(v) =>
        submit(
          {
            path: '/downtime-events',
            body: {
              ...v,
              ...(workOrder
                ? {
                    site_id: workOrder.site_id,
                    machine_id: workOrder.machine.id,
                    work_order_id: workOrder.id,
                    breakdown_id: workOrder.breakdown?.id ?? null,
                  }
                : {}),
              is_planned: Boolean(v.is_planned),
            },
          },
          'Downtime recorded',
        )
      }
    />
  );
}
