/** Sensors: list, registration, and one sensor with readings, thresholds and violations (plan §6.6). */
import { useMemo, useState } from 'react';
import {
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  MEASUREMENT_TYPES,
  SensorType,
  type MeasurementType,
  type SensorThreshold,
  type Severity,
  type ThresholdType,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useCreateThreshold,
  useInstallSensor,
  useIntegrations,
  useSaveSensor,
  useSensor,
  useSensorAction,
  useSensorConnectivity,
  useSensorHistory,
  useSensorReadings,
  useSensorPages,
  useSensorViolations,
  useThresholdAction,
  useThresholds,
  useUpdateThreshold,
} from '../api/machines';
import { useSession } from '../api/session';
import { HistoryTable } from '../components/HistoryTable';
import { SensorEditModal } from '../components/MachineForms';
import { LineChart, MachinePicker, type Point } from '../components/MachineParts';
import { PlantPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, formatOptionalDateTime, qty } from '../lib/labels';
import { CONNECTIVITY_COLORS, HEALTH_COLORS, measurementLabel } from '../lib/machine-labels';

const MEASUREMENT_OPTIONS = (Object.keys(MEASUREMENT_TYPES) as MeasurementType[]).map((t) => ({
  value: t,
  label: `${measurementLabel(t)}${MEASUREMENT_TYPES[t].unit ? ` (${MEASUREMENT_TYPES[t].unit})` : ''}`,
}));

