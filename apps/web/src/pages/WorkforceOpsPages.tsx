/**
 * Workforce operations (plan §6): shifts and roster, attendance, working hours, availability
 * and assignments (workstation and work-order workforce).
 */
import { useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  CopyButton,
  Group,
  Modal,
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
import {
  AdjustmentCategory,
  AssignmentRole,
  AttendanceDeviceType,
  AttendanceEventType,
  CategoryKind,
  type AttendanceDevice,
  type AttendanceEvent,
  type AttendanceIntegrationWithKey,
  type QualificationReport,
  type Shift,
  type ShiftPattern,
  type WorkingTimeRecord,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useWorkOrders } from '../api/production';
import { useSession } from '../api/session';
import {
  useAdjustments,
  useAttendance,
  useAttendanceEvents,
  useAvailabilityBoard,
  useDevices,
  useIntegrations,
  usePatterns,
  usePeriods,
  useQualificationCheck,
  useRoster,
  useShiftInstances,
  useShifts,
  useSyncLogs,
  useTasks,
  useWorkOrderWorkforce,
  useWorkingHours,
  useWorkingSummary,
  useWorkstationEmployees,
} from '../api/workforce';
import { PlantPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  DepartmentSelect,
  EmployeeLink,
  EmployeePicker,
  Empty,
  FormModal,
  PlantName,
  ShiftPicker,
  Stat,
  WfBadge,
  dateTime,
  fromLocalInput,
  hm,
  isoDay,
  label,
  mondayOf,
  time,
  toLocalInput,
  useRun,
  type FieldSpec,
} from '../components/WorkforceParts';
import {
  AttendanceTable,
  PeriodsTable,
  TaskTable,
  WorkingHoursTable,
} from '../components/WorkforceTables';
import { notifyError, notifySuccess } from '../lib/forms';

const P = {
  shiftManage: 'workforce.shift.manage',
  attendanceRecord: 'workforce.attendance.record',
  attendanceCorrect: 'workforce.attendance.correct',
  attendanceIntegration: 'workforce.attendance.integration',
  workingApprove: 'workforce.working_time.approve',
  workingAdjust: 'workforce.working_time.adjust',
  availabilityApprove: 'workforce.availability.approve',
  assignment: 'workforce.assignment.manage',
  taskCreate: 'workforce.task_assignment.create',
} as const;

function usePlant() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

function DateRange({
  from,
  to,
  onChange,
}: {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
}) {
  return (
    <>
      <TextInput
        label="From"
        type="date"
        value={from}
        onChange={(e) => onChange(e.currentTarget.value, to)}
      />
      <TextInput
        label="To"
        type="date"
        value={to}
        onChange={(e) => onChange(from, e.currentTarget.value)}
      />
    </>
  );
}

function NeedPlant() {
  return <Alert color="blue">Choose a plant to see its schedule.</Alert>;
}

// ================================================================================================
// Shifts & roster
// ================================================================================================
export function ShiftsPage() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlant();
  const canManage = access.can(P.shiftManage, siteId);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Shifts & roster</Title>
        <PlantPicker label="Plant" value={siteId} onChange={setSiteId} />
      </Group>
      {!siteId ? (
        <NeedPlant />
      ) : (
        <Tabs defaultValue="roster" keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="roster">Roster</Tabs.Tab>
            <Tabs.Tab value="shifts">Shifts</Tabs.Tab>
            <Tabs.Tab value="patterns">Patterns</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="roster" pt="md">
            <RosterPanel siteId={siteId} canManage={canManage} />
          </Tabs.Panel>
          <Tabs.Panel value="shifts" pt="md">
            <ShiftRegistry siteId={siteId} canManage={canManage} />
          </Tabs.Panel>
          <Tabs.Panel value="patterns" pt="md">
            <PatternRegistry siteId={siteId} canManage={canManage} />
          </Tabs.Panel>
        </Tabs>
      )}
    </Stack>
  );
}

