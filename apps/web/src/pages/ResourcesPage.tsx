/** Production lines, work centers and workstations per plant (resources-service). */
import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Anchor,
  Badge,
  Button,
  Group,
  Menu,
  Modal,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import {
  WorkstationType,
  type ProductionLine,
  type UpdateProductionLineBody,
  type UpdateWorkCenterBody,
  type UpdateWorkstationBody,
  type WorkCenter,
  type Workstation,
  type WorkstationAvailability,
} from '@mom/contracts';
import { describeError } from '../api/client';
import { useAccess } from '../api/access';
import {
  useCreateWorkCenter,
  useCreateWorkstation,
  useProductionLineAction,
  useProductionLines,
  useSaveProductionLine,
  useSetAvailability,
  useUpdateWorkCenter,
  useUpdateWorkstation,
  useWorkCenterAction,
  useWorkCenters,
  useWorkstationAction,
  useWorkstationHistory,
  useWorkstationPlanningLoad,
  useWorkstations,
} from '../api/production';
import { useWorkstationMachines } from '../api/machines';
import { useSession } from '../api/session';
import { useSites } from '../api/hooks';
import { HistoryTable } from '../components/HistoryTable';
import { LifecycleActions } from '../components/LifecycleActions';
import { PlantPicker, ProductionLinePicker, WorkCenterPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, qty } from '../lib/labels';

const typeLabel = (t: string) => t.replace(/_/g, ' ');

/** Shown under the plant picker when editing: the plant of a resource never changes. */
function FixedPlant({ siteId }: { siteId: string }) {
  const sites = useSites();
  const site = sites.data?.find((s) => s.id === siteId);
  return <TextInput label="Plant" value={site ? `${site.code} · ${site.name}` : ''} disabled />;
}

