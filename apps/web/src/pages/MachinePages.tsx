/**
 * Machine & Asset Management: dashboard, registry, live status board and utilization
 * (docs/DEV_SECTIONS/C-machine-asset-management.md §6). Machine detail lives in
 * MachineDetailPage; sensors, locations and catalogs in their own pages.
 */
import { useMemo, useState } from 'react';
import {
  Anchor,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Table,
  TagsInput,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  type LifecycleStatus,
  OPERATIONAL_STATUSES,
  STATUS_CLASSES,
  type Criticality,
  type OperationalStatus,
  type OwnershipType,
  type StatusBoardEntry,
  type StatusMode,
  type SuitabilityQuery,
  type UtilizationGroupBy,
  type UtilizationRow,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useMachineDashboard,
  useMachinePages,
  useRegisterMachine,
  useAvailabilityBoard,
  useCapabilityDefinitions,
  useStatusBoard,
  useSuitability,
  useUtilization,
} from '../api/machines';
import { useSession } from '../api/session';
import {
  DepartmentPicker,
  StatusDialog,
  useDateRange,
  type StatusTarget,
} from '../components/MachineForms';
import {
  CategoryPicker,
  LifecycleBadge,
  LocationPicker,
  MachinePicker,
  ManufacturerPicker,
  OperationalBadge,
  PercentBar,
  Stat,
  StatusMixBar,
} from '../components/MachineParts';
import { PlantPicker, ProductionLinePicker, WorkCenterPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, options } from '../lib/labels';
import {
  AVAILABILITY_LABELS,
  LIFECYCLE_LABELS,
  OPERATIONAL_LABELS,
  OWNERSHIP_LABELS,
  STATUS_MODE_LABELS,
  duration,
  hours,
  pct,
} from '../lib/machine-labels';

/** Status classes that mean the machine is stopped. */
const DOWN_CLASSES: string[] = ['unplanned_stop', 'maintenance', 'planned_stop'];

const sinceNow = (iso: string) => duration((Date.now() - new Date(iso).getTime()) / 1000);

