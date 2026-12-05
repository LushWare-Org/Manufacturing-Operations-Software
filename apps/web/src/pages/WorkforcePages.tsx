/**
 * Workforce Management (docs/DEV_SECTIONS/D-workforce-management.md §6): dashboard, employee
 * registry, qualifications, settings and the operator's "My work" screen.
 */
import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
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
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import {
  CategoryKind,
  CertificationValidity,
  EmploymentStatus,
  EmploymentType,
  OvertimeBasis,
  RequirementTargetType,
  RequirementType,
  AssignmentRole,
  WORKFORCE_CATALOG_KINDS,
  type TaskAssignment,
  type WorkforceCatalogEntry,
  type WorkforceCatalogKind,
  type WorkforceRequirement,
  type WorkingTimePolicy,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { useMachineCategories, useMachines } from '../api/machines';
import { useWorkOrders } from '../api/production';
import { useSession } from '../api/session';
import {
  CATALOG_PATHS,
  useCatalog,
  useCertifications,
  useEmployees,
  useExpiringCertifications,
  useMyWork,
  usePolicies,
  useRequirements,
  useSkillMatrix,
  useWorkforceDashboard,
} from '../api/workforce';
import { PlantPicker, WorkCenterPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  CatalogPicker,
  EmployeeLink,
  DepartmentSelect,
  Empty,
  FormModal,
  PlantName,
  Stat,
  WfBadge,
  dateTime,
  hm,
  isoDay,
  label,
  time,
  useRun,
  type FieldSpec,
  type FieldValues,
} from '../components/WorkforceParts';

const P = {
  employeeCreate: 'workforce.employee.create',
  catalog: 'workforce.catalog.manage',
  requirement: 'workforce.requirement.manage',
  policy: 'workforce.shift.manage',
} as const;

function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

// -- dashboard -----------------------------------------------------------------------------------
export function WorkforceDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const dashboard = useWorkforceDashboard({ siteId, departmentId, categoryId });
  const d = dashboard.data;
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Workforce</Title>
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          <DepartmentSelect value={departmentId} onChange={setDepartmentId} />
          <CatalogPicker
            kind="employee_category"
            label="Category"
            placeholder="All categories"
            value={categoryId}
            onChange={setCategoryId}
          />
        </Group>
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Stat
                label="Employees"
                value={d.total_employees}
                hint={`${d.active_employees} active`}
              />
              <Stat label="Operators" value={d.operators} hint={`${d.technicians} technicians`} />
              <Stat label="On shift now" value={d.on_shift_now} color="blue" />
              <Stat label="Available now" value={d.available_now} color="teal" />
              <Stat label="On tasks" value={d.on_tasks_now} color="violet" />
              <Stat
                label="Absent today"
                value={d.absent_today}
                color={d.absent_today ? 'red' : undefined}
              />
              <Stat label="On leave" value={d.on_leave_now} color="orange" />
              <Stat
                label="Expired certificates"
                value={d.expired_certifications}
                color={d.expired_certifications ? 'red' : undefined}
              />
              <Stat
                label="Expiring certificates"
                value={d.expiring_certifications}
                color={d.expiring_certifications ? 'yellow.8' : undefined}
              />
              <Stat
                label="Attendance exceptions"
                value={d.attendance_exceptions_today}
                hint="today"
                color={d.attendance_exceptions_today ? 'orange' : undefined}
              />
              <Stat label="Adjustments to decide" value={d.pending_adjustments} />
              <Stat label="Leave requests" value={d.pending_availability_requests} />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2, lg: 4 }}>
              {(
                [
                  ['By department', d.by_department],
                  ['By plant', d.by_plant],
                  ['By shift today', d.by_shift_today],
                  ['Status now', d.by_status],
                ] as const
              ).map(([title, buckets]) => (
                <Card withBorder key={title}>
                  <Text fw={600} mb="xs">
                    {title}
                  </Text>
                  {buckets.length === 0 && <Empty>No data</Empty>}
                  {buckets.map((b) => (
                    <Group key={b.key} justify="space-between">
                      <Text size="sm">{title === 'Status now' ? label(b.label) : b.label}</Text>
                      <Text size="sm" fw={600}>
                        {b.count}
                      </Text>
                    </Group>
                  ))}
                </Card>
              ))}
            </SimpleGrid>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Current allocation
              </Text>
              {d.allocation.length === 0 ? (
                <Empty>Nobody is on shift or on a task right now.</Empty>
              ) : (
                <Table.ScrollContainer minWidth={600}>
                  <Table striped>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Employee</Table.Th>
                        <Table.Th>Status</Table.Th>
                        <Table.Th>Shift</Table.Th>
                        <Table.Th>Task</Table.Th>
                        <Table.Th>Workstation</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {d.allocation.map((a) => (
                        <Table.Tr key={a.employee.id}>
                          <Table.Td>
                            <EmployeeLink employee={a.employee} />
                          </Table.Td>
                          <Table.Td>
                            <WfBadge value={a.status} />
                          </Table.Td>
                          <Table.Td>{a.shift_code ?? '–'}</Table.Td>
                          <Table.Td>{a.task ?? '–'}</Table.Td>
                          <Table.Td>{a.workstation ?? '–'}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Table.ScrollContainer>
              )}
            </Card>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- employee registry ---------------------------------------------------------------------------
export function EmployeesPage() {
  const access = useAccess();
  const navigate = useNavigate();
  const [siteId, setSiteId] = usePlantFilter();
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 250);
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>('onboarding,active,inactive');
  const [categoryKind, setCategoryKind] = useState<string | null>(null);
  const [jobTitleId, setJobTitleId] = useState<string | null>(null);
  const [skillId, setSkillId] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const employees = useEmployees({
    q,
    siteId,
    departmentId,
    status,
    categoryKind,
    jobTitleId,
    skillId,
  });
  const rows = employees.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Employees</Title>
        {access.canAny(P.employeeCreate) && (
          <Button onClick={() => setRegistering(true)}>Register employee</Button>
        )}
      </Group>
      <Group align="flex-end">
        <TextInput
          label="Search"
          placeholder="Name, number, e-mail"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <DepartmentSelect value={departmentId} onChange={setDepartmentId} />
        <Select
          label="Status"
          clearable
          placeholder="Any status"
          data={[
            { value: 'onboarding,active,inactive', label: 'Current' },
            ...EmploymentStatus.options.map((s) => ({ value: s, label: label(s) })),
          ]}
          value={status}
          onChange={setStatus}
        />
        <Select
          label="Category"
          clearable
          placeholder="Any"
          data={CategoryKind.options.map((c) => ({ value: c, label: label(c) }))}
          value={categoryKind}
          onChange={setCategoryKind}
        />
        <CatalogPicker
          kind="job_title"
          label="Job title"
          placeholder="Any"
          value={jobTitleId}
          onChange={setJobTitleId}
        />
        <CatalogPicker
          kind="skill"
          label="Has skill"
          placeholder="Any"
          value={skillId}
          onChange={setSkillId}
        />
      </Group>
      <QueryState isLoading={employees.isLoading} error={employees.error}>
        <Table.ScrollContainer minWidth={800}>
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Job title</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Department</Table.Th>
                <Table.Th>Plants</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((e) => (
                <Table.Tr
                  key={e.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/workforce/employees/$employeeId',
                      params: { employeeId: e.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{e.employee_number}</Table.Td>
                  <Table.Td>
                    <Text size="sm" fw={500}>
                      {e.display_name}
                    </Text>
                    {e.work_email && (
                      <Text size="xs" c="dimmed">
                        {e.work_email}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>{e.job_title?.name ?? '–'}</Table.Td>
                  <Table.Td>{e.category ? `${e.category.name}` : '–'}</Table.Td>
                  <Table.Td>{e.department?.name ?? '–'}</Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {e.sites
                        .filter((s) => s.status === 'active')
                        .map((s) => (
                          <Badge
                            key={s.site_id}
                            variant={s.is_primary ? 'filled' : 'outline'}
                            size="sm"
                            radius="sm"
                          >
                            {s.code}
                          </Badge>
                        ))}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={e.employment_status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
        {rows.length === 0 && <Empty>No employee matches the filters.</Empty>}
        {employees.hasNextPage && (
          <Button
            variant="default"
            loading={employees.isFetchingNextPage}
            onClick={() => void employees.fetchNextPage()}
          >
            Load more
          </Button>
        )}
      </QueryState>
      {registering && <RegisterEmployeeModal onClose={() => setRegistering(false)} />}
    </Stack>
  );
}

function RegisterEmployeeModal({ onClose }: { onClose: () => void }) {
  const { submit } = useRun();
  const navigate = useNavigate();
  const session = useSession();
  const fields: FieldSpec[] = [
    { name: 'first_name', label: 'First name', kind: 'text', required: true },
    { name: 'last_name', label: 'Last name', kind: 'text', required: true },
    { name: 'preferred_name', label: 'Preferred name', kind: 'text' },
    {
      name: 'employee_number',
      label: 'Employee number',
      kind: 'text',
      description: 'Generated (EMP-000001) when left empty',
    },
    {
      name: 'primary_site_id',
      label: 'Primary plant',
      kind: 'custom',
      render: (v, set, error) => (
        <PlantPicker
          label="Primary plant"
          withAsterisk
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    {
      name: 'department_id',
      label: 'Department',
      kind: 'custom',
      render: (v, set) => (
        <DepartmentSelect value={(v as string) ?? null} onChange={set} placeholder="None" />
      ),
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
      name: 'employment_type',
      label: 'Employment type',
      kind: 'select',
      data: EmploymentType.options,
    },
    {
      name: 'initial_status',
      label: 'Initial status',
      kind: 'select',
      data: ['active', 'onboarding'],
    },
    { name: 'employment_start_date', label: 'Start date', kind: 'date', required: true },
    { name: 'work_email', label: 'Work e-mail', kind: 'text' },
    { name: 'work_phone', label: 'Work phone', kind: 'text' },
  ];
  return (
    <FormModal
      title="Register employee"
      submitLabel="Register"
      fields={fields}
      initial={{
        employment_type: 'full_time',
        initial_status: 'active',
        employment_start_date: isoDay(),
        primary_site_id: session.siteId || null,
      }}
      onSubmit={async (v) => {
        const created = (await submit({ path: '/employees', body: v }, 'Employee registered')) as {
          id: string;
        };
        void navigate({
          to: '/workforce/employees/$employeeId',
          params: { employeeId: created.id },
        });
      }}
      onClose={onClose}
    />
  );
}

// -- qualifications ------------------------------------------------------------------------------
export function QualificationsPage() {
  return (
    <Stack>
      <Title order={2}>Qualifications</Title>
      <Tabs defaultValue="matrix" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="matrix">Skill matrix</Tabs.Tab>
          <Tabs.Tab value="certificates">All certificates</Tabs.Tab>
          <Tabs.Tab value="expiry">Certificate expiry</Tabs.Tab>
          <Tabs.Tab value="requirements">Requirements</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="matrix" pt="md">
          <SkillMatrixPanel />
        </Tabs.Panel>
        <Tabs.Panel value="certificates" pt="md">
          <CertificatesPanel />
        </Tabs.Panel>
        <Tabs.Panel value="expiry" pt="md">
          <ExpiryPanel />
        </Tabs.Panel>
        <Tabs.Panel value="requirements" pt="md">
          <RequirementsPanel />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function SkillMatrixPanel() {
  const [siteId, setSiteId] = usePlantFilter();
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [skillCategoryId, setSkillCategoryId] = useState<string | null>(null);
  const matrix = useSkillMatrix({ siteId, departmentId, skillCategoryId });
  const m = matrix.data;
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
        <DepartmentSelect value={departmentId} onChange={setDepartmentId} />
        <CatalogPicker
          kind="skill_category"
          label="Skill category"
          placeholder="All"
          value={skillCategoryId}
          onChange={setSkillCategoryId}
        />
      </Group>
      <QueryState isLoading={matrix.isLoading} error={matrix.error}>
        {m && m.rows.length > 0 ? (
          <Table.ScrollContainer minWidth={300 + m.skills.length * 90}>
            <Table withColumnBorders striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Employee</Table.Th>
                  {m.skills.map((s) => (
                    <Table.Th key={s.id} ta="center">
                      <Tooltip label={s.name}>
                        <Text size="xs" fw={600}>
                          {s.code}
                        </Text>
                      </Tooltip>
                    </Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {m.rows.map((r) => (
                  <Table.Tr key={r.employee.id}>
                    <Table.Td>
                      <EmployeeLink employee={r.employee} />
                    </Table.Td>
                    {m.skills.map((s) => {
                      const cell = r.skills[s.id];
                      return (
                        <Table.Td key={s.id} ta="center">
                          {cell ? (
                            <Tooltip
                              label={`${cell.level_name}${cell.is_valid ? '' : ' (not valid)'}`}
                            >
                              <Badge
                                variant={cell.is_valid ? 'filled' : 'outline'}
                                color={
                                  cell.is_valid
                                    ? cell.level_rank >= s.max_rank
                                      ? 'teal'
                                      : 'blue'
                                    : 'orange'
                                }
                                radius="sm"
                              >
                                {cell.level_rank}/{s.max_rank}
                              </Badge>
                            </Tooltip>
                          ) : (
                            <Text size="xs" c="dimmed">
                              ·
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
        ) : (
          <Empty>No employees or skills for these filters.</Empty>
        )}
      </QueryState>
    </Stack>
  );
}

function CertificatesPanel() {
  const [siteId, setSiteId] = usePlantFilter();
  const [typeId, setTypeId] = useState<string | null>(null);
  const [validity, setValidity] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const certs = useCertifications({ siteId, typeId, validity, history });
  const rows = certs.data ?? [];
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
        <CatalogPicker
          kind="certification_type"
          label="Certificate type"
          placeholder="All types"
          value={typeId}
          onChange={setTypeId}
        />
        <Select
          label="Validity"
          clearable
          placeholder="Any"
          data={CertificationValidity.options.map((v) => ({ value: v, label: label(v) }))}
          value={validity}
          onChange={setValidity}
        />
        <Switch
          label="Include renewed / revoked"
          checked={history}
          onChange={(e) => setHistory(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={certs.isLoading} error={certs.error}>
        {rows.length === 0 ? (
          <Empty>No certificates match the filters.</Empty>
        ) : (
          <Table.ScrollContainer minWidth={800}>
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Employee</Table.Th>
                  <Table.Th>Certificate</Table.Th>
                  <Table.Th>Number</Table.Th>
                  <Table.Th>Issued</Table.Th>
                  <Table.Th>Expires</Table.Th>
                  <Table.Th>Verification</Table.Th>
                  <Table.Th>Validity</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((c) => (
                  <Table.Tr key={c.id}>
                    <Table.Td>
                      <EmployeeLink employee={c.employee} />
                    </Table.Td>
                    <Table.Td>{c.certification_type.name}</Table.Td>
                    <Table.Td>{c.certificate_number ?? '–'}</Table.Td>
                    <Table.Td>{c.issued_on}</Table.Td>
                    <Table.Td>{c.expires_on ?? 'no expiry'}</Table.Td>
                    <Table.Td>
                      <WfBadge
                        value={
                          c.verification_status === 'verified' ? 'valid' : c.verification_status
                        }
                      />
                    </Table.Td>
                    <Table.Td>
                      <WfBadge value={c.validity} />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
    </Stack>
  );
}

function ExpiryPanel() {
  const [siteId, setSiteId] = usePlantFilter();
  const [days, setDays] = useState('30');
  const certs = useExpiringCertifications(Number(days), siteId);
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
        <SegmentedControl
          value={days}
          onChange={setDays}
          data={[
            { value: '14', label: '14 days' },
            { value: '30', label: '30 days' },
            { value: '60', label: '60 days' },
            { value: '90', label: '90 days' },
          ]}
        />
      </Group>
      <QueryState isLoading={certs.isLoading} error={certs.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Employee</Table.Th>
              <Table.Th>Certificate</Table.Th>
              <Table.Th>Number</Table.Th>
              <Table.Th>Expires</Table.Th>
              <Table.Th>Validity</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(certs.data ?? []).map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td>
                  <EmployeeLink employee={c.employee} />
                </Table.Td>
                <Table.Td>{c.certification_type.name}</Table.Td>
                <Table.Td>{c.certificate_number ?? '–'}</Table.Td>
                <Table.Td>
                  {c.expires_on ?? '–'}
                  {c.days_to_expiry !== null && (
                    <Text span size="xs" c={c.days_to_expiry < 0 ? 'red' : 'dimmed'}>
                      {' '}
                      (
                      {c.days_to_expiry < 0
                        ? `${-c.days_to_expiry} days ago`
                        : `in ${c.days_to_expiry} days`}
                      )
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>
                  <WfBadge value={c.validity} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {(certs.data ?? []).length === 0 && <Empty>No certificate expires in this window.</Empty>}
      </QueryState>
    </Stack>
  );
}

/** Picker for a requirement / qualification target; plain id entry for the less common kinds. */
export function TargetPicker({
  targetType,
  siteId,
  value,
  onChange,
  error,
}: {
  targetType: string | null;
  siteId: string | null;
  value: string | null;
  onChange: (v: string | null) => void;
  error?: string;
}) {
  if (targetType === 'workstation')
    return (
      <WorkstationPicker
        label="Workstation"
        siteId={siteId}
        value={value}
        onChange={onChange}
        error={error}
      />
    );
  if (targetType === 'work_center')
    return (
      <WorkCenterPicker
        label="Work center"
        siteId={siteId}
        value={value}
        onChange={onChange}
        error={error}
      />
    );
  const props = { siteId, value, onChange, error };
  if (targetType === 'machine') return <MachineTarget {...props} />;
  if (targetType === 'machine_category') return <MachineCategoryTarget {...props} />;
  if (targetType === 'work_order') return <WorkOrderTarget {...props} />;
  if (targetType === 'production_operation') return <OperationTarget {...props} />;
  return null;
}

interface TargetProps {
  siteId: string | null;
  value: string | null;
  onChange: (v: string | null) => void;
  error?: string;
}

function MachineTarget({ siteId, ...props }: TargetProps) {
  const machines = useMachines({ siteId });
  return (
    <Select
      label="Machine"
      searchable
      {...props}
      data={(machines.data ?? []).map((m) => ({
        value: m.id,
        label: `${m.machine_code} · ${m.name}`,
      }))}
    />
  );
}

function MachineCategoryTarget({ siteId: _siteId, ...props }: TargetProps) {
  const categories = useMachineCategories('active');
  return (
    <Select
      label="Machine category"
      searchable
      {...props}
      data={(categories.data ?? []).map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

/** Open work orders of the plant; operations are taken from them (each carries its operation). */
function useOpenWorkOrders(siteId: string | null) {
  const orders = useWorkOrders({ siteId });
  return (orders.data?.items ?? []).filter(
    (w) => !['completed', 'cancelled', 'closed'].includes(w.status),
  );
}

function WorkOrderTarget({ siteId, ...props }: TargetProps) {
  const open = useOpenWorkOrders(siteId);
  return (
    <Select
      label="Work order"
      searchable
      {...props}
      data={open.map((w) => ({
        value: w.id,
        label: `${w.work_order_number} · ${w.operation_name} · ${w.item.code}`,
      }))}
    />
  );
}

function OperationTarget({ siteId, ...props }: TargetProps) {
  const open = useOpenWorkOrders(siteId);
  const operations = new Map<string, string>();
  for (const w of open)
    operations.set(w.operation_id, `${w.order_number} · ${w.operation_code} ${w.operation_name}`);
  return (
    <Select
      label="Production operation"
      description="Operations of open work orders in this plant"
      searchable
      {...props}
      data={[...operations].map(([value, label]) => ({ value, label }))}
    />
  );
}

function RequirementsPanel() {
  const access = useAccess();
  const [siteId, setSiteId] = usePlantFilter();
  const [targetType, setTargetType] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<WorkforceRequirement | null>(null);
  const requirements = useRequirements({ siteId, targetType });
  const { submit } = useRun();
  const canManage = access.canAny(P.requirement);
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          <Select
            label="Target"
            clearable
            placeholder="Any"
            data={RequirementTargetType.options.map((t) => ({ value: t, label: label(t) }))}
            value={targetType}
            onChange={setTargetType}
          />
        </Group>
        {canManage && <Button onClick={() => setCreating(true)}>Add requirement</Button>}
      </Group>
      <QueryState isLoading={requirements.isLoading} error={requirements.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Target</Table.Th>
              <Table.Th>Requirement</Table.Th>
              <Table.Th>Role</Table.Th>
              <Table.Th>Mandatory</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(requirements.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td>
                  <Text size="sm">{r.target_label}</Text>
                  <Text size="xs" c="dimmed">
                    {label(r.target_type)}
                  </Text>
                </Table.Td>
                <Table.Td>
                  {r.requirement_type === 'skill' &&
                    `${r.skill?.name ?? '?'} ≥ ${r.min_level_name ?? r.min_level_rank}`}
                  {r.requirement_type === 'certification' &&
                    `Certificate: ${r.certification_type?.name ?? '?'}`}
                  {r.requirement_type === 'headcount' && `${r.quantity ?? 1} people`}
                </Table.Td>
                <Table.Td>{r.assignment_role ? label(r.assignment_role) : 'any'}</Table.Td>
                <Table.Td>{r.is_mandatory ? 'yes' : 'advisory'}</Table.Td>
                <Table.Td>
                  <WfBadge value={r.status} />
                </Table.Td>
                <Table.Td>
                  {canManage && (
                    <Group gap="xs" justify="flex-end" wrap="nowrap">
                      <Button size="xs" variant="default" onClick={() => setEditing(r)}>
                        Edit
                      </Button>
                      <ActionBar
                        actions={[r.status === 'active' ? 'deactivate' : 'activate']}
                        onAction={(action, reason) =>
                          submit(
                            {
                              path: `/requirements/${r.id}/${action}`,
                              body: { reason },
                              version: r.version,
                            },
                            'Requirement updated',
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
        {(requirements.data ?? []).length === 0 && <Empty>No requirements defined.</Empty>}
      </QueryState>
      {creating && <RequirementModal onClose={() => setCreating(false)} />}
      {editing && (
        <FormModal
          title={`Edit requirement · ${editing.target_label}`}
          fields={[
            ...(editing.requirement_type === 'skill'
              ? ([
                  {
                    name: 'min_level_rank',
                    label: 'Minimum level (rank)',
                    kind: 'number',
                    min: 1,
                    max: 20,
                  },
                ] satisfies FieldSpec[])
              : []),
            ...(editing.requirement_type === 'headcount'
              ? ([
                  { name: 'quantity', label: 'People needed', kind: 'number', min: 1, max: 100 },
                ] satisfies FieldSpec[])
              : []),
            {
              name: 'assignment_role',
              label: 'Applies to role',
              kind: 'select',
              data: AssignmentRole.options,
              clearable: true,
            },
            {
              name: 'is_mandatory',
              label: 'Mandatory (blocks unqualified assignments)',
              kind: 'switch',
            },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          initial={{
            min_level_rank: editing.min_level_rank ?? undefined,
            quantity: editing.quantity ?? undefined,
            assignment_role: editing.assignment_role,
            is_mandatory: editing.is_mandatory,
            notes: editing.notes ?? '',
          }}
          onSubmit={(v) => {
            const body = { ...v };
            if (editing.requirement_type !== 'skill') delete body.min_level_rank;
            if (editing.requirement_type !== 'headcount') delete body.quantity;
            return submit(
              {
                path: `/requirements/${editing.id}`,
                method: 'PATCH',
                body,
                version: editing.version,
              },
              'Requirement saved',
            );
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

function RequirementModal({ onClose }: { onClose: () => void }) {
  const { submit } = useRun();
  const session = useSession();
  const [values, setValues] = useState<{
    site: string | null;
    type: string | null;
    req: string | null;
  }>({
    site: session.siteId || null,
    type: 'workstation',
    req: 'skill',
  });
  const fields: FieldSpec[] = [
    {
      name: 'site_id',
      label: 'Plant',
      kind: 'custom',
      render: (v, set) => (
        <PlantPicker
          label="Plant"
          value={(v as string) ?? null}
          onChange={(x) => {
            set(x);
            setValues((s) => ({ ...s, site: x }));
          }}
        />
      ),
    },
    {
      name: 'target_type',
      label: 'Target type',
      kind: 'custom',
      render: (v, set) => (
        <Select
          label="Target type"
          data={RequirementTargetType.options.map((t) => ({ value: t, label: label(t) }))}
          value={(v as string) ?? null}
          onChange={(x) => {
            set(x);
            setValues((s) => ({ ...s, type: x }));
          }}
        />
      ),
    },
    {
      name: 'target_id',
      label: 'Target',
      kind: 'custom',
      render: (v, set, error) => (
        <TargetPicker
          targetType={values.type}
          siteId={values.site}
          value={(v as string) ?? null}
          onChange={set}
          error={error}
        />
      ),
    },
    {
      name: 'requirement_type',
      label: 'Requirement',
      kind: 'custom',
      render: (v, set) => (
        <Select
          label="Requirement"
          data={RequirementType.options.map((t) => ({ value: t, label: label(t) }))}
          value={(v as string) ?? null}
          onChange={(x) => {
            set(x);
            setValues((s) => ({ ...s, req: x }));
          }}
        />
      ),
    },
    ...(values.req === 'skill'
      ? ([
          {
            name: 'skill_id',
            label: 'Skill',
            kind: 'custom',
            render: (v, set, error) => (
              <CatalogPicker
                kind="skill"
                label="Skill"
                value={(v as string) ?? null}
                onChange={set}
                error={error}
              />
            ),
          },
          {
            name: 'min_level_rank',
            label: 'Minimum level (rank)',
            kind: 'number',
            min: 1,
            max: 20,
          },
        ] satisfies FieldSpec[])
      : []),
    ...(values.req === 'certification'
      ? ([
          {
            name: 'certification_type_id',
            label: 'Certificate',
            kind: 'custom',
            render: (v, set, error) => (
              <CatalogPicker
                kind="certification_type"
                label="Certificate"
                value={(v as string) ?? null}
                onChange={set}
                error={error}
              />
            ),
          },
        ] satisfies FieldSpec[])
      : []),
    ...(values.req === 'headcount'
      ? ([
          { name: 'quantity', label: 'People needed', kind: 'number', min: 1, max: 100 },
        ] satisfies FieldSpec[])
      : []),
    {
      name: 'assignment_role',
      label: 'Applies to role',
      kind: 'select',
      data: AssignmentRole.options,
      clearable: true,
    },
    { name: 'is_mandatory', label: 'Mandatory (blocks unqualified assignments)', kind: 'switch' },
    { name: 'notes', label: 'Notes', kind: 'textarea' },
  ];
  return (
    <FormModal
      title="Add requirement"
      fields={fields}
      initial={{
        site_id: values.site,
        target_type: 'workstation',
        requirement_type: 'skill',
        min_level_rank: 1,
        is_mandatory: true,
      }}
      onSubmit={(v) => {
        const body: FieldValues = { ...v };
        if (v.requirement_type !== 'skill') {
          delete body.skill_id;
          delete body.min_level_rank;
        }
        if (v.requirement_type !== 'certification') delete body.certification_type_id;
        if (v.requirement_type !== 'headcount') delete body.quantity;
        return submit({ path: '/requirements', body }, 'Requirement added');
      }}
      onClose={onClose}
    />
  );
}

// -- settings: catalogs and policies -------------------------------------------------------------
const CATALOG_LABELS: Record<WorkforceCatalogKind, string> = {
  job_title: 'Job titles',
  employee_category: 'Employee categories',
  skill_category: 'Skill categories',
  proficiency_scale: 'Proficiency scales',
  skill: 'Skills',
  certification_type: 'Certificate types',
};

export function WorkforceSettingsPage() {
  const access = useAccess();
  return (
    <Stack>
      <Title order={2}>Workforce settings</Title>
      <Tabs defaultValue="job_title" keepMounted={false}>
        <Tabs.List>
          {WORKFORCE_CATALOG_KINDS.map((k) => (
            <Tabs.Tab key={k} value={k}>
              {CATALOG_LABELS[k]}
            </Tabs.Tab>
          ))}
          <Tabs.Tab value="policies">Working-time policies</Tabs.Tab>
        </Tabs.List>
        {WORKFORCE_CATALOG_KINDS.map((k) => (
          <Tabs.Panel key={k} value={k} pt="md">
            <CatalogPanel kind={k} canManage={access.canAny(P.catalog)} />
          </Tabs.Panel>
        ))}
        <Tabs.Panel value="policies" pt="md">
          <PoliciesPanel canManage={access.canAny(P.policy)} />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

/** "1 BAS Basic" per line → proficiency levels (rank = line number when omitted). */
function parseLevels(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line, i) => {
      const parts = line.split(/\s+/);
      const ranked = /^\d+$/.test(parts[0] ?? '');
      const rank = ranked ? Number(parts.shift()) : i + 1;
      const code = parts.shift() ?? '';
      return { rank, code, name: parts.join(' ') || code };
    });
}

function CatalogModal({
  kind,
  entry,
  onClose,
}: {
  kind: WorkforceCatalogKind;
  entry: WorkforceCatalogEntry | null;
  onClose: () => void;
}) {
  const { submit } = useRun();
  const fields: FieldSpec[] = [
    ...(entry
      ? []
      : ([{ name: 'code', label: 'Code', kind: 'text', required: true }] satisfies FieldSpec[])),
    { name: 'name', label: 'Name', kind: 'text', required: true },
    { name: 'description', label: 'Description', kind: 'textarea' },
  ];
  if (kind === 'employee_category')
    fields.push({
      name: 'category_kind',
      label: 'Kind',
      kind: 'select',
      data: CategoryKind.options,
    });
  if (kind === 'skill') {
    fields.push({
      name: 'skill_category_id',
      label: 'Skill category',
      kind: 'custom',
      render: (v, set) => (
        <CatalogPicker
          kind="skill_category"
          label="Skill category"
          value={(v as string) ?? null}
          onChange={set}
        />
      ),
    });
    if (!entry)
      fields.push({
        name: 'proficiency_scale_id',
        label: 'Proficiency scale',
        kind: 'custom',
        render: (v, set, error) => (
          <CatalogPicker
            kind="proficiency_scale"
            label="Proficiency scale"
            withAsterisk
            value={(v as string) ?? null}
            onChange={set}
            error={error}
          />
        ),
      });
    fields.push({
      name: 'reassessment_months',
      label: 'Reassess every (months)',
      kind: 'number',
      min: 1,
      max: 120,
    });
  }
  if (kind === 'certification_type') {
    fields.push(
      { name: 'issuing_authority', label: 'Issuing authority', kind: 'text' },
      { name: 'validity_months', label: 'Valid for (months)', kind: 'number', min: 1, max: 240 },
      {
        name: 'renewal_warning_days',
        label: 'Warn before expiry (days)',
        kind: 'number',
        min: 0,
        max: 365,
      },
    );
  }
  if (kind === 'proficiency_scale')
    fields.push({
      name: 'levels_text',
      label: 'Levels',
      kind: 'textarea',
      required: true,
      description: 'One per line, lowest first: "rank CODE Name", e.g. "1 BAS Basic"',
    });
  const initial: FieldValues = entry
    ? {
        name: entry.name,
        description: entry.description ?? '',
        category_kind: entry.category_kind ?? null,
        skill_category_id: entry.skill_category_id ?? null,
        reassessment_months: entry.reassessment_months ?? undefined,
        issuing_authority: entry.issuing_authority ?? '',
        validity_months: entry.validity_months ?? undefined,
        renewal_warning_days: entry.renewal_warning_days ?? undefined,
        levels_text: (entry.levels ?? []).map((l) => `${l.rank} ${l.code} ${l.name}`).join('\n'),
      }
    : {
        category_kind: 'operator',
        renewal_warning_days: 30,
        levels_text: '1 BAS Basic\n2 IND Independent\n3 EXP Expert\n4 TRN Trainer',
      };
  return (
    <FormModal
      title={
        entry ? `Edit ${entry.code}` : `New ${CATALOG_LABELS[kind].toLowerCase().replace(/s$/, '')}`
      }
      fields={fields}
      initial={initial}
      onSubmit={(v) => {
        const body: FieldValues = {};
        for (const f of fields)
          if (f.name !== 'levels_text' && f.name in v) body[f.name] = v[f.name];
        if (kind === 'proficiency_scale') body.levels = parseLevels(String(v.levels_text ?? ''));
        const path = `/${CATALOG_PATHS[kind]}`;
        return entry
          ? submit(
              { path: `${path}/${entry.id}`, method: 'PATCH', body, version: entry.version },
              `${entry.code} saved`,
            )
          : submit({ path, body }, `${String(v.code)} created`);
      }}
      onClose={onClose}
    />
  );
}

function CatalogPanel({ kind, canManage }: { kind: WorkforceCatalogKind; canManage: boolean }) {
  const entries = useCatalog(kind);
  const { submit } = useRun();
  const [editing, setEditing] = useState<WorkforceCatalogEntry | 'new' | null>(null);
  return (
    <Stack>
      {canManage && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add
          </Button>
        </Group>
      )}
      <QueryState isLoading={entries.isLoading} error={entries.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Code</Table.Th>
              <Table.Th>Name</Table.Th>
              <Table.Th>Details</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(entries.data?.items ?? []).map((e) => (
              <Table.Tr key={e.id}>
                <Table.Td ff="monospace">{e.code}</Table.Td>
                <Table.Td>{e.name}</Table.Td>
                <Table.Td>
                  <Text size="xs" c="dimmed">
                    {kind === 'employee_category' && e.category_kind && label(e.category_kind)}
                    {kind === 'skill' &&
                      [
                        e.skill_category_name,
                        e.reassessment_months ? `reassess ${e.reassessment_months} mo` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    {kind === 'certification_type' &&
                      [
                        e.issuing_authority,
                        e.validity_months ? `valid ${e.validity_months} mo` : 'no expiry',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    {kind === 'proficiency_scale' &&
                      (e.levels ?? []).map((l) => `${l.rank} ${l.name}`).join(' → ')}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <WfBadge value={e.status} />
                </Table.Td>
                <Table.Td>
                  {canManage && (
                    <Group gap="xs" justify="flex-end">
                      <Button size="xs" variant="default" onClick={() => setEditing(e)}>
                        Edit
                      </Button>
                      <ActionBar
                        actions={[e.status === 'active' ? 'deactivate' : 'activate']}
                        onAction={(action, reason) =>
                          submit(
                            {
                              path: `/${CATALOG_PATHS[kind]}/${e.id}/${action}`,
                              body: { reason },
                              version: e.version,
                            },
                            `${e.code} ${action}d`,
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
        {(entries.data?.items ?? []).length === 0 && <Empty>Nothing defined yet.</Empty>}
      </QueryState>
      {editing && (
        <CatalogModal
          kind={kind}
          entry={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

const POLICY_FIELDS: FieldSpec[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true },
  { name: 'overtime_basis', label: 'Overtime basis', kind: 'select', data: OvertimeBasis.options },
  {
    name: 'daily_regular_minutes',
    label: 'Regular minutes per day',
    kind: 'number',
    min: 0,
    max: 1440,
  },
  {
    name: 'weekly_regular_minutes',
    label: 'Regular minutes per week',
    kind: 'number',
    min: 0,
    max: 10080,
  },
  { name: 'night_start', label: 'Night starts', kind: 'time' },
  { name: 'night_end', label: 'Night ends', kind: 'time' },
  { name: 'late_grace_minutes', label: 'Late grace (min)', kind: 'number', min: 0, max: 120 },
  {
    name: 'early_leave_grace_minutes',
    label: 'Early-leave grace (min)',
    kind: 'number',
    min: 0,
    max: 120,
  },
  {
    name: 'clock_in_window_minutes',
    label: 'Clock-in window before shift (min)',
    kind: 'number',
    min: 0,
    max: 720,
  },
  {
    name: 'clock_out_window_minutes',
    label: 'Clock-out window after shift (min)',
    kind: 'number',
    min: 0,
    max: 720,
  },
  {
    name: 'missing_clock_out_after_minutes',
    label: 'Missing clock-out after (min)',
    kind: 'number',
    min: 0,
    max: 1440,
  },
  { name: 'rounding_minutes', label: 'Rounding (min)', kind: 'number', min: 0, max: 30 },
  { name: 'self_clock_allowed', label: 'Employees may clock themselves in/out', kind: 'switch' },
];

function PoliciesPanel({ canManage }: { canManage: boolean }) {
  const policies = usePolicies();
  const { submit } = useRun();
  const [editing, setEditing] = useState<WorkingTimePolicy | 'new' | null>(null);
  const editingPolicy = editing === 'new' ? null : editing;
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        A plant policy overrides the organization default (the policy without a plant).
      </Text>
      {canManage && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add policy
          </Button>
        </Group>
      )}
      <QueryState isLoading={policies.isLoading} error={policies.error}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Code</Table.Th>
              <Table.Th>Scope</Table.Th>
              <Table.Th>Overtime</Table.Th>
              <Table.Th>Night</Table.Th>
              <Table.Th>Grace</Table.Th>
              <Table.Th>Self clock</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(policies.data ?? []).map((p) => (
              <Table.Tr key={p.id}>
                <Table.Td>
                  <Text size="sm" ff="monospace">
                    {p.code}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {p.name}
                  </Text>
                </Table.Td>
                <Table.Td>
                  {p.site_id ? <PlantName siteId={p.site_id} /> : 'Organization default'}
                </Table.Td>
                <Table.Td>
                  {label(p.overtime_basis)}
                  {p.overtime_basis === 'daily' && ` > ${hm(p.daily_regular_minutes)}`}
                </Table.Td>
                <Table.Td>
                  {p.night_start}–{p.night_end}
                </Table.Td>
                <Table.Td>
                  {p.late_grace_minutes}/{p.early_leave_grace_minutes} min
                </Table.Td>
                <Table.Td>{p.self_clock_allowed ? 'yes' : 'no'}</Table.Td>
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
                              path: `/working-time-policies/${p.id}/${action}`,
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
        {(policies.data ?? []).length === 0 && (
          <Empty>No policy: built-in defaults apply (shift-based overtime, 5 min grace).</Empty>
        )}
      </QueryState>
      {editing && (
        <FormModal
          title={editingPolicy ? `Edit ${editingPolicy.code}` : 'New working-time policy'}
          fields={
            editingPolicy
              ? POLICY_FIELDS
              : [
                  { name: 'code', label: 'Code', kind: 'text', required: true },
                  {
                    name: 'site_id',
                    label: 'Plant',
                    kind: 'custom',
                    render: (v, set) => (
                      <PlantPicker
                        label="Plant"
                        placeholder="Organization default"
                        clearable
                        value={(v as string) ?? null}
                        onChange={set}
                      />
                    ),
                  },
                  ...POLICY_FIELDS,
                ]
          }
          initial={
            editingPolicy
              ? { ...editingPolicy }
              : {
                  overtime_basis: 'shift',
                  daily_regular_minutes: 480,
                  night_start: '22:00',
                  night_end: '06:00',
                  late_grace_minutes: 5,
                  early_leave_grace_minutes: 5,
                  clock_in_window_minutes: 120,
                  clock_out_window_minutes: 240,
                  missing_clock_out_after_minutes: 120,
                  rounding_minutes: 0,
                  self_clock_allowed: false,
                }
          }
          onSubmit={(v) => {
            const names = POLICY_FIELDS.map((f) => f.name);
            const body: FieldValues = {};
            for (const n of names) if (n in v) body[n] = v[n];
            if (editingPolicy)
              return submit(
                {
                  path: `/working-time-policies/${editingPolicy.id}`,
                  method: 'PATCH',
                  body,
                  version: editingPolicy.version,
                },
                'Policy saved',
              );
            return submit(
              {
                path: '/working-time-policies',
                body: { ...body, code: v.code, site_id: v.site_id },
              },
              'Policy created',
            );
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// -- my work (operator self-service) -------------------------------------------------------------
export function MyWorkPage() {
  const me = useMyWork();
  const { run } = useRun();
  const m = me.data;
  const today = isoDay();
  const clockedIn =
    m?.last_event?.event_type === 'clock_in' || m?.last_event?.event_type === 'break_end';
  const onBreak = m?.last_event?.event_type === 'break_start';
  const clock = (event_type: string) =>
    run({ path: '/attendance/clock', body: { event_type } }, `${label(event_type)} recorded`).catch(
      () => undefined,
    );
  const taskAction = (t: TaskAssignment, action: string) =>
    run(
      { path: `/task-assignments/${t.id}/${action}`, body: {}, version: t.version },
      `Task ${label(action)}`,
    ).catch(() => undefined);
  return (
    <Stack>
      <Title order={2}>My work</Title>
      <QueryState isLoading={me.isLoading} error={me.error}>
        {m && !m.employee && (
          <Alert color="yellow" title="No employee record">
            Your user account is not linked to an employee record. Ask your supervisor or HR to link
            it.
          </Alert>
        )}
        {m?.employee && (
          <Stack>
            <Card withBorder>
              <Group justify="space-between">
                <div>
                  <Text size="xl" fw={700}>
                    {m.employee.display_name}
                  </Text>
                  <Text c="dimmed">
                    {m.employee.employee_number}
                    {m.employee.job_title ? ` · ${m.employee.job_title.name}` : ''}
                  </Text>
                </div>
                <Stack gap={0} align="flex-end">
                  <Text size="xs" c="dimmed" tt="uppercase">
                    Hours this week
                  </Text>
                  <Text size="xl" fw={700}>
                    {hm(m.week_worked_minutes)}
                  </Text>
                </Stack>
              </Group>
            </Card>

            <Card withBorder>
              <Text fw={600} mb="xs">
                Today
              </Text>
              {m.roster.filter((r) => r.work_date === today && r.status === 'scheduled').length ===
              0 ? (
                <Empty>No shift scheduled today.</Empty>
              ) : (
                m.roster
                  .filter((r) => r.work_date === today && r.status === 'scheduled')
                  .map((r) => (
                    <Text key={r.id} size="lg">
                      {r.shift.name} ({r.shift.code}) · {time(r.starts_at)} – {time(r.ends_at)}
                    </Text>
                  ))
              )}
              {m.last_event && (
                <Text size="sm" c="dimmed" mt="xs">
                  Last: {label(m.last_event.event_type)} at {dateTime(m.last_event.occurred_at)}
                </Text>
              )}
              {m.self_clock_allowed ? (
                <Group mt="md">
                  {!clockedIn && !onBreak && (
                    <Button size="lg" color="teal" onClick={() => void clock('clock_in')}>
                      Clock in
                    </Button>
                  )}
                  {clockedIn && (
                    <>
                      <Button size="lg" variant="light" onClick={() => void clock('break_start')}>
                        Start break
                      </Button>
                      <Button size="lg" color="red" onClick={() => void clock('clock_out')}>
                        Clock out
                      </Button>
                    </>
                  )}
                  {onBreak && (
                    <Button size="lg" onClick={() => void clock('break_end')}>
                      End break
                    </Button>
                  )}
                </Group>
              ) : (
                <Text size="sm" c="dimmed" mt="xs">
                  Clock in and out at the plant terminal.
                </Text>
              )}
            </Card>

            <Card withBorder>
              <Text fw={600} mb="xs">
                My tasks
              </Text>
              {m.tasks.length === 0 && <Empty>No open tasks.</Empty>}
              <Stack>
                {m.tasks.map((t) => (
                  <Card
                    key={t.id}
                    withBorder
                    padding="sm"
                    bg={
                      t.status === 'in_progress' ? 'var(--mantine-color-violet-light)' : undefined
                    }
                  >
                    <Group justify="space-between" align="flex-start">
                      <div>
                        <Text fw={600}>
                          {t.work_order
                            ? `${t.work_order.work_order_number}`
                            : (t.external_reference ?? label(t.task_source))}
                        </Text>
                        <Text size="sm" c="dimmed">
                          {label(t.assignment_role)}
                          {t.workstation ? ` · ${t.workstation.code}` : ''} ·{' '}
                          {time(t.planned_start_at)}–{time(t.planned_end_at)}
                        </Text>
                        {t.responsibility && <Text size="sm">{t.responsibility}</Text>}
                        <Group gap="xs" mt={4}>
                          <WfBadge value={t.status} />
                          <Text size="xs" c="dimmed">
                            worked {hm(t.worked_minutes)}
                          </Text>
                        </Group>
                      </div>
                      <Group>
                        {t.allowed_actions.includes('start') && (
                          <Button
                            size="lg"
                            color="violet"
                            onClick={() => void taskAction(t, 'start')}
                          >
                            {t.status === 'paused' ? 'Resume' : 'Start'}
                          </Button>
                        )}
                        {t.allowed_actions.includes('pause') && (
                          <Button
                            size="lg"
                            variant="light"
                            color="yellow"
                            onClick={() => void taskAction(t, 'pause')}
                          >
                            Pause
                          </Button>
                        )}
                        {t.allowed_actions.includes('complete') && (
                          <Button
                            size="lg"
                            color="teal"
                            onClick={() => void taskAction(t, 'complete')}
                          >
                            Complete
                          </Button>
                        )}
                      </Group>
                    </Group>
                  </Card>
                ))}
              </Stack>
            </Card>

            <Card withBorder>
              <Text fw={600} mb="xs">
                Recent attendance
              </Text>
              {m.attendance.length === 0 && <Empty>No attendance recorded yet.</Empty>}
              {m.attendance.length > 0 && (
                <Table>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Date</Table.Th>
                      <Table.Th>Shift</Table.Th>
                      <Table.Th>In</Table.Th>
                      <Table.Th>Out</Table.Th>
                      <Table.Th>Attended</Table.Th>
                      <Table.Th>Status</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {m.attendance.map((a) => (
                      <Table.Tr key={a.id}>
                        <Table.Td>{a.work_date}</Table.Td>
                        <Table.Td>{a.shift?.code ?? '–'}</Table.Td>
                        <Table.Td>{time(a.clock_in_at)}</Table.Td>
                        <Table.Td>{time(a.clock_out_at)}</Table.Td>
                        <Table.Td>{hm(a.attended_minutes)}</Table.Td>
                        <Table.Td>
                          <WfBadge value={a.status} />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Card>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}