function RosterPanel({ siteId, canManage }: { siteId: string; canManage: boolean }) {
  const [week, setWeek] = useState(mondayOf(isoDay()));
  const days = useMemo(
    () => Array.from({ length: 7 }, (_, i) => isoDay(i, new Date(`${week}T00:00:00`))),
    [week],
  );
  const from = days[0] ?? week;
  const to = days[6] ?? week;
  const instances = useShiftInstances(siteId, from, to);
  const roster = useRoster({ siteId, from, to });
  const { submit } = useRun();
  const [generating, setGenerating] = useState(false);
  const shifts = useMemo(() => {
    const map = new Map<string, { id: string; code: string; name: string }>();
    for (const i of instances.data ?? []) map.set(i.shift.id, i.shift);
    return [...map.values()].sort((a, b) => a.code.localeCompare(b.code));
  }, [instances.data]);
  return (
    <Stack>
      <Group justify="space-between">
        <Group>
          <Button
            variant="default"
            size="xs"
            onClick={() => setWeek(isoDay(-7, new Date(`${week}T00:00:00`)))}
          >
            ← Previous
          </Button>
          <Text fw={600}>Week of {from}</Text>
          <Button
            variant="default"
            size="xs"
            onClick={() => setWeek(isoDay(7, new Date(`${week}T00:00:00`)))}
          >
            Next →
          </Button>
          <Button variant="subtle" size="xs" onClick={() => setWeek(mondayOf(isoDay()))}>
            This week
          </Button>
        </Group>
        {canManage && (
          <Button size="xs" onClick={() => setGenerating(true)}>
            Generate shifts
          </Button>
        )}
      </Group>
      <QueryState
        isLoading={instances.isLoading || roster.isLoading}
        error={instances.error ?? roster.error}
      >
        {shifts.length === 0 ? (
          <Empty>
            No shift instances this week. Shifts are generated 14 days ahead by the maintenance job,
            or use “Generate shifts”.
          </Empty>
        ) : (
          <Table.ScrollContainer minWidth={1000}>
            <Table withColumnBorders>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Shift</Table.Th>
                  {days.map((d) => (
                    <Table.Th
                      key={d}
                      bg={d === isoDay() ? 'var(--mantine-color-blue-light)' : undefined}
                    >
                      {new Date(`${d}T00:00:00`).toLocaleDateString(undefined, {
                        weekday: 'short',
                        day: 'numeric',
                        month: 'short',
                      })}
                    </Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {shifts.map((s) => (
                  <Table.Tr key={s.id}>
                    <Table.Td>
                      <Text fw={600} size="sm">
                        {s.code}
                      </Text>
                      <Text size="xs" c="dimmed">
                        {s.name}
                      </Text>
                    </Table.Td>
                    {days.map((d) => {
                      const instance = (instances.data ?? []).find(
                        (i) => i.shift.id === s.id && i.work_date === d,
                      );
                      const people = (roster.data ?? []).filter(
                        (r) => r.shift.id === s.id && r.work_date === d && r.status === 'scheduled',
                      );
                      return (
                        <Table.Td
                          key={d}
                          valign="top"
                          opacity={instance?.status === 'cancelled' ? 0.5 : 1}
                        >
                          {instance ? (
                            <Stack gap={2}>
                              <Group justify="space-between" gap={4} wrap="nowrap">
                                <Text size="xs" c="dimmed">
                                  {time(instance.starts_at)}–{time(instance.ends_at)}
                                </Text>
                                {canManage && instance.status === 'scheduled' && (
                                  <ActionBar
                                    actions={['cancel']}
                                    onAction={(_, reason) =>
                                      submit(
                                        {
                                          path: `/shift-instances/${instance.id}/cancel`,
                                          body: { reason },
                                        },
                                        'Shift cancelled',
                                      )
                                    }
                                  />
                                )}
                              </Group>
                              {instance.status === 'cancelled' && (
                                <WfBadge value="cancelled" size="xs" />
                              )}
                              {people.map((r) => (
                                <EmployeeLink key={r.id} employee={r.employee} />
                              ))}
                              {instance.status === 'scheduled' && people.length === 0 && (
                                <Text size="xs" c="dimmed">
                                  nobody rostered
                                </Text>
                              )}
                            </Stack>
                          ) : (
                            <Text size="xs" c="dimmed">
                              –
                            </Text>
                          )}
                        </Table.Td>
                      );
                    })}
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      {generating && (
        <FormModal
          title="Generate shift instances"
          submitLabel="Generate"
          fields={[
            { name: 'from', label: 'From', kind: 'date', required: true },
            {
              name: 'to',
              label: 'To',
              kind: 'date',
              required: true,
              description: 'At most 93 days',
            },
          ]}
          initial={{ from: from, to: isoDay(13, new Date(`${from}T00:00:00`)) }}
          onSubmit={async (v) => {
            const result = (await submit({
              path: '/shift-instances/generate',
              body: { ...v, site_id: siteId },
            })) as {
              instances_created: number;
              roster_entries_created: number;
              roster_entries_cancelled: number;
            };
            notifySuccess(
              `${result.instances_created} shift instances, ${result.roster_entries_created} roster entries created, ${result.roster_entries_cancelled} cancelled`,
            );
          }}
          onClose={() => setGenerating(false)}
        />
      )}
    </Stack>
  );
}

/** "Lunch | 4:00 | 30 | paid" → break input (offset after shift start, minutes, paid flag). */
function parseBreaks(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [name = '', offset = '0:00', minutes = '0', paid = ''] = line
        .split('|')
        .map((p) => p.trim());
      const [h = '0', m = '0'] = offset.split(':');
      return {
        name,
        start_offset_minutes: Number(h) * 60 + Number(m),
        duration_minutes: Number(minutes),
        is_paid: /^(paid|yes|y|true)$/i.test(paid),
      };
    });
}
const breaksText = (s: Shift) =>
  s.breaks
    .map(
      (b) =>
        `${b.name} | ${Math.floor(b.start_offset_minutes / 60)}:${String(b.start_offset_minutes % 60).padStart(2, '0')} | ${b.duration_minutes} | ${b.is_paid ? 'paid' : 'unpaid'}`,
    )
    .join('\n');

const SHIFT_FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true },
  {
    name: 'department_id',
    label: 'Department',
    kind: 'custom',
    render: (v, set) => (
      <DepartmentSelect
        value={(v as string) ?? null}
        onChange={set}
        placeholder="All departments"
      />
    ),
  },
  { name: 'start_time', label: 'Starts', kind: 'time', required: true },
  {
    name: 'end_time',
    label: 'Ends',
    kind: 'time',
    required: true,
    description: 'Earlier than the start = ends the next day',
  },
  { name: 'color', label: 'Colour', kind: 'text', description: '#RRGGBB (optional)' },
  {
    name: 'breaks_text',
    label: 'Breaks',
    kind: 'textarea',
    description:
      'One per line: "name | time after shift start (h:mm) | minutes | paid/unpaid", e.g. "Lunch | 4:00 | 30 | unpaid"',
  },
];

function ShiftRegistry({ siteId, canManage }: { siteId: string; canManage: boolean }) {
  const shifts = useShifts(siteId);
  const { submit } = useRun();
  const [editing, setEditing] = useState<Shift | 'new' | null>(null);
  const editingShift = editing === 'new' ? null : editing;
  return (
    <Stack>
      {canManage && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add shift
          </Button>
        </Group>
      )}
      <QueryState isLoading={shifts.isLoading} error={shifts.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Shift</Table.Th>
              <Table.Th>Time</Table.Th>
              <Table.Th>Breaks</Table.Th>
              <Table.Th>Planned</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(shifts.data ?? []).map((s) => (
              <Table.Tr key={s.id}>
                <Table.Td>
                  <Group gap="xs">
                    {s.color && (
                      <Badge color={s.color} size="xs" circle>
                        {' '}
                      </Badge>
                    )}
                    <Text fw={600} size="sm" ff="monospace">
                      {s.code}
                    </Text>
                    <Text size="sm">{s.name}</Text>
                  </Group>
                </Table.Td>
                <Table.Td>
                  {s.start_time}–{s.end_time}
                  {s.crosses_midnight && (
                    <Text span size="xs" c="dimmed">
                      {' '}
                      (+1 day)
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>
                  <Text size="xs">
                    {s.breaks.length === 0
                      ? 'none'
                      : s.breaks
                          .map((b) => `${b.name} ${b.duration_minutes}m${b.is_paid ? ' paid' : ''}`)
                          .join(', ')}
                  </Text>
                </Table.Td>
                <Table.Td>{hm(s.planned_minutes)}</Table.Td>
                <Table.Td>
                  <WfBadge value={s.status} />
                </Table.Td>
                <Table.Td>
                  {canManage && (
                    <Group gap="xs" justify="flex-end">
                      <Button size="xs" variant="default" onClick={() => setEditing(s)}>
                        Edit
                      </Button>
                      <ActionBar
                        actions={[s.status === 'active' ? 'deactivate' : 'activate']}
                        onAction={(action, reason) =>
                          submit(
                            {
                              path: `/shifts/${s.id}/${action}`,
                              body: { reason },
                              version: s.version,
                            },
                            `${s.code} ${action}d`,
                          )
                        }
                      />
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(shifts.data ?? []).length === 0 && <Empty>No shifts defined for this plant.</Empty>}
      </QueryState>
      {editing && (
        <FormModal
          title={editingShift ? `Edit ${editingShift.code}` : 'New shift'}
          fields={
            editingShift
              ? SHIFT_FIELDS
              : [{ name: 'code', label: 'Code', kind: 'text', required: true }, ...SHIFT_FIELDS]
          }
          initial={
            editingShift
              ? {
                  name: editingShift.name,
                  start_time: editingShift.start_time,
                  end_time: editingShift.end_time,
                  color: editingShift.color ?? '',
                  department_id: editingShift.department_id,
                  breaks_text: breaksText(editingShift),
                }
              : {
                  start_time: '06:00',
                  end_time: '14:00',
                  breaks_text: 'Lunch | 4:00 | 30 | unpaid',
                }
          }
          onSubmit={(v) => {
            const body = {
              name: v.name,
              start_time: v.start_time,
              end_time: v.end_time,
              color: v.color,
              department_id: v.department_id ?? null,
              breaks: parseBreaks(String(v.breaks_text ?? '')),
            };
            return editingShift
              ? submit(
                  {
                    path: `/shifts/${editingShift.id}`,
                    method: 'PATCH',
                    body,
                    version: editingShift.version,
                  },
                  'Shift saved',
                )
              : submit(
                  { path: '/shifts', body: { ...body, code: v.code, site_id: siteId } },
                  'Shift created',
                );
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

function PatternRegistry({ siteId, canManage }: { siteId: string; canManage: boolean }) {
  const patterns = usePatterns(siteId);
  const shifts = useShifts(siteId);
  const { submit } = useRun();
  const [editing, setEditing] = useState<ShiftPattern | 'new' | null>(null);
  const editingPattern = editing === 'new' ? null : editing;
  const toDays = (sequence: string) => {
    const codes = sequence
      .split(/[\s,]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const unknown: string[] = [];
    const days = codes.map((code, i) => {
      if (code === '-' || code.toLowerCase() === 'off')
        return { day_number: i + 1, shift_id: null };
      const shift = (shifts.data ?? []).find((s) => s.code.toLowerCase() === code.toLowerCase());
      if (!shift) unknown.push(code);
      return { day_number: i + 1, shift_id: shift?.id ?? null };
    });
    if (unknown.length) throw new Error(`Unknown shift code: ${unknown.join(', ')}`);
    return days;
  };
  return (
    <Stack>
      {canManage && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add pattern
          </Button>
        </Group>
      )}
      <QueryState isLoading={patterns.isLoading} error={patterns.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Pattern</Table.Th>
              <Table.Th>Cycle</Table.Th>
              <Table.Th>Sequence</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(patterns.data ?? []).map((p) => (
              <Table.Tr key={p.id}>
                <Table.Td>
                  <Text fw={600} size="sm" ff="monospace">
                    {p.code}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {p.name}
                  </Text>
                </Table.Td>
                <Table.Td>{p.cycle_length_days} days</Table.Td>
                <Table.Td>
                  <Group gap={2}>
                    {p.days.map((d) => (
                      <Badge
                        key={d.day_number}
                        variant={d.shift_code ? 'light' : 'outline'}
                        color={d.shift_code ? 'blue' : 'gray'}
                        radius="sm"
                        size="sm"
                      >
                        {d.shift_code ?? 'off'}
                      </Badge>
                    ))}
                  </Group>
                </Table.Td>
                <Table.Td>
                  <WfBadge value={p.status} />
                </Table.Td>
                <Table.Td>
                  {canManage && (
                    <Group gap="xs" justify="flex-end">
                      <Button size="xs" variant="default" onClick={() => setEditing(p)}>
                        Edit
                      </Button>
                      <ActionBar
                        actions={[p.status === 'active' ? 'deactivate' : 'activate']}
                        onAction={(action, reason) =>
                          submit(
                            {
                              path: `/shift-patterns/${p.id}/${action}`,
                              body: { reason },
                              version: p.version,
                            },
                            `${p.code} ${action}d`,
                          )
                        }
                      />
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(patterns.data ?? []).length === 0 && <Empty>No rotation patterns for this plant.</Empty>}
      </QueryState>
      {editing && (
        <FormModal
          title={editingPattern ? `Edit ${editingPattern.code}` : 'New rotation pattern'}
          fields={[
            ...(editingPattern
              ? []
              : ([
                  { name: 'code', label: 'Code', kind: 'text', required: true },
                ] satisfies FieldSpec[])),
            { name: 'name', label: 'Name', kind: 'text', required: true },
            { name: 'description', label: 'Description', kind: 'textarea' },
            {
              name: 'sequence',
              label: 'Sequence',
              kind: 'textarea',
              required: true,
              description: `Shift codes per day, "-" for a day off; the cycle length is the number of entries. Codes: ${(shifts.data ?? []).map((s) => s.code).join(', ') || 'none yet'}`,
            },
          ]}
          initial={
            editingPattern
              ? {
                  name: editingPattern.name,
                  description: editingPattern.description ?? '',
                  sequence: editingPattern.days.map((d) => d.shift_code ?? '-').join(' '),
                }
              : { sequence: '' }
          }
          onSubmit={async (v) => {
            const days = toDays(String(v.sequence ?? ''));
            const body = {
              name: v.name,
              description: v.description,
              cycle_length_days: days.length,
              days,
            };
            return editingPattern
              ? submit(
                  {
                    path: `/shift-patterns/${editingPattern.id}`,
                    method: 'PATCH',
                    body,
                    version: editingPattern.version,
                  },
                  'Pattern saved',
                )
              : submit(
                  { path: '/shift-patterns', body: { ...body, code: v.code, site_id: siteId } },
                  'Pattern created',
                );
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// ================================================================================================
// Attendance
// ================================================================================================
export function AttendancePage() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlant();
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Attendance</Title>
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
      </Group>
      <Tabs defaultValue="daily" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="daily">Daily attendance</Tabs.Tab>
          <Tabs.Tab value="events">Clock events</Tabs.Tab>
          {access.canAny(P.attendanceIntegration) && <Tabs.Tab value="devices">Devices</Tabs.Tab>}
          {access.canAny(P.attendanceIntegration) && (
            <Tabs.Tab value="integrations">Integrations</Tabs.Tab>
          )}
        </Tabs.List>
        <Tabs.Panel value="daily" pt="md">
          <DailyAttendance siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="events" pt="md">
          <EventsPanel siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="devices" pt="md">
          <DevicesPanel siteId={siteId} />
        </Tabs.Panel>
        <Tabs.Panel value="integrations" pt="md">
          <IntegrationsPanel />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function DailyAttendance({ siteId }: { siteId: string | null }) {
  const access = useAccess();
  const [range, setRange] = useState({ from: isoDay(-1), to: isoDay() });
  const [exceptionsOnly, setExceptionsOnly] = useState(false);
  const records = useAttendance({ siteId, ...range, exceptionsOnly });
  const { submit } = useRun();
  const [busy, setBusy] = useState(false);
  const rows = records.data ?? [];
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <Group align="flex-end">
          <DateRange
            from={range.from}
            to={range.to}
            onChange={(from, to) => setRange({ from, to })}
          />
          <Switch
            label="Exceptions only"
            checked={exceptionsOnly}
            onChange={(e) => setExceptionsOnly(e.currentTarget.checked)}
          />
        </Group>
        {siteId && access.can(P.attendanceCorrect, siteId) && (
          <Button
            size="xs"
            variant="default"
            loading={busy}
            onClick={() => {
              setBusy(true);
              void submit(
                { path: '/attendance/reconcile', body: { site_id: siteId, ...range } },
                'Attendance recalculated',
              )
                .catch((e: unknown) => notifyError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          >
            Recalculate
          </Button>
        )}
      </Group>
      <SimpleGrid cols={{ base: 2, md: 5 }}>
        <Stat label="Present" value={count('present')} color="teal" />
        <Stat label="Late" value={count('late')} color="orange" />
        <Stat label="Incomplete" value={count('incomplete')} color="red" />
        <Stat label="Absent" value={count('absent')} color="red" />
        <Stat label="On leave" value={count('on_leave')} />
      </SimpleGrid>
      <QueryState isLoading={records.isLoading} error={records.error}>
        <AttendanceTable rows={rows} showEmployee />
      </QueryState>
    </Stack>
  );
}

type CorrectionMode =
  { type: 'add_event' } | { type: 'void_event' | 'match_event'; event: AttendanceEvent };

function EventsPanel({ siteId }: { siteId: string | null }) {
  const access = useAccess();
  const [range, setRange] = useState({ from: isoDay(-1), to: isoDay() });
  const [matchStatus, setMatchStatus] = useState<string | null>(null);
  const events = useAttendanceEvents({
    siteId,
    matchStatus,
    from: fromLocalInput(`${range.from}T00:00`) ?? undefined,
    to: fromLocalInput(`${isoDay(1, new Date(`${range.to}T00:00:00`))}T00:00`) ?? undefined,
  });
  const { submit } = useRun();
  const [manual, setManual] = useState(false);
  const [correction, setCorrection] = useState<CorrectionMode | null>(null);
  const canRecord = access.canAny(P.attendanceRecord);
  const canCorrect = access.canAny(P.attendanceCorrect);
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <Group align="flex-end">
          <DateRange
            from={range.from}
            to={range.to}
            onChange={(from, to) => setRange({ from, to })}
          />
          <Select
            label="Matching"
            clearable
            placeholder="All"
            data={[
              { value: 'matched', label: 'Matched' },
              { value: 'unmatched', label: 'Unmatched' },
            ]}
            value={matchStatus}
            onChange={setMatchStatus}
          />
        </Group>
        <Group>
          {canRecord && (
            <Button size="xs" onClick={() => setManual(true)}>
              Record event
            </Button>
          )}
          {canCorrect && (
            <Button
              size="xs"
              variant="default"
              onClick={() => setCorrection({ type: 'add_event' })}
            >
              Add missing event
            </Button>
          )}
        </Group>
      </Group>
      <QueryState isLoading={events.isLoading} error={events.error}>
        {(events.data?.items ?? []).length === 0 ? (
          <Empty>No clock events in this period.</Empty>
        ) : (
          <Table.ScrollContainer minWidth={900}>
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Occurred</Table.Th>
                  <Table.Th>Employee</Table.Th>
                  <Table.Th>Event</Table.Th>
                  <Table.Th>Source</Table.Th>
                  <Table.Th>Device / identifier</Table.Th>
                  <Table.Th>Validation</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(events.data?.items ?? []).map((ev) => (
                  <Table.Tr key={ev.id} opacity={ev.is_voided ? 0.5 : 1}>
                    <Table.Td>
                      <Text size="sm" td={ev.is_voided ? 'line-through' : undefined}>
                        {dateTime(ev.occurred_at)}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {ev.employee ? (
                        <EmployeeLink employee={ev.employee} />
                      ) : (
                        <WfBadge value="unmatched" />
                      )}
                    </Table.Td>
                    <Table.Td>{label(ev.event_type)}</Table.Td>
                    <Table.Td>{label(ev.source_type)}</Table.Td>
                    <Table.Td>
                      <Text size="xs">
                        {[
                          ev.device_code,
                          ev.identifier_value &&
                            `${ev.identifier_type ?? 'id'} ${ev.identifier_value}`,
                        ]
                          .filter(Boolean)
                          .join(' · ') || '–'}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {ev.is_voided ? (
                        <WfBadge value="voided" />
                      ) : (
                        <Badge
                          color={ev.validation_status === 'valid' ? 'teal' : 'orange'}
                          variant="light"
                          radius="sm"
                        >
                          {label(ev.validation_status)}
                        </Badge>
                      )}
                      {ev.validation_note && (
                        <Text size="xs" c="dimmed">
                          {ev.validation_note}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      {canCorrect && !ev.is_voided && (
                        <Group gap={4} wrap="nowrap">
                          {ev.match_status === 'unmatched' && (
                            <Button
                              size="xs"
                              variant="default"
                              onClick={() => setCorrection({ type: 'match_event', event: ev })}
                            >
                              Match
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="light"
                            color="red"
                            onClick={() => setCorrection({ type: 'void_event', event: ev })}
                          >
                            Void
                          </Button>
                        </Group>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      {manual && (
        <FormModal
          title="Record clock event"
          fields={[
            {
              name: 'employee_id',
              label: 'Employee',
              kind: 'custom',
              render: (v, set, error) => (
                <EmployeePicker
                  label="Employee"
                  withAsterisk
                  siteId={siteId}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'event_type',
              label: 'Event',
              kind: 'select',
              data: AttendanceEventType.options,
            },
            { name: 'occurred_at', label: 'When', kind: 'datetime', required: true },
            { name: 'reason', label: 'Reason', kind: 'text' },
          ]}
          initial={{ event_type: 'clock_in', occurred_at: toLocalInput() }}
          onSubmit={(v) => submit({ path: '/attendance/events', body: v }, 'Event recorded')}
          onClose={() => setManual(false)}
        />
      )}
      {correction && (
        <FormModal
          title={
            correction.type === 'add_event'
              ? 'Add missing clock event'
              : correction.type === 'void_event'
                ? 'Void clock event'
                : 'Match event to employee'
          }
          color={correction.type === 'void_event' ? 'red' : undefined}
          submitLabel={correction.type === 'void_event' ? 'Void' : 'Save correction'}
          fields={[
            ...(correction.type !== 'void_event'
              ? ([
                  {
                    name: 'employee_id',
                    label: 'Employee',
                    kind: 'custom',
                    render: (v, set, error) => (
                      <EmployeePicker
                        label="Employee"
                        withAsterisk
                        siteId={siteId}
                        value={(v as string) ?? null}
                        onChange={set}
                        error={error}
                      />
                    ),
                  },
                ] satisfies FieldSpec[])
              : []),
            ...(correction.type === 'add_event'
              ? ([
                  {
                    name: 'event_type',
                    label: 'Event',
                    kind: 'select',
                    data: AttendanceEventType.options,
                  },
                  { name: 'occurred_at', label: 'When', kind: 'datetime', required: true },
                ] satisfies FieldSpec[])
              : []),
            { name: 'reason', label: 'Reason', kind: 'textarea', required: true },
          ]}
          initial={
            correction.type === 'add_event'
              ? { event_type: 'clock_out', occurred_at: toLocalInput() }
              : {}
          }
          onSubmit={(v) =>
            submit(
              {
                path: '/attendance/corrections',
                body: {
                  ...v,
                  correction_type: correction.type,
                  ...(correction.type === 'add_event' ? {} : { event_id: correction.event.id }),
                },
              },
              'Correction recorded, attendance recalculated',
            )
          }
          onClose={() => setCorrection(null)}
        >
          {correction.type !== 'add_event' && (
            <Text size="sm">
              {label(correction.event.event_type)} at {dateTime(correction.event.occurred_at)}
              {correction.event.identifier_value && ` · ${correction.event.identifier_value}`}
            </Text>
          )}
        </FormModal>
      )}
    </Stack>
  );
}

const DEVICE_FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true },
  { name: 'device_type', label: 'Type', kind: 'select', data: AttendanceDeviceType.options },
  { name: 'manufacturer', label: 'Manufacturer', kind: 'text' },
  { name: 'model', label: 'Model', kind: 'text' },
  { name: 'serial_number', label: 'Serial number', kind: 'text' },
  { name: 'location_description', label: 'Location', kind: 'text' },
];

function DevicesPanel({ siteId }: { siteId: string | null }) {
  const devices = useDevices(siteId);
  const { submit } = useRun();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AttendanceDevice | null>(null);
  return (
    <Stack>
      <Group>
        <Button size="xs" onClick={() => setCreating(true)}>
          Add device
        </Button>
      </Group>
      <QueryState isLoading={devices.isLoading} error={devices.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Device</Table.Th>
              <Table.Th>Plant</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Location</Table.Th>
              <Table.Th>Last seen</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(devices.data ?? []).map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>
                  <Text size="sm" ff="monospace" fw={600}>
                    {d.device_code}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {d.name}
                    {d.manufacturer && ` · ${d.manufacturer} ${d.model ?? ''}`}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <PlantName siteId={d.site_id} />
                </Table.Td>
                <Table.Td>{label(d.device_type)}</Table.Td>
                <Table.Td>{d.location_description ?? '–'}</Table.Td>
                <Table.Td>{dateTime(d.last_seen_at)}</Table.Td>
                <Table.Td>
                  <WfBadge value={d.status} />
                </Table.Td>
                <Table.Td>
                  <Group gap="xs" wrap="nowrap">
                    {d.status !== 'retired' && (
                      <Button size="xs" variant="default" onClick={() => setEditing(d)}>
                        Edit
                      </Button>
                    )}
                    <ActionBar
                      actions={d.allowed_actions}
                      onAction={(action, reason) =>
                        submit(
                          {
                            path: `/attendance/devices/${d.id}/${action}`,
                            body: { reason },
                            version: d.version,
                          },
                          `Device ${label(action)}d`,
                        )
                      }
                    />
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(devices.data ?? []).length === 0 && <Empty>No attendance devices registered.</Empty>}
      </QueryState>
      {editing && (
        <FormModal
          title={`Edit ${editing.device_code}`}
          fields={DEVICE_FIELDS}
          initial={{
            name: editing.name,
            device_type: editing.device_type,
            manufacturer: editing.manufacturer ?? '',
            model: editing.model ?? '',
            serial_number: editing.serial_number ?? '',
            location_description: editing.location_description ?? '',
          }}
          onSubmit={(v) =>
            submit(
              {
                path: `/attendance/devices/${editing.id}`,
                method: 'PATCH',
                body: v,
                version: editing.version,
              },
              'Device saved',
            )
          }
          onClose={() => setEditing(null)}
        />
      )}
      {creating && (
        <FormModal
          title="Register attendance device"
          fields={[
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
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
              name: 'device_code',
              label: 'Device code',
              kind: 'text',
              required: true,
              description: 'As sent by the device or gateway',
            },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'device_type',
              label: 'Type',
              kind: 'select',
              data: AttendanceDeviceType.options,
            },
            { name: 'manufacturer', label: 'Manufacturer', kind: 'text' },
            { name: 'model', label: 'Model', kind: 'text' },
            { name: 'serial_number', label: 'Serial number', kind: 'text' },
            { name: 'location_description', label: 'Location', kind: 'text' },
          ]}
          initial={{ site_id: siteId, device_type: 'rfid_reader' }}
          onSubmit={(v) => submit({ path: '/attendance/devices', body: v }, 'Device registered')}
          onClose={() => setCreating(false)}
        />
      )}
    </Stack>
  );
}

function IntegrationsPanel() {
  const integrations = useIntegrations(true);
  const logs = useSyncLogs(true);
  const { submit } = useRun();
  const [creating, setCreating] = useState(false);
  const [key, setKey] = useState<AttendanceIntegrationWithKey | null>(null);
  return (
    <Stack>
      <Group>
        <Button size="xs" onClick={() => setCreating(true)}>
          Add integration
        </Button>
      </Group>
      <Text size="sm" c="dimmed">
        Time-and-attendance systems post clock events to{' '}
        <Code>POST /api/v1/workforce/integrations/attendance</Code> with the integration's key in
        the <Code>X-Api-Key</Code> header.
      </Text>
      <QueryState isLoading={integrations.isLoading} error={integrations.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Integration</Table.Th>
              <Table.Th>Plant</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Key</Table.Th>
              <Table.Th>Last used</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(integrations.data ?? []).map((i) => (
              <Table.Tr key={i.id}>
                <Table.Td>
                  <Text size="sm" ff="monospace" fw={600}>
                    {i.code}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {i.name}
                    {i.provider && ` · ${i.provider}`}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <PlantName siteId={i.site_id} />
                </Table.Td>
                <Table.Td>{label(i.integration_type)}</Table.Td>
                <Table.Td ff="monospace">…{i.key_hint}</Table.Td>
                <Table.Td>{dateTime(i.last_used_at)}</Table.Td>
                <Table.Td>
                  <WfBadge value={i.status === 'revoked' ? 'revoked' : 'active'} />
                </Table.Td>
                <Table.Td>
                  {i.status === 'active' && (
                    <ActionBar
                      actions={['rotate-key', 'revoke']}
                      onAction={async (action) => {
                        const result = await submit(
                          {
                            path: `/attendance/integrations/${i.id}/${action}`,
                            body: {},
                            version: i.version,
                          },
                          action === 'revoke' ? 'Integration revoked' : undefined,
                        );
                        if (action === 'rotate-key') setKey(result as AttendanceIntegrationWithKey);
                      }}
                    />
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(integrations.data ?? []).length === 0 && <Empty>No attendance integrations.</Empty>}
      </QueryState>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Recent synchronisations
        </Text>
        <QueryState isLoading={logs.isLoading} error={logs.error}>
          {(logs.data ?? []).length === 0 ? (
            <Empty>No batches received yet.</Empty>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Received</Table.Th>
                  <Table.Th>Integration</Table.Th>
                  <Table.Th>Events</Table.Th>
                  <Table.Th>Accepted</Table.Th>
                  <Table.Th>Duplicates</Table.Th>
                  <Table.Th>Unmatched</Table.Th>
                  <Table.Th>Invalid</Table.Th>
                  <Table.Th>Status</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(logs.data ?? []).map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{dateTime(l.started_at)}</Table.Td>
                    <Table.Td>
                      {(integrations.data ?? []).find((i) => i.id === l.integration_id)?.code ??
                        '–'}
                    </Table.Td>
                    <Table.Td>{l.received}</Table.Td>
                    <Table.Td>{l.accepted}</Table.Td>
                    <Table.Td>{l.duplicates}</Table.Td>
                    <Table.Td c={l.unmatched ? 'orange' : undefined}>{l.unmatched}</Table.Td>
                    <Table.Td c={l.invalid ? 'red' : undefined}>{l.invalid}</Table.Td>
                    <Table.Td>
                      <Badge
                        color={
                          l.status === 'completed'
                            ? 'teal'
                            : l.status === 'partial'
                              ? 'yellow'
                              : 'red'
                        }
                        variant="light"
                      >
                        {l.status}
                      </Badge>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
      </Card>
      {creating && (
        <FormModal
          title="Add attendance integration"
          fields={[
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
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
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            { name: 'provider', label: 'Provider', kind: 'text' },
            {
              name: 'integration_type',
              label: 'Type',
              kind: 'select',
              data: ['rest_api', 'webhook', 'file_import', 'device_gateway', 'hr_system'],
            },
            {
              name: 'configuration_text',
              label: 'Configuration (JSON)',
              kind: 'textarea',
              description:
                'Non-secret settings only, e.g. {"timezone": "Asia/Colombo", "field_map": {"badge": "card_no"}}. Passwords and tokens are refused.',
            },
          ]}
          initial={{ integration_type: 'rest_api', configuration_text: '{}' }}
          onSubmit={async (v) => {
            const { configuration_text, ...rest } = v;
            let configuration: unknown;
            try {
              configuration = JSON.parse(String(configuration_text ?? '{}') || '{}');
              if (
                typeof configuration !== 'object' ||
                configuration === null ||
                Array.isArray(configuration)
              )
                throw new Error('Configuration must be a JSON object');
            } catch (error) {
              throw new Error(
                `Configuration: ${error instanceof Error ? error.message : 'invalid JSON'}`,
                { cause: error },
              );
            }
            const created = await submit(
              { path: '/attendance/integrations', body: { ...rest, configuration } },
              'Integration created',
            );
            setKey(created as AttendanceIntegrationWithKey);
          }}
          onClose={() => setCreating(false)}
        />
      )}
      {key && (
        <Modal
          opened
          onClose={() => setKey(null)}
          title={`API key for ${key.code}`}
          centered
          size="lg"
        >
          <Stack>
            <Alert color="yellow">
              This key is shown once. Store it in the attendance system now; it cannot be displayed
              again.
            </Alert>
            <Code block>{key.api_key}</Code>
            <Group justify="flex-end">
              <CopyButton value={key.api_key}>
                {({ copied, copy }) => (
                  <Button color={copied ? 'teal' : undefined} onClick={copy}>
                    {copied ? 'Copied' : 'Copy key'}
                  </Button>
                )}
              </CopyButton>
              <Button variant="default" onClick={() => setKey(null)}>
                Done
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
    </Stack>
  );
}

// ================================================================================================
// Working hours
// ================================================================================================
export function WorkingHoursPage() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlant();
  const [range, setRange] = useState({ from: isoDay(-7), to: isoDay() });
  const [status, setStatus] = useState<string | null>(null);
  const [group, setGroup] = useState<'day' | 'week' | 'month'>('week');
  const records = useWorkingHours({ siteId, ...range, status });
  const summary = useWorkingSummary({ siteId, ...range, group });
  const pending = useAdjustments({ siteId, status: 'requested' });
  const { submit } = useRun();
  const [adjusting, setAdjusting] = useState<WorkingTimeRecord | null>(null);
  const canApprove = (s: string) => access.can(P.workingApprove, s);
  const canAdjust = (s: string) => access.can(P.workingAdjust, s);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Working hours</Title>
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          <DateRange
            from={range.from}
            to={range.to}
            onChange={(from, to) => setRange({ from, to })}
          />
        </Group>
      </Group>
      <Tabs defaultValue="records" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="records">Records</Tabs.Tab>
          <Tabs.Tab value="summary">Summary</Tabs.Tab>
          <Tabs.Tab value="adjustments">
            Adjustments{pending.data && pending.data.length > 0 ? ` (${pending.data.length})` : ''}
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="records" pt="md">
          <Stack>
            <Select
              w={200}
              label="Status"
              clearable
              placeholder="Any"
              data={[
                { value: 'open', label: 'Open' },
                { value: 'approved', label: 'Approved' },
              ]}
              value={status}
              onChange={setStatus}
            />
            <QueryState isLoading={records.isLoading} error={records.error}>
              <WorkingHoursTable
                rows={records.data ?? []}
                showEmployee
                actions={(r) => (
                  <Group gap={4} wrap="nowrap">
                    {r.status === 'open' && canApprove(r.site_id) && (
                      <Button
                        size="xs"
                        onClick={() =>
                          void submit(
                            { path: `/working-hours/${r.id}/approve`, body: {} },
                            'Hours approved',
                          ).catch((e: unknown) => notifyError(describeError(e)))
                        }
                      >
                        Approve
                      </Button>
                    )}
                    {r.status === 'open' && canAdjust(r.site_id) && (
                      <Button size="xs" variant="default" onClick={() => setAdjusting(r)}>
                        Adjust
                      </Button>
                    )}
                  </Group>
                )}
              />
            </QueryState>
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="summary" pt="md">
          <Stack>
            <SegmentedControl
              w={300}
              value={group}
              onChange={(v) => setGroup(v as 'day' | 'week' | 'month')}
              data={[
                { value: 'day', label: 'Day' },
                { value: 'week', label: 'Week' },
                { value: 'month', label: 'Month' },
              ]}
            />
            <QueryState isLoading={summary.isLoading} error={summary.error}>
              {(summary.data?.rows ?? []).length === 0 ? (
                <Empty>No hours in this period.</Empty>
              ) : (
                <Table.ScrollContainer minWidth={900}>
                  <Table striped>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Employee</Table.Th>
                        <Table.Th>Period</Table.Th>
                        <Table.Th>Days</Table.Th>
                        <Table.Th>Scheduled</Table.Th>
                        <Table.Th>Worked</Table.Th>
                        <Table.Th>Overtime</Table.Th>
                        <Table.Th>Night</Table.Th>
                        <Table.Th>Adjustments</Table.Th>
                        <Table.Th>Total</Table.Th>
                        <Table.Th>On tasks</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {(summary.data?.rows ?? []).map((r) => (
                        <Table.Tr key={`${r.employee.id}-${r.period_start}`}>
                          <Table.Td>
                            <EmployeeLink employee={r.employee} />
                          </Table.Td>
                          <Table.Td>{r.period_start}</Table.Td>
                          <Table.Td>{r.records}</Table.Td>
                          <Table.Td>{hm(r.scheduled_minutes)}</Table.Td>
                          <Table.Td>{hm(r.worked_minutes)}</Table.Td>
                          <Table.Td c={r.overtime_minutes ? 'orange' : undefined}>
                            {hm(r.overtime_minutes)}
                            {r.weekly_excess_minutes ? (
                              <Text size="xs" c="red">
                                weekly +{hm(r.weekly_excess_minutes)}
                              </Text>
                            ) : null}
                          </Table.Td>
                          <Table.Td>{hm(r.night_minutes)}</Table.Td>
                          <Table.Td>
                            {r.adjustment_minutes ? hm(r.adjustment_minutes) : '–'}
                          </Table.Td>
                          <Table.Td fw={600}>{hm(r.total_minutes)}</Table.Td>
                          <Table.Td>{hm(r.task_minutes)}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </QueryState>
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="adjustments" pt="md">
          <AdjustmentsPanel siteId={siteId} />
        </Tabs.Panel>
      </Tabs>
      {adjusting && (
        <FormModal
          title={`Adjust ${adjusting.employee.display_name} · ${adjusting.work_date}`}
          submitLabel="Request adjustment"
          fields={[
            {
              name: 'category',
              label: 'Category',
              kind: 'select',
              data: AdjustmentCategory.options,
            },
            {
              name: 'minutes',
              label: 'Minutes (negative to reduce)',
              kind: 'number',
              min: -1440,
              max: 1440,
              required: true,
            },
            { name: 'reason', label: 'Reason', kind: 'textarea', required: true },
          ]}
          initial={{ category: 'regular' }}
          onSubmit={(v) =>
            submit(
              {
                path: '/working-hours/adjustments',
                body: { ...v, working_time_record_id: adjusting.id },
              },
              'Adjustment requested: another supervisor must approve it',
            )
          }
          onClose={() => setAdjusting(null)}
        >
          <Text size="sm" c="dimmed">
            Worked {hm(adjusting.worked_minutes)} · overtime {hm(adjusting.overtime_minutes)}.
            Adjustments need a second person to approve.
          </Text>
        </FormModal>
      )}
    </Stack>
  );
}

function AdjustmentsPanel({ siteId }: { siteId: string | null }) {
  const access = useAccess();
  const [status, setStatus] = useState<string | null>('requested');
  const adjustments = useAdjustments({ siteId, status });
  const { submit } = useRun();
  return (
    <Stack>
      <Select
        w={200}
        label="Status"
        clearable
        placeholder="Any"
        data={['requested', 'approved', 'rejected'].map((s) => ({ value: s, label: label(s) }))}
        value={status}
        onChange={setStatus}
      />
      <QueryState isLoading={adjustments.isLoading} error={adjustments.error}>
        {(adjustments.data ?? []).length === 0 ? (
          <Empty>No adjustments.</Empty>
        ) : (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Employee</Table.Th>
                <Table.Th>Date</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Minutes</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Requested</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(adjustments.data ?? []).map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td>
                    <EmployeeLink employee={a.employee} />
                  </Table.Td>
                  <Table.Td>{a.work_date}</Table.Td>
                  <Table.Td>{label(a.category)}</Table.Td>
                  <Table.Td>{a.minutes > 0 ? `+${a.minutes}` : a.minutes}</Table.Td>
                  <Table.Td>{a.reason}</Table.Td>
                  <Table.Td>{dateTime(a.requested_at)}</Table.Td>
                  <Table.Td>
                    <WfBadge value={a.status} />
                    {a.decision_note && (
                      <Text size="xs" c="dimmed">
                        {a.decision_note}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {a.status === 'requested' && access.can(P.workingApprove, a.site_id) && (
                      <ActionBar
                        actions={['approve', 'reject']}
                        onAction={(action, reason) =>
                          submit(
                            { path: `/adjustments/${a.id}/${action}`, body: { note: reason } },
                            `Adjustment ${action}d`,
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
      </QueryState>
    </Stack>
  );
}

// ================================================================================================
// Availability
// ================================================================================================
export function AvailabilityPage() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlant();
  const [mode, setMode] = useState<'now' | 'window'>('now');
  const [win, setWin] = useState({
    from: toLocalInput(),
    to: toLocalInput(new Date(Date.now() + 8 * 3600_000)),
  });
  const [status, setStatus] = useState<string | null>(null);
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [shiftId, setShiftId] = useState<string | null>(null);
  const [categoryKind, setCategoryKind] = useState<string | null>(null);
  const board = useAvailabilityBoard({
    siteId,
    departmentId,
    shiftId,
    categoryKind,
    ...(mode === 'window'
      ? { from: fromLocalInput(win.from) ?? undefined, to: fromLocalInput(win.to) ?? undefined }
      : {}),
  });
  const [periodStatus, setPeriodStatus] = useState<string | null>('requested');
  const periods = usePeriods({ siteId, status: periodStatus });
  const { submit } = useRun();
  const rows = (board.data ?? []).filter((r) => !status || r.status === status);
  const counts = new Map<string, number>();
  for (const r of board.data ?? []) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Workforce availability</Title>
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
      </Group>
      <Tabs defaultValue="board" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="board">Board</Tabs.Tab>
          <Tabs.Tab value="periods">Leave & absence</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="board" pt="md">
          <Stack>
            <Group align="flex-end">
              <SegmentedControl
                value={mode}
                onChange={(v) => setMode(v === 'window' ? 'window' : 'now')}
                data={[
                  { value: 'now', label: 'Right now' },
                  { value: 'window', label: 'Time window' },
                ]}
              />
              {mode === 'window' && (
                <>
                  <TextInput
                    label="From"
                    type="datetime-local"
                    value={win.from}
                    onChange={(e) => setWin({ ...win, from: e.currentTarget.value })}
                  />
                  <TextInput
                    label="To"
                    type="datetime-local"
                    value={win.to}
                    onChange={(e) => setWin({ ...win, to: e.currentTarget.value })}
                  />
                </>
              )}
              <DepartmentSelect value={departmentId} onChange={setDepartmentId} />
              <ShiftPicker
                label="Shift"
                placeholder="All shifts"
                siteId={siteId}
                value={shiftId}
                onChange={setShiftId}
              />
              <Select
                label="Category"
                clearable
                placeholder="All"
                data={CategoryKind.options.map((c) => ({ value: c, label: label(c) }))}
                value={categoryKind}
                onChange={setCategoryKind}
              />
            </Group>
            <Group gap="xs">
              <Badge
                variant={status === null ? 'filled' : 'outline'}
                style={{ cursor: 'pointer' }}
                onClick={() => setStatus(null)}
              >
                all {board.data?.length ?? 0}
              </Badge>
              {[...counts.entries()].map(([s, n]) => (
                <Badge
                  key={s}
                  variant={status === s ? 'filled' : 'outline'}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setStatus(status === s ? null : s)}
                >
                  {label(s)} {n}
                </Badge>
              ))}
            </Group>
            <QueryState isLoading={board.isLoading} error={board.error}>
              {rows.length === 0 ? (
                <Empty>No employees.</Empty>
              ) : (
                <Table striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Employee</Table.Th>
                      <Table.Th>Status</Table.Th>
                      <Table.Th>Shift</Table.Th>
                      <Table.Th>Available</Table.Th>
                      <Table.Th>Timeline</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {rows.map((r) => (
                      <Table.Tr key={r.employee.id}>
                        <Table.Td>
                          <EmployeeLink employee={r.employee} />
                        </Table.Td>
                        <Table.Td>
                          <WfBadge value={r.status} />
                        </Table.Td>
                        <Table.Td>
                          {r.current_shift
                            ? `${r.current_shift.shift_code} ${time(r.current_shift.starts_at)}–${time(r.current_shift.ends_at)}`
                            : '–'}
                        </Table.Td>
                        <Table.Td>
                          {mode === 'window'
                            ? hm(r.available_minutes)
                            : r.status === 'available'
                              ? 'yes'
                              : 'no'}
                        </Table.Td>
                        <Table.Td>
                          <Group gap={4}>
                            {r.segments.map((s, i) => (
                              <WfBadge key={i} value={s.status} size="xs" />
                            ))}
                          </Group>
                          {mode === 'window' && r.segments.length > 1 && (
                            <Text size="xs" c="dimmed">
                              {r.segments
                                .map((s) => `${time(s.start_at)} ${label(s.status)}`)
                                .join(' → ')}
                            </Text>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </QueryState>
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="periods" pt="md">
          <Stack>
            <Select
              w={200}
              label="Approval"
              clearable
              placeholder="Any"
              data={['requested', 'approved', 'rejected', 'cancelled'].map((s) => ({
                value: s,
                label: label(s),
              }))}
              value={periodStatus}
              onChange={setPeriodStatus}
            />
            <Text size="sm" c="dimmed">
              Add leave or absence from the employee's page (Availability tab).
            </Text>
            <QueryState isLoading={periods.isLoading} error={periods.error}>
              <PeriodsTable
                rows={periods.data ?? []}
                showEmployee
                canDecide={access.canAny(P.availabilityApprove)}
                canEdit={access.canAny('workforce.availability.manage')}
                onAction={(p, action, reason) =>
                  submit(
                    {
                      path: `/availability-periods/${p.id}/${action}`,
                      body: { reason },
                      version: p.version,
                    },
                    `Period: ${label(action)}`,
                  )
                }
              />
            </QueryState>
          </Stack>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

// ================================================================================================
// Assignments
// ================================================================================================
export function AssignmentsPage() {
  const [siteId, setSiteId] = usePlant();
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Assignments</Title>
        <PlantPicker label="Plant" value={siteId} onChange={setSiteId} />
      </Group>
      {!siteId ? (
        <NeedPlant />
      ) : (
        <Tabs defaultValue="work-orders" keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="work-orders">Work orders</Tabs.Tab>
            <Tabs.Tab value="workstations">Workstations</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="work-orders" pt="md">
            <WorkOrderAssignments siteId={siteId} />
          </Tabs.Panel>
          <Tabs.Panel value="workstations" pt="md">
            <WorkstationAssignments siteId={siteId} />
          </Tabs.Panel>
        </Tabs>
      )}
    </Stack>
  );
}

function WorkstationAssignments({ siteId }: { siteId: string }) {
  const access = useAccess();
  const [workstationId, setWorkstationId] = useState<string | null>(null);
  const assigned = useWorkstationEmployees(workstationId);
  const { submit } = useRun();
  const [assigning, setAssigning] = useState(false);
  const canManage = access.can(P.assignment, siteId);
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <WorkstationPicker
          label="Workstation"
          placeholder="Choose workstation"
          siteId={siteId}
          value={workstationId}
          onChange={setWorkstationId}
          w={360}
        />
        {canManage && workstationId && (
          <Button size="xs" onClick={() => setAssigning(true)}>
            Assign employee
          </Button>
        )}
      </Group>
      {!workstationId ? (
        <Empty>Choose a workstation to see who works there.</Empty>
      ) : (
        <QueryState isLoading={assigned.isLoading} error={assigned.error}>
          {(assigned.data ?? []).length === 0 ? (
            <Empty>Nobody is assigned to this workstation.</Empty>
          ) : (
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Employee</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>From</Table.Th>
                  <Table.Th>Until</Table.Th>
                  <Table.Th>Qualification</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(assigned.data ?? []).map((a) => (
                  <Table.Tr key={a.id}>
                    <Table.Td>
                      <EmployeeLink employee={a.employee} />
                      {a.is_current && (
                        <Badge size="xs" ml={4} color="teal">
                          now
                        </Badge>
                      )}
                    </Table.Td>
                    <Table.Td>{label(a.assignment_type)}</Table.Td>
                    <Table.Td>{dateTime(a.start_at)}</Table.Td>
                    <Table.Td>{a.end_at ? dateTime(a.end_at) : 'open'}</Table.Td>
                    <Table.Td>
                      <WfBadge value={a.qualification_status} />
                    </Table.Td>
                    <Table.Td>
                      {canManage && a.status === 'active' && (
                        <ActionBar
                          actions={['end', 'cancel']}
                          onAction={(action, reason) =>
                            submit(
                              {
                                path: `/workstation-assignments/${a.id}/${action}`,
                                body: { reason },
                                version: a.version,
                              },
                              `Assignment ${action === 'end' ? 'ended' : 'cancelled'}`,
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
        </QueryState>
      )}
      {assigning && workstationId && (
        <FormModal
          title="Assign employee to workstation"
          fields={[
            {
              name: 'employee_id',
              label: 'Employee',
              kind: 'custom',
              render: (v, set, error) => (
                <EmployeePicker
                  label="Employee"
                  withAsterisk
                  siteId={siteId}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'assignment_type',
              label: 'Type',
              kind: 'select',
              data: ['default', 'scheduled', 'training'],
            },
            { name: 'start_at', label: 'From', kind: 'datetime' },
            { name: 'end_at', label: 'Until', kind: 'datetime' },
            { name: 'reason', label: 'Reason', kind: 'text' },
            {
              name: 'override_reason',
              label: 'Override reason',
              kind: 'text',
              description: 'Only for assigning without the required qualification',
            },
          ]}
          initial={{ assignment_type: 'scheduled', start_at: toLocalInput() }}
          onSubmit={(v) => {
            const { employee_id, ...body } = v;
            return submit(
              {
                path: `/employees/${String(employee_id)}/workstation-assignments`,
                body: { ...body, workstation_id: workstationId },
              },
              'Employee assigned',
            );
          }}
          onClose={() => setAssigning(false)}
        />
      )}
    </Stack>
  );
}

function WorkOrderAssignments({ siteId }: { siteId: string }) {
  const access = useAccess();
  const orders = useWorkOrders({ siteId });
  const [workOrderId, setWorkOrderId] = useState<string | null>(null);
  const workforce = useWorkOrderWorkforce(workOrderId);
  const [assigning, setAssigning] = useState(false);
  const open = (orders.data?.items ?? []).filter(
    (w) => !['completed', 'cancelled', 'closed'].includes(w.status),
  );
  const w = workforce.data;
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <Select
          label="Work order"
          placeholder={orders.isLoading ? 'Loading…' : 'Choose work order'}
          searchable
          w={480}
          data={open.map((o) => ({
            value: o.id,
            label: `${o.work_order_number} · ${o.operation_name} · ${o.item.code} (${label(o.status)})`,
          }))}
          value={workOrderId}
          onChange={setWorkOrderId}
          error={orders.error ? describeError(orders.error) : undefined}
        />
        {workOrderId && access.can(P.taskCreate, siteId) && (
          <Button size="xs" onClick={() => setAssigning(true)}>
            Assign employee
          </Button>
        )}
      </Group>
      {!workOrderId ? (
        <Empty>Choose a work order to see its requirements, coverage and assigned people.</Empty>
      ) : (
        <QueryState isLoading={workforce.isLoading} error={workforce.error}>
          {w && (
            <Stack>
              <Card withBorder>
                <Group justify="space-between">
                  <div>
                    <Text fw={600}>{w.work_order.work_order_number}</Text>
                    <Text size="sm" c="dimmed">
                      {w.work_order.order_number ?? ''} · planned{' '}
                      {dateTime(w.work_order.planned_start_at)} –{' '}
                      {dateTime(w.work_order.planned_end_at)}
                    </Text>
                  </div>
                  <WfBadge value={w.work_order.status} />
                </Group>
              </Card>
              <SimpleGrid cols={{ base: 1, md: 2 }}>
                <Card withBorder>
                  <Text fw={600} mb="xs">
                    Requirements
                  </Text>
                  {w.requirements.length === 0 ? (
                    <Empty>
                      No workforce requirements apply (work order, operation, workstation, work
                      center).
                    </Empty>
                  ) : (
                    w.requirements.map((r) => (
                      <Text key={r.id} size="sm">
                        {r.requirement_type === 'skill' &&
                          `Skill ${r.skill?.name ?? '?'} ≥ ${r.min_level_name ?? r.min_level_rank}`}
                        {r.requirement_type === 'certification' &&
                          `Certificate ${r.certification_type?.name ?? '?'}`}
                        {r.requirement_type === 'headcount' &&
                          `${r.quantity ?? 1} × ${label(r.assignment_role ?? 'operator')}`}
                        {r.assignment_role &&
                          r.requirement_type !== 'headcount' &&
                          ` (${label(r.assignment_role)})`}
                        <Text span size="xs" c="dimmed">
                          {' '}
                          · from {label(r.target_type)}
                          {!r.is_mandatory && ' · advisory'}
                        </Text>
                      </Text>
                    ))
                  )}
                </Card>
                <Card withBorder>
                  <Text fw={600} mb="xs">
                    Coverage
                  </Text>
                  {w.coverage.length === 0 ? (
                    <Empty>No headcount requirement.</Empty>
                  ) : (
                    w.coverage.map((c) => (
                      <Group key={c.assignment_role} justify="space-between">
                        <Text size="sm">{label(c.assignment_role)}</Text>
                        <Badge color={c.assigned >= c.required ? 'teal' : 'red'} variant="light">
                          {c.assigned} / {c.required}
                        </Badge>
                      </Group>
                    ))
                  )}
                </Card>
              </SimpleGrid>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Assigned people
                </Text>
                <TaskTable rows={w.assignments} can={access.can} showEmployee />
              </Card>
            </Stack>
          )}
        </QueryState>
      )}
      {assigning && workOrderId && (
        <AssignWorkOrderModal
          siteId={siteId}
          workOrderId={workOrderId}
          onClose={() => setAssigning(false)}
        />
      )}
    </Stack>
  );
}

function AssignWorkOrderModal({
  siteId,
  workOrderId,
  onClose,
}: {
  siteId: string;
  workOrderId: string;
  onClose: () => void;
}) {
  const { submit } = useRun();
  const check = useQualificationCheck();
  const [role, setRole] = useState<string>('operator');
  const [report, setReport] = useState<QualificationReport | null>(null);
  const [employeeId, setEmployeeId] = useState<string | null>(null);
  const findCandidates = () =>
    check
      .mutateAsync({
        site_id: siteId,
        target_type: 'work_order',
        target_id: workOrderId,
        assignment_role: role,
        only_available: false,
      })
      .then(setReport)
      .catch((e: unknown) => notifyError(describeError(e)));
  const chosen = report?.results.find((r) => r.employee.id === employeeId);
  return (
    <FormModal
      title="Assign employee to work order"
      submitLabel="Assign"
      fields={[
        {
          name: 'assignment_role',
          label: 'Role',
          kind: 'custom',
          render: (_v, set) => (
            <Select
              label="Role"
              data={AssignmentRole.options.map((r) => ({ value: r, label: label(r) }))}
              value={role}
              onChange={(x) => {
                setRole(x ?? 'operator');
                set(x ?? 'operator');
                setReport(null);
              }}
            />
          ),
        },
        {
          name: 'employee_id',
          label: 'Employee',
          kind: 'custom',
          render: (_v, set, error) => (
            <Stack gap="xs">
              <Group align="flex-end">
                <EmployeePicker
                  label="Employee"
                  withAsterisk
                  siteId={siteId}
                  value={employeeId}
                  onChange={(x) => {
                    setEmployeeId(x);
                    set(x);
                  }}
                  error={error}
                  style={{ flex: 1 }}
                />
                <Button
                  variant="default"
                  loading={check.isPending}
                  onClick={() => void findCandidates()}
                >
                  Check qualifications
                </Button>
              </Group>
              {report && (
                <Table>
                  <Table.Tbody>
                    {report.results.slice(0, 15).map((r) => (
                      <Table.Tr
                        key={r.employee.id}
                        style={{ cursor: 'pointer' }}
                        bg={
                          r.employee.id === employeeId
                            ? 'var(--mantine-color-blue-light)'
                            : undefined
                        }
                        onClick={() => {
                          setEmployeeId(r.employee.id);
                          set(r.employee.id);
                        }}
                      >
                        <Table.Td>{r.employee.display_name}</Table.Td>
                        <Table.Td>
                          <WfBadge value={r.status} size="xs" />
                        </Table.Td>
                        <Table.Td>
                          {r.availability ? <WfBadge value={r.availability} size="xs" /> : null}
                        </Table.Td>
                        <Table.Td>
                          <Text size="xs" c="dimmed">
                            {r.unmet.map((u) => u.detail).join('; ')}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Stack>
          ),
        },
        { name: 'responsibility', label: 'Responsibility', kind: 'text' },
        {
          name: 'planned_start_at',
          label: 'Planned start',
          kind: 'datetime',
          description: "Default: the work order's planned window",
        },
        { name: 'planned_end_at', label: 'Planned end', kind: 'datetime' },
        {
          name: 'override_reason',
          label: 'Override reason',
          kind: 'text',
          description:
            'Required to assign someone who does not meet a mandatory requirement (needs override permission)',
        },
      ]}
      initial={{ assignment_role: 'operator' }}
      onSubmit={(v) =>
        submit({ path: `/work-orders/${workOrderId}/assignments`, body: v }, 'Employee assigned')
      }
      onClose={onClose}
    >
      {chosen && chosen.status === 'not_qualified' && (
        <Alert color="orange">
          {chosen.employee.display_name} does not meet:{' '}
          {chosen.unmet.map((u) => u.detail).join('; ')}. An override reason is required.
        </Alert>
      )}
    </FormModal>
  );
}

// ================================================================================================
// Tasks (plant-wide)
// ================================================================================================
const TASK_STATUS_SETS = [
  { value: 'planned,in_progress,paused', label: 'Open' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'paused', label: 'Paused' },
  { value: 'planned', label: 'Planned' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];

export function TasksPage() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlant();
  const [employeeId, setEmployeeId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>('planned,in_progress,paused');
  const [range, setRange] = useState({ from: isoDay(-1), to: isoDay(1) });
  const tasks = useTasks({
    siteId,
    employeeId,
    status,
    from: fromLocalInput(`${range.from}T00:00`),
    to: fromLocalInput(`${isoDay(1, new Date(`${range.to}T00:00:00`))}T00:00`),
  });
  const rows = tasks.data?.pages.flatMap((p) => p.items) ?? [];
  const count = (s: string) => rows.filter((t) => t.status === s).length;
  return (
    <Stack>
      <Title order={2}>Tasks</Title>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <EmployeePicker
          label="Employee"
          siteId={siteId}
          value={employeeId}
          onChange={setEmployeeId}
        />
        <Select
          label="Status"
          clearable
          placeholder="Any"
          data={TASK_STATUS_SETS}
          value={status}
          onChange={setStatus}
        />
        <DateRange
          from={range.from}
          to={range.to}
          onChange={(from, to) => setRange({ from, to })}
        />
      </Group>
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Stat label="In progress" value={count('in_progress')} color="violet" />
        <Stat label="Paused" value={count('paused')} color="yellow.8" />
        <Stat label="Planned" value={count('planned')} color="blue" />
        <Stat
          label="Worked"
          value={hm(rows.reduce((a, t) => a + t.worked_minutes, 0))}
          hint="shown tasks"
        />
      </SimpleGrid>
      <QueryState isLoading={tasks.isLoading} error={tasks.error}>
        <TaskTable rows={rows} can={access.can} showEmployee />
        {tasks.hasNextPage && (
          <Button
            variant="default"
            loading={tasks.isFetchingNextPage}
            onClick={() => void tasks.fetchNextPage()}
          >
            Load more
          </Button>
        )}
      </QueryState>
    </Stack>
  );
}
