/** One employee: profile, employment, qualifications, schedule, time and assignments (plan §6). */
import { useState, type ReactNode } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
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
  Switch,
  Table,
  Tabs,
  Text,
  Title,
  Tooltip,
} from '@mantine/core';
import {
  AssessmentMethod,
  AssessmentResult,
  AssignmentRole,
  EmploymentType,
  IdentifierType,
  ShiftAssignmentType,
  WorkforceAvailabilityType,
  WorkstationAssignmentType,
  type Employee,
  type EmployeeCertification,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { useDepartments, useMembers } from '../api/platform';
import {
  useAssessments,
  useAttendance,
  useEmployee,
  useEmployeeAvailability,
  useEmployeeCertifications,
  useEmployeeHistory,
  useEmployeePlanningLoad,
  useEmployeePrivate,
  useEmployeeSkills,
  useEmployeeTasks,
  useEmployeeWorkstations,
  useEmploymentHistory,
  useIdentifiers,
  usePeriods,
  useQualificationStatus,
  useRoster,
  useShiftAssignments,
  useWorkingHours,
} from '../api/workforce';
import {
  AttachedDocumentPicker,
  AttachedDocuments,
  DocumentLink,
} from '../components/AttachedDocuments';
import { EmployeeAvatar, EmployeePhotoUpload } from '../components/EmployeePhoto';
import { HistoryTable } from '../components/HistoryTable';
import { PlantPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  CatalogPicker,
  EmployeePicker,
  Empty,
  FormModal,
  PatternPicker,
  PlantName,
  ShiftPicker,
  Stat,
  WfBadge,
  dateTime,
  hm,
  isoDay,
  label,
  statusColor,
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

const P = {
  update: 'workforce.employee.update',
  lifecycle: 'workforce.employee.lifecycle',
  readPrivate: 'workforce.employee.read_private',
  history: 'workforce.employment_history.read',
  assess: 'workforce.skill.assess',
  certManage: 'workforce.certification.manage',
  certVerify: 'workforce.certification.verify',
  shiftAssign: 'workforce.shift.assign',
  availabilityManage: 'workforce.availability.manage',
  availabilityApprove: 'workforce.availability.approve',
  assignment: 'workforce.assignment.manage',
  taskCreate: 'workforce.task_assignment.create',
  taskUpdate: 'workforce.task_assignment.update',
  taskCancel: 'workforce.task_assignment.cancel',
  attendance: 'workforce.attendance.read',
  workingTime: 'workforce.working_time.read',
  documents: 'organization.document.read',
} as const;

type Modal =
  | 'edit'
  | 'addSite'
  | 'primarySite'
  | 'linkUser'
  | 'identifier'
  | 'private'
  | 'assess'
  | 'certificate'
  | 'shiftAssignment'
  | 'period'
  | 'workstation'
  | 'task'
  | null;

export function EmployeeDetailPage() {
  const { employeeId } = useParams({ from: '/app/workforce/employees/$employeeId' });
  const employee = useEmployee(employeeId);
  return (
    <QueryState isLoading={employee.isLoading} error={employee.error}>
      {employee.data && <EmployeeView employee={employee.data} />}
    </QueryState>
  );
}

function EmployeeView({ employee: e }: { employee: Employee }) {
  const access = useAccess();
  const can = (p: string) => access.can(p, e.primary_site_id);
  const { submit } = useRun();
  const [modal, setModal] = useState<Modal>(null);
  const close = () => setModal(null);
  const base = `/employees/${e.id}`;
  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <Group align="flex-start">
          {can(P.update) && access.can('organization.document.create', e.primary_site_id) ? (
            <EmployeePhotoUpload employee={e} />
          ) : (
            <EmployeeAvatar employee={e} />
          )}
          <div>
            <Group gap="sm">
              <Title order={2}>{e.display_name}</Title>
              <WfBadge value={e.employment_status} size="lg" />
            </Group>
            <Text c="dimmed">
              <Text span ff="monospace">
                {e.employee_number}
              </Text>
              {e.job_title && ` · ${e.job_title.name}`}
              {e.department && ` · ${e.department.name}`}
              {` · ${label(e.employment_type)}`}
            </Text>
          </div>
        </Group>
        <Group>
          {can(P.update) && (
            <Button variant="default" onClick={() => setModal('edit')}>
              Edit
            </Button>
          )}
          {can(P.lifecycle) && (
            <ActionBar
              size="sm"
              actions={e.allowed_actions}
              onAction={(action, reason) =>
                submit(
                  { path: `${base}/${action}`, body: { reason }, version: e.version },
                  `Employee ${label(action)}d`,
                )
              }
            />
          )}
        </Group>
      </Group>

      <Tabs defaultValue="overview" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="overview">Overview</Tabs.Tab>
          <Tabs.Tab value="employment">Employment</Tabs.Tab>
          <Tabs.Tab value="skills">Skills</Tabs.Tab>
          <Tabs.Tab value="certifications">Certifications</Tabs.Tab>
          <Tabs.Tab value="shifts">Shifts</Tabs.Tab>
          {can(P.workingTime) && <Tabs.Tab value="hours">Working hours</Tabs.Tab>}
          <Tabs.Tab value="availability">Availability</Tabs.Tab>
          <Tabs.Tab value="workstations">Workstations</Tabs.Tab>
          <Tabs.Tab value="tasks">Tasks</Tabs.Tab>
          {can(P.attendance) && <Tabs.Tab value="attendance">Attendance</Tabs.Tab>}
          {can(P.documents) && <Tabs.Tab value="documents">Documents</Tabs.Tab>}
          {can(P.history) && <Tabs.Tab value="history">History</Tabs.Tab>}
        </Tabs.List>
        <Tabs.Panel value="overview" pt="md">
          <OverviewTab
            employee={e}
            onLink={can(P.update) ? () => setModal('linkUser') : undefined}
          />
        </Tabs.Panel>
        <Tabs.Panel value="employment" pt="md">
          <EmploymentTab employee={e} can={can} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="skills" pt="md">
          <SkillsTab employee={e} canAssess={can(P.assess)} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="certifications" pt="md">
          <CertificationsTab employee={e} can={can} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="shifts" pt="md">
          <ShiftsTab employee={e} canAssign={can(P.shiftAssign)} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="hours" pt="md">
          <HoursTab employee={e} />
        </Tabs.Panel>
        <Tabs.Panel value="availability" pt="md">
          <AvailabilityTab employee={e} can={can} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="workstations" pt="md">
          <WorkstationsTab employee={e} canManage={can(P.assignment)} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="tasks" pt="md">
          <TasksTab employee={e} can={can} open={setModal} />
        </Tabs.Panel>
        <Tabs.Panel value="attendance" pt="md">
          <AttendanceTab employee={e} />
        </Tabs.Panel>
        <Tabs.Panel value="documents" pt="md">
          <AttachedDocuments
            entityType="employee"
            entityId={e.id}
            siteId={e.primary_site_id}
            metadata={{ employee_number: e.employee_number }}
            defaultType="certificate"
            hint="Certificates, training records and work instructions for this employee. Everyone with document access in the plant can open them: keep private HR papers out of here."
          />
        </Tabs.Panel>
        <Tabs.Panel value="history" pt="md">
          <HistoryTab employee={e} />
        </Tabs.Panel>
      </Tabs>

      {modal === 'edit' && <EditEmployeeModal employee={e} onClose={close} />}
      {modal === 'addSite' && (
        <FormModal
          title="Add plant"
          fields={[
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
              render: (v, set, error) => (
                <PlantPicker
                  label="Plant"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            { name: 'start_date', label: 'From', kind: 'date' },
            { name: 'reason', label: 'Reason', kind: 'text' },
          ]}
          initial={{ start_date: isoDay() }}
          onSubmit={(v) =>
            submit({ path: `${base}/sites`, body: v, version: e.version }, 'Plant added')
          }
          onClose={close}
        />
      )}
      {modal === 'primarySite' && (
        <FormModal
          title="Change primary plant"
          fields={[
            {
              name: 'site_id',
              label: 'Primary plant',
              kind: 'select',
              data: e.sites
                .filter((s) => s.status === 'active')
                .map((s) => ({ value: s.site_id, label: `${s.code} · ${s.name}` })),
            },
            { name: 'reason', label: 'Reason', kind: 'text' },
          ]}
          initial={{ site_id: e.primary_site_id }}
          onSubmit={(v) =>
            submit(
              { path: `${base}/primary-site`, body: v, version: e.version },
              'Primary plant changed',
            )
          }
          onClose={close}
        />
      )}
      {modal === 'linkUser' && <LinkUserModal employee={e} onClose={close} />}
      {modal === 'identifier' && (
        <FormModal
          title="Add badge / identifier"
          fields={[
            {
              name: 'identifier_type',
              label: 'Type',
              kind: 'select',
              data: IdentifierType.options,
            },
            {
              name: 'value',
              label: 'Value',
              kind: 'text',
              required: true,
              description: 'Badge number, RFID UID, device user id…',
            },
          ]}
          initial={{ identifier_type: 'badge' }}
          onSubmit={(v) => submit({ path: `${base}/identifiers`, body: v }, 'Identifier added')}
          onClose={close}
        />
      )}
      {modal === 'private' && <PrivateModal employee={e} onClose={close} />}
      {modal === 'assess' && (
        <FormModal
          title="Record skill assessment"
          fields={[
            {
              name: 'skill_id',
              label: 'Skill',
              kind: 'custom',
              render: (v, set, error) => (
                <CatalogPicker
                  kind="skill"
                  label="Skill"
                  withAsterisk
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'level_rank',
              label: 'Level (rank)',
              kind: 'number',
              min: 1,
              max: 20,
              required: true,
            },
            { name: 'result', label: 'Result', kind: 'select', data: AssessmentResult.options },
            { name: 'method', label: 'Method', kind: 'select', data: AssessmentMethod.options },
            { name: 'assessor_name', label: 'Assessor', kind: 'text' },
            {
              name: 'valid_until',
              label: 'Valid until',
              kind: 'date',
              description: "Default: the skill's reassessment interval",
            },
            { name: 'training_reference', label: 'Training reference', kind: 'text' },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          initial={{ level_rank: 1, result: 'passed', method: 'observation' }}
          onSubmit={(v) =>
            submit({ path: `${base}/skill-assessments`, body: v }, 'Assessment recorded')
          }
          onClose={close}
        />
      )}
      {modal === 'certificate' && (
        <FormModal
          title="Record certificate"
          fields={[
            {
              name: 'certification_type_id',
              label: 'Certificate type',
              kind: 'custom',
              render: (v, set, error) => (
                <CatalogPicker
                  kind="certification_type"
                  label="Certificate type"
                  withAsterisk
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            ...certificateFields(e.id),
          ]}
          initial={{ issued_on: isoDay() }}
          onSubmit={(v) =>
            submit({ path: `${base}/certifications`, body: v }, 'Certificate recorded')
          }
          onClose={close}
        />
      )}
      {modal === 'shiftAssignment' && <ShiftAssignmentModal employee={e} onClose={close} />}
      {modal === 'period' && (
        <FormModal
          title="Add availability period"
          fields={[
            {
              name: 'availability_type',
              label: 'Type',
              kind: 'select',
              data: WorkforceAvailabilityType.options,
            },
            { name: 'start_at', label: 'From', kind: 'datetime', required: true },
            { name: 'end_at', label: 'Until', kind: 'datetime', required: true },
            { name: 'reason', label: 'Reason', kind: 'text' },
            { name: 'is_planned', label: 'Planned (requested in advance)', kind: 'switch' },
            ...(can(P.availabilityApprove)
              ? ([
                  { name: 'approve', label: 'Approve immediately', kind: 'switch' },
                ] satisfies FieldSpec[])
              : []),
          ]}
          initial={{
            availability_type: 'leave',
            start_at: `${isoDay(1)}T00:00`,
            end_at: `${isoDay(2)}T00:00`,
            is_planned: true,
            approve: false,
          }}
          onSubmit={(v) =>
            submit({ path: `${base}/availability-periods`, body: v }, 'Period recorded')
          }
          onClose={close}
        />
      )}
      {modal === 'workstation' && (
        <FormModal
          title="Assign to workstation"
          fields={[
            {
              name: 'workstation_id',
              label: 'Workstation',
              kind: 'custom',
              render: (v, set, error) => (
                <WorkstationPicker
                  label="Workstation"
                  placeholder="Choose workstation"
                  siteId={e.primary_site_id}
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
              data: WorkstationAssignmentType.options,
            },
            { name: 'start_at', label: 'From', kind: 'datetime' },
            { name: 'end_at', label: 'Until', kind: 'datetime', description: 'Empty: open-ended' },
            { name: 'reason', label: 'Reason', kind: 'text' },
            {
              name: 'override_reason',
              label: 'Override reason',
              kind: 'text',
              description:
                'Only when assigning without the required qualification (needs override permission)',
            },
          ]}
          initial={{ assignment_type: 'scheduled', start_at: toLocalInput() }}
          onSubmit={(v) =>
            submit({ path: `${base}/workstation-assignments`, body: v }, 'Workstation assigned')
          }
          onClose={close}
        />
      )}
      {modal === 'task' && (
        <FormModal
          title="Assign maintenance / other task"
          fields={[
            {
              name: 'task_source',
              label: 'Source',
              kind: 'select',
              data: ['maintenance', 'other'],
            },
            {
              name: 'external_reference',
              label: 'Reference',
              kind: 'text',
              required: true,
              description: 'e.g. maintenance order number',
            },
            {
              name: 'workstation_id',
              label: 'Workstation',
              kind: 'custom',
              render: (v, set) => (
                <WorkstationPicker
                  label="Workstation"
                  siteId={e.primary_site_id}
                  value={(v as string) ?? null}
                  onChange={set}
                />
              ),
            },
            {
              name: 'assignment_role',
              label: 'Role',
              kind: 'select',
              data: AssignmentRole.options,
            },
            { name: 'responsibility', label: 'Responsibility', kind: 'text' },
            { name: 'planned_start_at', label: 'Planned start', kind: 'datetime', required: true },
            { name: 'planned_end_at', label: 'Planned end', kind: 'datetime', required: true },
            { name: 'override_reason', label: 'Override reason', kind: 'text' },
          ]}
          initial={{
            task_source: 'maintenance',
            assignment_role: 'technician',
            planned_start_at: toLocalInput(),
            planned_end_at: toLocalInput(new Date(Date.now() + 2 * 3600_000)),
          }}
          onSubmit={(v) =>
            submit(
              {
                path: '/task-assignments',
                body: { ...v, site_id: e.primary_site_id, employee_id: e.id },
              },
              'Task assigned',
            )
          }
          onClose={close}
        />
      )}
    </Stack>
  );
}

const certificateFields = (employeeId: string): FieldSpec[] => [
  { name: 'certificate_number', label: 'Certificate number', kind: 'text' },
  { name: 'issued_by', label: 'Issued by', kind: 'text' },
  { name: 'issued_on', label: 'Issued on', kind: 'date', required: true },
  {
    name: 'expires_on',
    label: 'Expires on',
    kind: 'date',
    description: "Default: the type's validity",
  },
  {
    name: 'document_id',
    label: 'Scanned certificate',
    kind: 'custom',
    render: (v, set, error) => (
      <AttachedDocumentPicker
        label="Scanned certificate"
        description="A document attached to this employee (Documents tab)"
        entityType="employee"
        entityId={employeeId}
        value={(v as string) ?? null}
        onChange={set}
        error={error}
      />
    ),
  },
  { name: 'notes', label: 'Notes', kind: 'textarea' },
];

function Field({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {title}
      </Text>
      <Text size="sm">{children}</Text>
    </div>
  );
}

function SectionHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <Group justify="space-between" mb="xs">
      <Text fw={600}>{title}</Text>
      {action}
    </Group>
  );
}

// -- overview ------------------------------------------------------------------------------------
function OverviewTab({ employee: e, onLink }: { employee: Employee; onLink?: () => void }) {
  const q = useQualificationStatus(e.id);
  const { submit } = useRun();
  return (
    <Stack>
      <Card withBorder>
        <SimpleGrid cols={{ base: 1, sm: 2, md: 4 }}>
          <Field title="Name">
            {e.first_name} {e.last_name}
            {e.preferred_name && ` ("${e.preferred_name}")`}
          </Field>
          <Field title="Category">
            {e.category ? `${e.category.name} (${label(e.category.kind)})` : '–'}
          </Field>
          <Field title="Reports to">
            {e.reporting_manager ? e.reporting_manager.display_name : '–'}
          </Field>
          <Field title="Employed">
            {e.employment_start_date}
            {e.employment_end_date && ` – ${e.employment_end_date}`}
          </Field>
          <Field title="Work e-mail">{e.work_email ?? '–'}</Field>
          <Field title="Work phone">{e.work_phone ?? '–'}</Field>
          <Field title="Primary plant">
            <PlantName siteId={e.primary_site_id} />
          </Field>
          <Field title="User account">
            {e.user_id ? 'Linked' : 'Not linked'}{' '}
            {onLink && (
              <Anchor size="sm" onClick={onLink}>
                {e.user_id ? 'change' : 'link'}
              </Anchor>
            )}
            {onLink && e.user_id && (
              <>
                {' · '}
                <Anchor
                  size="sm"
                  c="red"
                  onClick={() =>
                    void submit(
                      { path: `/employees/${e.id}/user-link/remove`, body: {}, version: e.version },
                      'User unlinked',
                    ).catch(() => undefined)
                  }
                >
                  unlink
                </Anchor>
              </>
            )}
          </Field>
        </SimpleGrid>
        {e.notes && (
          <Text size="sm" mt="md" c="dimmed">
            {e.notes}
          </Text>
        )}
      </Card>
      <QueryState isLoading={q.isLoading} error={q.error}>
        {q.data && (
          <SimpleGrid cols={{ base: 2, md: 4 }}>
            <Stat label="Valid skills" value={q.data.valid_skill_count} />
            <Stat label="Valid certificates" value={q.data.valid_certification_count} />
            <Stat
              label="Expiring certificates"
              value={q.data.expiring_certification_count}
              color={q.data.expiring_certification_count ? 'yellow.8' : undefined}
            />
            <Stat
              label="Expired certificates"
              value={q.data.expired_certification_count}
              color={q.data.expired_certification_count ? 'red' : undefined}
            />
          </SimpleGrid>
        )}
      </QueryState>
    </Stack>
  );
}

function EditEmployeeModal({ employee: e, onClose }: { employee: Employee; onClose: () => void }) {
  const { submit } = useRun();
  const departments = useDepartments();
  return (
    <FormModal
      title={`Edit ${e.display_name}`}
      fields={[
        { name: 'first_name', label: 'First name', kind: 'text', required: true },
        { name: 'last_name', label: 'Last name', kind: 'text', required: true },
        { name: 'preferred_name', label: 'Preferred name', kind: 'text' },
        { name: 'work_email', label: 'Work e-mail', kind: 'text' },
        { name: 'work_phone', label: 'Work phone', kind: 'text' },
        {
          name: 'employment_type',
          label: 'Employment type',
          kind: 'select',
          data: EmploymentType.options,
        },
        {
          name: 'job_title_id',
          label: 'Job title',
          kind: 'custom',
          render: (v, set) => (
            <CatalogPicker
              kind="job_title"
              label="Job title"
              value={(v as string) ?? null}
              onChange={set}
            />
          ),
        },
        {
          name: 'employee_category_id',
          label: 'Category',
          kind: 'custom',
          render: (v, set) => (
            <CatalogPicker
              kind="employee_category"
              label="Category"
              value={(v as string) ?? null}
              onChange={set}
            />
          ),
        },
        {
          name: 'department_id',
          label: 'Department',
          kind: 'select',
          clearable: true,
          data: (departments.data ?? []).map((d) => ({
            value: d.id,
            label: `${d.code} · ${d.name}`,
          })),
        },
        {
          name: 'reporting_manager_id',
          label: 'Reports to',
          kind: 'custom',
          render: (v, set, error) => (
            <EmployeePicker
              label="Reports to"
              value={(v as string) ?? null}
              onChange={set}
              error={error}
            />
          ),
        },
        { name: 'notes', label: 'Notes', kind: 'textarea' },
        { name: 'effective_date', label: 'Changes effective from', kind: 'date' },
        { name: 'reason', label: 'Reason', kind: 'text' },
      ]}
      initial={{
        first_name: e.first_name,
        last_name: e.last_name,
        preferred_name: e.preferred_name ?? '',
        work_email: e.work_email ?? '',
        work_phone: e.work_phone ?? '',
        employment_type: e.employment_type,
        job_title_id: e.job_title?.id ?? null,
        employee_category_id: e.category?.id ?? null,
        department_id: e.department?.id ?? null,
        reporting_manager_id: e.reporting_manager?.id ?? null,
        notes: e.notes ?? '',
        effective_date: isoDay(),
      }}
      onSubmit={(v) =>
        submit(
          { path: `/employees/${e.id}`, method: 'PATCH', body: v, version: e.version },
          'Employee saved',
        )
      }
      onClose={onClose}
    />
  );
}

function LinkUserModal({ employee: e, onClose }: { employee: Employee; onClose: () => void }) {
  const { submit } = useRun();
  const members = useMembers();
  return (
    <FormModal
      title="Link user account"
      fields={[
        {
          name: 'user_id',
          label: 'Member',
          kind: 'select',
          data: (members.data ?? [])
            .filter((m) => m.status === 'active')
            .map((m) => ({ value: m.user_id, label: `${m.full_name || m.email} · ${m.email}` })),
          description: 'The member signs in as this employee for My work and self-service',
        },
      ]}
      initial={{ user_id: e.user_id }}
      onSubmit={(v) =>
        submit({ path: `/employees/${e.id}/user-link`, body: v, version: e.version }, 'User linked')
      }
      onClose={onClose}
    >
      {members.error ? (
        <Alert color="yellow">
          Members could not be loaded (organization member access needed).
        </Alert>
      ) : null}
    </FormModal>
  );
}

// -- employment ----------------------------------------------------------------------------------
function EmploymentTab({
  employee: e,
  can,
  open,
}: {
  employee: Employee;
  can: (p: string) => boolean;
  open: (m: Modal) => void;
}) {
  const { submit } = useRun();
  const canPrivate = can(P.readPrivate);
  const canHistory = can(P.history);
  const history = useEmploymentHistory(e.id, canHistory);
  const identifiers = useIdentifiers(e.id, true);
  const priv = useEmployeePrivate(e.id, canPrivate);
  return (
    <Stack>
      <Card withBorder>
        <SectionHeader
          title="Plants"
          action={
            can(P.update) && (
              <Group gap="xs">
                <Button size="xs" variant="default" onClick={() => open('primarySite')}>
                  Change primary
                </Button>
                <Button size="xs" onClick={() => open('addSite')}>
                  Add plant
                </Button>
              </Group>
            )
          }
        />
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Plant</Table.Th>
              <Table.Th>From</Table.Th>
              <Table.Th>Until</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {e.sites.map((s) => (
              <Table.Tr key={`${s.site_id}-${s.start_date}`}>
                <Table.Td>
                  {s.code} · {s.name} {s.is_primary && <Badge size="xs">primary</Badge>}
                </Table.Td>
                <Table.Td>{s.start_date}</Table.Td>
                <Table.Td>{s.end_date ?? '–'}</Table.Td>
                <Table.Td>
                  <WfBadge value={s.status} />
                </Table.Td>
                <Table.Td>
                  {can(P.update) && s.status === 'active' && !s.is_primary && (
                    <ActionBar
                      actions={['end']}
                      onAction={(_, reason) =>
                        submit(
                          {
                            path: `/employees/${e.id}/sites/${s.site_id}/end`,
                            body: { reason },
                            version: e.version,
                          },
                          'Plant membership ended',
                        )
                      }
                    />
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Card>

      <Card withBorder>
        <SectionHeader
          title="Badges and identifiers"
          action={
            can(P.update) && (
              <Button size="xs" onClick={() => open('identifier')}>
                Add identifier
              </Button>
            )
          }
        />
        <QueryState isLoading={identifiers.isLoading} error={identifiers.error}>
          {(identifiers.data ?? []).length === 0 ? (
            <Empty>
              No badge or device identifier: attendance devices cannot match this employee.
            </Empty>
          ) : (
            <Table>
              <Table.Tbody>
                {(identifiers.data ?? []).map((i) => (
                  <Table.Tr key={i.id}>
                    <Table.Td>{label(i.identifier_type)}</Table.Td>
                    <Table.Td ff="monospace">{i.value}</Table.Td>
                    <Table.Td>
                      <WfBadge value={i.status === 'revoked' ? 'revoked' : 'active'} />
                    </Table.Td>
                    <Table.Td>
                      {can(P.update) && i.status === 'active' && (
                        <ActionBar
                          actions={['revoke']}
                          onAction={() =>
                            submit(
                              { path: `/identifiers/${i.id}/revoke`, body: {} },
                              'Identifier revoked',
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
      </Card>

      {canPrivate && (
        <Card withBorder>
          <SectionHeader
            title="Private details"
            action={
              can(P.update) && (
                <Button size="xs" variant="default" onClick={() => open('private')}>
                  Edit
                </Button>
              )
            }
          />
          <QueryState isLoading={priv.isLoading} error={priv.error}>
            {priv.data && (
              <SimpleGrid cols={{ base: 1, sm: 2, md: 4 }}>
                <Field title="Personal e-mail">{priv.data.personal_email ?? '–'}</Field>
                <Field title="Personal phone">{priv.data.personal_phone ?? '–'}</Field>
                <Field title="Date of birth">{priv.data.date_of_birth ?? '–'}</Field>
                <Field title="National id reference">
                  {priv.data.national_id_reference ?? '–'}
                </Field>
                <Field title="Address">{priv.data.address ?? '–'}</Field>
                <Field title="Emergency contact">
                  {priv.data.emergency_contact_name
                    ? `${priv.data.emergency_contact_name} (${priv.data.emergency_contact_relationship ?? '–'}) ${priv.data.emergency_contact_phone ?? ''}`
                    : '–'}
                </Field>
              </SimpleGrid>
            )}
          </QueryState>
        </Card>
      )}

      {canHistory && (
        <Card withBorder>
          <SectionHeader title="Employment history" />
          <QueryState isLoading={history.isLoading} error={history.error}>
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Effective</Table.Th>
                  <Table.Th>Event</Table.Th>
                  <Table.Th>Details</Table.Th>
                  <Table.Th>Reason</Table.Th>
                  <Table.Th>Recorded</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(history.data ?? []).map((h) => (
                  <Table.Tr key={h.id}>
                    <Table.Td>{h.effective_date}</Table.Td>
                    <Table.Td>{label(h.event_type)}</Table.Td>
                    <Table.Td>
                      <Text size="xs" c="dimmed">
                        {Object.entries(h.details)
                          .filter(([, v]) => v !== null && typeof v !== 'object')
                          .map(([k, v]) => `${label(k)}: ${String(v)}`)
                          .join(' · ')}
                      </Text>
                    </Table.Td>
                    <Table.Td>{h.reason ?? '–'}</Table.Td>
                    <Table.Td>{dateTime(h.recorded_at)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </QueryState>
        </Card>
      )}
    </Stack>
  );
}

function PrivateModal({ employee: e, onClose }: { employee: Employee; onClose: () => void }) {
  const priv = useEmployeePrivate(e.id, true);
  const { submit } = useRun();
  if (!priv.data) return null;
  const d = priv.data;
  return (
    <FormModal
      title="Private details"
      fields={[
        { name: 'personal_email', label: 'Personal e-mail', kind: 'text' },
        { name: 'personal_phone', label: 'Personal phone', kind: 'text' },
        { name: 'address', label: 'Address', kind: 'textarea' },
        { name: 'date_of_birth', label: 'Date of birth', kind: 'date' },
        { name: 'national_id_reference', label: 'National id reference', kind: 'text' },
        { name: 'emergency_contact_name', label: 'Emergency contact', kind: 'text' },
        { name: 'emergency_contact_relationship', label: 'Relationship', kind: 'text' },
        { name: 'emergency_contact_phone', label: 'Emergency phone', kind: 'text' },
      ]}
      initial={{
        personal_email: d.personal_email ?? '',
        personal_phone: d.personal_phone ?? '',
        address: d.address ?? '',
        date_of_birth: d.date_of_birth ?? '',
        national_id_reference: d.national_id_reference ?? '',
        emergency_contact_name: d.emergency_contact_name ?? '',
        emergency_contact_relationship: d.emergency_contact_relationship ?? '',
        emergency_contact_phone: d.emergency_contact_phone ?? '',
      }}
      onSubmit={(v) =>
        submit(
          { path: `/employees/${e.id}/private`, method: 'PUT', body: v, version: d.version },
          'Private details saved',
        )
      }
      onClose={onClose}
    />
  );
}

// -- skills --------------------------------------------------------------------------------------
function SkillsTab({
  employee: e,
  canAssess,
  open,
}: {
  employee: Employee;
  canAssess: boolean;
  open: (m: Modal) => void;
}) {
  const skills = useEmployeeSkills(e.id);
  const assessments = useAssessments(e.id);
  const { submit } = useRun();
  return (
    <Stack>
      <Card withBorder>
        <SectionHeader
          title="Skills"
          action={
            canAssess && (
              <Button size="xs" onClick={() => open('assess')}>
                Record assessment
              </Button>
            )
          }
        />
        <QueryState isLoading={skills.isLoading} error={skills.error}>
          {(skills.data ?? []).length === 0 ? (
            <Empty>No skills recorded.</Empty>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Skill</Table.Th>
                  <Table.Th>Level</Table.Th>
                  <Table.Th>Last assessed</Table.Th>
                  <Table.Th>Valid until</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(skills.data ?? []).map((s) => (
                  <Table.Tr key={s.id}>
                    <Table.Td>
                      {s.skill.name}
                      <Text size="xs" c="dimmed">
                        {s.skill.code}
                        {s.skill.category_name && ` · ${s.skill.category_name}`}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      {s.level_name} ({s.level_rank}/{s.max_rank})
                    </Table.Td>
                    <Table.Td>{dateTime(s.last_assessed_at)}</Table.Td>
                    <Table.Td>{s.valid_until ?? 'no expiry'}</Table.Td>
                    <Table.Td>
                      <WfBadge
                        value={
                          s.status === 'active' ? (s.is_valid ? 'valid' : 'expired') : s.status
                        }
                      />
                    </Table.Td>
                    <Table.Td>
                      {canAssess && s.status === 'active' && (
                        <ActionBar
                          actions={['revoke']}
                          onAction={(_, reason) =>
                            submit(
                              {
                                path: `/employees/${e.id}/skills/${s.skill.id}/revoke`,
                                body: { reason },
                                version: s.version,
                              },
                              'Skill revoked',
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
      </Card>
      <Card withBorder>
        <SectionHeader title="Assessment history" />
        <QueryState isLoading={assessments.isLoading} error={assessments.error}>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Skill</Table.Th>
                <Table.Th>Level</Table.Th>
                <Table.Th>Result</Table.Th>
                <Table.Th>Method</Table.Th>
                <Table.Th>Assessor</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(assessments.data ?? []).map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td>{dateTime(a.assessed_at)}</Table.Td>
                  <Table.Td>{a.skill_name}</Table.Td>
                  <Table.Td>{a.level_name}</Table.Td>
                  <Table.Td>
                    <Badge
                      color={
                        a.result === 'passed' ? 'teal' : a.result === 'failed' ? 'red' : 'yellow'
                      }
                      variant="light"
                    >
                      {a.result}
                    </Badge>
                  </Table.Td>
                  <Table.Td>{label(a.method)}</Table.Td>
                  <Table.Td>{a.assessor_name ?? '–'}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
      </Card>
    </Stack>
  );
}

// -- certifications ------------------------------------------------------------------------------
function CertificationsTab({
  employee: e,
  can,
  open,
}: {
  employee: Employee;
  can: (p: string) => boolean;
  open: (m: Modal) => void;
}) {
  const [history, setHistory] = useState(false);
  const certs = useEmployeeCertifications(e.id, history);
  const { submit } = useRun();
  const [renewing, setRenewing] = useState<EmployeeCertification | null>(null);
  const allowed = (c: EmployeeCertification) =>
    c.allowed_actions.filter((a) =>
      a === 'verify' || a === 'reject' ? can(P.certVerify) : can(P.certManage),
    );
  return (
    <Card withBorder>
      <SectionHeader
        title="Certificates"
        action={
          <Group>
            <Switch
              label="Show history"
              checked={history}
              onChange={(ev) => setHistory(ev.currentTarget.checked)}
            />
            {can(P.certManage) && (
              <Button size="xs" onClick={() => open('certificate')}>
                Record certificate
              </Button>
            )}
          </Group>
        }
      />
      <QueryState isLoading={certs.isLoading} error={certs.error}>
        {(certs.data ?? []).length === 0 ? (
          <Empty>No certificates recorded.</Empty>
        ) : (
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Certificate</Table.Th>
                <Table.Th>Number</Table.Th>
                <Table.Th>Issued</Table.Th>
                <Table.Th>Expires</Table.Th>
                <Table.Th>Verification</Table.Th>
                <Table.Th>Validity</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(certs.data ?? []).map((c) => (
                <Table.Tr key={c.id}>
                  <Table.Td>{c.certification_type.name}</Table.Td>
                  <Table.Td>
                    {c.certificate_number ?? '–'}
                    {c.document_id && (
                      <Text size="xs">
                        <DocumentLink documentId={c.document_id}>Scan</DocumentLink>
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {c.issued_on}
                    {c.issued_by && (
                      <Text size="xs" c="dimmed">
                        {c.issued_by}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>{c.expires_on ?? 'no expiry'}</Table.Td>
                  <Table.Td>
                    <WfBadge
                      value={c.verification_status === 'verified' ? 'valid' : c.verification_status}
                    />
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={c.validity} />
                  </Table.Td>
                  <Table.Td>
                    <ActionBar
                      actions={allowed(c)}
                      skip={['renew']}
                      onAction={(action, reason) =>
                        submit(
                          {
                            path: `/certifications/${c.id}/${action}`,
                            body: { note: reason },
                            version: c.version,
                          },
                          `Certificate ${action === 'verify' ? 'verified' : `${action}ed`}`,
                        )
                      }
                    />
                    {allowed(c).includes('renew') && (
                      <Button size="xs" variant="default" mt={4} onClick={() => setRenewing(c)}>
                        Renew
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {renewing && (
        <FormModal
          title={`Renew ${renewing.certification_type.name}`}
          fields={certificateFields(e.id)}
          initial={{ issued_on: isoDay(), issued_by: renewing.issued_by ?? '' }}
          onSubmit={(v) =>
            submit(
              { path: `/certifications/${renewing.id}/renew`, body: v, version: renewing.version },
              'Certificate renewed',
            )
          }
          onClose={() => setRenewing(null)}
        />
      )}
    </Card>
  );
}

// -- shifts --------------------------------------------------------------------------------------
function ShiftsTab({
  employee: e,
  canAssign,
  open,
}: {
  employee: Employee;
  canAssign: boolean;
  open: (m: Modal) => void;
}) {
  const assignments = useShiftAssignments(e.id);
  const roster = useRoster({ employeeId: e.id, from: isoDay(-7), to: isoDay(21) });
  const { submit } = useRun();
  return (
    <Stack>
      <Card withBorder>
        <SectionHeader
          title="Shift assignments"
          action={
            canAssign && (
              <Button size="xs" onClick={() => open('shiftAssignment')}>
                Assign shift or pattern
              </Button>
            )
          }
        />
        <QueryState isLoading={assignments.isLoading} error={assignments.error}>
          {(assignments.data ?? []).length === 0 ? (
            <Empty>No shift assignment: the employee is not rostered.</Empty>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Shift / pattern</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>From</Table.Th>
                  <Table.Th>Until</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(assignments.data ?? []).map((a) => (
                  <Table.Tr key={a.id}>
                    <Table.Td>
                      {a.shift
                        ? `${a.shift.code} · ${a.shift.name}`
                        : a.shift_pattern
                          ? `Pattern ${a.shift_pattern.code}`
                          : '–'}
                    </Table.Td>
                    <Table.Td>{label(a.assignment_type)}</Table.Td>
                    <Table.Td>{a.effective_from}</Table.Td>
                    <Table.Td>{a.effective_to ?? 'open'}</Table.Td>
                    <Table.Td>
                      <WfBadge value={a.status} />
                    </Table.Td>
                    <Table.Td>
                      {canAssign && a.status === 'active' && (
                        <ActionBar
                          actions={['end', 'cancel']}
                          onAction={(action, reason) =>
                            submit(
                              {
                                path: `/shift-assignments/${a.id}/${action}`,
                                body:
                                  action === 'end'
                                    ? { effective_to: isoDay(), reason }
                                    : { reason },
                                version: a.version,
                              },
                              `Shift assignment ${action === 'end' ? 'ended' : 'cancelled'}`,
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
      </Card>
      <Card withBorder>
        <SectionHeader title="Roster (last week, next three weeks)" />
        <QueryState isLoading={roster.isLoading} error={roster.error}>
          {(roster.data ?? []).length === 0 ? (
            <Empty>No rostered shifts. Shift instances are generated 14 days ahead.</Empty>
          ) : (
            <Group gap="xs">
              {(roster.data ?? []).map((r) => (
                <Card
                  key={r.id}
                  withBorder
                  padding="xs"
                  opacity={r.status === 'cancelled' ? 0.5 : 1}
                >
                  <Text size="xs" c="dimmed">
                    {r.work_date}
                  </Text>
                  <Text
                    size="sm"
                    fw={600}
                    td={r.status === 'cancelled' ? 'line-through' : undefined}
                  >
                    {r.shift.code}
                  </Text>
                  <Text size="xs">
                    {time(r.starts_at)}–{time(r.ends_at)}
                  </Text>
                </Card>
              ))}
            </Group>
          )}
        </QueryState>
      </Card>
    </Stack>
  );
}

function ShiftAssignmentModal({
  employee: e,
  onClose,
}: {
  employee: Employee;
  onClose: () => void;
}) {
  const { submit } = useRun();
  const [mode, setMode] = useState<'shift' | 'pattern'>('shift');
  const [siteId, setSiteId] = useState<string | null>(e.primary_site_id);
  return (
    <FormModal
      title="Assign shift"
      fields={[
        {
          name: 'site_id',
          label: 'Plant',
          kind: 'custom',
          render: (v, set) => (
            <Select
              label="Plant"
              data={e.sites
                .filter((s) => s.status === 'active')
                .map((s) => ({ value: s.site_id, label: `${s.code} · ${s.name}` }))}
              value={(v as string) ?? null}
              onChange={(x) => {
                set(x);
                setSiteId(x);
              }}
            />
          ),
        },
        {
          name: 'mode',
          label: 'Assign',
          kind: 'custom',
          render: () => (
            <Select
              label="Assign"
              data={[
                { value: 'shift', label: 'A fixed shift' },
                { value: 'pattern', label: 'A rotating pattern' },
              ]}
              value={mode}
              onChange={(x) => setMode(x === 'pattern' ? 'pattern' : 'shift')}
            />
          ),
        },
        mode === 'shift'
          ? {
              name: 'shift_id',
              label: 'Shift',
              kind: 'custom',
              render: (v, set, error) => (
                <ShiftPicker
                  label="Shift"
                  siteId={siteId}
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            }
          : {
              name: 'shift_pattern_id',
              label: 'Pattern',
              kind: 'custom',
              render: (v, set, error) => (
                <PatternPicker
                  siteId={siteId}
                  label="Pattern"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
        ...(mode === 'pattern'
          ? ([
              { name: 'pattern_anchor_date', label: 'Day 1 of the pattern falls on', kind: 'date' },
            ] satisfies FieldSpec[])
          : []),
        {
          name: 'assignment_type',
          label: 'Type',
          kind: 'select',
          data: ShiftAssignmentType.options,
          description: 'Temporary assignments take precedence',
        },
        { name: 'effective_from', label: 'From', kind: 'date', required: true },
        { name: 'effective_to', label: 'Until', kind: 'date' },
        { name: 'reason', label: 'Reason', kind: 'text' },
      ]}
      initial={{ site_id: e.primary_site_id, assignment_type: 'regular', effective_from: isoDay() }}
      onSubmit={(v) => {
        const body = { ...v };
        delete body.mode;
        if (mode === 'shift') {
          delete body.shift_pattern_id;
          delete body.pattern_anchor_date;
        } else delete body.shift_id;
        return submit(
          { path: `/employees/${e.id}/shift-assignments`, body },
          'Shift assigned, roster updated',
        );
      }}
      onClose={onClose}
    />
  );
}

// -- hours ---------------------------------------------------------------------------------------
function HoursTab({ employee: e }: { employee: Employee }) {
  const records = useWorkingHours({ employeeId: e.id, from: isoDay(-30), to: isoDay() });
  const rows = records.data ?? [];
  const sum = (k: 'worked_minutes' | 'overtime_minutes' | 'night_minutes' | 'total_minutes') =>
    rows.reduce((acc, r) => acc + r[k], 0);
  return (
    <Stack>
      <SimpleGrid cols={{ base: 2, md: 4 }}>
        <Stat label="Worked (30 days)" value={hm(sum('worked_minutes'))} />
        <Stat label="Overtime" value={hm(sum('overtime_minutes'))} />
        <Stat label="Night" value={hm(sum('night_minutes'))} />
        <Stat label="Total incl. adjustments" value={hm(sum('total_minutes'))} />
      </SimpleGrid>
      <QueryState isLoading={records.isLoading} error={records.error}>
        <WorkingHoursTable rows={rows} />
      </QueryState>
    </Stack>
  );
}

// -- availability --------------------------------------------------------------------------------
function AvailabilityTab({
  employee: e,
  can,
  open,
}: {
  employee: Employee;
  can: (p: string) => boolean;
  open: (m: Modal) => void;
}) {
  const periods = usePeriods({ employeeId: e.id });
  const { submit } = useRun();
  return (
    <Stack>
      <AvailabilityTimeline employee={e} />
      <Card withBorder>
        <SectionHeader
          title="Leave, absence, training and restrictions"
          action={
            can(P.availabilityManage) && (
              <Button size="xs" onClick={() => open('period')}>
                Add period
              </Button>
            )
          }
        />
        <QueryState isLoading={periods.isLoading} error={periods.error}>
          <PeriodsTable
            rows={periods.data ?? []}
            canDecide={can(P.availabilityApprove)}
            canEdit={can(P.availabilityManage)}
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
      </Card>
    </Stack>
  );
}

/** The next 7 days for one employee: shifts, leave, tasks and free time as one bar. */
function AvailabilityTimeline({ employee: e }: { employee: Employee }) {
  const [from] = useState(() => new Date().toISOString());
  const [to] = useState(() => new Date(Date.now() + 7 * 86_400_000).toISOString());
  const timeline = useEmployeeAvailability(e.id, from, to);
  const t = timeline.data;
  const start = new Date(from).getTime();
  const span = new Date(to).getTime() - start;
  return (
    <Card withBorder>
      <SectionHeader title="Next 7 days" />
      <QueryState isLoading={timeline.isLoading} error={timeline.error}>
        {t && (
          <Stack gap="xs">
            <Group gap="md">
              <Text size="sm">
                Now: <WfBadge value={t.status} />
              </Text>
              {t.current_shift && (
                <Text size="sm">
                  Shift {t.current_shift.shift_code} {time(t.current_shift.starts_at)}–
                  {time(t.current_shift.ends_at)}
                </Text>
              )}
              <Text size="sm">Available {hm(t.available_minutes)} in this window</Text>
            </Group>
            <div style={{ display: 'flex', height: 18, borderRadius: 4, overflow: 'hidden' }}>
              {t.segments.map((s, i) => {
                const width =
                  ((new Date(s.end_at).getTime() - new Date(s.start_at).getTime()) / span) * 100;
                return (
                  <Tooltip
                    key={i}
                    label={`${label(s.status)} · ${dateTime(s.start_at)} – ${dateTime(s.end_at)}${s.reference ? ` · ${s.reference}` : ''}`}
                  >
                    <div
                      style={{
                        width: `${Math.max(width, 0.3)}%`,
                        background: `var(--mantine-color-${statusColor(s.status)}-${s.status === 'off_shift' ? 2 : 5})`,
                      }}
                    />
                  </Tooltip>
                );
              })}
            </div>
            <Group justify="space-between">
              {Array.from({ length: 8 }, (_, d) => (
                <Text key={d} size="xs" c="dimmed">
                  {new Date(start + d * 86_400_000).toLocaleDateString(undefined, {
                    weekday: 'short',
                  })}
                </Text>
              ))}
            </Group>
            <Table>
              <Table.Tbody>
                {t.segments
                  .filter((s) => s.status !== 'off_shift')
                  .map((s, i) => (
                    <Table.Tr key={i}>
                      <Table.Td>
                        <WfBadge value={s.status} size="xs" />
                      </Table.Td>
                      <Table.Td>
                        {dateTime(s.start_at)} – {dateTime(s.end_at)}
                      </Table.Td>
                      <Table.Td>{s.reference ?? ''}</Table.Td>
                    </Table.Tr>
                  ))}
              </Table.Tbody>
            </Table>
          </Stack>
        )}
      </QueryState>
    </Card>
  );
}

// -- workstations --------------------------------------------------------------------------------
function WorkstationsTab({
  employee: e,
  canManage,
  open,
}: {
  employee: Employee;
  canManage: boolean;
  open: (m: Modal) => void;
}) {
  const assignments = useEmployeeWorkstations(e.id);
  const { submit } = useRun();
  return (
    <Card withBorder>
      <SectionHeader
        title="Workstation assignments"
        action={
          canManage && (
            <Button size="xs" onClick={() => open('workstation')}>
              Assign workstation
            </Button>
          )
        }
      />
      <QueryState isLoading={assignments.isLoading} error={assignments.error}>
        {(assignments.data ?? []).length === 0 ? (
          <Empty>No workstation assignments.</Empty>
        ) : (
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Workstation</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>From</Table.Th>
                <Table.Th>Until</Table.Th>
                <Table.Th>Qualification</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(assignments.data ?? []).map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td>
                    {a.workstation.code} · {a.workstation.name}
                    {a.work_center && (
                      <Text size="xs" c="dimmed">
                        {a.work_center.name}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>{label(a.assignment_type)}</Table.Td>
                  <Table.Td>{dateTime(a.start_at)}</Table.Td>
                  <Table.Td>{a.end_at ? dateTime(a.end_at) : 'open'}</Table.Td>
                  <Table.Td>
                    <WfBadge value={a.qualification_status} />
                    {a.override_reason && (
                      <Text size="xs" c="dimmed">
                        {a.override_reason}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={a.is_current ? 'active' : a.status} />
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
    </Card>
  );
}

// -- tasks ---------------------------------------------------------------------------------------
function TasksTab({
  employee: e,
  can,
  open,
}: {
  employee: Employee;
  can: (p: string) => boolean;
  open: (m: Modal) => void;
}) {
  const tasks = useEmployeeTasks(e.id);
  return (
    <Card withBorder>
      <SectionHeader
        title="Task assignments"
        action={
          can(P.taskCreate) && (
            <Button size="xs" onClick={() => open('task')}>
              Assign task
            </Button>
          )
        }
      />
      <QueryState isLoading={tasks.isLoading} error={tasks.error}>
        <TaskTable rows={tasks.data ?? []} can={can} />
      </QueryState>
      <PlanningBookings employee={e} />
    </Card>
  );
}

/** Operations a published planning schedule booked the employee for (next 14 days). */
function PlanningBookings({ employee: e }: { employee: Employee }) {
  const navigate = useNavigate();
  const load = useEmployeePlanningLoad(e.id);
  const l = load.data;
  return (
    <Stack gap="xs" mt="lg">
      <Group gap="xs">
        <Text fw={600} size="sm">
          Booked by planning
        </Text>
        {l && (
          <Text size="xs" c="dimmed">
            {Math.round(l.booked_minutes / 6) / 10} h in the next 14 days
          </Text>
        )}
        {l?.has_clashes && <Badge color="orange">clashes</Badge>}
      </Group>
      <QueryState isLoading={load.isLoading} error={load.error}>
        {l && l.bookings.length === 0 ? (
          <Text size="sm" c="dimmed">
            No published schedule books this employee.
          </Text>
        ) : (
          <Table verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Order · operation</Table.Th>
                <Table.Th>Schedule</Table.Th>
                <Table.Th>Skill</Table.Th>
                <Table.Th>From</Table.Th>
                <Table.Th>To</Table.Th>
                <Table.Th>Clashes with</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(l?.bookings ?? []).map((b) => (
                <Table.Tr key={b.id} bg={b.clashes.length ? 'orange.0' : undefined}>
                  <Table.Td>
                    <Anchor
                      size="sm"
                      onClick={() =>
                        void navigate({
                          to: '/production-orders/$orderId',
                          params: { orderId: b.production_order_id },
                        })
                      }
                    >
                      {b.order_number}
                    </Anchor>{' '}
                    · {b.operation_code ?? ''}
                  </Table.Td>
                  <Table.Td>
                    <Anchor
                      size="sm"
                      onClick={() =>
                        void navigate({
                          to: '/planning/schedules/$scheduleId',
                          params: { scheduleId: b.schedule_id },
                        })
                      }
                    >
                      {b.schedule_number} v{b.version_no}
                    </Anchor>
                  </Table.Td>
                  <Table.Td>{b.skill_code ?? '–'}</Table.Td>
                  <Table.Td>{dateTime(b.start_at)}</Table.Td>
                  <Table.Td>{dateTime(b.end_at)}</Table.Td>
                  <Table.Td>
                    {b.clashes.length === 0
                      ? '–'
                      : b.clashes
                          .map(
                            (c) =>
                              `${c.kind === 'absence' ? label(c.label) : `task (${label(c.label)})`} ${dateTime(c.start_at)} – ${dateTime(c.end_at)}`,
                          )
                          .join('; ')}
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

// -- attendance and history ----------------------------------------------------------------------
function AttendanceTab({ employee: e }: { employee: Employee }) {
  const records = useAttendance({ employeeId: e.id, from: isoDay(-30), to: isoDay() });
  return (
    <QueryState isLoading={records.isLoading} error={records.error}>
      <AttendanceTable rows={records.data ?? []} />
    </QueryState>
  );
}

function HistoryTab({ employee: e }: { employee: Employee }) {
  const history = useEmployeeHistory(e.id, true);
  return (
    <HistoryTable transitions={history.data} isLoading={history.isLoading} error={history.error} />
  );
}