// -- production lines ----------------------------------------------------------------------------
function ProductionLineModal({
  line,
  onClose,
}: {
  line: ProductionLine | null;
  onClose: () => void;
}) {
  const session = useSession();
  const save = useSaveProductionLine();
  const [siteId, setSiteId] = useState<string | null>(line?.site_id ?? (session.siteId || null));
  const [code, setCode] = useState(line?.code ?? '');
  const [name, setName] = useState(line?.name ?? '');
  const [description, setDescription] = useState(line?.description ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (line) {
        const changes: UpdateProductionLineBody = {};
        if (name !== line.name) changes.name = name;
        if ((description || null) !== line.description) changes.description = description || null;
        if (Object.keys(changes).length) await save.mutateAsync({ line, changes });
        notifySuccess(`Production line ${line.code} saved`);
      } else {
        const created = await save.mutateAsync({
          create: { site_id: siteId ?? '', code, name, description: description || null },
        });
        notifySuccess(`Production line ${created.code} created`);
      }
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['site_id', 'code', 'name', 'description']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={line ? `Edit line ${line.code}` : 'New production line'}
      centered
    >
      <Stack>
        {line ? (
          <FixedPlant siteId={line.site_id} />
        ) : (
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
        )}
        <TextInput
          label="Code"
          placeholder="LINE-A"
          value={code}
          onChange={(e) => setCode(e.currentTarget.value)}
          error={errors.code}
          disabled={Boolean(line)}
          data-autofocus
        />
        <TextInput
          label="Name"
          placeholder="Pump assembly line"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <Textarea
          label="Description"
          autosize
          minRows={2}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
          error={errors.description}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} onClick={() => void submit()}>
            {line ? 'Save' : 'Create'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- work centers --------------------------------------------------------------------------------
function WorkCenterModal({ center, onClose }: { center: WorkCenter | null; onClose: () => void }) {
  const session = useSession();
  const create = useCreateWorkCenter();
  const update = useUpdateWorkCenter();
  const [siteId, setSiteId] = useState<string | null>(center?.site_id ?? (session.siteId || null));
  const [code, setCode] = useState(center?.code ?? '');
  const [name, setName] = useState(center?.name ?? '');
  const [description, setDescription] = useState(center?.description ?? '');
  const [type, setType] = useState(center?.work_center_type ?? 'general');
  const [capacity, setCapacity] = useState<number | string>(center?.capacity_units ?? 1);
  const [efficiency, setEfficiency] = useState<number | string>(
    center ? Number(center.efficiency_pct) : 100,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (center) {
        const changes: UpdateWorkCenterBody = {};
        if (name !== center.name) changes.name = name;
        if ((description || null) !== center.description) changes.description = description || null;
        if ((type || 'general') !== center.work_center_type)
          changes.work_center_type = type || 'general';
        if (Number(capacity) !== center.capacity_units)
          changes.capacity_units = Number(capacity) || 1;
        if (Number(efficiency) !== Number(center.efficiency_pct))
          changes.efficiency_pct = String(Number(efficiency) || 0);
        if (Object.keys(changes).length) await update.mutateAsync({ center, changes });
        notifySuccess(`Work center ${center.code} saved`);
      } else {
        const wc = await create.mutateAsync({
          site_id: siteId ?? '',
          code,
          name,
          description: description || null,
          work_center_type: type || 'general',
          capacity_units: Number(capacity) || 1,
          efficiency_pct: String(Number(efficiency) || 100),
        });
        notifySuccess(`Work center ${wc.code} created`);
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'site_id',
          'code',
          'name',
          'description',
          'work_center_type',
          'capacity_units',
          'efficiency_pct',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={center ? `Edit work center ${center.code}` : 'New work center'}
      centered
    >
      <Stack>
        {center ? (
          <FixedPlant siteId={center.site_id} />
        ) : (
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
        )}
        <SimpleGrid cols={2}>
          <TextInput
            label="Code"
            placeholder="MACH"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.code}
            disabled={Boolean(center)}
            data-autofocus
          />
          <TextInput
            label="Type"
            value={type}
            onChange={(e) => setType(e.currentTarget.value)}
            error={errors.work_center_type}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="Machining"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <SimpleGrid cols={2}>
          <NumberInput
            label="Capacity units"
            min={1}
            max={10000}
            allowDecimal={false}
            value={capacity}
            onChange={setCapacity}
            error={errors.capacity_units}
          />
          <NumberInput
            label="Efficiency %"
            min={0}
            value={efficiency}
            onChange={setEfficiency}
            error={errors.efficiency_pct}
          />
        </SimpleGrid>
        <Textarea
          label="Description"
          autosize
          minRows={1}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
          error={errors.description}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending || update.isPending} onClick={() => void submit()}>
            {center ? 'Save' : 'Create'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- workstations --------------------------------------------------------------------------------
function WorkstationModal({
  station,
  onClose,
}: {
  station: Workstation | null;
  onClose: () => void;
}) {
  const session = useSession();
  const create = useCreateWorkstation();
  const update = useUpdateWorkstation();
  const [siteId, setSiteId] = useState<string | null>(station?.site_id ?? (session.siteId || null));
  const [workCenterId, setWorkCenterId] = useState<string | null>(station?.work_center_id ?? null);
  const [lineId, setLineId] = useState<string | null>(station?.production_line_id ?? null);
  const [code, setCode] = useState(station?.code ?? '');
  const [name, setName] = useState(station?.name ?? '');
  const [description, setDescription] = useState(station?.description ?? '');
  const [type, setType] = useState<WorkstationType>(station?.workstation_type ?? 'other');
  const [capacity, setCapacity] = useState<number | string>(station?.capacity_units ?? 1);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (station) {
        const changes: UpdateWorkstationBody = {};
        if (name !== station.name) changes.name = name;
        if ((description || null) !== station.description)
          changes.description = description || null;
        if (type !== station.workstation_type) changes.workstation_type = type;
        if (Number(capacity) !== station.capacity_units)
          changes.capacity_units = Number(capacity) || 1;
        if (workCenterId && workCenterId !== station.work_center_id)
          changes.work_center_id = workCenterId;
        if (lineId !== station.production_line_id) changes.production_line_id = lineId;
        if (Object.keys(changes).length) await update.mutateAsync({ station, changes });
        notifySuccess(`Workstation ${station.code} saved`);
      } else {
        const ws = await create.mutateAsync({
          site_id: siteId ?? '',
          work_center_id: workCenterId ?? '',
          production_line_id: lineId,
          code,
          name,
          description: description || null,
          workstation_type: type,
          capacity_units: Number(capacity) || 1,
        });
        notifySuccess(`Workstation ${ws.code} created`);
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'site_id',
          'work_center_id',
          'production_line_id',
          'code',
          'name',
          'description',
          'workstation_type',
          'capacity_units',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={station ? `Edit workstation ${station.code}` : 'New workstation'}
      centered
    >
      <Stack>
        {station ? (
          <FixedPlant siteId={station.site_id} />
        ) : (
          <PlantPicker
            label="Plant"
            value={siteId}
            onChange={(v) => {
              setSiteId(v);
              setWorkCenterId(null);
              setLineId(null);
            }}
            error={errors.site_id}
          />
        )}
        <SimpleGrid cols={2}>
          <WorkCenterPicker
            label="Work center"
            siteId={siteId}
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
        </SimpleGrid>
        <SimpleGrid cols={2}>
          <TextInput
            label="Code"
            placeholder="CNC-01"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.code}
            disabled={Boolean(station)}
          />
          <Select
            label="Type"
            data={WorkstationType.options.map((t) => ({ value: t, label: typeLabel(t) }))}
            value={type}
            onChange={(v) => v && setType(v as WorkstationType)}
            allowDeselect={false}
            error={errors.workstation_type}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="CNC lathe 1"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <NumberInput
          label="Capacity units"
          min={1}
          max={1000}
          allowDecimal={false}
          value={capacity}
          onChange={setCapacity}
          error={errors.capacity_units}
        />
        <Textarea
          label="Description"
          autosize
          minRows={1}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
          error={errors.description}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending || update.isPending} onClick={() => void submit()}>
            {station ? 'Save' : 'Create'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function WorkstationHistoryModal({
  station,
  onClose,
}: {
  station: Workstation;
  onClose: () => void;
}) {
  const history = useWorkstationHistory(station.id);
  return (
    <Modal opened onClose={onClose} title={`History · ${station.code}`} centered size="xl">
      <HistoryTable
        transitions={history.data}
        isLoading={history.isLoading}
        error={history.error}
      />
    </Modal>
  );
}

function WorkstationMachinesModal({
  station,
  onClose,
}: {
  station: Workstation;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const assignments = useWorkstationMachines(station.id);
  const rows = (assignments.data ?? []).filter((a) => !a.effective_to);
  return (
    <Modal opened onClose={onClose} title={`Machines · ${station.code}`} centered size="lg">
      <QueryState isLoading={assignments.isLoading} error={assignments.error}>
        {rows.length === 0 ? (
          <Text c="dimmed" size="sm">
            No machine is assigned to this workstation. Assign one from the machine&apos;s
            Workstations tab.
          </Text>
        ) : (
          <Table verticalSpacing={4} highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Assignment</Table.Th>
                <Table.Th>Since</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a) => (
                <Table.Tr
                  key={a.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/machines/$machineId',
                      params: { machineId: a.machine_id },
                    })
                  }
                >
                  <Table.Td>
                    <Text span ff="monospace">
                      {a.machine_code ?? ''}
                    </Text>{' '}
                    {a.machine_name ?? ''}
                  </Table.Td>
                  <Table.Td>{a.assignment_type}</Table.Td>
                  <Table.Td>{formatDateTime(a.effective_from)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Modal>
  );
}

/** Planning's bookings on the workstation (published schedules, next 14 days). */
function WorkstationPlanningModal({
  station,
  onClose,
}: {
  station: Workstation;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const load = useWorkstationPlanningLoad(station.id);
  const l = load.data;
  return (
    <Modal opened onClose={onClose} title={`Planned load · ${station.code}`} centered size="xl">
      <QueryState isLoading={load.isLoading} error={load.error}>
        {l && (
          <Stack gap="sm">
            <Group gap="xs">
              <Text size="sm">
                {Math.round(l.booked_minutes / 6) / 10} h booked by planning in the next 14 days ·
                capacity {l.capacity_units} at a time
              </Text>
              {l.over_capacity && <Badge color="orange">over capacity</Badge>}
            </Group>
            {l.bookings.length === 0 ? (
              <Text c="dimmed" size="sm">
                No published schedule books this workstation.
              </Text>
            ) : (
              <Table verticalSpacing={4}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Order · operation</Table.Th>
                    <Table.Th>Schedule</Table.Th>
                    <Table.Th>From</Table.Th>
                    <Table.Th>To</Table.Th>
                    <Table.Th ta="right">Quantity</Table.Th>
                    <Table.Th ta="right">At once</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {l.bookings.map((b) => (
                    <Table.Tr key={b.id} bg={b.over_capacity ? 'orange.0' : undefined}>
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
                      <Table.Td>{formatDateTime(b.start_at)}</Table.Td>
                      <Table.Td>{formatDateTime(b.end_at)}</Table.Td>
                      <Table.Td ta="right">{qty(b.quantity)}</Table.Td>
                      <Table.Td ta="right">
                        {b.concurrent} / {l.capacity_units}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Stack>
        )}
      </QueryState>
    </Modal>
  );
}

const AVAILABILITY: WorkstationAvailability[] = ['available', 'unavailable', 'maintenance'];

type Editing =
  | { kind: 'line'; line: ProductionLine | null }
  | { kind: 'center'; center: WorkCenter | null }
  | { kind: 'station'; station: Workstation | null }
  | { kind: 'history'; station: Workstation }
  | { kind: 'machines'; station: Workstation }
  | { kind: 'planning'; station: Workstation };

export function ResourcesPage() {
  const access = useAccess();
  const session = useSession();
  const sites = useSites();
  const siteId = session.siteId || null;
  const lines = useProductionLines(siteId);
  const centers = useWorkCenters(siteId);
  const stations = useWorkstations({ siteId });
  const lineAction = useProductionLineAction();
  const centerAction = useWorkCenterAction();
  const stationAction = useWorkstationAction();
  const availability = useSetAvailability();
  const [editing, setEditing] = useState<Editing | null>(null);
  const close = () => setEditing(null);
  const plant = (id: string) => sites.data?.find((s) => s.id === id)?.code ?? '';
  const centerCode = (id: string) => centers.data?.find((c) => c.id === id)?.code ?? '';
  const lineCode = (id: string | null) => (id && lines.data?.find((l) => l.id === id)?.code) || '–';
  const stationsOnLine = (id: string) =>
    (stations.data ?? []).filter((s) => s.production_line_id === id && s.status !== 'retired')
      .length;

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Work centers</Title>
          <Text c="dimmed" size="sm">
            Where work is done: work centers group workstations (machines, benches) by capability;
            production lines group them by flow. Both belong to a plant.
          </Text>
        </div>
        <Group gap="xs">
          {access.canAny('resources.work_center.manage') && (
            <>
              <Button variant="default" onClick={() => setEditing({ kind: 'line', line: null })}>
                New production line
              </Button>
              <Button
                variant="default"
                onClick={() => setEditing({ kind: 'center', center: null })}
              >
                New work center
              </Button>
            </>
          )}
          {access.canAny('resources.workstation.manage') && (
            <Button onClick={() => setEditing({ kind: 'station', station: null })}>
              New workstation
            </Button>
          )}
        </Group>
      </Group>
      <Tabs defaultValue="centers">
        <Tabs.List>
          <Tabs.Tab value="centers">Work centers</Tabs.Tab>
          <Tabs.Tab value="stations">Workstations</Tabs.Tab>
          <Tabs.Tab value="lines">Production lines</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="centers" pt="md">
          <QueryState isLoading={centers.isLoading} error={centers.error}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Plant</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th ta="right">Capacity</Table.Th>
                  <Table.Th ta="right">Efficiency %</Table.Th>
                  <Table.Th ta="right">Workstations</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(centers.data ?? []).map((c) => (
                  <Table.Tr key={c.id}>
                    <Table.Td ff="monospace">{c.code}</Table.Td>
                    <Table.Td>{c.name}</Table.Td>
                    <Table.Td>{plant(c.site_id)}</Table.Td>
                    <Table.Td>{c.work_center_type}</Table.Td>
                    <Table.Td ta="right">{c.capacity_units}</Table.Td>
                    <Table.Td ta="right">{qty(c.efficiency_pct)}</Table.Td>
                    <Table.Td ta="right">{c.workstation_count ?? ''}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={c.status} />
                    </Table.Td>
                    <Table.Td>
                      {access.can('resources.work_center.manage', c.site_id) && (
                        <Group gap="xs" wrap="nowrap" justify="flex-end">
                          <Button
                            size="xs"
                            variant="default"
                            onClick={() => setEditing({ kind: 'center', center: c })}
                          >
                            Edit
                          </Button>
                          <LifecycleActions
                            size="xs"
                            actions={c.allowed_actions}
                            entityLabel={`work center ${c.code}`}
                            loading={centerAction.isPending}
                            onRun={async (action, reason) => {
                              try {
                                await centerAction.mutateAsync({ center: c, action, reason });
                              } catch (error) {
                                notifyError(describeError(error));
                                throw error;
                              }
                            }}
                          />
                        </Group>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="stations" pt="md">
          <QueryState isLoading={stations.isLoading} error={stations.error}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Work center</Table.Th>
                  <Table.Th>Line</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Availability</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(stations.data ?? []).map((s) => (
                  <Table.Tr key={s.id}>
                    <Table.Td ff="monospace">{s.code}</Table.Td>
                    <Table.Td>{s.name}</Table.Td>
                    <Table.Td>{centerCode(s.work_center_id)}</Table.Td>
                    <Table.Td>{lineCode(s.production_line_id)}</Table.Td>
                    <Table.Td>{typeLabel(s.workstation_type)}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={s.availability} />
                      {s.availability_reason && (
                        <Text size="xs" c="dimmed">
                          {s.availability_reason}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <StatusBadge status={s.status} />
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap" justify="flex-end">
                        <Button
                          size="xs"
                          variant="subtle"
                          onClick={() => setEditing({ kind: 'history', station: s })}
                        >
                          History
                        </Button>
                        <Button
                          size="xs"
                          variant="subtle"
                          onClick={() => setEditing({ kind: 'planning', station: s })}
                        >
                          Planned load
                        </Button>
                        {access.can('resources.machine.read', s.site_id) && (
                          <Button
                            size="xs"
                            variant="subtle"
                            onClick={() => setEditing({ kind: 'machines', station: s })}
                          >
                            Machines
                          </Button>
                        )}
                        {s.status === 'active' &&
                          access.can('resources.workstation.set_availability', s.site_id) && (
                            <Menu>
                              <Menu.Target>
                                <Button
                                  size="xs"
                                  variant="default"
                                  loading={availability.isPending}
                                >
                                  Set availability
                                </Button>
                              </Menu.Target>
                              <Menu.Dropdown>
                                {AVAILABILITY.filter((a) => a !== s.availability).map((a) => (
                                  <Menu.Item
                                    key={a}
                                    onClick={() =>
                                      void availability
                                        .mutateAsync({ station: s, availability: a })
                                        .catch((e: unknown) => notifyError(describeError(e)))
                                    }
                                  >
                                    {a}
                                  </Menu.Item>
                                ))}
                              </Menu.Dropdown>
                            </Menu>
                          )}
                        {access.can('resources.workstation.manage', s.site_id) && (
                          <>
                            {s.status !== 'retired' && (
                              <Button
                                size="xs"
                                variant="default"
                                onClick={() => setEditing({ kind: 'station', station: s })}
                              >
                                Edit
                              </Button>
                            )}
                            <LifecycleActions
                              size="xs"
                              actions={s.allowed_actions}
                              entityLabel={`workstation ${s.code}`}
                              loading={stationAction.isPending}
                              onRun={async (action, reason) => {
                                try {
                                  await stationAction.mutateAsync({ station: s, action, reason });
                                } catch (error) {
                                  notifyError(describeError(error));
                                  throw error;
                                }
                              }}
                            />
                          </>
                        )}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="lines" pt="md">
          <QueryState isLoading={lines.isLoading} error={lines.error}>
            {(lines.data ?? []).length === 0 ? (
              <Text c="dimmed">
                No production lines. Lines are optional: use them to group workstations that work in
                a flow.
              </Text>
            ) : (
              <Table verticalSpacing="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Code</Table.Th>
                    <Table.Th>Name</Table.Th>
                    <Table.Th>Plant</Table.Th>
                    <Table.Th>Description</Table.Th>
                    <Table.Th ta="right">Workstations</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {(lines.data ?? []).map((l) => (
                    <Table.Tr key={l.id}>
                      <Table.Td ff="monospace">{l.code}</Table.Td>
                      <Table.Td>{l.name}</Table.Td>
                      <Table.Td>{plant(l.site_id)}</Table.Td>
                      <Table.Td>
                        <Text size="sm" lineClamp={2}>
                          {l.description ?? ''}
                        </Text>
                      </Table.Td>
                      <Table.Td ta="right">{stationsOnLine(l.id)}</Table.Td>
                      <Table.Td>
                        <StatusBadge status={l.status} />
                      </Table.Td>
                      <Table.Td>
                        {access.can('resources.work_center.manage', l.site_id) && (
                          <Group gap="xs" wrap="nowrap" justify="flex-end">
                            <Button
                              size="xs"
                              variant="default"
                              onClick={() => setEditing({ kind: 'line', line: l })}
                            >
                              Edit
                            </Button>
                            <LifecycleActions
                              size="xs"
                              actions={l.allowed_actions}
                              entityLabel={`production line ${l.code}`}
                              loading={lineAction.isPending}
                              onRun={async (action, reason) => {
                                try {
                                  await lineAction.mutateAsync({ line: l, action, reason });
                                } catch (error) {
                                  notifyError(describeError(error));
                                  throw error;
                                }
                              }}
                            />
                          </Group>
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </QueryState>
        </Tabs.Panel>
      </Tabs>
      {editing?.kind === 'line' && <ProductionLineModal line={editing.line} onClose={close} />}
      {editing?.kind === 'center' && <WorkCenterModal center={editing.center} onClose={close} />}
      {editing?.kind === 'station' && (
        <WorkstationModal station={editing.station} onClose={close} />
      )}
      {editing?.kind === 'history' && (
        <WorkstationHistoryModal station={editing.station} onClose={close} />
      )}
      {editing?.kind === 'machines' && (
        <WorkstationMachinesModal station={editing.station} onClose={close} />
      )}
      {editing?.kind === 'planning' && (
        <WorkstationPlanningModal station={editing.station} onClose={close} />
      )}
    </Stack>
  );
}