// -- dashboard -------------------------------------------------------------------------------------
export function MachinesDashboardPage() {
  const session = useSession();
  const navigate = useNavigate();
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const dashboard = useMachineDashboard({
    siteId: session.siteId || null,
    categoryId,
    locationId,
  });
  const d = dashboard.data;
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Machines</Title>
          <Text c="dimmed" size="sm">
            Fleet status now and utilization over the last 7 days.
          </Text>
        </div>
        <Group>
          <Button variant="default" onClick={() => void navigate({ to: '/machine-status' })}>
            Status board
          </Button>
          <Button onClick={() => void navigate({ to: '/machines/registry' })}>Registry</Button>
        </Group>
      </Group>
      <Group>
        <CategoryPicker
          placeholder="Any category"
          clearable
          value={categoryId}
          onChange={setCategoryId}
          w={220}
        />
        <LocationPicker
          placeholder="Any location"
          siteId={session.siteId || null}
          value={locationId}
          onChange={setLocationId}
          w={240}
        />
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 4, lg: 7 }}>
              <Stat label="Machines" value={d.total} />
              <Stat label="Running" value={d.running} />
              <Stat label="Idle / waiting" value={d.idle} />
              <Stat
                label="Unplanned down"
                value={d.unplanned_downtime}
                color={d.unplanned_downtime ? 'red' : undefined}
              />
              <Stat label="Maintenance" value={d.under_maintenance} />
              <Stat label="Unavailable now" value={d.unavailable_now} hint="Reserved or blocked" />
              <Stat
                label="Sensor alerts"
                value={d.open_violations}
                hint={`${d.stale_sensor_machines} machine(s) with silent sensors`}
                color={d.open_violations ? 'red' : undefined}
              />
            </SimpleGrid>
            <Card withBorder>
              <Group justify="space-between" mb="xs">
                <Text fw={600}>Time by status, last 7 days</Text>
                <Group gap="lg">
                  <Text size="sm">
                    Utilization <b>{pct(d.utilization.utilization_pct)}</b>
                  </Text>
                  <Text size="sm">
                    Availability <b>{pct(d.utilization.availability_pct)}</b>
                  </Text>
                </Group>
              </Group>
              <StatusMixBar seconds={d.utilization.seconds} />
            </Card>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Machines by status now
                </Text>
                <Table verticalSpacing={4}>
                  <Table.Tbody>
                    {OPERATIONAL_STATUSES.filter((s) => d.by_status[s]).map((s) => (
                      <Table.Tr
                        key={s}
                        style={{ cursor: 'pointer' }}
                        onClick={() =>
                          void navigate({ to: '/machine-status', search: { status: s } })
                        }
                      >
                        <Table.Td>
                          <OperationalBadge status={s} />
                        </Table.Td>
                        <Table.Td ta="right">{d.by_status[s]}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Recent equipment events
                </Text>
                {d.recent_events.length === 0 ? (
                  <Text c="dimmed" size="sm">
                    Nothing recorded yet.
                  </Text>
                ) : (
                  <Table verticalSpacing={4}>
                    <Table.Tbody>
                      {d.recent_events.map((e) => (
                        <Table.Tr
                          key={e.id}
                          style={{ cursor: 'pointer' }}
                          onClick={() =>
                            void navigate({
                              to: '/machines/$machineId',
                              params: { machineId: e.machine_id },
                            })
                          }
                        >
                          <Table.Td w={140}>
                            <Text size="xs" c="dimmed">
                              {formatDateTime(e.occurred_at)}
                            </Text>
                          </Table.Td>
                          <Table.Td ff="monospace" w={110}>
                            {e.machine_code}
                          </Table.Td>
                          <Table.Td>{e.summary}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
            </SimpleGrid>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- registry --------------------------------------------------------------------------------------
function RegisterMachineModal({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const navigate = useNavigate();
  const register = useRegisterMachine();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [manufacturerId, setManufacturerId] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [serial, setSerial] = useState('');
  const [asset, setAsset] = useState('');
  const [year, setYear] = useState<number | string>('');
  const [ownership, setOwnership] = useState<OwnershipType>('owned');
  const [criticality, setCriticality] = useState<Criticality>('B');
  const [locationId, setLocationId] = useState<string | null>(null);
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const [lineId, setLineId] = useState<string | null>(null);
  const [mode, setMode] = useState<StatusMode>('manual');
  const [description, setDescription] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const [parentId, setParentId] = useState<string | null>(null);
  const [dates, setDates] = useState({
    purchase_date: '',
    installation_date: '',
    commissioning_date: '',
    warranty_start_date: '',
    warranty_end_date: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fields = [
    'site_id',
    'machine_code',
    'name',
    'category_id',
    'manufacturer_id',
    'model',
    'serial_number',
    'asset_number',
    'year_built',
    'location_id',
    'work_center_id',
    'production_line_id',
    'department_id',
    'parent_machine_id',
    'owner_name',
    ...Object.keys(dates),
  ];
  const submit = async () => {
    try {
      const m = await register.mutateAsync({
        site_id: siteId ?? '',
        machine_code: code,
        name,
        category_id: categoryId ?? '',
        manufacturer_id: manufacturerId,
        model: model || null,
        serial_number: serial || null,
        asset_number: asset || null,
        year_built: year === '' ? null : Number(year),
        ownership_type: ownership,
        criticality,
        location_id: locationId,
        work_center_id: workCenterId,
        production_line_id: lineId,
        status_mode: mode,
        description: description || null,
        owner_name: ownerName.trim() || null,
        department_id: departmentId,
        parent_machine_id: parentId,
        purchase_date: dates.purchase_date || null,
        installation_date: dates.installation_date || null,
        commissioning_date: dates.commissioning_date || null,
        warranty_start_date: dates.warranty_start_date || null,
        warranty_end_date: dates.warranty_end_date || null,
      });
      notifySuccess(`Machine ${m.machine_code} registered`);
      onClose();
      void navigate({ to: '/machines/$machineId', params: { machineId: m.id } });
    } catch (error) {
      setErrors(fieldErrors(error, fields));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Register machine" size="xl" centered>
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <PlantPicker
            label="Plant"
            required
            value={siteId}
            onChange={(v) => {
              setSiteId(v);
              setLocationId(null);
              setWorkCenterId(null);
              setLineId(null);
              setDepartmentId(null);
              setParentId(null);
            }}
            error={errors.site_id}
          />
          <CategoryPicker
            label="Category"
            required
            value={categoryId}
            onChange={setCategoryId}
            error={errors.category_id}
          />
          <TextInput
            label="Machine code"
            required
            placeholder="CNC-01"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.machine_code}
            data-autofocus
          />
          <TextInput
            label="Name"
            required
            placeholder="5-axis machining center"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            error={errors.name}
          />
          <ManufacturerPicker
            label="Manufacturer"
            value={manufacturerId}
            onChange={setManufacturerId}
            error={errors.manufacturer_id}
          />
          <TextInput
            label="Model"
            value={model}
            onChange={(e) => setModel(e.currentTarget.value)}
          />
          <TextInput
            label="Serial number"
            value={serial}
            onChange={(e) => setSerial(e.currentTarget.value)}
            error={errors.serial_number}
          />
          <TextInput
            label="Asset number"
            value={asset}
            onChange={(e) => setAsset(e.currentTarget.value)}
            error={errors.asset_number}
          />
          <NumberInput
            label="Year built"
            value={year}
            onChange={setYear}
            min={1900}
            max={2200}
            error={errors.year_built}
          />
          <Select
            label="Ownership"
            data={options(OWNERSHIP_LABELS)}
            value={ownership}
            onChange={(v) => setOwnership((v as OwnershipType) ?? 'owned')}
          />
          <Select
            label="Criticality"
            description="A = production stops without it"
            data={['A', 'B', 'C']}
            value={criticality}
            onChange={(v) => setCriticality((v as Criticality) ?? 'B')}
          />
          <Select
            label="Status mode"
            data={options(STATUS_MODE_LABELS)}
            value={mode}
            onChange={(v) => setMode((v as StatusMode) ?? 'manual')}
          />
          <LocationPicker
            label="Location"
            siteId={siteId}
            value={locationId}
            onChange={setLocationId}
            error={errors.location_id}
          />
          <WorkCenterPicker
            label="Work center"
            siteId={siteId}
            clearable
            value={workCenterId}
            onChange={setWorkCenterId}
            error={errors.work_center_id}
          />
          <ProductionLinePicker
            label="Production line"
            siteId={siteId}
            value={lineId}
            onChange={setLineId}
            error={errors.production_line_id}
          />
          <DepartmentPicker
            label="Department"
            siteId={siteId}
            value={departmentId}
            onChange={setDepartmentId}
            error={errors.department_id}
          />
          <MachinePicker
            label="Part of machine"
            placeholder="None"
            siteId={siteId}
            value={parentId}
            onChange={setParentId}
            error={errors.parent_machine_id}
          />
          {ownership !== 'owned' && (
            <TextInput
              label="Owner"
              value={ownerName}
              onChange={(e) => setOwnerName(e.currentTarget.value)}
              error={errors.owner_name}
            />
          )}
        </SimpleGrid>
        <SimpleGrid cols={{ base: 2, sm: 5 }}>
          {(
            [
              ['purchase_date', 'Purchased'],
              ['installation_date', 'Installed'],
              ['commissioning_date', 'Commissioned'],
              ['warranty_start_date', 'Warranty starts'],
              ['warranty_end_date', 'Warranty ends'],
            ] as const
          ).map(([k, label]) => (
            <TextInput
              key={k}
              type="date"
              label={label}
              value={dates[k]}
              onChange={(e) => setDates({ ...dates, [k]: e.currentTarget.value })}
              error={errors[k]}
            />
          ))}
        </SimpleGrid>
        <Textarea
          label="Description"
          autosize
          minRows={2}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        <Text size="xs" c="dimmed">
          New machines start as Registered and Offline; activate them when they are ready to
          produce.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={register.isPending} onClick={() => void submit()}>
            Register
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function MachineRegistryPage() {
  const session = useSession();
  const access = useAccess();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState<string | null>(null);
  const [operational, setOperational] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [includeRetired, setIncludeRetired] = useState(false);
  const [registering, setRegistering] = useState(false);
  const machines = useMachinePages({
    siteId: session.siteId || null,
    categoryId,
    lifecycleStatus: (lifecycle as LifecycleStatus | null) ?? null,
    operationalStatus: (operational as OperationalStatus | null) ?? null,
    locationId,
    includeRetired,
    q,
  });
  const rows = machines.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Machine registry</Title>
          <Text c="dimmed" size="sm">
            Every machine and asset, with its plant, location and lifecycle.
          </Text>
        </div>
        {access.canAny('resources.machine.create') && (
          <Button onClick={() => setRegistering(true)}>Register machine</Button>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Search code, name, serial, asset no."
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
          w={300}
        />
        <CategoryPicker
          placeholder="Any category"
          clearable
          value={categoryId}
          onChange={setCategoryId}
          w={220}
        />
        <Select
          placeholder="Any lifecycle"
          clearable
          data={options(LIFECYCLE_LABELS)}
          value={lifecycle}
          onChange={setLifecycle}
          w={200}
        />
        <Select
          placeholder="Any status"
          clearable
          data={OPERATIONAL_STATUSES.map((s) => ({ value: s, label: OPERATIONAL_LABELS[s] }))}
          value={operational}
          onChange={setOperational}
          w={200}
        />
        <LocationPicker
          placeholder="Any location"
          siteId={session.siteId || null}
          value={locationId}
          onChange={setLocationId}
          w={220}
        />
        <Checkbox
          label="Include retired"
          checked={includeRetired}
          onChange={(e) => setIncludeRetired(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={machines.isLoading} error={machines.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No machines match.</Text>
        ) : (
          <Table highlightOnHover verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Manufacturer / model</Table.Th>
                <Table.Th>Location</Table.Th>
                <Table.Th>Lifecycle</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((m) => (
                <Table.Tr
                  key={m.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/machines/$machineId', params: { machineId: m.id } })
                  }
                >
                  <Table.Td ff="monospace">{m.machine_code}</Table.Td>
                  <Table.Td>{m.name}</Table.Td>
                  <Table.Td>{m.category_name ?? ''}</Table.Td>
                  <Table.Td>
                    {[m.manufacturer_name, m.model].filter(Boolean).join(' · ') || '–'}
                  </Table.Td>
                  <Table.Td>{m.location_name ?? '–'}</Table.Td>
                  <Table.Td>
                    <LifecycleBadge status={m.lifecycle_status} />
                  </Table.Td>
                  <Table.Td>
                    <OperationalBadge status={m.operational_status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {machines.hasNextPage && (
          <Group justify="center">
            <Button
              variant="default"
              loading={machines.isFetchingNextPage}
              onClick={() => void machines.fetchNextPage()}
            >
              Load more
            </Button>
          </Group>
        )}
      </QueryState>
      {registering && <RegisterMachineModal onClose={() => setRegistering(false)} />}
    </Stack>
  );
}

// -- status board ----------------------------------------------------------------------------------
const toTarget = (e: StatusBoardEntry): StatusTarget => ({
  id: e.machine_id,
  code: e.machine_code,
  status: e.operational_status,
  since: e.status_since,
  mode: e.status_mode,
});

function BoardCard({
  entry,
  onSetStatus,
}: {
  entry: StatusBoardEntry;
  onSetStatus?: (e: StatusBoardEntry) => void;
}) {
  const navigate = useNavigate();
  return (
    <Card
      withBorder
      padding="sm"
      style={{ cursor: 'pointer' }}
      onClick={() =>
        void navigate({ to: '/machines/$machineId', params: { machineId: entry.machine_id } })
      }
    >
      <Group justify="space-between" wrap="nowrap">
        <Text fw={700} ff="monospace">
          {entry.machine_code}
        </Text>
        <OperationalBadge status={entry.operational_status} />
      </Group>
      <Text size="sm" lineClamp={1}>
        {entry.name}
      </Text>
      <Text size="xs" c="dimmed">
        for {sinceNow(entry.status_since)} · {entry.status_source}
        {entry.location_name ? ` · ${entry.location_name}` : ''}
      </Text>
      {(entry.reason_name || entry.status_reason) && (
        <Text size="xs">{entry.reason_name ?? entry.status_reason}</Text>
      )}
      <Group gap={4} mt={4}>
        {entry.lifecycle_status !== 'active' && <LifecycleBadge status={entry.lifecycle_status} />}
        {entry.unavailable_now && (
          <Badge color="orange" variant="dot" size="sm">
            Reserved / blocked
          </Badge>
        )}
        {entry.stale_sensors > 0 && (
          <Badge color="red" variant="dot" size="sm">
            {entry.stale_sensors} silent sensor(s)
          </Badge>
        )}
        {onSetStatus && entry.lifecycle_status === 'active' && (
          <Button
            size="compact-xs"
            variant="light"
            ml="auto"
            onClick={(e) => {
              e.stopPropagation();
              onSetStatus(entry);
            }}
          >
            Set status
          </Button>
        )}
      </Group>
    </Card>
  );
}

export function MachineStatusPage() {
  const session = useSession();
  const navigate = useNavigate();
  const search: { status?: string } = useSearch({ strict: false });
  const status = search.status ?? null;
  const setStatus = (v: string | null) =>
    void navigate({ to: '/machine-status', search: v ? { status: v } : {} });
  const access = useAccess();
  const [view, setView] = useState<'cards' | 'table' | 'downtime'>('cards');
  const [target, setTarget] = useState<StatusBoardEntry | null>(null);
  const board = useStatusBoard({
    siteId: session.siteId || null,
    operationalStatus: (status as OperationalStatus | null) ?? null,
  });
  const rows = board.data ?? [];
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of rows) c.set(r.status_class, (c.get(r.status_class) ?? 0) + 1);
    return c;
  }, [rows]);
  const down = useMemo(
    () =>
      rows
        .filter((r) => DOWN_CLASSES.includes(r.status_class))
        .sort((a, b) => a.status_since.localeCompare(b.status_since)),
    [rows],
  );
  const canSet = (e: StatusBoardEntry) => access.can('resources.machine.set_status', e.site_id);
  const pick = (e: StatusBoardEntry) => setTarget(e);
  return (
    <Stack>
      <div>
        <Title order={2}>Machine status</Title>
        <Text c="dimmed" size="sm">
          What every machine is doing right now. Refreshes every 30 seconds.
        </Text>
      </div>
      <Group>
        <Select
          placeholder="Any status"
          clearable
          data={OPERATIONAL_STATUSES.map((s) => ({ value: s, label: OPERATIONAL_LABELS[s] }))}
          value={status}
          onChange={setStatus}
          w={240}
        />
        <SegmentedControl
          value={view}
          onChange={(v) => setView(v as 'cards' | 'table' | 'downtime')}
          data={[
            { value: 'cards', label: 'Cards' },
            { value: 'table', label: 'Table' },
            { value: 'downtime', label: `Stopped (${down.length})` },
          ]}
        />
        <Text size="sm" c="dimmed">
          {STATUS_CLASSES.filter((c) => counts.get(c))
            .map((c) => `${counts.get(c)} ${c.replace('_', ' ')}`)
            .join(' · ')}
        </Text>
      </Group>
      <QueryState isLoading={board.isLoading} error={board.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No machines match.</Text>
        ) : view === 'downtime' ? (
          down.length === 0 ? (
            <Text c="dimmed">No machine is stopped right now.</Text>
          ) : (
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Machine</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th ta="right">Down for</Table.Th>
                  <Table.Th>Reason</Table.Th>
                  <Table.Th>Location</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {down.map((r) => (
                  <Table.Tr key={r.machine_id}>
                    <Table.Td>
                      <Anchor
                        ff="monospace"
                        onClick={() =>
                          void navigate({
                            to: '/machines/$machineId',
                            params: { machineId: r.machine_id },
                          })
                        }
                      >
                        {r.machine_code}
                      </Anchor>{' '}
                      {r.name}
                    </Table.Td>
                    <Table.Td>
                      <OperationalBadge status={r.operational_status} />
                    </Table.Td>
                    <Table.Td ta="right">{sinceNow(r.status_since)}</Table.Td>
                    <Table.Td>
                      {r.reason_name ?? r.status_reason ?? (
                        <Text size="sm" c="orange">
                          No reason yet
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>{r.location_name ?? ''}</Table.Td>
                    <Table.Td>
                      {canSet(r) && (
                        <Button size="compact-xs" variant="light" onClick={() => pick(r)}>
                          Set status
                        </Button>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )
        ) : view === 'cards' ? (
          <SimpleGrid cols={{ base: 1, sm: 2, md: 3, xl: 4 }}>
            {rows.map((r) => (
              <BoardCard key={r.machine_id} entry={r} onSetStatus={canSet(r) ? pick : undefined} />
            ))}
          </SimpleGrid>
        ) : (
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Since</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Location</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.machine_id}>
                  <Table.Td>
                    <Anchor
                      ff="monospace"
                      onClick={() =>
                        void navigate({
                          to: '/machines/$machineId',
                          params: { machineId: r.machine_id },
                        })
                      }
                    >
                      {r.machine_code}
                    </Anchor>{' '}
                    {r.name}
                  </Table.Td>
                  <Table.Td>
                    <OperationalBadge status={r.operational_status} />
                  </Table.Td>
                  <Table.Td>{formatDateTime(r.status_since)}</Table.Td>
                  <Table.Td>{r.status_source}</Table.Td>
                  <Table.Td>{r.reason_name ?? r.status_reason ?? ''}</Table.Td>
                  <Table.Td>{r.location_name ?? ''}</Table.Td>
                  <Table.Td>
                    {canSet(r) && r.lifecycle_status === 'active' && (
                      <Button size="compact-xs" variant="subtle" onClick={() => pick(r)}>
                        Set status
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {target && <StatusDialog machine={toTarget(target)} onClose={() => setTarget(null)} />}
    </Stack>
  );
}

// -- utilization -----------------------------------------------------------------------------------

export function UtilizationTable({
  rows,
  total,
}: {
  rows: UtilizationRow[];
  total?: UtilizationRow;
}) {
  const all = total ? [...rows, total] : rows;
  return (
    <Table verticalSpacing="xs">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Group</Table.Th>
          <Table.Th ta="right">Machines</Table.Th>
          <Table.Th w={200}>Utilization</Table.Th>
          <Table.Th ta="right">Availability</Table.Th>
          <Table.Th ta="right">Running</Table.Th>
          <Table.Th ta="right">Unplanned stop</Table.Th>
          <Table.Th ta="right">Stops</Table.Th>
          <Table.Th w={220}>Time by status</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {all.map((r, k) => (
          <Table.Tr key={`${r.key}-${k}`} fw={total && k === all.length - 1 ? 700 : undefined}>
            <Table.Td>
              {r.label}
              {r.band === 'low' && (
                <Badge ml={6} size="xs" color="orange" variant="light">
                  low
                </Badge>
              )}
              {r.band === 'high' && (
                <Badge ml={6} size="xs" color="blue" variant="light">
                  high
                </Badge>
              )}
            </Table.Td>
            <Table.Td ta="right">{r.machine_count}</Table.Td>
            <Table.Td>
              <PercentBar
                value={r.utilization_pct}
                label={`Running ${hours(r.seconds.running ?? 0)} of ${hours(r.planned_production_seconds)} planned production time`}
              />
            </Table.Td>
            <Table.Td ta="right">{pct(r.availability_pct)}</Table.Td>
            <Table.Td ta="right">{hours(r.seconds.running ?? 0)}</Table.Td>
            <Table.Td ta="right">{hours(r.seconds.unplanned_stop ?? 0)}</Table.Td>
            <Table.Td ta="right">{r.unplanned_stop_count}</Table.Td>
            <Table.Td>
              <StatusMixBar seconds={r.seconds} legend={false} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function MachineUtilizationPage() {
  const session = useSession();
  const [groupBy, setGroupBy] = useState<UtilizationGroupBy>('machine');
  const { range, control } = useDateRange('7');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const report = useUtilization({
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    siteId: session.siteId || null,
    categoryId,
    groupBy,
  });
  const r = report.data;
  return (
    <Stack>
      <div>
        <Title order={2}>Utilization</Title>
        <Text c="dimmed" size="sm">
          Running time against planned production time, from recorded status history.
        </Text>
      </div>
      <Group>
        {control}
        <SegmentedControl
          value={groupBy}
          onChange={(v) => setGroupBy(v as UtilizationGroupBy)}
          data={[
            { value: 'machine', label: 'Machine' },
            { value: 'line', label: 'Line' },
            { value: 'work_center', label: 'Work center' },
            { value: 'category', label: 'Category' },
            { value: 'plant', label: 'Plant' },
          ]}
        />
        <CategoryPicker
          placeholder="Any category"
          clearable
          value={categoryId}
          onChange={setCategoryId}
          w={220}
        />
      </Group>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {r && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              <Stat label="Utilization" value={pct(r.total.utilization_pct)} />
              <Stat label="Availability" value={pct(r.total.availability_pct)} />
              <Stat label="Calendar utilization" value={pct(r.total.calendar_utilization_pct)} />
              <Stat label="Unplanned stops" value={r.total.unplanned_stop_count} />
            </SimpleGrid>
            <Card withBorder>
              <UtilizationTable rows={r.rows} total={r.total} />
            </Card>
            <Card withBorder>
              <Text fw={600} size="sm" mb={4}>
                Definitions
              </Text>
              {Object.entries(r.definitions).map(([k, v]) => (
                <Text key={k} size="xs" c="dimmed">
                  <b>{k.replace(/_/g, ' ')}</b>: {v}
                </Text>
              ))}
              <Text size="xs" c="dimmed" mt={4}>
                {r.oee_note}
              </Text>
            </Card>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

// -- suitability search ----------------------------------------------------------------------------
interface ParamRow {
  code: string;
  kind: 'value' | 'range' | 'set';
  value: number | string;
  min: number | string;
  max: number | string;
  values: string[];
  unit: string;
}
interface ReqRow {
  capability: string;
  params: ParamRow[];
}
const emptyParam = (): ParamRow => ({
  code: '',
  kind: 'value',
  value: '',
  min: '',
  max: '',
  values: [],
  unit: '',
});

export function MachineSuitabilityPage() {
  const session = useSession();
  const navigate = useNavigate();
  const suitability = useSuitability();
  const capabilities = useCapabilityDefinitions();
  const [reqs, setReqs] = useState<ReqRow[]>([{ capability: '', params: [] }]);
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const [useWindow, setUseWindow] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [onlySuitable, setOnlySuitable] = useState(true);
  const setReq = (i: number, next: ReqRow) => setReqs(reqs.map((r, k) => (k === i ? next : r)));
  const setParam = (i: number, j: number, next: ParamRow) =>
    setReq(i, { ...reqs[i]!, params: reqs[i]!.params.map((p, k) => (k === j ? next : p)) });
  const num = (v: number | string) => (v === '' ? null : String(v));
  const search = () => {
    const body: SuitabilityQuery = {
      site_id: session.siteId || null,
      work_center_id: workCenterId,
      only_suitable: onlySuitable,
      from: useWindow && from ? new Date(from).toISOString() : null,
      to: useWindow && to ? new Date(to).toISOString() : null,
      requirements: reqs
        .filter((r) => r.capability)
        .map((r) => ({
          capability_code: r.capability,
          parameters: r.params
            .filter((p) => p.code.trim())
            .map((p) => ({
              code: p.code.trim(),
              unit: p.unit.trim() || null,
              ...(p.kind === 'value'
                ? { value: num(p.value) }
                : p.kind === 'range'
                  ? { min: num(p.min), max: num(p.max) }
                  : { values: p.values }),
            })),
        })),
    };
    suitability.mutate(body, { onError: (e) => notifyError(describeError(e)) });
  };
  const capOptions = (capabilities.data ?? [])
    .filter((c) => c.status === 'active')
    .map((c) => ({ value: c.code, label: `${c.code} · ${c.name}` }));
  return (
    <Stack>
      <div>
        <Title order={2}>Find a machine</Title>
        <Text c="dimmed" size="sm">
          Which machines can do this job? Matches capabilities and their limits, and optionally
          checks free time in a window.
        </Text>
      </div>
      <Card withBorder>
        <Stack>
          {reqs.map((r, i) => (
            <Card key={i} withBorder padding="sm">
              <Group align="flex-end">
                <Select
                  label={`Capability ${i + 1}`}
                  placeholder="Choose capability"
                  searchable
                  data={capOptions}
                  value={r.capability || null}
                  onChange={(v) => setReq(i, { ...r, capability: v ?? '' })}
                  w={320}
                />
                <Button
                  size="xs"
                  variant="default"
                  onClick={() => setReq(i, { ...r, params: [...r.params, emptyParam()] })}
                >
                  Add parameter
                </Button>
                {reqs.length > 1 && (
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    onClick={() => setReqs(reqs.filter((_, k) => k !== i))}
                  >
                    Remove
                  </Button>
                )}
              </Group>
              {r.params.map((p, j) => (
                <Group key={j} align="flex-end" mt="xs" ml="md">
                  <TextInput
                    label="Parameter"
                    placeholder="max_diameter"
                    value={p.code}
                    onChange={(e) => setParam(i, j, { ...p, code: e.currentTarget.value })}
                    w={170}
                  />
                  <Select
                    label="Needs"
                    data={[
                      { value: 'value', label: 'Value within range' },
                      { value: 'range', label: 'Covers range' },
                      { value: 'set', label: 'Allows values' },
                    ]}
                    value={p.kind}
                    onChange={(v) =>
                      setParam(i, j, { ...p, kind: (v as ParamRow['kind']) ?? 'value' })
                    }
                    w={180}
                  />
                  {p.kind === 'value' && (
                    <NumberInput
                      label="Value"
                      value={p.value}
                      onChange={(v) => setParam(i, j, { ...p, value: v })}
                      w={120}
                    />
                  )}
                  {p.kind === 'range' && (
                    <>
                      <NumberInput
                        label="Min"
                        value={p.min}
                        onChange={(v) => setParam(i, j, { ...p, min: v })}
                        w={110}
                      />
                      <NumberInput
                        label="Max"
                        value={p.max}
                        onChange={(v) => setParam(i, j, { ...p, max: v })}
                        w={110}
                      />
                    </>
                  )}
                  {p.kind === 'set' && (
                    <TagsInput
                      label="Values"
                      value={p.values}
                      onChange={(v) => setParam(i, j, { ...p, values: v })}
                      w={240}
                    />
                  )}
                  {p.kind !== 'set' && (
                    <TextInput
                      label="Unit"
                      value={p.unit}
                      onChange={(e) => setParam(i, j, { ...p, unit: e.currentTarget.value })}
                      w={90}
                    />
                  )}
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    color="red"
                    onClick={() => setReq(i, { ...r, params: r.params.filter((_, k) => k !== j) })}
                  >
                    ✕
                  </Button>
                </Group>
              ))}
            </Card>
          ))}
          <Group>
            <Button
              size="xs"
              variant="default"
              disabled={reqs.length >= 20}
              onClick={() => setReqs([...reqs, { capability: '', params: [] }])}
            >
              Add capability
            </Button>
          </Group>
          <Group align="flex-end">
            <WorkCenterPicker
              label="Work center"
              placeholder="Any"
              siteId={session.siteId || null}
              clearable
              value={workCenterId}
              onChange={setWorkCenterId}
              w={240}
            />
            <Checkbox
              label="Must be free in a window"
              checked={useWindow}
              onChange={(e) => setUseWindow(e.currentTarget.checked)}
              mb={8}
            />
            {useWindow && (
              <>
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
              </>
            )}
            <Checkbox
              label="Only suitable machines"
              checked={onlySuitable}
              onChange={(e) => setOnlySuitable(e.currentTarget.checked)}
              mb={8}
            />
          </Group>
          <Group justify="flex-end">
            <Button
              disabled={!reqs.some((r) => r.capability) || (useWindow && (!from || !to))}
              loading={suitability.isPending}
              onClick={search}
            >
              Search
            </Button>
          </Group>
        </Stack>
      </Card>
      {suitability.data &&
        (suitability.data.length === 0 ? (
          <Text c="dimmed">No machine meets these requirements.</Text>
        ) : (
          <Table highlightOnHover verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Suitable</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Free in window</Table.Th>
                <Table.Th>Not met</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {suitability.data.map((r) => (
                <Table.Tr
                  key={r.machine_id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/machines/$machineId',
                      params: { machineId: r.machine_id },
                    })
                  }
                >
                  <Table.Td>
                    <Text ff="monospace" span fw={600}>
                      {r.machine_code}
                    </Text>{' '}
                    {r.machine_name}
                  </Table.Td>
                  <Table.Td>
                    <Badge color={r.suitable ? 'green' : 'gray'} variant="light">
                      {r.suitable ? '✓ Yes' : '✕ No'}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {r.lifecycle_status !== 'active' && (
                        <LifecycleBadge status={r.lifecycle_status} />
                      )}
                      <OperationalBadge status={r.operational_status} />
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {r.available_in_window === null ? '–' : r.available_in_window ? 'Yes' : 'No'}
                  </Table.Td>
                  <Table.Td>
                    <Text size="xs">{r.unmet.join('; ')}</Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        ))}
    </Stack>
  );
}

// -- availability board ----------------------------------------------------------------------------
export function MachineAvailabilityPage() {
  const session = useSession();
  const navigate = useNavigate();
  const [days, setDays] = useState('7');
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const window = useMemo(() => {
    const from = new Date();
    return {
      from: from.toISOString(),
      to: new Date(from.getTime() + Number(days) * 86_400_000).toISOString(),
    };
  }, [days]);
  const board = useAvailabilityBoard({ ...window, siteId: session.siteId || null, workCenterId });
  const rows = board.data ?? [];
  const span = new Date(window.to).getTime() - new Date(window.from).getTime();
  return (
    <Stack>
      <div>
        <Title order={2}>Machine availability</Title>
        <Text c="dimmed" size="sm">
          Reservations, blocks and free time ahead, per machine.
        </Text>
      </div>
      <Group>
        <Select
          aria-label="Look ahead"
          data={[
            { value: '1', label: 'Next 24 h' },
            { value: '7', label: 'Next 7 days' },
            { value: '14', label: 'Next 14 days' },
            { value: '30', label: 'Next 30 days' },
          ]}
          value={days}
          onChange={(v) => setDays(v ?? '7')}
          w={160}
        />
        <WorkCenterPicker
          placeholder="Any work center"
          siteId={session.siteId || null}
          clearable
          value={workCenterId}
          onChange={setWorkCenterId}
          w={240}
        />
      </Group>
      <QueryState isLoading={board.isLoading} error={board.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No machines match.</Text>
        ) : (
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Now</Table.Th>
                <Table.Th ta="right">Free</Table.Th>
                <Table.Th w={200}>Free share</Table.Th>
                <Table.Th>Booked periods</Table.Th>
                <Table.Th>Next free window</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.machine_id}>
                  <Table.Td>
                    <Anchor
                      ff="monospace"
                      onClick={() =>
                        void navigate({
                          to: '/machines/$machineId',
                          params: { machineId: r.machine_id },
                        })
                      }
                    >
                      {r.machine_code}
                    </Anchor>{' '}
                    {r.name}
                  </Table.Td>
                  <Table.Td>
                    <Badge color={r.available_now ? 'green' : 'orange'} variant="light">
                      {r.available_now ? 'Available' : (r.unavailable_reason ?? 'Unavailable')}
                    </Badge>
                  </Table.Td>
                  <Table.Td ta="right">{hours(r.available_seconds)}</Table.Td>
                  <Table.Td>
                    <PercentBar
                      value={Math.min(100, (r.available_seconds * 1000 * 100) / span)}
                      label={`${hours(r.available_seconds)} free in the window`}
                    />
                  </Table.Td>
                  <Table.Td>
                    {r.periods.length === 0 ? (
                      <Text size="xs" c="dimmed">
                        none
                      </Text>
                    ) : (
                      r.periods.slice(0, 3).map((p) => (
                        <Text key={p.id} size="xs">
                          {AVAILABILITY_LABELS[p.availability_type]} · {formatDateTime(p.start_at)}{' '}
                          → {formatDateTime(p.end_at)}
                        </Text>
                      ))
                    )}
                    {r.periods.length > 3 && (
                      <Text size="xs" c="dimmed">
                        +{r.periods.length - 3} more
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {r.free_windows[0] ? (
                      <Text size="xs">
                        {formatDateTime(r.free_windows[0].start_at)} →{' '}
                        {formatDateTime(r.free_windows[0].end_at)}
                      </Text>
                    ) : (
                      <Text size="xs" c="dimmed">
                        none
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
  );
}
