/**
 * One machine (plan §6.3): header with lifecycle and operational status, then tabs for
 * master data, status history, utilization and operating hours, availability, meters,
 * specifications and capabilities, workstation assignments, sensors, the equipment
 * timeline and documents.
 */
import { useMemo, useState, type ReactNode } from 'react';
import {
  Anchor,
  Badge,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  FileButton,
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
  DOCUMENT_TYPES,
  OPERATIONAL_STATUSES,
  ReadingType,
  type AvailabilityPeriod,
  type Criticality,
  type DocumentType,
  type MachineCapability,
  type MachineDetail,
  type MachineEvent,
  type MachineSpecification,
  type Meter,
  type OperationalStatus,
  type OwnershipType,
  type StateInterval,
  type StatusMode,
  type UpdateMachineBody,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useAssignIntervalReason,
  useAssignWorkstation,
  useAssignments,
  useCancelAvailabilityPeriod,
  useCapabilities,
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
import { downloadDocument, useDocuments, useUploadDocument } from '../api/platform';
import { HistoryTable } from '../components/HistoryTable';
import { LifecycleActions } from '../components/LifecycleActions';
import {
  CapabilityModal,
  DepartmentPicker,
  MeterModal,
  PeriodModal,
  SpecificationModal,
  StatusDialog,
  useDateRange,
} from '../components/MachineForms';
import {
  CategoryPicker,
  ColumnChart,
  DowntimeReasonPicker,
  LifecycleBadge,
  LocationPicker,
  MachinePicker,
  ManufacturerPicker,
  OperationalBadge,
  Stat,
  StatusMixBar,
  StatusTimeline,
} from '../components/MachineParts';
import { ProductionLinePicker, WorkCenterPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, formatOptionalDateTime, options, qty } from '../lib/labels';
import {
  AVAILABILITY_LABELS,
  CONNECTIVITY_COLORS,
  METER_TYPE_LABELS,
  OPERATIONAL_LABELS,
  OWNERSHIP_LABELS,
  STATUS_MODE_LABELS,
  duration,
  hours,
  measurementLabel,
  pct,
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

// -- overview --------------------------------------------------------------------------------------
function Field({ label, children }: { label: string; children: ReactNode }) {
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
    owner_name: machine.owner_name ?? '',
    criticality: machine.criticality,
    parent_machine_id: machine.parent_machine_id,
    department_id: machine.department_id,
    work_center_id: machine.work_center_id,
    production_line_id: machine.production_line_id,
    status_mode: machine.status_mode,
    purchase_date: machine.purchase_date ?? '',
    installation_date: machine.installation_date ?? '',
    commissioning_date: machine.commissioning_date ?? '',
    warranty_start_date: machine.warranty_start_date ?? '',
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
      owner_name: n(v.owner_name),
      criticality: v.criticality,
      parent_machine_id: v.parent_machine_id,
      department_id: v.department_id,
      work_center_id: v.work_center_id,
      production_line_id: v.production_line_id,
      status_mode: v.status_mode,
      purchase_date: n(v.purchase_date),
      installation_date: n(v.installation_date),
      commissioning_date: n(v.commissioning_date),
      warranty_start_date: n(v.warranty_start_date),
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
  const date = (
    k:
      | 'purchase_date'
      | 'installation_date'
      | 'commissioning_date'
      | 'warranty_start_date'
      | 'warranty_end_date',
    label: string,
  ) => (
    <TextInput
      type="date"
      label={label}
      value={v[k]}
      onChange={(e) => set(k, e.currentTarget.value)}
      error={errors[k]}
    />
  );
  return (
    <Modal opened onClose={onClose} title={`Edit ${machine.machine_code}`} size="xl" centered>
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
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
          <Select
            label="Ownership"
            data={options(OWNERSHIP_LABELS)}
            value={v.ownership_type}
            onChange={(x) => x && set('ownership_type', x as OwnershipType)}
          />
          <TextInput
            label="Owner"
            value={v.owner_name}
            onChange={(e) => set('owner_name', e.currentTarget.value)}
          />
          <Select
            label="Criticality"
            data={['A', 'B', 'C']}
            value={v.criticality}
            onChange={(x) => x && set('criticality', x as Criticality)}
          />
          <Select
            label="Status mode"
            data={options(STATUS_MODE_LABELS)}
            value={v.status_mode}
            onChange={(x) => x && set('status_mode', x as StatusMode)}
          />
          <MachinePicker
            label="Part of machine"
            placeholder="None"
            siteId={machine.site_id}
            value={v.parent_machine_id}
            onChange={(x) => set('parent_machine_id', x === machine.id ? null : x)}
            error={errors.parent_machine_id}
          />
          <DepartmentPicker
            label="Department"
            siteId={machine.site_id}
            value={v.department_id}
            onChange={(x) => set('department_id', x)}
            error={errors.department_id}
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
          {date('purchase_date', 'Purchased')}
          {date('installation_date', 'Installed')}
          {date('commissioning_date', 'Commissioned')}
          {date('warranty_start_date', 'Warranty starts')}
          {date('warranty_end_date', 'Warranty ends')}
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
  const navigate = useNavigate();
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
          <Field label="Ownership">
            {OWNERSHIP_LABELS[machine.ownership_type]}
            {machine.owner_name ? ` · ${machine.owner_name}` : ''}
          </Field>
          <Field label="Criticality">{machine.criticality}</Field>
          <Field label="Purchased">{machine.purchase_date}</Field>
          <Field label="Installed">{machine.installation_date}</Field>
          <Field label="Commissioned">{machine.commissioning_date}</Field>
          <Field label="Warranty">
            {machine.warranty_start_date || machine.warranty_end_date
              ? `${machine.warranty_start_date ?? '…'} → ${machine.warranty_end_date ?? '…'}`
              : ''}
          </Field>
          <Field label="Status mode">{STATUS_MODE_LABELS[machine.status_mode]}</Field>
          <Field label="Part of">
            {machine.parent_machine_id && (
              <Anchor
                size="sm"
                onClick={() =>
                  void navigate({
                    to: '/machines/$machineId',
                    params: { machineId: machine.parent_machine_id! },
                  })
                }
              >
                parent machine
              </Anchor>
            )}
          </Field>
          <Field label="Sensors / meters">
            {machine.sensor_count} / {machine.meter_count}
          </Field>
        </SimpleGrid>
        {machine.description && (
          <Text size="sm" mt="sm">
            {machine.description}
          </Text>
        )}
        {machine.notes && (
          <Text size="sm" mt="xs" c="dimmed">
            {machine.notes}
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
          <Button size="compact-xs" variant="subtle" aria-label="Interval actions">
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
              ).map((s) => ({
                value: s,
                label: OPERATIONAL_LABELS[s],
              }))}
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

function StatusTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const { range, control } = useDateRange('1');
  const history = useStatusHistory(machine.id, {
    from: range.from.toISOString(),
    to: range.to.toISOString(),
  });
  const canCorrect = access.can('resources.machine.correct_status', machine.site_id);
  return (
    <Stack>
      {control}
      <QueryState isLoading={history.isLoading} error={history.error}>
        <Card withBorder>
          <StatusTimeline intervals={history.data ?? []} from={range.from} to={range.to} />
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
  const { range, control } = useDateRange('7');
  const window = { from: range.from.toISOString(), to: range.to.toISOString() };
  const report = useMachineUtilization(machine.id, window);
  const hoursQ = useOperatingHours(machine.id, window);
  return (
    <Stack>
      {control}
      <QueryState isLoading={report.isLoading} error={report.error}>
        {report.data && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              <Stat label="Utilization" value={pct(report.data.total.utilization_pct)} />
              <Stat label="Availability" value={pct(report.data.total.availability_pct)} />
              <Stat label="Running" value={hours(report.data.total.seconds.running ?? 0)} />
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
              Operating hours from status history
            </Text>
            <Group gap="xl" mb="sm">
              <Text size="sm">Running {hoursQ.data.computed.running_hours.toFixed(1)} h</Text>
              <Text size="sm">Setup {hoursQ.data.computed.setup_hours.toFixed(1)} h</Text>
              <Text size="sm">Idle {hoursQ.data.computed.idle_hours.toFixed(1)} h</Text>
              <Text size="sm">Starts {hoursQ.data.computed.start_count}</Text>
              <Text size="sm">
                Lifetime running {hoursQ.data.computed.lifetime_running_hours.toFixed(0)} h
              </Text>
            </Group>
            <Text size="xs" c="dimmed" mb={4}>
              Running hours per day
            </Text>
            <ColumnChart
              data={hoursQ.data.daily.map((d) => ({ label: d.day, value: d.running_hours }))}
              unit="h"
              max={24}
            />
            <Table verticalSpacing={2} mt="sm">
              <Table.Tbody>
                {[...hoursQ.data.daily].reverse().map((d) => (
                  <Table.Tr key={d.day}>
                    <Table.Td>{d.day}</Table.Td>
                    <Table.Td ta="right" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {d.running_hours.toFixed(1)} h
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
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
  const cancel = useCancelAvailabilityPeriod();
  const [editing, setEditing] = useState<AvailabilityPeriod | 'new' | null>(null);
  const canSchedule = access.can('resources.machine.schedule', machine.site_id);
  const a = availability.data;
  return (
    <QueryState isLoading={availability.isLoading} error={availability.error}>
      {a && (
        <Stack>
          <Group justify="space-between">
            <Group>
              <Badge color={a.available_now ? 'green' : 'orange'} variant="light" size="lg">
                {a.available_now ? 'Available now' : `Not available: ${a.unavailable_reason ?? ''}`}
              </Badge>
              <Text size="sm" c="dimmed">
                Free in the next 14 days: {hours(a.available_seconds)}
              </Text>
            </Group>
            {canSchedule && <Button onClick={() => setEditing('new')}>Add period</Button>}
          </Group>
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
                      <Group gap={4} justify="flex-end" wrap="nowrap">
                        <Button size="compact-xs" variant="subtle" onClick={() => setEditing(p)}>
                          Edit
                        </Button>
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
                      </Group>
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
          {editing && (
            <PeriodModal
              machineId={machine.id}
              period={editing === 'new' ? null : editing}
              onClose={() => setEditing(null)}
            />
          )}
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
  const [value, setValue] = useState<number | string>('');
  const [type, setType] = useState<ReadingType>('reading');
  const [reason, setReason] = useState('');
  const [editing, setEditing] = useState<Meter | 'new' | null>(null);
  const canRecord = access.can('resources.machine.record_reading', machine.site_id);
  const canCorrect = access.can('resources.machine.correct_reading', machine.site_id);
  const canManage = access.can('resources.machine.update', machine.site_id);
  const selected = meters.data?.find((x) => x.id === meterId);
  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          Click a meter to see its readings and record a new one.
        </Text>
        {canManage && (
          <Button size="xs" variant="default" onClick={() => setEditing('new')}>
            Add meter
          </Button>
        )}
      </Group>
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
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(meters.data ?? []).map((x) => (
              <Table.Tr
                key={x.id}
                style={{ cursor: 'pointer' }}
                bg={meterId === x.id ? 'var(--mantine-color-default-hover)' : undefined}
                c={x.status === 'inactive' ? 'dimmed' : undefined}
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
                <Table.Td>
                  {canManage && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditing(x);
                      }}
                    >
                      Edit
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {canRecord && selected && selected.status === 'active' && (
        <Card withBorder>
          <Text size="sm" fw={600} mb="xs">
            Record reading for {selected.code}
          </Text>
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
            <NumberInput
              label={`Value (${selected.unit})`}
              value={value}
              onChange={setValue}
              w={160}
            />
            <TextInput
              label="Reason"
              description="Required for reset, replacement, correction"
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value)}
            />
            <Button
              disabled={value === ''}
              loading={record.isPending}
              onClick={() =>
                void run(
                  () =>
                    record.mutateAsync({
                      machineId: machine.id,
                      body: {
                        meter_id: selected.id,
                        value: String(value),
                        reading_type: type,
                        reason: reason || null,
                      },
                    }),
                  'Reading recorded',
                ).then((ok) => {
                  if (ok) {
                    setValue('');
                    setReason('');
                  }
                })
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
      {editing && (
        <MeterModal
          machineId={machine.id}
          meter={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// -- specifications & capabilities -----------------------------------------------------------------
function specValue(s: MachineSpecification) {
  const v =
    s.value_kind === 'numeric'
      ? qty(s.numeric_value)
      : s.value_kind === 'boolean'
        ? s.boolean_value
          ? 'Yes'
          : 'No'
        : s.text_value;
  const range =
    s.minimum_value || s.maximum_value
      ? ` (${qty(s.minimum_value)} … ${qty(s.maximum_value)})`
      : '';
  return `${v ?? '–'} ${s.unit ?? ''}${range}`;
}

function SpecsTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [history, setHistory] = useState(false);
  const specs = useSpecifications(machine.id, history);
  const caps = useCapabilities(machine.id, history);
  const endSpec = useEndSpecification();
  const endCap = useEndCapability();
  const [specEdit, setSpecEdit] = useState<MachineSpecification | 'new' | null>(null);
  const [capEdit, setCapEdit] = useState<MachineCapability | 'new' | null>(null);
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
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Specifications</Text>
          {canSpec && (
            <Button size="xs" variant="default" onClick={() => setSpecEdit('new')}>
              Add specification
            </Button>
          )}
        </Group>
        <QueryState isLoading={specs.isLoading} error={specs.error}>
          {(specs.data ?? []).length === 0 ? (
            <Text size="sm" c="dimmed">
              No specifications yet.
            </Text>
          ) : (
            <Table verticalSpacing={4}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Value</Table.Th>
                  <Table.Th>Source</Table.Th>
                  <Table.Th>Effective</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(specs.data ?? []).map((s) => (
                  <Table.Tr key={s.id} c={s.effective_to ? 'dimmed' : undefined}>
                    <Table.Td ff="monospace">
                      {s.code}
                      {s.is_critical && (
                        <Badge ml={6} size="xs" color="orange" variant="light">
                          critical
                        </Badge>
                      )}
                    </Table.Td>
                    <Table.Td>{s.name}</Table.Td>
                    <Table.Td>{specValue(s)}</Table.Td>
                    <Table.Td>{s.source.replace(/_/g, ' ')}</Table.Td>
                    <Table.Td>
                      {formatDateTime(s.effective_from)}
                      {s.effective_to ? ` → ${formatDateTime(s.effective_to)}` : ''}
                      {s.change_reason && (
                        <Text size="xs" c="dimmed">
                          {s.change_reason}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      {canSpec && !s.effective_to && (
                        <Group gap={4} justify="flex-end" wrap="nowrap">
                          <Button size="compact-xs" variant="subtle" onClick={() => setSpecEdit(s)}>
                            Revise
                          </Button>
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
                        </Group>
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
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Capabilities</Text>
          {canCap && (
            <Button size="xs" variant="default" onClick={() => setCapEdit('new')}>
              Add capability
            </Button>
          )}
        </Group>
        <QueryState isLoading={caps.isLoading} error={caps.error}>
          {(caps.data ?? []).length === 0 ? (
            <Text size="sm" c="dimmed">
              No capabilities yet.
            </Text>
          ) : (
            <Table verticalSpacing={4}>
              <Table.Tbody>
                {(caps.data ?? []).map((c) => (
                  <Table.Tr key={c.id} c={c.effective_to ? 'dimmed' : undefined}>
                    <Table.Td ff="monospace">{c.capability_code}</Table.Td>
                    <Table.Td>
                      {c.capability_name}
                      {c.notes && (
                        <Text size="xs" c="dimmed">
                          {c.notes}
                        </Text>
                      )}
                    </Table.Td>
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
                        <Group gap={4} justify="flex-end" wrap="nowrap">
                          <Button size="compact-xs" variant="subtle" onClick={() => setCapEdit(c)}>
                            Revise
                          </Button>
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="red"
                            onClick={() =>
                              void run(
                                () =>
                                  endCap.mutateAsync({ machineId: machine.id, capabilityId: c.id }),
                                'Capability ended',
                              )
                            }
                          >
                            End
                          </Button>
                        </Group>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
      </Card>
      {specEdit && (
        <SpecificationModal
          machineId={machine.id}
          spec={specEdit === 'new' ? null : specEdit}
          onClose={() => setSpecEdit(null)}
        />
      )}
      {capEdit && (
        <CapabilityModal
          machineId={machine.id}
          capability={capEdit === 'new' ? null : capEdit}
          onClose={() => setCapEdit(null)}
        />
      )}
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
  'calibration',
  'incident',
  'note',
  'sensor',
  'meter',
  'specification',
  'capability',
  'workstation',
  'availability',
];

/** Event types people may record by hand (the server accepts these prefixes). */
const RECORDABLE = [
  'maintenance.work_completed',
  'inspection.completed',
  'calibration.completed',
  'incident.reported',
  'note.added',
];
const isRecordable = (e: MachineEvent) =>
  /^(maintenance|inspection|calibration|note|incident)\./.test(e.event_type);

function HistoryTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const [category, setCategory] = useState<string | null>(null);
  const history = useMachineHistory(machine.id, category);
  const record = useRecordMachineEvent();
  const [type, setType] = useState('maintenance.work_completed');
  const [summary, setSummary] = useState('');
  const [correcting, setCorrecting] = useState<MachineEvent | null>(null);
  const [correction, setCorrection] = useState('');
  const canRecord = access.can('resources.machine.record_event', machine.site_id);
  const events = history.data?.pages.flatMap((p) => p.items) ?? [];
  const corrected = new Set(events.map((e) => e.corrects_event_id).filter(Boolean));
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
      {canRecord && (
        <Group align="flex-end">
          <Select
            label="Record event"
            data={RECORDABLE}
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
        {events.length === 0 ? (
          <Text c="dimmed">No events.</Text>
        ) : (
          <Table verticalSpacing={4}>
            <Table.Tbody>
              {events.map((e) => (
                <Table.Tr key={e.id} c={corrected.has(e.id) ? 'dimmed' : undefined}>
                  <Table.Td w={170}>{formatDateTime(e.occurred_at)}</Table.Td>
                  <Table.Td w={240}>
                    <Text size="xs" ff="monospace">
                      {e.event_type}
                    </Text>
                    {e.is_correction && (
                      <Badge size="xs" variant="light">
                        correction
                      </Badge>
                    )}
                    {corrected.has(e.id) && (
                      <Badge size="xs" color="gray" variant="light">
                        corrected
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>{e.summary}</Table.Td>
                  <Table.Td w={140}>
                    <Text size="xs" c="dimmed">
                      {e.source_type}
                      {e.source_reference ? ` · ${e.source_reference}` : ''}
                    </Text>
                  </Table.Td>
                  <Table.Td w={80}>
                    {canRecord && isRecordable(e) && !e.is_correction && !corrected.has(e.id) && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() => {
                          setCorrecting(e);
                          setCorrection(e.summary);
                        }}
                      >
                        Correct
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {history.hasNextPage && (
          <Group justify="center">
            <Button
              variant="default"
              loading={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              Load older events
            </Button>
          </Group>
        )}
      </QueryState>
      <Modal
        opened={correcting !== null}
        onClose={() => setCorrecting(null)}
        title="Correct event"
        centered
      >
        {correcting && (
          <Stack>
            <Text size="sm" c="dimmed">
              The original stays in the history, marked as corrected; the correction is recorded
              with your name.
            </Text>
            <Text size="sm">
              {formatDateTime(correcting.occurred_at)} · {correcting.event_type}
            </Text>
            <Textarea
              label="Corrected summary"
              autosize
              value={correction}
              onChange={(e) => setCorrection(e.currentTarget.value)}
            />
            <Group justify="flex-end">
              <Button
                disabled={!correction.trim()}
                loading={record.isPending}
                onClick={() =>
                  void run(
                    () =>
                      record.mutateAsync({
                        machineId: machine.id,
                        body: {
                          event_type: correcting.event_type,
                          summary: correction,
                          occurred_at: correcting.occurred_at,
                          details: correcting.details,
                          corrects_event_id: correcting.id,
                        },
                      }),
                    'Correction recorded',
                  ).then((ok) => ok && setCorrecting(null))
                }
              >
                Save correction
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}

// -- documents ---------------------------------------------------------------------------------------
function DocumentsTab({ machine }: { machine: MachineDetail }) {
  const access = useAccess();
  const documents = useDocuments({ entityType: 'machine', entityId: machine.id });
  const upload = useUploadDocument();
  const [title, setTitle] = useState('');
  const [type, setType] = useState<DocumentType>('manual');
  const [progress, setProgress] = useState<number | null>(null);
  const rows = documents.data?.pages.flatMap((p) => p.items) ?? [];
  const canUpload = access.can('organization.document.create', machine.site_id);
  const send = async (file: File) => {
    try {
      setProgress(0);
      await upload.mutateAsync({
        file,
        metadata: {
          title: title.trim() || file.name,
          document_type: type,
          site_id: machine.site_id,
          entity_type: 'machine',
          entity_id: machine.id,
          metadata: { machine_code: machine.machine_code },
        },
        onProgress: setProgress,
      });
      notifySuccess('Document uploaded');
      setTitle('');
    } catch (error) {
      notifyError(describeError(error));
    } finally {
      setProgress(null);
    }
  };
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Manuals, drawings, certificates and reports for this machine. They also appear under
        Documents.
      </Text>
      {canUpload && (
        <Group align="flex-end">
          <TextInput
            label="Title"
            placeholder="Defaults to the file name"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            w={280}
          />
          <Select
            label="Type"
            data={Object.entries(DOCUMENT_TYPES).map(([value, label]) => ({ value, label }))}
            value={type}
            onChange={(v) => setType((v as DocumentType) ?? 'manual')}
            w={180}
          />
          <FileButton onChange={(f) => f && void send(f)}>
            {(props) => (
              <Button {...props} loading={upload.isPending}>
                {progress !== null ? `Uploading ${progress}%` : 'Upload file'}
              </Button>
            )}
          </FileButton>
        </Group>
      )}
      <QueryState isLoading={documents.isLoading} error={documents.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No documents attached.</Text>
        ) : (
          <Table verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Title</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>File</Table.Th>
                <Table.Th>Version</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>{d.title}</Table.Td>
                  <Table.Td>{DOCUMENT_TYPES[d.document_type]}</Table.Td>
                  <Table.Td>{d.current_version?.original_file_name ?? '–'}</Table.Td>
                  <Table.Td>
                    {d.current_version ? `v${d.current_version.version_no}` : '–'}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={d.status} />
                  </Table.Td>
                  <Table.Td>
                    {d.current_version && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          void downloadDocument(d).catch((e: unknown) =>
                            notifyError(describeError(e)),
                          )
                        }
                      >
                        Download
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {documents.hasNextPage && (
          <Button variant="default" onClick={() => void documents.fetchNextPage()}>
            Load more
          </Button>
        )}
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
  const statusTarget = useMemo(
    () =>
      m
        ? {
            id: m.id,
            code: m.machine_code,
            status: m.operational_status,
            since: m.status_since,
            mode: m.status_mode,
          }
        : null,
    [m],
  );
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
              <Tabs.Tab value="utilization">Utilization & hours</Tabs.Tab>
              <Tabs.Tab value="availability">Availability</Tabs.Tab>
              <Tabs.Tab value="meters">Meters</Tabs.Tab>
              <Tabs.Tab value="specs">Specs & capabilities</Tabs.Tab>
              <Tabs.Tab value="workstations">Workstations</Tabs.Tab>
              {access.can('resources.sensor.read', m.site_id) && (
                <Tabs.Tab value="sensors">Sensors</Tabs.Tab>
              )}
              <Tabs.Tab value="history">History</Tabs.Tab>
              {access.can('organization.document.read', m.site_id) && (
                <Tabs.Tab value="documents">Documents</Tabs.Tab>
              )}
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
            <Tabs.Panel value="documents" pt="md">
              <DocumentsTab machine={m} />
            </Tabs.Panel>
          </Tabs>
          {settingStatus && statusTarget && (
            <StatusDialog machine={statusTarget} onClose={() => setSettingStatus(false)} />
          )}
        </Stack>
      )}
    </QueryState>
  );
}
