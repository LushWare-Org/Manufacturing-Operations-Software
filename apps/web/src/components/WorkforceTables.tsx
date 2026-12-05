/** Tables shared by the employee page and the workforce operations screens. */
import { useState, type ReactNode } from 'react';
import { AssignmentRole } from '@mom/contracts';
import { Button, Group, Modal, Table, Text } from '@mantine/core';
import type {
  AttendanceRecord,
  TaskAssignment,
  WorkforceAvailabilityPeriod,
  WorkingTimeRecord,
} from '@mom/contracts';
import {
  ActionBar,
  EmployeePicker,
  Empty,
  FormModal,
  WfBadge,
  dateTime,
  hm,
  label,
  time,
  toLocalInput,
  useRun,
} from './WorkforceParts';
import { useTimeLogs } from '../api/workforce';

const TASK_UPDATE = 'workforce.task_assignment.update';
const TASK_CANCEL = 'workforce.task_assignment.cancel';

export function WorkingHoursTable({
  rows,
  showEmployee = false,
  actions,
}: {
  rows: WorkingTimeRecord[];
  showEmployee?: boolean;
  actions?: (r: WorkingTimeRecord) => ReactNode;
}) {
  if (rows.length === 0) return <Empty>No working-time records in this period.</Empty>;
  return (
    <Table.ScrollContainer minWidth={900}>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Date</Table.Th>
            {showEmployee && <Table.Th>Employee</Table.Th>}
            <Table.Th>Shift</Table.Th>
            <Table.Th>Attendance</Table.Th>
            <Table.Th>Scheduled</Table.Th>
            <Table.Th>Worked</Table.Th>
            <Table.Th>Regular</Table.Th>
            <Table.Th>Overtime</Table.Th>
            <Table.Th>Night</Table.Th>
            <Table.Th>Adj.</Table.Th>
            <Table.Th>Total</Table.Th>
            <Table.Th>Status</Table.Th>
            {actions && <Table.Th />}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={r.id}>
              <Table.Td>{r.work_date}</Table.Td>
              {showEmployee && <Table.Td>{r.employee.display_name}</Table.Td>}
              <Table.Td>{r.shift_code ?? '–'}</Table.Td>
              <Table.Td>
                <WfBadge value={r.attendance_status} />
              </Table.Td>
              <Table.Td>{hm(r.scheduled_minutes)}</Table.Td>
              <Table.Td>{hm(r.worked_minutes)}</Table.Td>
              <Table.Td>{hm(r.regular_minutes)}</Table.Td>
              <Table.Td c={r.overtime_minutes ? 'orange' : undefined}>
                {hm(r.overtime_minutes)}
              </Table.Td>
              <Table.Td>{hm(r.night_minutes)}</Table.Td>
              <Table.Td>{r.adjustment_minutes ? hm(r.adjustment_minutes) : '–'}</Table.Td>
              <Table.Td fw={600}>{hm(r.total_minutes)}</Table.Td>
              <Table.Td>
                <WfBadge value={r.status} />
              </Table.Td>
              {actions && <Table.Td>{actions(r)}</Table.Td>}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export function PeriodsTable({
  rows,
  canDecide,
  canEdit = false,
  showEmployee = false,
  onAction,
}: {
  rows: WorkforceAvailabilityPeriod[];
  canDecide: boolean;
  /** workforce.availability.manage: change dates / reason of requested or approved periods. */
  canEdit?: boolean;
  showEmployee?: boolean;
  onAction: (
    p: WorkforceAvailabilityPeriod,
    action: string,
    reason: string | null,
  ) => Promise<unknown>;
}) {
  const { submit } = useRun();
  const [editing, setEditing] = useState<WorkforceAvailabilityPeriod | null>(null);
  if (rows.length === 0) return <Empty>No availability periods.</Empty>;
  return (
    <>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            {showEmployee && <Table.Th>Employee</Table.Th>}
            <Table.Th>Type</Table.Th>
            <Table.Th>From</Table.Th>
            <Table.Th>Until</Table.Th>
            <Table.Th>Reason</Table.Th>
            <Table.Th>Source</Table.Th>
            <Table.Th>Approval</Table.Th>
            <Table.Th />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((p) => (
            <Table.Tr key={p.id}>
              {showEmployee && <Table.Td>{p.employee.display_name}</Table.Td>}
              <Table.Td>{label(p.availability_type)}</Table.Td>
              <Table.Td>{dateTime(p.start_at)}</Table.Td>
              <Table.Td>{dateTime(p.end_at)}</Table.Td>
              <Table.Td>{p.reason ?? '–'}</Table.Td>
              <Table.Td>{label(p.source_type)}</Table.Td>
              <Table.Td>
                <WfBadge value={p.approval_status} />
              </Table.Td>
              <Table.Td>
                <Group gap={4} wrap="nowrap">
                  {canEdit && ['requested', 'approved'].includes(p.approval_status) && (
                    <Button size="xs" variant="default" onClick={() => setEditing(p)}>
                      Edit
                    </Button>
                  )}
                  <ActionBar
                    actions={p.allowed_actions.filter((a) => a === 'cancel' || canDecide)}
                    onAction={(action, reason) => onAction(p, action, reason)}
                  />
                </Group>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {editing && (
        <FormModal
          title={`Change ${label(editing.availability_type)}`}
          fields={[
            { name: 'start_at', label: 'From', kind: 'datetime', required: true },
            { name: 'end_at', label: 'Until', kind: 'datetime', required: true },
            { name: 'reason', label: 'Reason', kind: 'text' },
            { name: 'is_planned', label: 'Planned (requested in advance)', kind: 'switch' },
          ]}
          initial={{
            start_at: toLocalInput(editing.start_at),
            end_at: toLocalInput(editing.end_at),
            reason: editing.reason ?? '',
            is_planned: editing.is_planned,
          }}
          onSubmit={(v) =>
            submit(
              {
                path: `/availability-periods/${editing.id}`,
                method: 'PATCH',
                body: v,
                version: editing.version,
              },
              'Period changed',
            )
          }
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

/** Task assignments with start/pause/complete/cancel and reassignment. */
export function TaskTable({
  rows,
  can,
  showEmployee = false,
}: {
  rows: TaskAssignment[];
  can: (p: string, siteId?: string | null) => boolean;
  showEmployee?: boolean;
}) {
  const { submit } = useRun();
  const [reassigning, setReassigning] = useState<TaskAssignment | null>(null);
  const [editing, setEditing] = useState<TaskAssignment | null>(null);
  const [logOf, setLogOf] = useState<TaskAssignment | null>(null);
  if (rows.length === 0) return <Empty>No task assignments.</Empty>;
  return (
    <>
      <Table.ScrollContainer minWidth={900}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Task</Table.Th>
              {showEmployee && <Table.Th>Employee</Table.Th>}
              <Table.Th>Role</Table.Th>
              <Table.Th>Planned</Table.Th>
              <Table.Th>Actual</Table.Th>
              <Table.Th>Worked</Table.Th>
              <Table.Th>Qualification</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((t) => {
              const actions = t.allowed_actions.filter((a) =>
                a === 'cancel' ? can(TASK_CANCEL, t.site_id) : can(TASK_UPDATE, t.site_id),
              );
              return (
                <Table.Tr key={t.id}>
                  <Table.Td>
                    <Text size="sm" fw={500}>
                      {t.work_order
                        ? t.work_order.work_order_number
                        : (t.external_reference ?? '–')}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {label(t.task_source)}
                      {t.work_order?.order_number && ` · ${t.work_order.order_number}`}
                      {t.workstation && ` · ${t.workstation.code}`}
                    </Text>
                  </Table.Td>
                  {showEmployee && <Table.Td>{t.employee.display_name}</Table.Td>}
                  <Table.Td>{label(t.assignment_role)}</Table.Td>
                  <Table.Td>
                    <Text size="xs">
                      {dateTime(t.planned_start_at)} – {time(t.planned_end_at)}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="xs">
                      {t.actual_start_at
                        ? `${dateTime(t.actual_start_at)} – ${time(t.actual_end_at)}`
                        : '–'}
                    </Text>
                  </Table.Td>
                  <Table.Td>{hm(t.worked_minutes)}</Table.Td>
                  <Table.Td>
                    <WfBadge value={t.qualification_status} />
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={t.status} />
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <ActionBar
                        actions={actions}
                        skip={['reassign']}
                        onAction={(action, reason) =>
                          submit(
                            {
                              path: `/task-assignments/${t.id}/${action}`,
                              body: { reason },
                              version: t.version,
                            },
                            `Task ${label(action)}`,
                          )
                        }
                      />
                      {actions.includes('reassign') && (
                        <Button size="xs" variant="default" onClick={() => setReassigning(t)}>
                          Reassign
                        </Button>
                      )}
                      {can(TASK_UPDATE, t.site_id) && ['planned', 'paused'].includes(t.status) && (
                        <Button size="xs" variant="default" onClick={() => setEditing(t)}>
                          Edit
                        </Button>
                      )}
                      {(t.actual_start_at || t.worked_minutes > 0) && (
                        <Button size="xs" variant="subtle" onClick={() => setLogOf(t)}>
                          Time log
                        </Button>
                      )}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {reassigning && (
        <FormModal
          title="Reassign task"
          fields={[
            {
              name: 'employee_id',
              label: 'New employee',
              kind: 'custom',
              render: (v, set, error) => (
                <EmployeePicker
                  label="New employee"
                  siteId={reassigning.site_id}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            { name: 'reason', label: 'Reason', kind: 'text', required: true },
            { name: 'override_reason', label: 'Override reason', kind: 'text' },
          ]}
          onSubmit={(v) =>
            submit(
              {
                path: `/task-assignments/${reassigning.id}/reassign`,
                body: v,
                version: reassigning.version,
              },
              'Task reassigned',
            )
          }
          onClose={() => setReassigning(null)}
        />
      )}
      {editing && (
        <FormModal
          title="Change task assignment"
          fields={[
            {
              name: 'assignment_role',
              label: 'Role',
              kind: 'select',
              data: AssignmentRole.options,
            },
            { name: 'responsibility', label: 'Responsibility', kind: 'text' },
            { name: 'planned_start_at', label: 'Planned start', kind: 'datetime', required: true },
            { name: 'planned_end_at', label: 'Planned end', kind: 'datetime', required: true },
          ]}
          initial={{
            assignment_role: editing.assignment_role,
            responsibility: editing.responsibility ?? '',
            planned_start_at: toLocalInput(editing.planned_start_at),
            planned_end_at: toLocalInput(editing.planned_end_at),
          }}
          onSubmit={(v) =>
            submit(
              {
                path: `/task-assignments/${editing.id}`,
                method: 'PATCH',
                body: v,
                version: editing.version,
              },
              'Task changed',
            )
          }
          onClose={() => setEditing(null)}
        />
      )}
      {logOf && <TimeLogModal task={logOf} onClose={() => setLogOf(null)} />}
    </>
  );
}

/** Start/pause segments behind a task's worked minutes. */
function TimeLogModal({ task, onClose }: { task: TaskAssignment; onClose: () => void }) {
  const logs = useTimeLogs(task.id);
  const rows = logs.data ?? [];
  return (
    <Modal
      opened
      onClose={onClose}
      centered
      size="lg"
      title={`Time log · ${task.work_order?.work_order_number ?? task.external_reference ?? label(task.task_source)} · ${task.employee.display_name}`}
    >
      {logs.isLoading ? (
        <Text size="sm">Loading…</Text>
      ) : rows.length === 0 ? (
        <Empty>No labour time recorded.</Empty>
      ) : (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Started</Table.Th>
              <Table.Th>Ended</Table.Th>
              <Table.Th>Minutes</Table.Th>
              <Table.Th>Source</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>{dateTime(l.started_at)}</Table.Td>
                <Table.Td>
                  {l.ended_at ? time(l.ended_at) : <WfBadge value="in_progress" size="xs" />}
                </Table.Td>
                <Table.Td>{hm(l.minutes)}</Table.Td>
                <Table.Td>{label(l.source)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
          <Table.Tfoot>
            <Table.Tr>
              <Table.Th colSpan={2}>Total</Table.Th>
              <Table.Th>{hm(task.worked_minutes)}</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Tfoot>
        </Table>
      )}
    </Modal>
  );
}

export function AttendanceTable({
  rows,
  showEmployee = false,
}: {
  rows: AttendanceRecord[];
  showEmployee?: boolean;
}) {
  if (rows.length === 0) return <Empty>No attendance records in this period.</Empty>;
  return (
    <Table.ScrollContainer minWidth={900}>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Date</Table.Th>
            {showEmployee && <Table.Th>Employee</Table.Th>}
            <Table.Th>Shift</Table.Th>
            <Table.Th>Scheduled</Table.Th>
            <Table.Th>In</Table.Th>
            <Table.Th>Out</Table.Th>
            <Table.Th>Attended</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th>Exceptions</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((a) => (
            <Table.Tr key={a.id}>
              <Table.Td>{a.work_date}</Table.Td>
              {showEmployee && <Table.Td>{a.employee.display_name}</Table.Td>}
              <Table.Td>{a.shift?.code ?? '–'}</Table.Td>
              <Table.Td>
                <Text size="xs">
                  {a.scheduled_start_at
                    ? `${time(a.scheduled_start_at)}–${time(a.scheduled_end_at)}`
                    : '–'}
                </Text>
              </Table.Td>
              <Table.Td>
                {time(a.clock_in_at)}
                {a.late_minutes > 0 && (
                  <Text span size="xs" c="orange">
                    {' '}
                    +{a.late_minutes}m
                  </Text>
                )}
              </Table.Td>
              <Table.Td>
                {time(a.clock_out_at)}
                {a.early_departure_minutes > 0 && (
                  <Text span size="xs" c="orange">
                    {' '}
                    −{a.early_departure_minutes}m
                  </Text>
                )}
              </Table.Td>
              <Table.Td>{hm(a.attended_minutes)}</Table.Td>
              <Table.Td>
                <WfBadge value={a.status} />
                {a.is_corrected && (
                  <Text size="xs" c="dimmed">
                    corrected
                  </Text>
                )}
              </Table.Td>
              <Table.Td>
                <Group gap={4}>
                  {a.exceptions.map((x) => (
                    <WfBadge key={x} value={x} size="xs" />
                  ))}
                </Group>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
