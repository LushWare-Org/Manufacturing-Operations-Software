/**
 * One machine (plan §6.3): header with lifecycle and operational status, then tabs for
 * master data, status history, utilization, availability, meters, specifications and
 * capabilities, workstation assignments, sensors and the equipment timeline.
 */
import { useMemo, useState } from 'react';
import {
  Anchor,
  Badge,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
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
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  AssignmentType,
  type AvailabilityType,
  OPERATIONAL_STATUSES,
  ReadingType,
  type Criticality,
  type MachineDetail,
  type MeterType,
  type OperationalStatus,
  type StateInterval,
  type StatusMode,
  type UpdateMachineBody,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import {
  useAddCapability,
  useAddSpecification,
  useAssignIntervalReason,
  useAssignWorkstation,
  useAssignments,
  useCancelAvailabilityPeriod,
  useCapabilities,
  useCapabilityDefinitions,
  useChangeStatus,
  useCreateAvailabilityPeriod,
  useCreateMeter,
  useEndAssignment,
  useEndCapability,
  useEndSpecification,
  useLifecycleHistory,
  useLocationHistory,
  useMachine,
  useMachineAvailability,
  useMachineHistory,
  useMachineLifecycle,
  useMachineTelemetry,
  useMachineUtilization,
  useMeterReadings,
  useMeters,
  useOperatingHours,
  useReclassifyInterval,
  useRecordMachineEvent,
  useRecordMeterReading,
  useRelocateMachine,
  useSpecifications,
  useStatusHistory,
  useUpdateMachine,
} from '../api/machines';
import { HistoryTable } from '../components/HistoryTable';
import { LifecycleActions } from '../components/LifecycleActions';
import {
  CategoryPicker,
  DowntimeReasonPicker,
  LifecycleBadge,
  LocationPicker,
  ManufacturerPicker,
  OperationalBadge,
  Stat,
  StatusMixBar,
  StatusTimeline,
} from '../components/MachineParts';
import { ProductionLinePicker, WorkCenterPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, formatOptionalDateTime, options, qty } from '../lib/labels';
import { describeError } from '../api/client';
import {
  AVAILABILITY_LABELS,
  CONNECTIVITY_COLORS,
  METER_TYPE_LABELS,
  OPERATIONAL_LABELS,
  OWNERSHIP_LABELS,
  STATUS_MODE_LABELS,
  duration,
  fromLocalInput,
  hours,
  measurementLabel,
  pct,
  toLocalInput,
} from '../lib/machine-labels';
import { UtilizationTable } from './MachinePages';

const run = async (fn: () => Promise<unknown>, success: string) => {
  try {
    await fn();
    notifySuccess(success);
    return true;
  } catch (error) {
    notifyError(describeError(error));
    return false;
  }
};

// -- status change -------------------------------------------------------------------------------
function StatusDialog({ machine, onClose }: { machine: MachineDetail; onClose: () => void }) {
  const change = useChangeStatus();
  const [status, setStatus] = useState<OperationalStatus | null>(null);
  const [reasonCodeId, setReasonCodeId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [at, setAt] = useState('');
  const stop = status && ['unplanned_downtime', 'faulted', 'planned_downtime'].includes(status);
  const submit = async () => {
    if (!status) return;
    try {
      const result = await change.mutateAsync({
        machineId: machine.id,
        body: {
          status,
          reason_code_id: reasonCodeId,
          reason: reason || null,
          occurred_at: fromLocalInput(at),
        },
      });
      notifySuccess(
        result.outcome === 'changed'
          ? `${machine.machine_code} is now ${OPERATIONAL_LABELS[status].toLowerCase()}`
          : `No change (${result.outcome})`,
      );
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Set status of ${machine.machine_code}`} centered>
      <Stack>
        <Text size="sm">
          Now: <OperationalBadge status={machine.operational_status} /> since{' '}
          {formatDateTime(machine.status_since)}
        </Text>
        {machine.status_mode !== 'manual' && (
          <Text size="xs" c="dimmed">
            This machine follows{' '}
            {machine.status_mode === 'automatic' ? 'its sensors' : 'work orders'}; a manual change
            holds until the next automatic signal.
          </Text>
        )}
        <Select
          label="New status"
          data={OPERATIONAL_STATUSES.filter((s) => s !== 'unknown').map((s) => ({
            value: s,
            label: OPERATIONAL_LABELS[s],
          }))}
          value={status}
          onChange={(v) => setStatus(v as OperationalStatus | null)}
          data-autofocus
        />
        {stop && (
          <DowntimeReasonPicker
            label="Reason code"
            value={reasonCodeId}
            onChange={setReasonCodeId}
          />
        )}
        <Textarea
          label="Note"
          description="Required when leaving Faulted or Under maintenance"
          autosize
          minRows={2}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <TextInput
          type="datetime-local"
          label="Happened at"
          description="Leave empty for now"
          value={at}
          onChange={(e) => setAt(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!status} loading={change.isPending} onClick={() => void submit()}>
            Set status
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- overview --------------------------------------------------------------------------------------
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text size="sm">{children || '–'}</Text>
    </div>
  );
}

function EditMachineModal({ machine, onClose }: { machine: MachineDetail; onClose: () => void }) {
  const update = useUpdateMachine();
  const [v, setV] = useState({
    name: machine.name,
    category_id: machine.category_id,
    manufacturer_id: machine.manufacturer_id,
    model: machine.model ?? '',
    serial_number: machine.serial_number ?? '',
    asset_number: machine.asset_number ?? '',
    year_built: machine.year_built ?? ('' as number | string),
    ownership_type: machine.ownership_type,
    criticality: machine.criticality,
    work_center_id: machine.work_center_id,
    production_line_id: machine.production_line_id,
    status_mode: machine.status_mode,
    warranty_end_date: machine.warranty_end_date ?? '',
    description: machine.description ?? '',
    notes: machine.notes ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = <K extends keyof typeof v>(k: K, value: (typeof v)[K]) => setV({ ...v, [k]: value });
  const submit = async () => {
    const n = (s: string) => (s.trim() === '' ? null : s.trim());
    const next: UpdateMachineBody = {
      name: v.name,
      category_id: v.category_id,
      manufacturer_id: v.manufacturer_id,
      model: n(v.model),
      serial_number: n(v.serial_number),
      asset_number: n(v.asset_number),
      year_built: v.year_built === '' ? null : Number(v.year_built),
      ownership_type: v.ownership_type,
      criticality: v.criticality,
      work_center_id: v.work_center_id,
      production_line_id: v.production_line_id,
      status_mode: v.status_mode,
      warranty_end_date: n(v.warranty_end_date),
      description: n(v.description),
      notes: n(v.notes),
    };
    const changes = Object.fromEntries(
      Object.entries(next).filter(
        ([k, value]) => (machine as Record<string, unknown>)[k] !== value,
      ),
    ) as UpdateMachineBody;
    try {
      if (Object.keys(changes).length) await update.mutateAsync({ machine, changes });
      notifySuccess(`${machine.machine_code} saved`);
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, Object.keys(next)));
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Edit ${machine.machine_code}`} size="lg" centered>
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput
            label="Name"
            value={v.name}
            onChange={(e) => set('name', e.currentTarget.value)}
            error={errors.name}
          />
          <CategoryPicker
            label="Category"
            value={v.category_id}
            onChange={(x) => set('category_id', x ?? machine.category_id)}
            error={errors.category_id}
          />
          <ManufacturerPicker
            label="Manufacturer"
            value={v.manufacturer_id}
            onChange={(x) => set('manufacturer_id', x)}
          />
          <TextInput
            label="Model"
            value={v.model}
            onChange={(e) => set('model', e.currentTarget.value)}
          />
          <TextInput
            label="Serial number"
            value={v.serial_number}
            onChange={(e) => set('serial_number', e.currentTarget.value)}
            error={errors.serial_number}
          />
          <TextInput
            label="Asset number"
            value={v.asset_number}
            onChange={(e) => set('asset_number', e.currentTarget.value)}
            error={errors.asset_number}
          />
          <NumberInput
            label="Year built"
            value={v.year_built}
            onChange={(x) => set('year_built', x)}
            error={errors.year_built}
          />
          <TextInput
            type="date"
            label="Warranty ends"
            value={v.warranty_end_date}
            onChange={(e) => set('warranty_end_date', e.currentTarget.value)}
            error={errors.warranty_end_date}
          />
          <Select
            label="Ownership"
            data={options(OWNERSHIP_LABELS)}
            value={v.ownership_type}
            onChange={(x) => x && set('ownership_type', x as typeof v.ownership_type)}
          />
          <Select
            label="Criticality"
            data={['A', 'B', 'C']}
            value={v.criticality}
            onChange={(x) => x && set('criticality', x as Criticality)}
          />
          <WorkCenterPicker
            label="Work center"
            siteId={machine.site_id}
            clearable
            value={v.work_center_id}
            onChange={(x) => set('work_center_id', x)}
            error={errors.work_center_id}
          />
          <ProductionLinePicker
            label="Production line"
            siteId={machine.site_id}
            value={v.production_line_id}
            onChange={(x) => set('production_line_id', x)}
            error={errors.production_line_id}
          />
          <Select
            label="Status mode"
            data={options(STATUS_MODE_LABELS)}
            value={v.status_mode}
            onChange={(x) => x && set('status_mode', x as StatusMode)}
          />
        </SimpleGrid>
        <Textarea
          label="Description"
          autosize
          minRows={2}
          value={v.description}
          onChange={(e) => set('description', e.currentTarget.value)}
        />
        <Textarea
          label="Notes"
          autosize
          minRows={2}
          value={v.notes}
          onChange={(e) => set('notes', e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={update.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function RelocateModal({ machine, onClose }: { machine: MachineDetail; onClose: () => void }) {
  const relocate = useRelocateMachine();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  return (
    <Modal opened onClose={onClose} title={`Move ${machine.machine_code}`} centered>
      <Stack>
        <LocationPicker
          label="New location"
          siteId={machine.site_id}
          value={locationId}
          onChange={setLocationId}
        />
        <TextInput
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!locationId}
            loading={relocate.isPending}
            onClick={() =>
              void run(
                () => relocate.mutateAsync({ machine, locationId: locationId!, reason }),
                `${machine.machine_code} moved`,
              ).then((ok) => ok && onClose())
            }
          >
            Move
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function OverviewTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [editing, setEditing] = useState(false);
  const [moving, setMoving] = useState(false);
  const locations = useLocationHistory(machine.id);
  const lifecycle = useLifecycleHistory(machine.id);
  const canEdit = access.can('resources.machine.update', machine.site_id);
  return (
    <Stack>
      <Card withBorder>
        <Group justify="space-between" mb="sm">
          <Text fw={600}>Master data</Text>
          {canEdit && (
            <Button size="xs" variant="default" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </Group>
        <SimpleGrid cols={{ base: 2, md: 4 }}>
          <Field label="Category">{machine.category_name}</Field>
          <Field label="Manufacturer">{machine.manufacturer_name}</Field>
          <Field label="Model">{machine.model}</Field>
          <Field label="Serial number">{machine.serial_number}</Field>
          <Field label="Asset number">{machine.asset_number}</Field>
          <Field label="Year built">{machine.year_built}</Field>
          <Field label="Ownership">{OWNERSHIP_LABELS[machine.ownership_type]}</Field>
          <Field label="Criticality">{machine.criticality}</Field>
          <Field label="Commissioned">{machine.commissioning_date}</Field>
          <Field label="Warranty ends">{machine.warranty_end_date}</Field>
          <Field label="Status mode">{STATUS_MODE_LABELS[machine.status_mode]}</Field>
          <Field label="Sensors / meters">
            {machine.sensor_count} / {machine.meter_count}
          </Field>
        </SimpleGrid>
        {machine.description && (
          <Text size="sm" mt="sm">
            {machine.description}
          </Text>
        )}
      </Card>
      <Card withBorder>
        <Group justify="space-between" mb="sm">
          <div>
            <Text fw={600}>Location</Text>
            <Breadcrumbs separator="›">
              {machine.location_path.length === 0 ? (
                <Text size="sm" c="dimmed">
                  Not placed
                </Text>
              ) : (
                machine.location_path.map((l) => (
                  <Text key={l.id} size="sm">
                    {l.code} · {l.name}
                  </Text>
                ))
              )}
            </Breadcrumbs>
          </div>
          {access.can('resources.machine.relocate', machine.site_id) && (
            <Button size="xs" variant="default" onClick={() => setMoving(true)}>
              Move
            </Button>
          )}
        </Group>
        <QueryState isLoading={locations.isLoading} error={locations.error}>
          <Table verticalSpacing={4}>
            <Table.Tbody>
              {(locations.data ?? []).map((h) => (
                <Table.Tr key={h.id}>
                  <Table.Td w={170}>{formatDateTime(h.effective_from)}</Table.Td>
                  <Table.Td>
                    {h.from_location ? `${h.from_location.code} → ` : ''}
                    {h.to_location?.code ?? ''}
                  </Table.Td>
                  <Table.Td>{h.reason ?? ''}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
      </Card>
      <Card withBorder>
        <Text fw={600} mb="sm">
          Lifecycle history
        </Text>
        <HistoryTable
          transitions={lifecycle.data}
          isLoading={lifecycle.isLoading}
          error={lifecycle.error}
        />
      </Card>
      {editing && <EditMachineModal machine={machine} onClose={() => setEditing(false)} />}
      {moving && <RelocateModal machine={machine} onClose={() => setMoving(false)} />}
    </Stack>
  );
}

// -- status history ------------------------------------------------------------------------------
function IntervalActions({
  machine,
  interval,
}: {
  machine: MachineDetail;
  interval: StateInterval;
}) {
  const assign = useAssignIntervalReason();
  const reclassify = useReclassifyInterval();
  const [mode, setMode] = useState<'reason' | 'reclassify' | null>(null);
  const [reasonCodeId, setReasonCodeId] = useState<string | null>(interval.reason_code_id);
  const [status, setStatus] = useState<OperationalStatus | null>(null);
  const [note, setNote] = useState('');
  return (
    <>
      <Menu position="bottom-end">
        <Menu.Target>
          <Button size="compact-xs" variant="subtle">
            ⋯
          </Button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item onClick={() => setMode('reason')}>Assign reason</Menu.Item>
          <Menu.Item disabled={!interval.ended_at} onClick={() => setMode('reclassify')}>
            Reclassify…
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <Modal
        opened={mode !== null}
        onClose={() => setMode(null)}
        title={mode === 'reason' ? 'Assign downtime reason' : 'Reclassify interval'}
        centered
      >
        <Stack>
          <Text size="sm">
            {OPERATIONAL_LABELS[interval.status]} · {formatDateTime(interval.started_at)} →{' '}
            {formatOptionalDateTime(interval.ended_at)}
          </Text>
          {mode === 'reason' ? (
            <DowntimeReasonPicker
              label="Reason code"
              value={reasonCodeId}
              onChange={setReasonCodeId}
            />
          ) : (
            <Select
              label="Correct status"
              data={OPERATIONAL_STATUSES.filter(
                (s) => s !== interval.status && s !== 'unknown',
              ).map((s) => ({ value: s, label: OPERATIONAL_LABELS[s] }))}
              value={status}
              onChange={(v) => setStatus(v as OperationalStatus | null)}
            />
          )}
          <Textarea
            label={mode === 'reclassify' ? 'Why (required)' : 'Note'}
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
          />
          <Group justify="flex-end">
            <Button
              loading={assign.isPending || reclassify.isPending}
              onClick={() =>
                void run(
                  () =>
                    mode === 'reason'
                      ? assign.mutateAsync({
                          machineId: machine.id,
                          intervalId: interval.id,
                          reasonCodeId,
                          reason: note,
                        })
                      : reclassify.mutateAsync({
                          machineId: machine.id,
                          intervalId: interval.id,
                          status: status!,
                          reason: note,
                        }),
                  'Status history updated',
                ).then((ok) => ok && setMode(null))
              }
            >
              Save
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}

const DAY = 86_400_000;

function StatusTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [days, setDays] = useState('1');
  const window = useMemo(() => {
    const to = new Date();
    return { from: new Date(to.getTime() - Number(days) * DAY), to };
  }, [days]);
  const history = useStatusHistory(machine.id, {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
  });
  const canCorrect = access.can('resources.machine.correct_status', machine.site_id);
  return (
    <Stack>
      <Group>
        <Select
          data={[
            { value: '1', label: 'Last 24 h' },
            { value: '7', label: 'Last 7 days' },
            { value: '30', label: 'Last 30 days' },
          ]}
          value={days}
          onChange={(v) => setDays(v ?? '1')}
          w={160}
        />
      </Group>
      <QueryState isLoading={history.isLoading} error={history.error}>
        <Card withBorder>
          <StatusTimeline intervals={history.data ?? []} from={window.from} to={window.to} />
        </Card>
        <Table verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Status</Table.Th>
              <Table.Th>From</Table.Th>
              <Table.Th>To</Table.Th>
              <Table.Th ta="right">Duration</Table.Th>
              <Table.Th>Source</Table.Th>
              <Table.Th>Reason</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(history.data ?? []).map((i) => (
              <Table.Tr key={i.id}>
                <Table.Td>
                  <OperationalBadge status={i.status} />
                  {i.original_status && (
                    <Text size="xs" c="dimmed">
                      was {OPERATIONAL_LABELS[i.original_status]}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>{formatDateTime(i.started_at)}</Table.Td>
                <Table.Td>{i.ended_at ? formatDateTime(i.ended_at) : 'now'}</Table.Td>
                <Table.Td ta="right">{duration(i.duration_seconds)}</Table.Td>
                <Table.Td>
                  {i.source_type}
                  {i.source_reference ? ` · ${i.source_reference}` : ''}
                </Table.Td>
                <Table.Td>{[i.reason_name, i.reason].filter(Boolean).join(' — ')}</Table.Td>
                <Table.Td>
                  {canCorrect && <IntervalActions machine={machine} interval={i} />}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
    </Stack>
  );
}

function UtilizationTab({ machine }: { machine: MachineDetail }) {
  const report = useMachineUtilization(machine.id);
  const hoursQ = useOperatingHours(machine.id);
  return (
    <Stack>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {report.data && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              <Stat label="Utilization (7 d)" value={pct(report.data.total.utilization_pct)} />
              <Stat label="Availability (7 d)" value={pct(report.data.total.availability_pct)} />
              <Stat label="Running (7 d)" value={hours(report.data.total.seconds.running ?? 0)} />
              <Stat label="Unplanned stops" value={report.data.total.unplanned_stop_count} />
            </SimpleGrid>
            <Card withBorder>
              <StatusMixBar seconds={report.data.total.seconds} />
            </Card>
            <UtilizationTable rows={report.data.rows} />
          </Stack>
        )}
      </QueryState>
      <QueryState isLoading={hoursQ.isLoading} error={hoursQ.error}>
        {hoursQ.data && (
          <Card withBorder>
            <Text fw={600} mb="xs">
              Operating hours from status history (30 days)
            </Text>
            <Group gap="xl">
              <Text size="sm">Running {hoursQ.data.computed.running_hours.toFixed(1)} h</Text>
              <Text size="sm">Setup {hoursQ.data.computed.setup_hours.toFixed(1)} h</Text>
              <Text size="sm">Idle {hoursQ.data.computed.idle_hours.toFixed(1)} h</Text>
              <Text size="sm">Starts {hoursQ.data.computed.start_count}</Text>
              <Text size="sm">
                Lifetime running {hoursQ.data.computed.lifetime_running_hours.toFixed(0)} h
              </Text>
            </Group>
          </Card>
        )}
      </QueryState>
    </Stack>
  );
}

// -- availability ----------------------------------------------------------------------------------
function AvailabilityTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const availability = useMachineAvailability(machine.id);
  const create = useCreateAvailabilityPeriod();
  const cancel = useCancelAvailabilityPeriod();
  const [type, setType] = useState<AvailabilityType>('reserved');
  const [start, setStart] = useState(toLocalInput(new Date()));
  const [end, setEnd] = useState(toLocalInput(new Date(Date.now() + 2 * 3600_000)));
  const [reason, setReason] = useState('');
  const canSchedule = access.can('resources.machine.schedule', machine.site_id);
  const a = availability.data;
  return (
    <QueryState isLoading={availability.isLoading} error={availability.error}>
      {a && (
        <Stack>
          <Group>
            <Badge color={a.available_now ? 'green' : 'orange'} variant="light" size="lg">
              {a.available_now ? 'Available now' : `Not available: ${a.unavailable_reason ?? ''}`}
            </Badge>
            <Text size="sm" c="dimmed">
              Free in the next 14 days: {hours(a.available_seconds)}
            </Text>
          </Group>
          {canSchedule && (
            <Card withBorder>
              <Group align="flex-end">
                <Select
                  label="Type"
                  data={options(AVAILABILITY_LABELS)}
                  value={type}
                  onChange={(v) => setType((v as AvailabilityType) ?? 'reserved')}
                  w={200}
                />
                <TextInput
                  type="datetime-local"
                  label="From"
                  value={start}
                  onChange={(e) => setStart(e.currentTarget.value)}
                />
                <TextInput
                  type="datetime-local"
                  label="To"
                  value={end}
                  onChange={(e) => setEnd(e.currentTarget.value)}
                />
                <TextInput
                  label="Reason / reference"
                  value={reason}
                  onChange={(e) => setReason(e.currentTarget.value)}
                />
                <Button
                  loading={create.isPending}
                  onClick={() =>
                    void run(
                      () =>
                        create.mutateAsync({
                          machineId: machine.id,
                          body: {
                            availability_type: type,
                            start_at: fromLocalInput(start) ?? '',
                            end_at: fromLocalInput(end) ?? '',
                            reason: reason || null,
                          },
                        }),
                      'Period added',
                    )
                  }
                >
                  Add period
                </Button>
              </Group>
            </Card>
          )}
          <Table verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Type</Table.Th>
                <Table.Th>From</Table.Th>
                <Table.Th>To</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {a.periods.map((p) => (
                <Table.Tr key={p.id}>
                  <Table.Td>
                    {AVAILABILITY_LABELS[p.availability_type]}
                    {p.at_risk && (
                      <Badge ml={6} size="xs" color="red" variant="light">
                        at risk
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>{formatDateTime(p.start_at)}</Table.Td>
                  <Table.Td>{formatDateTime(p.end_at)}</Table.Td>
                  <Table.Td>{p.reason ?? ''}</Table.Td>
                  <Table.Td>
                    {p.source_type}
                    {p.source_reference ? ` · ${p.source_reference}` : ''}
                  </Table.Td>
                  <Table.Td>
                    {canSchedule && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          void run(() => cancel.mutateAsync({ period: p }), 'Period cancelled')
                        }
                      >
                        Cancel
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Card withBorder>
            <Text fw={600} size="sm" mb={4}>
              Free windows
            </Text>
            {a.free_windows.length === 0 ? (
              <Text size="sm" c="dimmed">
                None in this window.
              </Text>
            ) : (
              a.free_windows.map((w) => (
                <Text key={w.start_at} size="sm">
                  {formatDateTime(w.start_at)} → {formatDateTime(w.end_at)}
                </Text>
              ))
            )}
          </Card>
        </Stack>
      )}
    </QueryState>
  );
}

// -- meters ----------------------------------------------------------------------------------------
function MetersTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const meters = useMeters(machine.id);
  const [meterId, setMeterId] = useState<string | null>(null);
  const readings = useMeterReadings(machine.id, meterId);
  const record = useRecordMeterReading();
  const createMeter = useCreateMeter();
  const [value, setValue] = useState<number | string>('');
  const [type, setType] = useState<ReadingType>('reading');
  const [reason, setReason] = useState('');
  const [newMeter, setNewMeter] = useState(false);
  const [m, setM] = useState({
    code: '',
    name: '',
    meter_type: 'running_hours' as MeterType,
    unit: 'h',
    initial: '' as number | string,
  });
  const canRecord = access.can('resources.machine.record_reading', machine.site_id);
  const canCorrect = access.can('resources.machine.correct_reading', machine.site_id);
  const canManage = access.can('resources.machine.update', machine.site_id);
  return (
    <Stack>
      <QueryState isLoading={meters.isLoading} error={meters.error}>
        <Table verticalSpacing={4} highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Meter</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th ta="right">Current</Table.Th>
              <Table.Th ta="right">Lifetime</Table.Th>
              <Table.Th>Read at</Table.Th>
              <Table.Th>Source</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(meters.data ?? []).map((x) => (
              <Table.Tr
                key={x.id}
                style={{ cursor: 'pointer' }}
                bg={meterId === x.id ? 'var(--mantine-color-default-hover)' : undefined}
                onClick={() => setMeterId(meterId === x.id ? null : x.id)}
              >
                <Table.Td>
                  {x.code} · {x.name}
                </Table.Td>
                <Table.Td>{METER_TYPE_LABELS[x.meter_type]}</Table.Td>
                <Table.Td ta="right">
                  {qty(x.current_value)} {x.unit}
                </Table.Td>
                <Table.Td ta="right">
                  {qty(x.current_lifetime_value)} {x.unit}
                </Table.Td>
                <Table.Td>{formatOptionalDateTime(x.current_reading_at)}</Table.Td>
                <Table.Td>{x.source}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      <Group>
        {canManage && (
          <Button size="xs" variant="default" onClick={() => setNewMeter(true)}>
            Add meter
          </Button>
        )}
      </Group>
      {canRecord && meterId && (
        <Card withBorder>
          <Group align="flex-end">
            <Select
              label="Reading type"
              data={(canCorrect ? ReadingType.options : (['reading'] as const)).map((t) => ({
                value: t,
                label: t,
              }))}
              value={type}
              onChange={(v) => setType((v as ReadingType) ?? 'reading')}
              w={150}
            />
            <NumberInput label="Value" value={value} onChange={setValue} w={160} />
            <TextInput
              label="Reason"
              description="Required for reset, replacement, correction"
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value)}
            />
            <Button
              loading={record.isPending}
              onClick={() =>
                void run(
                  () =>
                    record.mutateAsync({
                      machineId: machine.id,
                      body: {
                        meter_id: meterId,
                        value: String(value),
                        reading_type: type,
                        reason: reason || null,
                      },
                    }),
                  'Reading recorded',
                ).then((ok) => ok && setValue(''))
              }
            >
              Record
            </Button>
          </Group>
        </Card>
      )}
      <QueryState isLoading={readings.isLoading} error={readings.error}>
        <Table verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th ta="right">Value</Table.Th>
              <Table.Th ta="right">Delta</Table.Th>
              <Table.Th ta="right">Lifetime</Table.Th>
              <Table.Th>Note</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(readings.data ?? []).map((r) => (
              <Table.Tr key={r.id} c={r.corrected_by_reading_id ? 'dimmed' : undefined}>
                <Table.Td>{formatDateTime(r.recorded_at)}</Table.Td>
                <Table.Td>
                  {r.reading_type}
                  {r.is_abnormal && (
                    <Badge ml={6} size="xs" color="orange" variant="light">
                      abnormal
                    </Badge>
                  )}
                  {r.corrected_by_reading_id && (
                    <Badge ml={6} size="xs" color="gray" variant="light">
                      corrected
                    </Badge>
                  )}
                </Table.Td>
                <Table.Td ta="right">{qty(r.value)}</Table.Td>
                <Table.Td ta="right">{qty(r.delta)}</Table.Td>
                <Table.Td ta="right">{qty(r.lifetime_value)}</Table.Td>
                <Table.Td>{r.reason ?? r.abnormal_reason ?? ''}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      <Modal opened={newMeter} onClose={() => setNewMeter(false)} title="Add meter" centered>
        <Stack>
          <TextInput
            label="Code"
            value={m.code}
            onChange={(e) => setM({ ...m, code: e.currentTarget.value })}
          />
          <TextInput
            label="Name"
            value={m.name}
            onChange={(e) => setM({ ...m, name: e.currentTarget.value })}
          />
          <Select
            label="Type"
            data={options(METER_TYPE_LABELS)}
            value={m.meter_type}
            onChange={(v) => v && setM({ ...m, meter_type: v as MeterType })}
          />
          <TextInput
            label="Unit"
            value={m.unit}
            onChange={(e) => setM({ ...m, unit: e.currentTarget.value })}
          />
          <NumberInput
            label="Initial value"
            value={m.initial}
            onChange={(v) => setM({ ...m, initial: v })}
          />
          <Group justify="flex-end">
            <Button
              loading={createMeter.isPending}
              onClick={() =>
                void run(
                  () =>
                    createMeter.mutateAsync({
                      machineId: machine.id,
                      body: {
                        code: m.code,
                        name: m.name,
                        meter_type: m.meter_type,
                        unit: m.unit,
                        initial_value: m.initial === '' ? null : String(m.initial),
                      },
                    }),
                  'Meter added',
                ).then((ok) => ok && setNewMeter(false))
              }
            >
              Add
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

// -- specifications & capabilities -----------------------------------------------------------------
function SpecsTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [history, setHistory] = useState(false);
  const specs = useSpecifications(machine.id, history);
  const caps = useCapabilities(machine.id, history);
  const addSpec = useAddSpecification();
  const endSpec = useEndSpecification();
  const addCap = useAddCapability();
  const endCap = useEndCapability();
  const definitions = useCapabilityDefinitions('active');
  const [spec, setSpec] = useState({ code: '', name: '', value: '', unit: '' });
  const [cap, setCap] = useState<{
    id: string | null;
    param: string;
    min: string;
    max: string;
    unit: string;
  }>({
    id: null,
    param: '',
    min: '',
    max: '',
    unit: '',
  });
  const canSpec = access.can('resources.machine_spec.manage', machine.site_id);
  const canCap = access.can('resources.machine_capability.manage', machine.site_id);
  return (
    <Stack>
      <Checkbox
        label="Show superseded versions"
        checked={history}
        onChange={(e) => setHistory(e.currentTarget.checked)}
      />
      <Card withBorder>
        <Text fw={600} mb="xs">
          Specifications
        </Text>
        <QueryState isLoading={specs.isLoading} error={specs.error}>
          <Table verticalSpacing={4}>
            <Table.Tbody>
              {(specs.data ?? []).map((s) => (
                <Table.Tr key={s.id} c={s.effective_to ? 'dimmed' : undefined}>
                  <Table.Td ff="monospace">{s.code}</Table.Td>
                  <Table.Td>{s.name}</Table.Td>
                  <Table.Td>
                    {s.value_kind === 'numeric'
                      ? qty(s.numeric_value)
                      : s.value_kind === 'boolean'
                        ? String(s.boolean_value)
                        : s.text_value}{' '}
                    {s.unit ?? ''}
                    {(s.minimum_value || s.maximum_value) &&
                      ` (${qty(s.minimum_value)} … ${qty(s.maximum_value)})`}
                  </Table.Td>
                  <Table.Td>{s.source.replace(/_/g, ' ')}</Table.Td>
                  <Table.Td>
                    {formatDateTime(s.effective_from)}
                    {s.effective_to ? ` → ${formatDateTime(s.effective_to)}` : ''}
                  </Table.Td>
                  <Table.Td>
                    {canSpec && !s.effective_to && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          void run(
                            () => endSpec.mutateAsync({ machineId: machine.id, specId: s.id }),
                            'Specification ended',
                          )
                        }
                      >
                        End
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
        {canSpec && (
          <Group align="flex-end" mt="sm">
            <TextInput
              label="Code"
              value={spec.code}
              onChange={(e) => setSpec({ ...spec, code: e.currentTarget.value })}
              w={140}
            />
            <TextInput
              label="Name"
              value={spec.name}
              onChange={(e) => setSpec({ ...spec, name: e.currentTarget.value })}
            />
            <TextInput
              label="Value"
              value={spec.value}
              onChange={(e) => setSpec({ ...spec, value: e.currentTarget.value })}
              w={120}
            />
            <TextInput
              label="Unit"
              value={spec.unit}
              onChange={(e) => setSpec({ ...spec, unit: e.currentTarget.value })}
              w={90}
            />
            <Button
              loading={addSpec.isPending}
              onClick={() => {
                const numeric = spec.value.trim() !== '' && !Number.isNaN(Number(spec.value));
                void run(
                  () =>
                    addSpec.mutateAsync({
                      machineId: machine.id,
                      body: {
                        code: spec.code,
                        name: spec.name || spec.code,
                        value_kind: numeric ? 'numeric' : 'text',
                        numeric_value: numeric ? spec.value : null,
                        text_value: numeric ? null : spec.value,
                        unit: spec.unit || null,
                      },
                    }),
                  'Specification saved (a new version replaces the old one)',
                ).then((ok) => ok && setSpec({ code: '', name: '', value: '', unit: '' }));
              }}
            >
              Add / revise
            </Button>
          </Group>
        )}
      </Card>
      <Card withBorder>
        <Text fw={600} mb="xs">
          Capabilities
        </Text>
        <QueryState isLoading={caps.isLoading} error={caps.error}>
          <Table verticalSpacing={4}>
            <Table.Tbody>
              {(caps.data ?? []).map((c) => (
                <Table.Tr key={c.id} c={c.effective_to ? 'dimmed' : undefined}>
                  <Table.Td ff="monospace">{c.capability_code}</Table.Td>
                  <Table.Td>{c.capability_name}</Table.Td>
                  <Table.Td>
                    {c.limits
                      .map((l) =>
                        l.limit_kind === 'set'
                          ? `${l.parameter_code}: ${l.allowed_values?.join(', ')}`
                          : `${l.parameter_code}: ${qty(l.minimum_value)} … ${qty(l.maximum_value)} ${l.unit ?? ''}`,
                      )
                      .join(' · ') || '–'}
                  </Table.Td>
                  <Table.Td>
                    {canCap && !c.effective_to && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          void run(
                            () => endCap.mutateAsync({ machineId: machine.id, capabilityId: c.id }),
                            'Capability ended',
                          )
                        }
                      >
                        End
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
        {canCap && (
          <Group align="flex-end" mt="sm">
            <Select
              label="Capability"
              data={(definitions.data ?? []).map((d) => ({
                value: d.id,
                label: `${d.code} · ${d.name}`,
              }))}
              value={cap.id}
              onChange={(v) => setCap({ ...cap, id: v })}
              w={220}
            />
            <TextInput
              label="Limit parameter"
              placeholder="thickness"
              value={cap.param}
              onChange={(e) => setCap({ ...cap, param: e.currentTarget.value })}
              w={150}
            />
            <TextInput
              label="Min"
              value={cap.min}
              onChange={(e) => setCap({ ...cap, min: e.currentTarget.value })}
              w={90}
            />
            <TextInput
              label="Max"
              value={cap.max}
              onChange={(e) => setCap({ ...cap, max: e.currentTarget.value })}
              w={90}
            />
            <TextInput
              label="Unit"
              value={cap.unit}
              onChange={(e) => setCap({ ...cap, unit: e.currentTarget.value })}
              w={80}
            />
            <Button
              disabled={!cap.id}
              loading={addCap.isPending}
              onClick={() =>
                void run(
                  () =>
                    addCap.mutateAsync({
                      machineId: machine.id,
                      body: {
                        capability_definition_id: cap.id!,
                        limits: cap.param
                          ? [
                              {
                                parameter_code: cap.param,
                                limit_kind: 'range',
                                minimum_value: cap.min || null,
                                maximum_value: cap.max || null,
                                unit: cap.unit || null,
                              },
                            ]
                          : [],
                      },
                    }),
                  'Capability added',
                )
              }
            >
              Add
            </Button>
          </Group>
        )}
      </Card>
    </Stack>
  );
}

// -- workstations ----------------------------------------------------------------------------------
function WorkstationsTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const assignments = useAssignments(machine.id, true);
  const assign = useAssignWorkstation();
  const end = useEndAssignment();
  const [workstationId, setWorkstationId] = useState<string | null>(null);
  const [type, setType] = useState<AssignmentType>('primary');
  const canEdit = access.can('resources.machine.update', machine.site_id);
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Production reads these assignments: a machine in production status mode follows the work
        orders on its primary workstation.
      </Text>
      <QueryState isLoading={assignments.isLoading} error={assignments.error}>
        <Table verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Workstation</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>From</Table.Th>
              <Table.Th>To</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(assignments.data ?? []).map((a) => (
              <Table.Tr key={a.id} c={a.effective_to ? 'dimmed' : undefined}>
                <Table.Td>
                  {a.workstation_code} · {a.workstation_name}
                </Table.Td>
                <Table.Td>{a.assignment_type}</Table.Td>
                <Table.Td>{formatDateTime(a.effective_from)}</Table.Td>
                <Table.Td>{formatOptionalDateTime(a.effective_to)}</Table.Td>
                <Table.Td>
                  {canEdit && !a.effective_to && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="red"
                      onClick={() =>
                        void run(
                          () => end.mutateAsync({ machineId: machine.id, assignmentId: a.id }),
                          'Assignment ended',
                        )
                      }
                    >
                      End
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {canEdit && (
        <Group align="flex-end">
          <WorkstationPicker
            label="Workstation"
            siteId={machine.site_id}
            value={workstationId}
            onChange={setWorkstationId}
            w={280}
          />
          <Select
            label="Type"
            data={AssignmentType.options}
            value={type}
            onChange={(v) => setType((v as AssignmentType) ?? 'primary')}
            w={150}
          />
          <Button
            disabled={!workstationId}
            loading={assign.isPending}
            onClick={() =>
              void run(
                () =>
                  assign.mutateAsync({
                    machineId: machine.id,
                    body: { workstation_id: workstationId!, assignment_type: type },
                  }),
                'Workstation assigned',
              )
            }
          >
            Assign
          </Button>
        </Group>
      )}
    </Stack>
  );
}

// -- sensors ----------------------------------------------------------------------------------------
function SensorsTab({ machine }: { machine: MachineDetail }) {
  const navigate = useNavigate();
  const telemetry = useMachineTelemetry(machine.id);
  const t = telemetry.data;
  return (
    <QueryState isLoading={telemetry.isLoading} error={telemetry.error}>
      {t && (
        <Stack>
          {t.open_violations.length > 0 && (
            <Card withBorder style={{ borderColor: 'var(--mantine-color-red-6)' }}>
              <Text fw={600} c="red" mb={4}>
                ⚠ Open threshold violations
              </Text>
              {t.open_violations.map((v) => (
                <Text key={v.id} size="sm">
                  {v.sensor_code}: {v.severity} — {v.threshold_type} {qty(v.threshold_value)}, peak{' '}
                  {qty(v.peak_value)} since {formatDateTime(v.started_at)}
                </Text>
              ))}
            </Card>
          )}
          {t.sensors.length === 0 ? (
            <Text c="dimmed">No active sensors installed.</Text>
          ) : (
            <Table highlightOnHover verticalSpacing={4}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Sensor</Table.Th>
                  <Table.Th>Measures</Table.Th>
                  <Table.Th ta="right">Last value</Table.Th>
                  <Table.Th>Last seen</Table.Th>
                  <Table.Th>Connectivity</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {t.sensors.map((s) => (
                  <Table.Tr
                    key={s.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({ to: '/sensors/$sensorId', params: { sensorId: s.id } })
                    }
                  >
                    <Table.Td>
                      {s.sensor_code} · {s.name}
                    </Table.Td>
                    <Table.Td>{measurementLabel(s.measurement_type)}</Table.Td>
                    <Table.Td ta="right">
                      {s.last_numeric_value !== null
                        ? qty(s.last_numeric_value)
                        : (s.last_text_value ?? '–')}{' '}
                      {s.unit ?? ''}
                    </Table.Td>
                    <Table.Td>{formatOptionalDateTime(s.last_seen_at)}</Table.Td>
                    <Table.Td>
                      <Badge color={CONNECTIVITY_COLORS[s.connectivity]} variant="light">
                        {s.connectivity}
                      </Badge>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- equipment history ------------------------------------------------------------------------------
/** Event-type prefixes the timeline can be filtered by. */
const HISTORY_CATEGORIES = [
  'machine',
  'status',
  'downtime',
  'production',
  'maintenance',
  'inspection',
  'sensor',
  'meter',
  'specification',
  'capability',
  'workstation',
  'availability',
];

function HistoryTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [category, setCategory] = useState<string | null>(null);
  const history = useMachineHistory(machine.id, category);
  const record = useRecordMachineEvent();
  const [type, setType] = useState('maintenance.work_completed');
  const [summary, setSummary] = useState('');
  return (
    <Stack>
      <Group>
        <Select
          placeholder="All events"
          clearable
          data={HISTORY_CATEGORIES}
          value={category}
          onChange={setCategory}
          w={200}
        />
      </Group>
      {access.can('resources.machine.record_event', machine.site_id) && (
        <Group align="flex-end">
          <Select
            label="Record event"
            data={[
              'maintenance.work_completed',
              'inspection.completed',
              'calibration.completed',
              'incident.reported',
              'note.added',
            ]}
            value={type}
            onChange={(v) => setType(v ?? 'note.added')}
            w={240}
          />
          <TextInput
            label="Summary"
            value={summary}
            onChange={(e) => setSummary(e.currentTarget.value)}
            style={{ flex: 1 }}
          />
          <Button
            disabled={!summary.trim()}
            loading={record.isPending}
            onClick={() =>
              void run(
                () =>
                  record.mutateAsync({
                    machineId: machine.id,
                    body: { event_type: type, summary },
                  }),
                'Event recorded',
              ).then((ok) => ok && setSummary(''))
            }
          >
            Record
          </Button>
        </Group>
      )}
      <QueryState isLoading={history.isLoading} error={history.error}>
        <Table verticalSpacing={4}>
          <Table.Tbody>
            {(history.data?.items ?? []).map((e) => (
              <Table.Tr key={e.id}>
                <Table.Td w={170}>{formatDateTime(e.occurred_at)}</Table.Td>
                <Table.Td w={230}>
                  <Text size="xs" ff="monospace">
                    {e.event_type}
                  </Text>
                </Table.Td>
                <Table.Td>{e.summary}</Table.Td>
                <Table.Td w={140}>
                  <Text size="xs" c="dimmed">
                    {e.source_type}
                    {e.source_reference ? ` · ${e.source_reference}` : ''}
                  </Text>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        {history.data?.items.length === 0 && <Text c="dimmed">No events.</Text>}
      </QueryState>
    </Stack>
  );
}

// -- page -------------------------------------------------------------------------------------------
export function MachineDetailPage() {
  const { machineId } = useParams({ strict: false }) as { machineId: string };
  const navigate = useNavigate();
  const access = useAccess();
  const machine = useMachine(machineId);
  const lifecycle = useMachineLifecycle();
  const [settingStatus, setSettingStatus] = useState(false);
  const [tab, setTab] = useState<string | null>('overview');
  const m = machine.data;
  return (
    <QueryState isLoading={machine.isLoading} error={machine.error}>
      {m && (
        <Stack>
          <Anchor size="sm" onClick={() => void navigate({ to: '/machines/registry' })}>
            ← Registry
          </Anchor>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {m.machine_code}
                </Title>
                <LifecycleBadge status={m.lifecycle_status} />
                <OperationalBadge status={m.operational_status} />
                {m.open_violations > 0 && (
                  <Badge color="red" variant="filled">
                    ⚠ {m.open_violations} sensor alert(s)
                  </Badge>
                )}
              </Group>
              <Text>{m.name}</Text>
              <Text size="xs" c="dimmed">
                {OPERATIONAL_LABELS[m.operational_status]} for{' '}
                {duration((Date.now() - new Date(m.status_since).getTime()) / 1000)} · source{' '}
                {m.status_source}
                {m.status_reason ? ` · ${m.status_reason}` : ''}
              </Text>
            </div>
            <Group>
              {access.can('resources.machine.set_status', m.site_id) && (
                <Button variant="default" onClick={() => setSettingStatus(true)}>
                  Set status
                </Button>
              )}
              {access.can('resources.machine.lifecycle', m.site_id) && (
                <LifecycleActions
                  actions={m.allowed_actions}
                  entityLabel={m.machine_code}
                  loading={lifecycle.isPending}
                  needsReason={(a) => a === 'retire' || a === 'decommission' || a === 'dispose'}
                  onRun={(action, reason) =>
                    lifecycle
                      .mutateAsync({ machine: m, action, reason })
                      .then(() =>
                        notifySuccess(`${m.machine_code}: ${action.replace('_', ' ')} done`),
                      )
                      .catch((error: unknown) => {
                        notifyError(describeError(error));
                        throw error;
                      })
                  }
                />
              )}
            </Group>
          </Group>
          <Tabs value={tab} onChange={setTab} keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="status">Status history</Tabs.Tab>
              <Tabs.Tab value="utilization">Utilization</Tabs.Tab>
              <Tabs.Tab value="availability">Availability</Tabs.Tab>
              <Tabs.Tab value="meters">Meters</Tabs.Tab>
              <Tabs.Tab value="specs">Specs & capabilities</Tabs.Tab>
              <Tabs.Tab value="workstations">Workstations</Tabs.Tab>
              {access.can('resources.sensor.read', m.site_id) && (
                <Tabs.Tab value="sensors">Sensors</Tabs.Tab>
              )}
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="overview" pt="md">
              <OverviewTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="status" pt="md">
              <StatusTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="utilization" pt="md">
              <UtilizationTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="availability" pt="md">
              <AvailabilityTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="meters" pt="md">
              <MetersTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="specs" pt="md">
              <SpecsTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="workstations" pt="md">
              <WorkstationsTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="sensors" pt="md">
              <SensorsTab machine={m} />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <HistoryTab machine={m} />
            </Tabs.Panel>
          </Tabs>
          {settingStatus && <StatusDialog machine={m} onClose={() => setSettingStatus(false)} />}
        </Stack>
      )}
    </QueryState>
  );
}