function RegisterSensorModal({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const save = useSaveSensor();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const integrations = useIntegrations(siteId);
  const [v, setV] = useState({
    sensor_code: '',
    name: '',
    measurement_type: 'temperature' as MeasurementType,
    sensor_type: 'physical' as SensorType,
    unit: '',
    machine_id: null as string | null,
    integration_id: null as string | null,
    external_id: '',
    stale_after_seconds: 300 as number | string,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      const s = await save.mutateAsync({
        create: {
          site_id: siteId ?? '',
          sensor_code: v.sensor_code,
          name: v.name,
          measurement_type: v.measurement_type,
          sensor_type: v.sensor_type,
          unit: v.unit || null,
          machine_id: v.machine_id,
          integration_id: v.integration_id,
          external_id: v.external_id || null,
          stale_after_seconds: Number(v.stale_after_seconds) || 300,
        },
      });
      notifySuccess(`Sensor ${s.sensor_code} registered`);
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, ['site_id', 'sensor_code', 'name', 'unit', 'machine_id', 'external_id']),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title="Register sensor" size="lg" centered>
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
          <TextInput
            label="Sensor code"
            value={v.sensor_code}
            onChange={(e) => setV({ ...v, sensor_code: e.currentTarget.value })}
            error={errors.sensor_code}
            data-autofocus
          />
          <TextInput
            label="Name"
            value={v.name}
            onChange={(e) => setV({ ...v, name: e.currentTarget.value })}
            error={errors.name}
          />
          <Select
            label="Measures"
            searchable
            data={MEASUREMENT_OPTIONS}
            value={v.measurement_type}
            onChange={(x) => x && setV({ ...v, measurement_type: x as MeasurementType })}
          />
          <Select
            label="Sensor type"
            data={SensorType.options}
            value={v.sensor_type}
            onChange={(x) => x && setV({ ...v, sensor_type: x as SensorType })}
          />
          <TextInput
            label="Unit"
            description="Only for type Other; others use the canonical unit"
            value={v.unit}
            onChange={(e) => setV({ ...v, unit: e.currentTarget.value })}
            error={errors.unit}
          />
          <MachinePicker
            label="Installed on"
            siteId={siteId}
            value={v.machine_id}
            onChange={(x) => setV({ ...v, machine_id: x })}
            error={errors.machine_id}
          />
          <Select
            label="Integration"
            clearable
            data={(integrations.data ?? [])
              .filter((i) => i.status === 'active')
              .map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` }))}
            value={v.integration_id}
            onChange={(x) => setV({ ...v, integration_id: x })}
          />
          <TextInput
            label="External id"
            description="PLC tag / topic the gateway sends"
            value={v.external_id}
            onChange={(e) => setV({ ...v, external_id: e.currentTarget.value })}
            error={errors.external_id}
          />
          <NumberInput
            label="Stale after (s)"
            min={10}
            value={v.stale_after_seconds}
            onChange={(x) => setV({ ...v, stale_after_seconds: x })}
          />
        </SimpleGrid>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} onClick={() => void submit()}>
            Register
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function SensorsPage() {
  const session = useSession();
  const access = useAccess();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [stale, setStale] = useState<'all' | 'stale'>('all');
  const [registering, setRegistering] = useState(false);
  const sensors = useSensorPages({
    siteId: session.siteId || null,
    q,
    stale: stale === 'stale' ? true : null,
  });
  const rows = sensors.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Sensors</Title>
          <Text c="dimmed" size="sm">
            Telemetry points, their machines and whether they are still reporting.
          </Text>
        </div>
        {access.canAny('resources.sensor.manage') && (
          <Button onClick={() => setRegistering(true)}>Register sensor</Button>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Search code, name, external id"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
          w={300}
        />
        <SegmentedControl
          value={stale}
          onChange={(x) => setStale(x as 'all' | 'stale')}
          data={[
            { value: 'all', label: 'All' },
            { value: 'stale', label: 'Not reporting' },
          ]}
        />
      </Group>
      <QueryState isLoading={sensors.isLoading} error={sensors.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No sensors match.</Text>
        ) : (
          <Table highlightOnHover verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Sensor</Table.Th>
                <Table.Th>Measures</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th ta="right">Last value</Table.Th>
                <Table.Th>Last seen</Table.Th>
                <Table.Th>Connectivity</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((s) => (
                <Table.Tr
                  key={s.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/sensors/$sensorId', params: { sensorId: s.id } })
                  }
                >
                  <Table.Td>
                    <Text ff="monospace" size="sm">
                      {s.sensor_code}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {s.name}
                    </Text>
                  </Table.Td>
                  <Table.Td>{measurementLabel(s.measurement_type)}</Table.Td>
                  <Table.Td>{s.machine_code ?? '–'}</Table.Td>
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
                  <Table.Td>{s.status}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {sensors.hasNextPage && (
          <Group justify="center">
            <Button
              variant="default"
              loading={sensors.isFetchingNextPage}
              onClick={() => void sensors.fetchNextPage()}
            >
              Load more
            </Button>
          </Group>
        )}
      </QueryState>
      {registering && <RegisterSensorModal onClose={() => setRegistering(false)} />}
    </Stack>
  );
}

// -- one sensor --------------------------------------------------------------------------------------
const RANGES = { '6': 'Last 6 h', '24': 'Last 24 h', '168': 'Last 7 days', '720': 'Last 30 days' };

function ReadingsPanel({ sensorId, unit }: { sensorId: string; unit: string | null }) {
  const [range, setRange] = useState<string>('24');
  const [custom, setCustom] = useState({ from: '', to: '' });
  const window = useMemo(() => {
    if (range === 'custom') {
      const from = new Date(custom.from);
      const to = new Date(custom.to);
      if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
        return { from: from.toISOString(), to: to.toISOString() };
      }
    }
    const to = new Date();
    const h = range === 'custom' ? 24 : Number(range);
    return { from: new Date(to.getTime() - h * 3600_000).toISOString(), to: to.toISOString() };
  }, [range, custom.from, custom.to]);
  const readings = useSensorReadings(sensorId, window);
  const thresholds = useThresholds(sensorId);
  const points: Point[] = useMemo(() => {
    const d = readings.data;
    if (!d) return [];
    if (d.resolution === 'hour') {
      return d.buckets
        .filter((b) => b.avg_value !== null)
        .map((b) => ({
          at: new Date(b.bucket_start),
          value: Number(b.avg_value),
          min: b.min_value === null ? undefined : Number(b.min_value),
          max: b.max_value === null ? undefined : Number(b.max_value),
        }));
    }
    return d.readings
      .filter((r) => r.numeric_value !== null)
      .map((r) => ({ at: new Date(r.recorded_at), value: Number(r.numeric_value) }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
  }, [readings.data]);
  const refs = (thresholds.data ?? [])
    .filter((t) => t.status === 'active')
    .map((t) => ({
      value: Number(t.value),
      label: `${t.severity} ${t.threshold_type} ${qty(t.value)}`,
      critical: t.severity === 'critical',
    }));
  const texts = (readings.data?.readings ?? []).filter((r) => r.text_value !== null);
  return (
    <Stack>
      <Group>
        <Select
          aria-label="Period"
          data={[
            ...Object.entries(RANGES).map(([value, label]) => ({ value, label })),
            { value: 'custom', label: 'Custom…' },
          ]}
          value={range}
          onChange={(v) => setRange(v ?? '24')}
          w={160}
        />
        {range === 'custom' && (
          <>
            <TextInput
              type="datetime-local"
              aria-label="From"
              value={custom.from}
              onChange={(e) => setCustom({ ...custom, from: e.currentTarget.value })}
            />
            <TextInput
              type="datetime-local"
              aria-label="To"
              value={custom.to}
              onChange={(e) => setCustom({ ...custom, to: e.currentTarget.value })}
            />
          </>
        )}
        {readings.data && (
          <Text size="xs" c="dimmed">
            {readings.data.resolution === 'hour'
              ? 'Hourly averages (band = min…max)'
              : 'Raw readings'}
          </Text>
        )}
      </Group>
      <QueryState isLoading={readings.isLoading} error={readings.error}>
        <Card withBorder>
          <LineChart points={points} unit={readings.data?.unit ?? unit} references={refs} />
        </Card>
        <Table verticalSpacing={2}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Time</Table.Th>
              <Table.Th ta="right">Value</Table.Th>
              {readings.data?.resolution === 'hour' && <Table.Th ta="right">Min … max</Table.Th>}
              {readings.data?.resolution === 'hour' && <Table.Th ta="right">Readings</Table.Th>}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {[...points]
              .reverse()
              .slice(0, 50)
              .map((p) => (
                <Table.Tr key={p.at.toISOString()}>
                  <Table.Td>{formatDateTime(p.at.toISOString())}</Table.Td>
                  <Table.Td ta="right">{qty(String(p.value))}</Table.Td>
                  {p.min !== undefined && (
                    <Table.Td ta="right">
                      {qty(String(p.min))} … {qty(String(p.max))}
                    </Table.Td>
                  )}
                  {readings.data?.resolution === 'hour' && (
                    <Table.Td ta="right">
                      {readings.data.buckets.find((b) => b.bucket_start === p.at.toISOString())
                        ?.reading_count ?? ''}
                    </Table.Td>
                  )}
                </Table.Tr>
              ))}
            {texts.slice(-50).map((r) => (
              <Table.Tr key={`${r.recorded_at}-t`}>
                <Table.Td>{formatDateTime(r.recorded_at)}</Table.Td>
                <Table.Td ta="right">{r.text_value}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
    </Stack>
  );
}

function ThresholdsPanel({ sensorId, canManage }: { sensorId: string; canManage: boolean }) {
  const thresholds = useThresholds(sensorId);
  const violations = useSensorViolations(sensorId);
  const create = useCreateThreshold();
  const action = useThresholdAction();
  const update = useUpdateThreshold();
  const [editing, setEditing] = useState<SensorThreshold | null>(null);
  const [newValue, setNewValue] = useState<number | string>('');
  const [type, setType] = useState<ThresholdType>('max');
  const [severity, setSeverity] = useState<Severity>('warning');
  const [value, setValue] = useState<number | string>('');
  const run = (fn: () => Promise<unknown>, msg: string) =>
    fn().then(
      () => notifySuccess(msg),
      (e: unknown) => notifyError(describeError(e)),
    );
  return (
    <Stack>
      <QueryState isLoading={thresholds.isLoading} error={thresholds.error}>
        <Table verticalSpacing={4}>
          <Table.Tbody>
            {(thresholds.data ?? []).map((t) => (
              <Table.Tr key={t.id} c={t.status === 'inactive' ? 'dimmed' : undefined}>
                <Table.Td>{t.threshold_type === 'max' ? 'Above' : 'Below'}</Table.Td>
                <Table.Td>{qty(t.value)}</Table.Td>
                <Table.Td>
                  <Badge color={t.severity === 'critical' ? 'red' : 'orange'} variant="light">
                    {t.severity}
                  </Badge>
                </Table.Td>
                <Table.Td>{t.status}</Table.Td>
                <Table.Td>
                  {canManage && t.status === 'active' && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      onClick={() => {
                        setEditing(t);
                        setNewValue(Number(t.value));
                      }}
                    >
                      Change value
                    </Button>
                  )}
                  {canManage &&
                    t.allowed_actions.map((a) => (
                      <Button
                        key={a}
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          void run(
                            () => action.mutateAsync({ threshold: t, action: a }),
                            `Threshold ${a}d`,
                          )
                        }
                      >
                        {a}
                      </Button>
                    ))}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {canManage && (
        <Group align="flex-end">
          <Select
            label="Alert when"
            data={[
              { value: 'max', label: 'Above' },
              { value: 'min', label: 'Below' },
            ]}
            value={type}
            onChange={(v) => setType((v as ThresholdType) ?? 'max')}
            w={120}
          />
          <NumberInput label="Value" value={value} onChange={setValue} w={140} />
          <Select
            label="Severity"
            data={['warning', 'critical']}
            value={severity}
            onChange={(v) => setSeverity((v as Severity) ?? 'warning')}
            w={130}
          />
          <Button
            disabled={value === ''}
            loading={create.isPending}
            onClick={() =>
              void run(
                () =>
                  create.mutateAsync({
                    sensorId,
                    body: { threshold_type: type, severity, value: String(value) },
                  }),
                'Threshold added',
              )
            }
          >
            Add threshold
          </Button>
        </Group>
      )}
      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title="Change threshold value"
        centered
      >
        {editing && (
          <Stack>
            <Text size="sm">
              {editing.threshold_type === 'max' ? 'Alert above' : 'Alert below'} ·{' '}
              {editing.severity} · now {qty(editing.value)}
            </Text>
            <NumberInput label="New value" value={newValue} onChange={setNewValue} data-autofocus />
            <Group justify="flex-end">
              <Button
                disabled={newValue === ''}
                loading={update.isPending}
                onClick={() =>
                  void update
                    .mutateAsync({ threshold: editing, value: String(newValue) })
                    .then(() => {
                      notifySuccess('Threshold updated');
                      setEditing(null);
                    })
                    .catch((e: unknown) => notifyError(describeError(e)))
                }
              >
                Save
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
      <Text fw={600} mt="sm">
        Violations (30 days)
      </Text>
      <QueryState isLoading={violations.isLoading} error={violations.error}>
        {(violations.data ?? []).length === 0 ? (
          <Text c="dimmed" size="sm">
            None.
          </Text>
        ) : (
          <Table verticalSpacing={4}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Started</Table.Th>
                <Table.Th>Ended</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th ta="right">Limit</Table.Th>
                <Table.Th ta="right">Peak</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(violations.data ?? []).map((v) => (
                <Table.Tr key={v.id}>
                  <Table.Td>{formatDateTime(v.started_at)}</Table.Td>
                  <Table.Td>{v.ended_at ? formatDateTime(v.ended_at) : <b>open</b>}</Table.Td>
                  <Table.Td>{v.severity}</Table.Td>
                  <Table.Td ta="right">
                    {v.threshold_type} {qty(v.threshold_value)}
                  </Table.Td>
                  <Table.Td ta="right">{qty(v.peak_value)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Stack>
  );
}

export function SensorDetailPage() {
  const { sensorId } = useParams({ strict: false }) as { sensorId: string };
  const navigate = useNavigate();
  const access = useAccess();
  const sensor = useSensor(sensorId);
  const connectivity = useSensorConnectivity(sensorId);
  const history = useSensorHistory(sensorId);
  const act = useSensorAction();
  const install = useInstallSensor();
  const [machineId, setMachineId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const s = sensor.data;
  const canManage = Boolean(s && access.can('resources.sensor.manage', s.site_id));
  const run = (fn: () => Promise<unknown>, msg: string) =>
    fn().then(
      () => notifySuccess(msg),
      (e: unknown) => notifyError(describeError(e)),
    );
  return (
    <QueryState isLoading={sensor.isLoading} error={sensor.error}>
      {s && (
        <Stack>
          <Anchor size="sm" onClick={() => void navigate({ to: '/sensors' })}>
            ← Sensors
          </Anchor>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {s.sensor_code}
                </Title>
                <Badge color={CONNECTIVITY_COLORS[s.connectivity]} variant="light">
                  {s.connectivity}
                </Badge>
                <Badge color={HEALTH_COLORS[s.health_status]} variant="outline">
                  health {s.health_status}
                </Badge>
                <Badge variant="outline">{s.status}</Badge>
              </Group>
              <Text>
                {s.name} · {measurementLabel(s.measurement_type)}
                {s.unit ? ` (${s.unit})` : ''}
              </Text>
              <Text size="xs" c="dimmed">
                Last value{' '}
                {s.last_numeric_value !== null
                  ? qty(s.last_numeric_value)
                  : (s.last_text_value ?? '–')}{' '}
                at {formatOptionalDateTime(s.last_recorded_at)} · stale after{' '}
                {s.stale_after_seconds}s{s.external_id ? ` · tag ${s.external_id}` : ''}
              </Text>
              {s.machine_id && (
                <Anchor
                  size="sm"
                  onClick={() =>
                    void navigate({
                      to: '/machines/$machineId',
                      params: { machineId: s.machine_id! },
                    })
                  }
                >
                  Installed on {s.machine_code ?? 'machine'}
                </Anchor>
              )}
            </div>
            {canManage && (
              <Group>
                <Button variant="default" onClick={() => setEditing(true)}>
                  Edit
                </Button>
                {s.machine_id ? (
                  <Button
                    variant="default"
                    onClick={() =>
                      void run(
                        () => act.mutateAsync({ sensor: s, action: 'uninstall' }),
                        'Sensor uninstalled',
                      )
                    }
                  >
                    Uninstall
                  </Button>
                ) : (
                  <Group gap="xs">
                    <MachinePicker
                      siteId={s.site_id}
                      value={machineId}
                      onChange={setMachineId}
                      w={220}
                    />
                    <Button
                      variant="default"
                      disabled={!machineId}
                      onClick={() =>
                        void run(
                          () => install.mutateAsync({ sensor: s, machineId: machineId! }),
                          'Sensor installed',
                        )
                      }
                    >
                      Install
                    </Button>
                  </Group>
                )}
                {s.allowed_actions.map((a) => (
                  <Button
                    key={a}
                    variant={a === 'activate' ? 'default' : 'light'}
                    color={a === 'activate' ? undefined : 'red'}
                    onClick={() =>
                      void run(() => act.mutateAsync({ sensor: s, action: a }), `Sensor ${a}d`)
                    }
                  >
                    {a[0]!.toUpperCase() + a.slice(1)}
                  </Button>
                ))}
              </Group>
            )}
          </Group>
          <Tabs defaultValue="readings" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="readings">Readings</Tabs.Tab>
              <Tabs.Tab value="thresholds">Thresholds & violations</Tabs.Tab>
              <Tabs.Tab value="connectivity">Connectivity</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="readings" pt="md">
              <ReadingsPanel sensorId={s.id} unit={s.unit} />
            </Tabs.Panel>
            <Tabs.Panel value="thresholds" pt="md">
              <ThresholdsPanel sensorId={s.id} canManage={canManage} />
            </Tabs.Panel>
            <Tabs.Panel value="connectivity" pt="md">
              <QueryState isLoading={connectivity.isLoading} error={connectivity.error}>
                <Table verticalSpacing={4}>
                  <Table.Tbody>
                    {(connectivity.data ?? []).map((c) => (
                      <Table.Tr key={c.id}>
                        <Table.Td w={180}>{formatDateTime(c.occurred_at)}</Table.Td>
                        <Table.Td w={100}>
                          <Badge color={CONNECTIVITY_COLORS[c.connectivity]} variant="light">
                            {c.connectivity}
                          </Badge>
                        </Table.Td>
                        <Table.Td>{c.detail ?? ''}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </QueryState>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <HistoryTable
                transitions={history.data}
                isLoading={history.isLoading}
                error={history.error}
              />
            </Tabs.Panel>
          </Tabs>
          {editing && <SensorEditModal sensor={s} onClose={() => setEditing(false)} />}
        </Stack>
      )}
    </QueryState>
  );
}
