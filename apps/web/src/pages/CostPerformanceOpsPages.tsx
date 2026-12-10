/**
 * Cost & Performance Management — performance and control screens (docs/DEV_SECTIONS/K §3):
 * machine performance, OEE, the downtime registry, cost allocation, adjustments, calculation runs
 * with data quality, and settings (policy, rates, standard costs, exchange rates, periods, ideal
 * cycle times, downtime reasons, status classification, calendars, KPI definitions).
 */
import { useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Card,
  Checkbox,
  Code,
  Drawer,
  Group,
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
import type {
  CpDowntimeEvent,
  LaborCostRate,
  MachineRate,
  OeeFigures,
  PerformanceShift,
  StandardCost,
  StatusClassification,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import {
  useAdjustments,
  useAllocationRules,
  useAllocationRun,
  useCalculationRuns,
  useCostPolicy,
  useCostPools,
  useCpDowntimeReasons,
  useDataQualityIssues,
  useDowntimeAnalysis,
  useDowntimeEvent,
  useDowntimeEvents,
  useExchangeRates,
  useIdealCycleTimes,
  useKpiDefinitions,
  useMachinePerformance,
  useMachinePeriods,
  useOee,
  useOeeLosses,
  useOeeTrend,
  usePerformanceCalendar,
  usePeriods,
  useRates,
  useReliability,
  useStatusClassifications,
  type AnyRate,
  type PerfRange,
  type RateKind,
} from '../api/costPerformance';
import {
  CompletenessBadge,
  CP,
  CpBadge,
  dateTime,
  day,
  Empty,
  Facts,
  FieldsModal,
  hoursOf,
  Kpi,
  label,
  LoadMore,
  money,
  num,
  opts,
  PlantName,
  periodStart,
  RangeFilter,
  RankedBars,
  ratioPct,
  ReasonModal,
  SourceBadge,
  useCpRun,
  useRange,
  type FieldSpec,
} from '../components/CostParts';
import { LineChart, MachinePicker, PercentBar } from '../components/MachineParts';
import { RunDrawer } from '../components/CostRunDrawer';
import { RecordInsightModal } from './CostInsightsPage';
import { QueryState } from '../components/QueryState';
import { useSession } from '../api/session';
import { PlantPicker } from '../components/Pickers';
import { notifyError } from '../lib/forms';

const CATEGORIES = [
  'equipment_breakdown',
  'preventive_maintenance',
  'corrective_maintenance',
  'setup_changeover',
  'material_shortage',
  'workforce_shortage',
  'quality_failure',
  'production_blockage',
  'power_interruption',
  'planned_shutdown',
  'other',
];
const pctNum = (v: string | null) => (v === null ? null : Number((Number(v) * 100).toFixed(1)));

function OeeCells({ f }: { f: OeeFigures }) {
  return (
    <>
      <Table.Td ta="right">{ratioPct(f.availability)}</Table.Td>
      <Table.Td ta="right">{ratioPct(f.performance)}</Table.Td>
      <Table.Td ta="right">{ratioPct(f.quality)}</Table.Td>
      <Table.Td w={140}>
        <PercentBar value={pctNum(f.oee)} />
      </Table.Td>
    </>
  );
}

// -- machine performance --------------------------------------------------------------------------
export function MachinePerformancePage() {
  const [range, setRange] = useRange(7);
  const list = useMachinePerformance(range);
  const reliability = useReliability(range);
  const access = useAccess();
  const { run, busy } = useCpRun();
  const navigate = useNavigate();
  const rel = new Map((reliability.data ?? []).map((r) => [r.machine.id, r]));
  const calculate = () => {
    if (!range.site_id || !range.from || !range.to) {
      notifyError('Choose a plant and a period to calculate');
      return;
    }
    void run(
      {
        path: '/machine-performance/calculate',
        body: { site_id: range.site_id, from: range.from, to: range.to, reason: 'manual' },
      },
      'Performance calculated',
    );
  };
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Machine performance</Title>
        {access.canAny(CP.CALCULATION_RUN) && (
          <Button loading={busy} onClick={calculate}>
            Calculate period
          </Button>
        )}
      </Group>
      <RangeFilter value={range} onChange={setRange} />
      <QueryState isLoading={list.isLoading} error={list.error}>
        {(list.data ?? []).length === 0 ? (
          <Empty>
            No machine-days calculated for this period. Machines with status data are calculated
            every 15 minutes.
          </Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Machine</Table.Th>
                <Table.Th ta="right">Operating</Table.Th>
                <Table.Th ta="right">Downtime</Table.Th>
                <Table.Th ta="right">Utilization</Table.Th>
                <Table.Th ta="right">Avail.</Table.Th>
                <Table.Th ta="right">Perf.</Table.Th>
                <Table.Th ta="right">Quality</Table.Th>
                <Table.Th>OEE</Table.Th>
                <Table.Th ta="right">Cost / op. h</Table.Th>
                <Table.Th ta="right">MTBF / MTTR</Table.Th>
                <Table.Th>Data</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(list.data ?? []).map((m) => (
                <Table.Tr
                  key={m.machine.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: `/cost-performance/machines/${m.machine.id}` } as never)
                  }
                >
                  <Table.Td>
                    {m.machine.code}{' '}
                    <Text span size="xs" c="dimmed">
                      {m.machine.name}
                    </Text>
                  </Table.Td>
                  <Table.Td ta="right">{hoursOf(m.operating_s)}</Table.Td>
                  <Table.Td ta="right">{hoursOf(m.availability_loss_s)}</Table.Td>
                  <Table.Td ta="right">{ratioPct(m.utilization)}</Table.Td>
                  <OeeCells f={m} />
                  <Table.Td ta="right">{money(m.cost_per_operating_hour)}</Table.Td>
                  <Table.Td ta="right">
                    {num(rel.get(m.machine.id)?.mtbf_hours ?? m.mtbf_hours, 1)} /{' '}
                    {num(rel.get(m.machine.id)?.mttr_hours ?? m.mttr_hours, 1)} h
                  </Table.Td>
                  <Table.Td>
                    <CompletenessBadge value={m.completeness} />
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

export function MachinePerformanceDetailPage() {
  const { machineId } = useParams({ strict: false }) as { machineId: string };
  const [range, setRange] = useRange(7);
  const [bucket, setBucket] = useState<'day' | 'shift'>('day');
  const data = useMachinePeriods(machineId, { ...range, bucket } as PerfRange);
  const s = data.data?.summary;
  const access = useAccess();
  const navigate = useNavigate();
  const [runId, setRunId] = useState<string | null>(null);
  const [observing, setObserving] = useState(false);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <div>
          <Title order={2}>
            {s ? `${s.machine.code} · ${s.machine.name}` : 'Machine performance'}
          </Title>
          <Group gap="xs">
            {access.can('resources.machine.read') && (
              <Anchor
                size="sm"
                onClick={() => void navigate({ to: `/machines/${machineId}` } as never)}
              >
                Machine record
              </Anchor>
            )}
            {s && access.can(CP.CALCULATION_RUN, s.site_id) && (
              <Anchor size="sm" onClick={() => setObserving(true)}>
                Record an observation
              </Anchor>
            )}
          </Group>
        </div>
        <RangeFilter value={range} onChange={setRange}>
          <Select
            label="Bucket"
            data={[
              { value: 'day', label: 'Day' },
              { value: 'shift', label: 'Shift' },
            ]}
            value={bucket}
            onChange={(v) => setBucket((v as 'day' | 'shift') ?? 'day')}
            w={110}
          />
        </RangeFilter>
      </Group>
      <QueryState isLoading={data.isLoading} error={data.error}>
        {s && (
          <SimpleGrid cols={{ base: 2, md: 6 }}>
            <Kpi label="OEE" value={ratioPct(s.oee)} />
            <Kpi label="Availability" value={ratioPct(s.availability)} />
            <Kpi
              label="Performance"
              value={ratioPct(s.performance)}
              color={s.suspect ? 'orange' : undefined}
              hint={s.suspect ? 'over 100 %: check ideal cycle time' : undefined}
            />
            <Kpi label="Quality" value={ratioPct(s.quality)} />
            <Kpi
              label="Operating"
              value={hoursOf(s.operating_s)}
              hint={`of ${hoursOf(s.planned_production_s)} planned`}
            />
            <Kpi
              label="Operating cost"
              value={money(s.operating_cost)}
              hint={`${money(s.maintenance_cost)} maintenance`}
            />
          </SimpleGrid>
        )}
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Period</Table.Th>
              <Table.Th ta="right">Planned</Table.Th>
              <Table.Th ta="right">Operating</Table.Th>
              <Table.Th ta="right">Loss</Table.Th>
              <Table.Th ta="right">Good / total</Table.Th>
              <Table.Th ta="right">Avail.</Table.Th>
              <Table.Th ta="right">Perf.</Table.Th>
              <Table.Th ta="right">Quality</Table.Th>
              <Table.Th>OEE</Table.Th>
              <Table.Th ta="right">Energy</Table.Th>
              <Table.Th>Data</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(data.data?.periods ?? []).map((p) => (
              <Table.Tr key={p.id}>
                <Table.Td>
                  {p.bucket_label}
                  {p.issues.length > 0 && (
                    <Text size="xs" c="orange">
                      {p.issues.map((i) => i.message).join(' · ')}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td ta="right">{hoursOf(p.planned_production_s)}</Table.Td>
                <Table.Td ta="right">{hoursOf(p.operating_s)}</Table.Td>
                <Table.Td ta="right">{hoursOf(p.availability_loss_s)}</Table.Td>
                <Table.Td ta="right">
                  {num(p.good_count)} / {num(p.total_count)}
                </Table.Td>
                <OeeCells f={p} />
                <Table.Td ta="right">
                  {p.energy_kwh === null ? '–' : `${num(p.energy_kwh, 1)} kWh`}
                </Table.Td>
                <Table.Td>
                  <Group gap={4} wrap="nowrap">
                    <CompletenessBadge value={p.completeness} />
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      aria-label={`Calculation of ${p.bucket_label}`}
                      onClick={() => setRunId(p.run_id)}
                    >
                      Run
                    </Button>
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      <RunDrawer runId={runId} onClose={() => setRunId(null)} />
      {observing && s && (
        <RecordInsightModal
          siteId={s.site_id}
          subject={{
            type: 'machine',
            id: machineId,
            label: `${s.machine.code} · ${s.machine.name}`,
          }}
          onClose={() => setObserving(false)}
        />
      )}
    </Stack>
  );
}

// -- OEE -------------------------------------------------------------------------------------------
export function OeePage() {
  const [range, setRange] = useRange(30);
  const [machineId, setMachineId] = useState<string | null>(null);
  const [group, setGroup] = useState<'day' | 'week' | 'month'>('day');
  const r: PerfRange = { ...range, machine_id: machineId, group };
  const oee = useOee(r);
  const trend = useOeeTrend(r);
  const losses = useOeeLosses(r);
  const policy = useCostPolicy();
  const a = oee.data;
  const target = policy.data ? Number(policy.data.oee_target_pct) : null;
  return (
    <Stack>
      <Title order={2}>OEE</Title>
      <RangeFilter value={range} onChange={setRange}>
        <MachinePicker
          label="Machine"
          placeholder="All machines"
          siteId={range.site_id}
          value={machineId}
          onChange={setMachineId}
          w={220}
        />
        <Select
          label="Trend by"
          data={opts(['day', 'week', 'month'])}
          value={group}
          onChange={(v) => setGroup((v as typeof group) ?? 'day')}
          w={110}
        />
      </RangeFilter>
      <QueryState isLoading={oee.isLoading} error={oee.error}>
        {a && (
          <>
            {a.completeness !== 'complete' && (
              <Alert color="yellow">
                {a.buckets - a.complete_buckets} of {a.buckets} machine-days have incomplete data
                (missing ideal cycle times, status data or calendars). See Calculations & data.
              </Alert>
            )}
            <SimpleGrid cols={{ base: 2, md: 6 }}>
              <Kpi
                label="OEE"
                value={ratioPct(a.oee)}
                hint={target !== null ? `target ${target} %` : undefined}
                color={
                  a.oee !== null && target !== null && Number(a.oee) * 100 < target
                    ? 'orange'
                    : undefined
                }
              />
              <Kpi label="Availability" value={ratioPct(a.availability)} />
              <Kpi label="Performance" value={ratioPct(a.performance)} />
              <Kpi label="Quality" value={ratioPct(a.quality)} />
              <Kpi label="Utilization" value={ratioPct(a.utilization)} />
              <Kpi label="Machines" value={a.machines} hint={`${a.buckets} machine-days`} />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, lg: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  OEE trend (%)
                </Title>
                <QueryState isLoading={trend.isLoading} error={trend.error}>
                  <LineChart
                    unit="%"
                    references={target !== null ? [{ value: target, label: 'target' }] : []}
                    points={(trend.data ?? [])
                      .filter((t) => t.oee !== null)
                      .map((t) => ({
                        at: periodStart(t.period),
                        value: Number((Number(t.oee) * 100).toFixed(1)),
                      }))}
                  />
                </QueryState>
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Losses (hours)
                </Title>
                <QueryState isLoading={losses.isLoading} error={losses.error}>
                  <RankedBars
                    rows={(losses.data ?? []).map((l) => ({
                      key: `${l.kind}:${l.category}`,
                      label: `${l.kind}: ${l.category}`,
                      value: Number(l.seconds) / 3600,
                      hint: l.share_pct ? `${l.share_pct} %` : undefined,
                    }))}
                    format={(v) => `${v.toFixed(1)} h`}
                  />
                </QueryState>
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                Time breakdown
              </Title>
              <Facts
                rows={[
                  ['Scheduled', hoursOf(a.scheduled_s)],
                  ['Planned production', hoursOf(a.planned_production_s)],
                  ['Operating', hoursOf(a.operating_s)],
                  ['Availability losses', hoursOf(a.availability_loss_s)],
                  ['Excluded (planned stops)', hoursOf(a.excluded_s)],
                  ['Unknown status', hoursOf(a.unknown_s)],
                  ['Good / total count', `${num(a.good_count)} / ${num(a.total_count)}`],
                ]}
              />
              <Title order={6} mt="sm">
                Methodology
              </Title>
              <Text size="xs" c="dimmed">
                Policy planned time basis: {a.methodology.planned_time_basis} · utilization basis:{' '}
                {a.methodology.utilization_basis} · policy v{a.methodology.policy_version}. A
                machine-day without a published schedule falls back to the calendar; the basis each
                day used is in its calculation run (machine page → Run).
              </Text>
              {Object.entries(a.methodology.formulas).map(([k, f]) => (
                <Text size="xs" key={k}>
                  <b>{k}</b> = <Code>{f}</Code>
                </Text>
              ))}
            </Card>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

// -- downtime --------------------------------------------------------------------------------------
export function DowntimePage() {
  const [range, setRange] = useRange(30);
  const [status, setStatus] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const params = { ...range, status, category };
  const list = useDowntimeEvents(params);
  const analysis = useDowntimeAnalysis(params);
  const access = useAccess();
  const { run } = useCpRun();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const a = analysis.data;
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Downtime</Title>
        {access.canAny(CP.DOWNTIME_RECORD) && (
          <Button onClick={() => setRecording(true)}>Record downtime</Button>
        )}
      </Group>
      <RangeFilter value={range} onChange={setRange}>
        <Select
          label="Status"
          placeholder="Any"
          clearable
          data={opts(['open', 'closed', 'verified'])}
          value={status}
          onChange={setStatus}
          w={130}
        />
        <Select
          label="Category"
          placeholder="Any"
          clearable
          data={opts(CATEGORIES)}
          value={category}
          onChange={setCategory}
          w={200}
        />
      </RangeFilter>
      {a && (
        <>
          <SimpleGrid cols={{ base: 2, md: 5 }}>
            <Kpi label="Downtime" value={hoursOf(a.total_s)} hint={`${a.events} incidents`} />
            <Kpi label="Unplanned" value={hoursOf(a.unplanned_s)} />
            <Kpi label="Planned" value={hoursOf(a.planned_s)} />
            <Kpi label="Average" value={hoursOf(a.average_s, 2)} />
            <Kpi label="Direct cost" value={money(a.direct_cost)} />
          </SimpleGrid>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Title order={5} mb="xs">
                By category (hours)
              </Title>
              <RankedBars
                rows={a.by_category.map((c) => ({
                  key: c.key,
                  label: c.label,
                  value: Number(c.seconds) / 3600,
                  hint: `${c.events} incidents`,
                }))}
                format={(v) => `${v.toFixed(1)} h`}
              />
            </Card>
            <Card withBorder>
              <Title order={5} mb="xs">
                By machine (hours)
              </Title>
              <RankedBars
                rows={a.by_machine.map((c) => ({
                  key: c.key,
                  label: c.label,
                  value: Number(c.seconds) / 3600,
                  hint: `${c.events} incidents`,
                }))}
                format={(v) => `${v.toFixed(1)} h`}
              />
            </Card>
          </SimpleGrid>
        </>
      )}
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No downtime incidents. Machine status changes register them automatically.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Incident</Table.Th>
                <Table.Th>Machine</Table.Th>
                <Table.Th>Start</Table.Th>
                <Table.Th ta="right">Duration</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((e) => (
                <Table.Tr key={e.id} style={{ cursor: 'pointer' }} onClick={() => setOpenId(e.id)}>
                  <Table.Td>{e.number}</Table.Td>
                  <Table.Td>{e.machine?.code ?? '–'}</Table.Td>
                  <Table.Td>{dateTime(e.started_at)}</Table.Td>
                  <Table.Td ta="right">
                    {e.duration_s ? hoursOf(e.duration_s, 2) : 'ongoing'}
                  </Table.Td>
                  <Table.Td>
                    {label(e.category)} {e.is_planned && <CpBadge status="planned" />}
                  </Table.Td>
                  <Table.Td>{e.reason?.name ?? '–'}</Table.Td>
                  <Table.Td>{e.source}</Table.Td>
                  <Table.Td>
                    <CpBadge status={e.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {recording && (
        <RecordDowntimeModal
          siteId={range.site_id ?? null}
          onClose={() => setRecording(false)}
          onSubmit={(v) => run({ path: '/downtime-events', body: v }, 'Downtime recorded')}
        />
      )}
      <DowntimeDrawer id={openId} onClose={() => setOpenId(null)} />
    </Stack>
  );
}

/** Plant and machine are chosen with pickers first; then the incident fields. */
function RecordDowntimeModal({
  siteId,
  onClose,
  onSubmit,
}: {
  siteId: string | null;
  onClose: () => void;
  onSubmit: (v: Record<string, unknown>) => Promise<unknown>;
}) {
  const [site, setSite] = useState<string | null>(siteId);
  const [machine, setMachine] = useState<string | null>(null);
  if (!site || !machine) {
    return (
      <Drawer opened onClose={onClose} title="Record downtime" position="right">
        <Stack>
          <PlantPicker label="Plant" value={site} onChange={setSite} />
          <MachinePicker label="Machine" siteId={site} value={machine} onChange={setMachine} />
          <Text size="xs" c="dimmed">
            For machines without status integration, or stops the status feed missed. Choose the
            plant and machine first.
          </Text>
        </Stack>
      </Drawer>
    );
  }
  return (
    <FieldsModal
      title="Record downtime"
      intro="Overlaps with existing incidents of the machine are refused."
      fields={[
        { name: 'started_at', label: 'Start', type: 'datetime', required: true },
        { name: 'ended_at', label: 'End (blank while ongoing)', type: 'datetime' },
        {
          name: 'category',
          label: 'Category',
          type: 'select',
          options: opts(CATEGORIES),
          required: true,
        },
        { name: 'is_planned', label: 'Planned stop', type: 'checkbox' },
        { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      submitLabel="Record"
      onClose={onClose}
      onSubmit={(v) => onSubmit({ ...v, site_id: site, machine_id: machine })}
    />
  );
}

function DowntimeDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const event = useDowntimeEvent(id);
  const reasons = useCpDowntimeReasons();
  const access = useAccess();
  const { run } = useCpRun();
  const [action, setAction] = useState<string | null>(null);
  const e = event.data;
  const act = (body: object) =>
    run(
      { path: `/downtime-events/${e!.id}/${action}`, body, version: e!.version },
      `Incident ${action}d`,
    );
  const fieldsFor = (x: CpDowntimeEvent): FieldSpec[] =>
    action === 'classify'
      ? [
          {
            name: 'reason_id',
            label: 'Reason',
            type: 'select',
            options: (reasons.data ?? [])
              .filter((r) => r.status === 'active')
              .map((r) => ({ value: r.id, label: `${r.code} · ${r.path}` })),
            initial: x.reason?.id ?? null,
          },
          {
            name: 'category',
            label: 'Category',
            type: 'select',
            options: opts(CATEGORIES),
            initial: x.category,
          },
          { name: 'is_planned', label: 'Planned stop', type: 'checkbox', initial: x.is_planned },
          { name: 'notes', label: 'Notes', type: 'textarea', initial: x.notes, wide: true },
        ]
      : action === 'resolve'
        ? [
            {
              name: 'resolution',
              label: 'Resolution',
              type: 'textarea',
              required: true,
              wide: true,
            },
            { name: 'ended_at', label: 'Ended at', type: 'datetime' },
          ]
        : action === 'close'
          ? [{ name: 'ended_at', label: 'Ended at (blank = now)', type: 'datetime' }]
          : [{ name: 'notes', label: 'Verification notes', type: 'textarea', wide: true }];
  return (
    <Drawer
      opened={id !== null}
      onClose={onClose}
      position="right"
      size="lg"
      title={e ? `Downtime ${e.number}` : 'Downtime'}
    >
      <QueryState isLoading={event.isLoading} error={event.error}>
        {e && (
          <Stack>
            <Group gap="xs">
              <CpBadge status={e.status} />
              <Text size="sm">{label(e.category)}</Text>
            </Group>
            <Facts
              rows={[
                ['Machine', e.machine ? `${e.machine.code} · ${e.machine.name}` : '–'],
                ['Plant', <PlantName key="p" siteId={e.site_id} />],
                ['Start', dateTime(e.started_at)],
                ['End', e.ended_at ? dateTime(e.ended_at) : 'ongoing'],
                ['Duration', e.duration_s ? hoursOf(e.duration_s, 2) : '–'],
                ['Planned', e.is_planned ? 'yes' : 'no'],
                ['Reason', e.reason?.name ?? '–'],
                [
                  'Source',
                  `${e.source}${e.operational_status ? ` (${e.operational_status})` : ''}`,
                ],
                ['Maintenance work order', e.maintenance_work_order_id ?? '–'],
                ['Direct cost', money(e.direct_cost)],
                [
                  'Lost output (est.)',
                  e.estimated_lost_units
                    ? `${num(e.estimated_lost_units)} units · ${money(e.estimated_lost_value)}`
                    : '–',
                ],
                ['Resolution', e.resolution ?? '–'],
                ['Verified', e.verified_at ? dateTime(e.verified_at) : '–'],
              ]}
            />
            <Group gap="xs">
              {e.allowed_actions
                .filter((x) =>
                  access.can(x === 'verify' ? CP.DOWNTIME_VERIFY : CP.DOWNTIME_RECORD, e.site_id),
                )
                .map((x) => (
                  <Button
                    key={x}
                    size="xs"
                    variant={x === 'verify' ? 'filled' : 'default'}
                    onClick={() => setAction(x)}
                    tt="capitalize"
                  >
                    {x}
                  </Button>
                ))}
            </Group>
            {action && (
              <FieldsModal
                title={`${action[0]!.toUpperCase()}${action.slice(1)} ${e.number}`}
                fields={fieldsFor(e)}
                submitLabel={action}
                onClose={() => setAction(null)}
                onSubmit={(v) => act(v)}
              />
            )}
          </Stack>
        )}
      </QueryState>
    </Drawer>
  );
}

// -- allocation ------------------------------------------------------------------------------------
export function AllocationPage() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const pools = useCostPools(siteId);
  const rules = useAllocationRules(siteId);
  const access = useAccess();
  const { run } = useCpRun();
  const [modal, setModal] = useState<'pool' | 'rule' | 'run' | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const detail = useAllocationRun(runId);
  const manage = access.canAny(CP.ALLOCATION_MANAGE);
  const poolTypes = [
    'overhead',
    'indirect_labor',
    'facility',
    'shared_machine',
    'maintenance',
    'other',
  ];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Cost allocation</Title>
        <Group gap="xs" align="flex-end">
          <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
          {manage && (
            <>
              <Button variant="default" onClick={() => setModal('pool')}>
                New cost pool
              </Button>
              <Button variant="default" onClick={() => setModal('rule')}>
                New rule
              </Button>
              <Button onClick={() => setModal('run')}>Run allocation</Button>
            </>
          )}
        </Group>
      </Group>
      <Card withBorder>
        <Title order={5} mb="xs">
          Cost pools
        </Title>
        <QueryState isLoading={pools.isLoading} error={pools.error}>
          {(pools.data ?? []).length === 0 ? (
            <Empty>
              No cost pools. Record shared costs (rent, supervision, utilities) to allocate them to
              orders.
            </Empty>
          ) : (
            <Table striped fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Description</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Period</Table.Th>
                  <Table.Th ta="right">Amount</Table.Th>
                  <Table.Th ta="right">Allocated</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(pools.data ?? []).map((p) => (
                  <Table.Tr key={p.id}>
                    <Table.Td>{p.description}</Table.Td>
                    <Table.Td>{label(p.pool_type)}</Table.Td>
                    <Table.Td>
                      {day(p.period_start)} – {day(p.period_end)}
                    </Table.Td>
                    <Table.Td ta="right">{money(p.amount, p.currency)}</Table.Td>
                    <Table.Td ta="right">{money(p.allocated_amount, p.currency)}</Table.Td>
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <CpBadge status={p.status} />
                        <SourceBadge source={p.source} />
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4} justify="flex-end">
                        {p.current_run_id && (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            onClick={() => setRunId(p.current_run_id)}
                          >
                            Result
                          </Button>
                        )}
                        {manage && p.status === 'open' && (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="red"
                            onClick={() =>
                              void run(
                                { path: `/cost-pools/${p.id}/cancel`, version: p.version },
                                'Pool cancelled',
                              )
                            }
                          >
                            Cancel
                          </Button>
                        )}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
      </Card>
      <Card withBorder>
        <Title order={5} mb="xs">
          Allocation rules
        </Title>
        <QueryState isLoading={rules.isLoading} error={rules.error}>
          <Table striped fz="sm">
            <Table.Tbody>
              {(rules.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{r.code}</Table.Td>
                  <Table.Td>{r.name}</Table.Td>
                  <Table.Td>{label(r.pool_type)}</Table.Td>
                  <Table.Td>by {label(r.driver)}</Table.Td>
                  <Table.Td>{r.classification}</Table.Td>
                  <Table.Td>
                    <CpBadge status={r.status} />
                  </Table.Td>
                  <Table.Td>
                    {manage && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          void run(
                            {
                              path: `/allocation-rules/${r.id}`,
                              method: 'PATCH',
                              body: { status: r.status === 'active' ? 'inactive' : 'active' },
                              version: r.version,
                            },
                            'Rule updated',
                          )
                        }
                      >
                        {r.status === 'active' ? 'Deactivate' : 'Activate'}
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
      </Card>
      {runId && detail.data && (
        <Card withBorder>
          <Group justify="space-between">
            <Title order={5}>
              Allocation of {detail.data.pool.description} by {label(detail.data.rule.driver)}
            </Title>
            <Button size="compact-xs" variant="subtle" onClick={() => setRunId(null)}>
              Close
            </Button>
          </Group>
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Order</Table.Th>
                <Table.Th ta="right">Driver</Table.Th>
                <Table.Th ta="right">Rate</Table.Th>
                <Table.Th ta="right">Amount</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {detail.data.results.map((x) => (
                <Table.Tr key={x.order_id}>
                  <Table.Td>{x.order_number}</Table.Td>
                  <Table.Td ta="right">
                    {num(x.driver_quantity)} / {num(x.driver_total)}
                  </Table.Td>
                  <Table.Td ta="right">{num(x.rate, 6)}</Table.Td>
                  <Table.Td ta="right">{money(x.amount, detail.data!.pool.currency)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      )}
      {modal === 'pool' && (
        <FieldsModal
          title="New cost pool"
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            {
              name: 'pool_type',
              label: 'Type',
              type: 'select',
              options: opts(poolTypes),
              required: true,
            },
            { name: 'description', label: 'Description', required: true },
            { name: 'period_start', label: 'From', type: 'date', required: true },
            { name: 'period_end', label: 'To', type: 'date', required: true },
            { name: 'amount', label: 'Amount (base currency)', type: 'decimal', required: true },
            { name: 'source_reference', label: 'Source reference (invoice, GL)' },
          ]}
          onClose={() => setModal(null)}
          onSubmit={(v) => run({ path: '/cost-pools', body: v }, 'Cost pool created')}
        />
      )}
      {modal === 'rule' && (
        <FieldsModal
          title="New allocation rule"
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            { name: 'code', label: 'Code', required: true },
            { name: 'name', label: 'Name', required: true },
            {
              name: 'pool_type',
              label: 'Pool type',
              type: 'select',
              options: opts(poolTypes),
              required: true,
            },
            {
              name: 'driver',
              label: 'Driver',
              type: 'select',
              options: opts(['machine_hours', 'labor_hours', 'good_quantity', 'direct_cost']),
              required: true,
            },
            {
              name: 'classification',
              label: 'Classification',
              type: 'select',
              options: opts(['indirect', 'maintenance']),
              initial: 'indirect',
            },
          ]}
          onClose={() => setModal(null)}
          onSubmit={(v) => run({ path: '/allocation-rules', body: v }, 'Rule created')}
        />
      )}
      {modal === 'run' && (
        <FieldsModal
          title="Run allocation"
          intro="Distributes the pool over the plant's orders with activity in the pool period, in proportion to the rule's driver. Running again replaces the previous result."
          fields={[
            {
              name: 'pool_id',
              label: 'Cost pool',
              type: 'select',
              required: true,
              options: (pools.data ?? [])
                .filter((p) => p.status !== 'cancelled')
                .map((p) => ({
                  value: p.id,
                  label: `${p.description} · ${money(p.amount, p.currency)}`,
                })),
            },
            {
              name: 'rule_id',
              label: 'Rule',
              type: 'select',
              required: true,
              options: (rules.data ?? [])
                .filter((r) => r.status === 'active')
                .map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` })),
            },
            { name: 'reason', label: 'Reason', type: 'textarea', wide: true },
          ]}
          submitLabel="Allocate"
          onClose={() => setModal(null)}
          onSubmit={async (v) => {
            const r = (await run(
              { path: '/allocation-runs', body: v },
              'Allocation completed',
            )) as { run?: { id: string }; id?: string };
            setRunId(r.run?.id ?? r.id ?? null);
          }}
        />
      )}
    </Stack>
  );
}

// -- adjustments -----------------------------------------------------------------------------------
export function AdjustmentsPage() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [status, setStatus] = useState<string | null>(null);
  const list = useAdjustments({ site_id: siteId, status });
  const access = useAccess();
  const { run } = useCpRun();
  const [deciding, setDeciding] = useState<{
    id: string;
    action: string;
    version: number;
    number: string;
  } | null>(null);
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const allowed = (action: string, site: string) =>
    access.can(
      ['approve', 'reject', 'reverse'].includes(action)
        ? CP.ADJUSTMENT_APPROVE
        : CP.ADJUSTMENT_CREATE,
      site,
    );
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Cost adjustments</Title>
        <Group gap="xs">
          <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
          <Select
            placeholder="Any status"
            clearable
            data={opts(['draft', 'pending_approval', 'approved', 'rejected', 'cancelled'])}
            value={status}
            onChange={setStatus}
          />
        </Group>
      </Group>
      <Text size="sm" c="dimmed">
        Adjustments are drafted from an order's cost page. Approvals require a different person;
        approved adjustments are corrected only by reversal.
      </Text>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>No cost adjustments.</Empty>
        ) : (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Order</Table.Th>
                <Table.Th>Component</Table.Th>
                <Table.Th ta="right">Amount</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Created</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a) => (
                <Table.Tr key={a.id}>
                  <Table.Td>{a.number}</Table.Td>
                  <Table.Td>{a.order_number}</Table.Td>
                  <Table.Td>{a.component}</Table.Td>
                  <Table.Td ta="right">{money(a.amount, a.currency)}</Table.Td>
                  <Table.Td>
                    <Text size="sm" lineClamp={2}>
                      {a.reason}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <CpBadge status={a.status} />
                      <SourceBadge source={a.source} />
                    </Group>
                  </Table.Td>
                  <Table.Td>{dateTime(a.created_at)}</Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      {a.allowed_actions
                        .filter((x) => allowed(x, a.site_id))
                        .map((x) => (
                          <Button
                            key={x}
                            size="compact-xs"
                            variant="subtle"
                            color={
                              x === 'reject' || x === 'reverse' || x === 'cancel'
                                ? 'red'
                                : undefined
                            }
                            onClick={() =>
                              x === 'submit' || x === 'approve'
                                ? void run(
                                    { path: `/cost-adjustments/${a.id}/${x}`, version: a.version },
                                    `Adjustment ${x === 'submit' ? 'submitted' : 'approved'}`,
                                  )
                                : setDeciding({
                                    id: a.id,
                                    action: x,
                                    version: a.version,
                                    number: a.number,
                                  })
                            }
                          >
                            {x}
                          </Button>
                        ))}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={list} />
      </QueryState>
      {deciding && (
        <ReasonModal
          title={`${deciding.action} ${deciding.number}`}
          reason={deciding.action === 'cancel' ? 'optional' : 'required'}
          onClose={() => setDeciding(null)}
          onSubmit={(reason) =>
            run(
              {
                path: `/cost-adjustments/${deciding.id}/${deciding.action}`,
                body: { reason },
                version: deciding.version,
              },
              'Adjustment updated',
            )
          }
        />
      )}
    </Stack>
  );
}

// -- calculation runs and data quality -------------------------------------------------------------
export function CalculationsPage() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [tab, setTab] = useState<string | null>('issues');
  const [issueStatus, setIssueStatus] = useState<string | null>('open');
  const runs = useCalculationRuns({ site_id: siteId });
  const issues = useDataQualityIssues({ site_id: siteId, status: issueStatus });
  const access = useAccess();
  const { run } = useCpRun();
  const [resolving, setResolving] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const navigate = useNavigate();
  const issueRows = issues.data?.pages.flatMap((p) => p.items) ?? [];
  const runRows = runs.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Calculations & data quality</Title>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
      </Group>
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List>
          <Tabs.Tab value="issues">Data quality issues</Tabs.Tab>
          <Tabs.Tab value="runs">Calculation runs</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="issues" pt="sm">
          <Select
            mb="sm"
            w={160}
            data={opts(['open', 'resolved'])}
            value={issueStatus}
            onChange={setIssueStatus}
          />
          <QueryState isLoading={issues.isLoading} error={issues.error}>
            {issueRows.length === 0 ? (
              <Empty>No data quality issues.</Empty>
            ) : (
              <Table striped highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Severity</Table.Th>
                    <Table.Th>Subject</Table.Th>
                    <Table.Th>Issue</Table.Th>
                    <Table.Th ta="right">Seen</Table.Th>
                    <Table.Th>Last seen</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {issueRows.map((i) => (
                    <Table.Tr key={i.id}>
                      <Table.Td>
                        <CpBadge status={i.severity} />
                      </Table.Td>
                      <Table.Td>
                        {i.subject_type === 'production_order' && i.subject_id ? (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            onClick={() =>
                              void navigate({
                                to: `/cost-performance/production-costs/${i.subject_id}`,
                              } as never)
                            }
                          >
                            {i.subject_label ?? 'order'}
                          </Button>
                        ) : (
                          <Text size="sm">
                            {label(i.subject_type)} {i.subject_label}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm">{i.message}</Text>
                        <Text size="xs" c="dimmed">
                          {i.code}
                        </Text>
                      </Table.Td>
                      <Table.Td ta="right">{i.occurrences}</Table.Td>
                      <Table.Td>{dateTime(i.last_seen_at)}</Table.Td>
                      <Table.Td>
                        <Group gap={4} wrap="nowrap">
                          {i.run_id && (
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              color="gray"
                              aria-label={`Run that raised ${i.code}`}
                              onClick={() => setRunId(i.run_id)}
                            >
                              Run
                            </Button>
                          )}
                          {i.status === 'open' && access.canAny(CP.CALCULATION_RUN) && (
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              onClick={() => setResolving(i.id)}
                            >
                              Resolve
                            </Button>
                          )}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            <LoadMore query={issues} />
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="runs" pt="sm">
          <QueryState isLoading={runs.isLoading} error={runs.error}>
            <Table striped fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Started</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Subject</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th ta="right">Issues</Table.Th>
                  <Table.Th>Reason</Table.Th>
                  <Table.Th>Method</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {runRows.map((r) => (
                  <Table.Tr key={r.id}>
                    <Table.Td>{dateTime(r.started_at)}</Table.Td>
                    <Table.Td>{label(r.run_type)}</Table.Td>
                    <Table.Td>
                      {r.subject_label ?? r.subject_id}
                      {r.period_start && (
                        <Text size="xs" c="dimmed">
                          {day(r.period_start)}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <CpBadge status={r.status} />
                    </Table.Td>
                    <Table.Td ta="right">{r.issue_count}</Table.Td>
                    <Table.Td>
                      {r.reason}
                      {r.error && (
                        <Text size="xs" c="red">
                          {r.error}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>{r.method_version}</Table.Td>
                    <Table.Td>
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        aria-label={`Details of run ${r.id}`}
                        onClick={() => setRunId(r.id)}
                      >
                        Details
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            <LoadMore query={runs} />
          </QueryState>
        </Tabs.Panel>
      </Tabs>
      <RunDrawer runId={runId} onClose={() => setRunId(null)} />
      {resolving && (
        <ReasonModal
          title="Resolve data quality issue"
          message="Resolve only when the source data was corrected or the issue is accepted. A new calculation re-opens it if it still applies."
          reason="required"
          onClose={() => setResolving(null)}
          onSubmit={(reason) =>
            run(
              { path: `/data-quality-issues/${resolving}/resolve`, body: { reason } },
              'Issue resolved',
            )
          }
        />
      )}
    </Stack>
  );
}

// -- settings --------------------------------------------------------------------------------------
export function CostSettingsPage() {
  const [tab, setTab] = useState<string | null>('policy');
  return (
    <Stack>
      <Title order={2}>Cost & performance settings</Title>
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="labor-rates">Labor rates</Tabs.Tab>
          <Tabs.Tab value="machine-rates">Machine rates</Tabs.Tab>
          <Tabs.Tab value="standard-costs">Standard costs</Tabs.Tab>
          <Tabs.Tab value="fx">Exchange rates</Tabs.Tab>
          <Tabs.Tab value="periods">Periods</Tabs.Tab>
          <Tabs.Tab value="calendar">Calendars</Tabs.Tab>
          <Tabs.Tab value="ideal">Ideal cycle times</Tabs.Tab>
          <Tabs.Tab value="reasons">Downtime reasons</Tabs.Tab>
          <Tabs.Tab value="classification">Status classification</Tabs.Tab>
          <Tabs.Tab value="kpis">KPI definitions</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="sm">
          {tab === 'policy' && <PolicyPanel />}
        </Tabs.Panel>
        {(['labor-rates', 'machine-rates', 'standard-costs'] as const).map((k) => (
          <Tabs.Panel key={k} value={k} pt="sm">
            {tab === k && <RatesPanel kind={k} />}
          </Tabs.Panel>
        ))}
        <Tabs.Panel value="fx" pt="sm">
          {tab === 'fx' && <FxPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="periods" pt="sm">
          {tab === 'periods' && <PeriodsPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="calendar" pt="sm">
          {tab === 'calendar' && <CalendarPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="ideal" pt="sm">
          {tab === 'ideal' && <IdealPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="reasons" pt="sm">
          {tab === 'reasons' && <ReasonsPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="classification" pt="sm">
          {tab === 'classification' && <ClassificationPanel />}
        </Tabs.Panel>
        <Tabs.Panel value="kpis" pt="sm">
          {tab === 'kpis' && <KpiPanel />}
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function PolicyPanel() {
  const policy = useCostPolicy();
  const access = useAccess();
  const { run } = useCpRun();
  const [editing, setEditing] = useState(false);
  const p = policy.data;
  return (
    <QueryState isLoading={policy.isLoading} error={policy.error}>
      {p && (
        <Card withBorder>
          <Facts
            rows={[
              ['Base currency', p.base_currency],
              ['Inventory valuation currency', p.inventory_currency],
              ['Money scale', `${p.money_scale} decimals`],
              ['Variance threshold', `${p.variance_threshold_pct} %`],
              ['OEE target', `${p.oee_target_pct} %`],
              ['Utilization target', `${p.utilization_target_pct} %`],
              ['Planned time basis', p.planned_time_basis],
              ['Utilization basis', p.utilization_basis],
              ['Charge setup time to orders', p.charge_setup_time ? 'yes' : 'no'],
              ['Overtime premium', p.overtime_premium_enabled ? 'yes' : 'no'],
              ['Separation of duties', p.sod_enabled ? 'enforced' : 'off'],
              ['Version', String(p.version)],
            ]}
          />
          {access.can(CP.CONFIG_MANAGE) && (
            <Button mt="sm" variant="default" onClick={() => setEditing(true)}>
              Edit policy
            </Button>
          )}
          {editing && (
            <FieldsModal
              title="Cost policy"
              intro="Changes apply to calculations from now on; existing results keep the policy version they were calculated with."
              fields={[
                { name: 'base_currency', label: 'Base currency', initial: p.base_currency },
                {
                  name: 'inventory_currency',
                  label: 'Inventory currency',
                  initial: p.inventory_currency,
                },
                {
                  name: 'money_scale',
                  label: 'Money scale',
                  type: 'int',
                  initial: String(p.money_scale),
                },
                {
                  name: 'variance_threshold_pct',
                  label: 'Variance threshold %',
                  type: 'decimal',
                  initial: p.variance_threshold_pct,
                },
                {
                  name: 'oee_target_pct',
                  label: 'OEE target %',
                  type: 'decimal',
                  initial: p.oee_target_pct,
                },
                {
                  name: 'utilization_target_pct',
                  label: 'Utilization target %',
                  type: 'decimal',
                  initial: p.utilization_target_pct,
                },
                {
                  name: 'planned_time_basis',
                  label: 'Planned time basis',
                  type: 'select',
                  options: [
                    { value: 'calendar', label: 'Calendar (shift windows)' },
                    { value: 'status', label: 'Status (day minus not scheduled)' },
                    { value: 'schedule', label: 'Schedule (published operations)' },
                  ],
                  initial: p.planned_time_basis,
                },
                {
                  name: 'utilization_basis',
                  label: 'Utilization basis',
                  type: 'select',
                  options: opts(['scheduled', 'calendar']),
                  initial: p.utilization_basis,
                },
                {
                  name: 'charge_setup_time',
                  label: 'Charge setup time to orders',
                  type: 'checkbox',
                  initial: p.charge_setup_time,
                },
                {
                  name: 'overtime_premium_enabled',
                  label: 'Overtime premium',
                  type: 'checkbox',
                  initial: p.overtime_premium_enabled,
                },
                {
                  name: 'sod_enabled',
                  label: 'Separation of duties',
                  type: 'checkbox',
                  initial: p.sod_enabled,
                },
              ]}
              onClose={() => setEditing(false)}
              onSubmit={(v) =>
                run({ path: '/policy', method: 'PUT', body: v, version: p.version }, 'Policy saved')
              }
            />
          )}
        </Card>
      )}
    </QueryState>
  );
}

const RATE_FIELDS: Record<RateKind, FieldSpec[]> = {
  'labor-rates': [
    {
      name: 'scope',
      label: 'Scope',
      type: 'select',
      options: opts(['site', 'department', 'job_title', 'employee']),
      initial: 'site',
      required: true,
    },
    { name: 'scope_id', label: 'Scope id (department, job title or employee)' },
    { name: 'regular_hourly', label: 'Regular hourly', type: 'decimal', required: true },
    { name: 'overtime_multiplier', label: 'Overtime multiplier', type: 'decimal', initial: '1.5' },
    { name: 'shift_allowance_hourly', label: 'Shift allowance / h', type: 'decimal' },
    { name: 'employer_burden_pct', label: 'Employer burden %', type: 'decimal' },
  ],
  'machine-rates': [
    {
      name: 'scope',
      label: 'Scope',
      type: 'select',
      options: opts(['site', 'work_center', 'machine']),
      initial: 'site',
      required: true,
    },
    { name: 'scope_id', label: 'Machine or work center id' },
    {
      name: 'method',
      label: 'Method',
      type: 'select',
      options: opts(['hourly', 'metered', 'hybrid']),
      initial: 'hourly',
    },
    { name: 'operating_hourly', label: 'Operating / h', type: 'decimal' },
    { name: 'consumables_hourly', label: 'Consumables / h', type: 'decimal' },
    { name: 'energy_rate_per_kwh', label: 'Energy / kWh', type: 'decimal' },
    {
      name: 'energy_included',
      label: 'Energy included in the hourly rate',
      type: 'checkbox',
      initial: true,
    },
    { name: 'tooling_per_unit', label: 'Tooling / unit', type: 'decimal' },
    { name: 'downtime_hourly', label: 'Downtime cost / h', type: 'decimal' },
  ],
  'standard-costs': [
    { name: 'item_id', label: 'Product', type: 'item', required: true },
    { name: 'material_per_unit', label: 'Material / unit', type: 'decimal' },
    { name: 'labor_per_unit', label: 'Labor / unit', type: 'decimal' },
    { name: 'machine_per_unit', label: 'Machine / unit', type: 'decimal' },
    { name: 'overhead_per_unit', label: 'Overhead / unit', type: 'decimal' },
  ],
};

function RatesPanel({ kind }: { kind: RateKind }) {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const rates = useRates<AnyRate>(kind, siteId);
  const access = useAccess();
  const { run } = useCpRun();
  const [creating, setCreating] = useState(false);
  const [rejecting, setRejecting] = useState<AnyRate | null>(null);
  const describe = (r: AnyRate) =>
    kind === 'standard-costs'
      ? `${(r as StandardCost).item.code} · ${money((r as StandardCost).total_per_unit, r.currency, 4)} / unit`
      : kind === 'labor-rates'
        ? `${(r as LaborCostRate).scope_label} · ${(r as LaborCostRate).regular_hourly === null ? 'hidden' : money((r as LaborCostRate).regular_hourly, r.currency)} / h`
        : `${(r as MachineRate).scope_label} · ${(r as MachineRate).method} · ${money((r as MachineRate).operating_hourly, r.currency)} / h`;
  return (
    <Stack>
      <Group justify="space-between">
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        {access.canAny(CP.RATE_MANAGE) && (
          <Button onClick={() => setCreating(true)}>New {label(kind).replace(/s$/, '')}</Button>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Rates take effect when approved by someone other than the submitter. Approving a new version
        ends the previous one the day before; dates in closed cost periods cannot change.
      </Text>
      <QueryState isLoading={rates.isLoading} error={rates.error}>
        {(rates.data ?? []).length === 0 ? (
          <Empty>
            None yet. Without rates, costs stay incomplete (they are never priced at zero).
          </Empty>
        ) : (
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Rate</Table.Th>
                <Table.Th>Effective</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Decided</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(rates.data ?? []).map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{describe(r)}</Table.Td>
                  <Table.Td>
                    {day(r.effective_from)} – {r.effective_to ? day(r.effective_to) : 'open'}
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <CpBadge status={r.status} />
                      <SourceBadge source={'source' in r ? r.source : null} />
                    </Group>
                  </Table.Td>
                  <Table.Td>{r.decided_at ? dateTime(r.decided_at) : '–'}</Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      {r.allowed_actions
                        .filter((a) =>
                          access.canAny(
                            a === 'approve' || a === 'reject' ? CP.RATE_APPROVE : CP.RATE_MANAGE,
                          ),
                        )
                        .map((a) => (
                          <Button
                            key={a}
                            size="compact-xs"
                            variant="subtle"
                            color={a === 'reject' || a === 'retire' ? 'red' : undefined}
                            onClick={() =>
                              a === 'reject'
                                ? setRejecting(r)
                                : void run(
                                    { path: `/${kind}/${r.id}/${a}`, version: r.version },
                                    `Rate ${a === 'retire' ? 'retired' : a === 'submit' ? 'submitted' : 'approved'}`,
                                  )
                            }
                          >
                            {a}
                          </Button>
                        ))}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FieldsModal
          title={`New ${label(kind).replace(/s$/, '')}`}
          fields={[
            { name: 'site_id', label: 'Plant', type: 'plant', required: true, initial: siteId },
            ...RATE_FIELDS[kind],
            { name: 'currency', label: 'Currency (blank = base)' },
            { name: 'effective_from', label: 'Effective from', type: 'date', required: true },
            { name: 'effective_to', label: 'Effective to', type: 'date' },
            { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
          ]}
          submitLabel="Save draft"
          onClose={() => setCreating(false)}
          onSubmit={(v) => run({ path: `/${kind}`, body: v }, 'Draft saved')}
        />
      )}
      {rejecting && (
        <ReasonModal
          title="Reject rate"
          reason="required"
          onClose={() => setRejecting(null)}
          onSubmit={(reason) =>
            run(
              {
                path: `/${kind}/${rejecting.id}/reject`,
                body: { reason },
                version: rejecting.version,
              },
              'Rate rejected',
            )
          }
        />
      )}
    </Stack>
  );
}

function FxPanel() {
  const fx = useExchangeRates();
  const access = useAccess();
  const { run } = useCpRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      {access.can(CP.RATE_MANAGE) && (
        <Group justify="flex-end">
          <Button onClick={() => setCreating(true)}>New exchange rate</Button>
        </Group>
      )}
      <QueryState isLoading={fx.isLoading} error={fx.error}>
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>From</Table.Th>
              <Table.Th>To</Table.Th>
              <Table.Th ta="right">Rate</Table.Th>
              <Table.Th>Effective</Table.Th>
              <Table.Th>Source</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(fx.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td>{r.from_currency}</Table.Td>
                <Table.Td>{r.to_currency}</Table.Td>
                <Table.Td ta="right">{r.rate}</Table.Td>
                <Table.Td>{day(r.effective_date)}</Table.Td>
                <Table.Td>{r.source}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {creating && (
        <FieldsModal
          title="New exchange rate"
          fields={[
            { name: 'from_currency', label: 'From', required: true },
            { name: 'to_currency', label: 'To', required: true },
            { name: 'rate', label: 'Rate', type: 'decimal', required: true },
            { name: 'effective_date', label: 'Effective', type: 'date', required: true },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => run({ path: '/exchange-rates', body: v }, 'Exchange rate saved')}
        />
      )}
    </Stack>
  );
}

function PeriodsPanel() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const periods = usePeriods(siteId);
  const access = useAccess();
  const { run } = useCpRun();
  const [period, setPeriod] = useState('');
  const [reopening, setReopening] = useState<{ id: string; version: number } | null>(null);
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
        {access.canAny(CP.PERIOD_MANAGE) && siteId && (
          <>
            <TextInput
              label="Period"
              placeholder="YYYY-MM"
              value={period}
              onChange={(e) => setPeriod(e.currentTarget.value)}
              w={120}
            />
            <Button
              disabled={!/^\d{4}-\d{2}$/.test(period)}
              onClick={() =>
                void run({ path: '/periods', body: { site_id: siteId, period } }, 'Period created')
              }
            >
              Add period
            </Button>
          </>
        )}
      </Group>
      <QueryState isLoading={periods.isLoading} error={periods.error}>
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Period</Table.Th>
              <Table.Th>Plant</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th ta="right">Open issues</Table.Th>
              <Table.Th>Closed</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(periods.data ?? []).map((p) => (
              <Table.Tr key={p.id}>
                <Table.Td>{p.period}</Table.Td>
                <Table.Td>
                  <PlantName siteId={p.site_id} />
                </Table.Td>
                <Table.Td>
                  <CpBadge status={p.status} />
                </Table.Td>
                <Table.Td ta="right">{p.open_issues}</Table.Td>
                <Table.Td>{p.closed_at ? dateTime(p.closed_at) : '–'}</Table.Td>
                <Table.Td>
                  {access.can(CP.PERIOD_MANAGE, p.site_id) &&
                    p.allowed_actions.map((a) => (
                      <Button
                        key={a}
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          a === 'reopen'
                            ? setReopening({ id: p.id, version: p.version })
                            : void run(
                                { path: `/periods/${p.id}/close`, version: p.version },
                                'Period closed',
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
      {reopening && (
        <ReasonModal
          title="Reopen cost period"
          message="Reopening lets changed source data recalculate the period's orders and machine-days."
          reason="required"
          onClose={() => setReopening(null)}
          onSubmit={(reason) =>
            run(
              {
                path: `/periods/${reopening.id}/reopen`,
                body: { reason },
                version: reopening.version,
              },
              'Period reopened',
            )
          }
        />
      )}
    </Stack>
  );
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function CalendarPanel() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const calendar = usePerformanceCalendar(siteId);
  const access = useAccess();
  const { run, busy } = useCpRun();
  const [draft, setDraft] = useState<{
    name: string;
    shifts: PerformanceShift[];
    closed: string;
  } | null>(null);
  const c = calendar.data;
  const missing =
    calendar.error && (calendar.error as { code?: string }).code === 'CALENDAR_NOT_FOUND';
  const start = () =>
    setDraft({
      name: c?.name ?? 'Performance calendar',
      shifts:
        c?.shifts ??
        [1, 2, 3, 4, 5].map((d) => ({ weekday: d, name: 'Day', start: '06:00', end: '14:00' })),
      closed: (c?.closed_dates ?? []).join(', '),
    });
  const setShift = (k: number, patch: Partial<PerformanceShift>) =>
    setDraft(
      (d) => d && { ...d, shifts: d.shifts.map((s, i) => (i === k ? { ...s, ...patch } : s)) },
    );
  return (
    <Stack>
      <Group align="flex-end" justify="space-between">
        <PlantPicker label="Plant" value={siteId} onChange={setSiteId} />
        {siteId && access.can(CP.CONFIG_MANAGE) && !draft && (
          <Button variant="default" onClick={start}>
            {c ? 'Edit calendar' : 'Create calendar'}
          </Button>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Scheduled time for OEE and utilization (planned time basis "calendar"). Overnight shifts
        belong to the day they start.
      </Text>
      {!siteId ? (
        <Empty>Choose a plant.</Empty>
      ) : draft ? (
        <Card withBorder>
          <TextInput
            label="Name"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
            mb="sm"
          />
          <Table fz="sm">
            <Table.Tbody>
              {draft.shifts.map((s, k) => (
                <Table.Tr key={k}>
                  <Table.Td>
                    <Select
                      data={WEEKDAYS.map((w, i) => ({ value: String(i + 1), label: w }))}
                      value={String(s.weekday)}
                      onChange={(v) => setShift(k, { weekday: Number(v ?? 1) })}
                      w={90}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      value={s.name}
                      onChange={(e) => setShift(k, { name: e.currentTarget.value })}
                      w={120}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      type="time"
                      value={s.start}
                      onChange={(e) => setShift(k, { start: e.currentTarget.value })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      type="time"
                      value={s.end}
                      onChange={(e) => setShift(k, { end: e.currentTarget.value })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="red"
                      onClick={() =>
                        setDraft({ ...draft, shifts: draft.shifts.filter((_, i) => i !== k) })
                      }
                    >
                      Remove
                    </Button>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <Button
            size="xs"
            variant="subtle"
            mt="xs"
            onClick={() =>
              setDraft({
                ...draft,
                shifts: [
                  ...draft.shifts,
                  { weekday: 1, name: 'Shift', start: '06:00', end: '14:00' },
                ],
              })
            }
          >
            Add shift
          </Button>
          <TextInput
            mt="sm"
            label="Closed dates"
            description="YYYY-MM-DD, comma separated"
            value={draft.closed}
            onChange={(e) => setDraft({ ...draft, closed: e.currentTarget.value })}
          />
          <Group mt="sm" justify="flex-end">
            <Button variant="default" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button
              loading={busy}
              onClick={async () => {
                await run(
                  {
                    path: `/calendars/${siteId}`,
                    method: 'PUT',
                    version: c?.version,
                    body: {
                      name: draft.name,
                      shifts: draft.shifts,
                      closed_dates: draft.closed
                        .split(',')
                        .map((x) => x.trim())
                        .filter(Boolean),
                    },
                  },
                  'Calendar saved',
                );
                setDraft(null);
              }}
            >
              Save
            </Button>
          </Group>
        </Card>
      ) : missing ? (
        <Alert color="yellow">
          No calendar for this plant: scheduled time falls back to the status data (not-scheduled
          statuses excluded).
        </Alert>
      ) : (
        <QueryState isLoading={calendar.isLoading} error={calendar.error}>
          {c && (
            <Card withBorder>
              <Title order={6}>{c.name}</Title>
              <Table fz="sm">
                <Table.Tbody>
                  {c.shifts.map((s, k) => (
                    <Table.Tr key={k}>
                      <Table.Td>{WEEKDAYS[s.weekday - 1]}</Table.Td>
                      <Table.Td>{s.name}</Table.Td>
                      <Table.Td>
                        {s.start} – {s.end}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
              <Text size="xs" c="dimmed" mt="xs">
                Closed dates: {c.closed_dates.length ? c.closed_dates.join(', ') : 'none'}
              </Text>
            </Card>
          )}
        </QueryState>
      )}
    </Stack>
  );
}

function IdealPanel() {
  const session = useSession();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const list = useIdealCycleTimes(siteId);
  const access = useAccess();
  const { run } = useCpRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        {access.can(CP.CONFIG_MANAGE) && (
          <Button onClick={() => setCreating(true)}>New ideal cycle time</Button>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Resolution order: machine + product → machine → work center + product → work center →
        routing run time. Without one, performance and OEE are not calculated.
      </Text>
      <QueryState isLoading={list.isLoading} error={list.error}>
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Machine / work center</Table.Th>
              <Table.Th>Product</Table.Th>
              <Table.Th ta="right">Seconds / unit</Table.Th>
              <Table.Th>Effective</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(list.data ?? []).map((i) => (
              <Table.Tr key={i.id}>
                <Table.Td>{i.machine?.code ?? i.work_center?.code}</Table.Td>
                <Table.Td>{i.item?.code ?? 'any'}</Table.Td>
                <Table.Td ta="right">{i.seconds_per_unit}</Table.Td>
                <Table.Td>
                  {day(i.effective_from)} – {i.effective_to ? day(i.effective_to) : 'open'}
                </Table.Td>
                <Table.Td>
                  <CpBadge status={i.status} />
                </Table.Td>
                <Table.Td>
                  {access.can(CP.CONFIG_MANAGE) && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      onClick={() =>
                        void run(
                          {
                            path: `/ideal-cycle-times/${i.id}`,
                            method: 'PATCH',
                            body: { status: i.status === 'active' ? 'inactive' : 'active' },
                            version: i.version,
                          },
                          'Ideal cycle time updated',
                        )
                      }
                    >
                      {i.status === 'active' ? 'Deactivate' : 'Activate'}
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {creating && (
        <IdealModal
          siteId={siteId}
          onClose={() => setCreating(false)}
          onSubmit={(v) => run({ path: '/ideal-cycle-times', body: v }, 'Ideal cycle time saved')}
        />
      )}
    </Stack>
  );
}

function IdealModal({
  siteId,
  onClose,
  onSubmit,
}: {
  siteId: string | null;
  onClose: () => void;
  onSubmit: (v: Record<string, unknown>) => Promise<unknown>;
}) {
  const [site, setSite] = useState<string | null>(siteId);
  const [machine, setMachine] = useState<string | null>(null);
  if (!site || !machine) {
    return (
      <Drawer opened onClose={onClose} title="New ideal cycle time" position="right">
        <Stack>
          <PlantPicker label="Plant" value={site} onChange={setSite} />
          <MachinePicker label="Machine" siteId={site} value={machine} onChange={setMachine} />
          <Text size="xs" c="dimmed">
            Choose the plant and machine first.
          </Text>
        </Stack>
      </Drawer>
    );
  }
  return (
    <FieldsModal
      title="New ideal cycle time"
      fields={[
        { name: 'item_id', label: 'Product (blank = any)', type: 'item' },
        {
          name: 'seconds_per_unit',
          label: 'Ideal seconds per unit',
          type: 'decimal',
          required: true,
        },
        { name: 'effective_from', label: 'Effective from', type: 'date', required: true },
        { name: 'effective_to', label: 'Effective to', type: 'date' },
        { name: 'notes', label: 'Notes', type: 'textarea', wide: true },
      ]}
      onClose={onClose}
      onSubmit={(v) => onSubmit({ ...v, site_id: site, machine_id: machine })}
    />
  );
}

function ReasonsPanel() {
  const reasons = useCpDowntimeReasons();
  const access = useAccess();
  const { run } = useCpRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      {access.can(CP.CONFIG_MANAGE) && (
        <Group justify="flex-end">
          <Button onClick={() => setCreating(true)}>New reason</Button>
        </Group>
      )}
      <QueryState isLoading={reasons.isLoading} error={reasons.error}>
        <Table striped fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Code</Table.Th>
              <Table.Th>Reason</Table.Th>
              <Table.Th>Category</Table.Th>
              <Table.Th>Planned</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(reasons.data ?? []).map((r) => (
              <Table.Tr key={r.id}>
                <Table.Td>{r.code}</Table.Td>
                <Table.Td>{r.path}</Table.Td>
                <Table.Td>{label(r.category)}</Table.Td>
                <Table.Td>{r.is_planned ? 'yes' : 'no'}</Table.Td>
                <Table.Td>
                  <CpBadge status={r.status} />
                </Table.Td>
                <Table.Td>
                  {access.can(CP.CONFIG_MANAGE) && (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      onClick={() =>
                        void run(
                          {
                            path: `/downtime-reasons/${r.id}`,
                            method: 'PATCH',
                            body: { status: r.status === 'active' ? 'inactive' : 'active' },
                            version: r.version,
                          },
                          'Reason updated',
                        )
                      }
                    >
                      {r.status === 'active' ? 'Deactivate' : 'Activate'}
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {creating && (
        <FieldsModal
          title="New downtime reason"
          fields={[
            { name: 'code', label: 'Code', required: true },
            { name: 'name', label: 'Name', required: true },
            {
              name: 'parent_id',
              label: 'Parent',
              type: 'select',
              options: (reasons.data ?? []).map((r) => ({ value: r.id, label: r.path })),
            },
            {
              name: 'category',
              label: 'Category',
              type: 'select',
              options: opts(CATEGORIES),
              required: true,
            },
            { name: 'is_planned', label: 'Planned stop', type: 'checkbox' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => run({ path: '/downtime-reasons', body: v }, 'Reason created')}
        />
      )}
    </Stack>
  );
}

const TIME_CLASSES = [
  'operating',
  'setup',
  'planned_stop',
  'maintenance',
  'unplanned_stop',
  'idle',
  'not_scheduled',
  'unknown',
] as const;
const TREATMENTS = ['availability_loss', 'excluded'] as const;
type ClassRow = Omit<StatusClassification, 'is_default'>;

function ClassificationPanel() {
  const rows = useStatusClassifications();
  const access = useAccess();
  const { run, busy } = useCpRun();
  const [draft, setDraft] = useState<ClassRow[] | null>(null);
  const [newStatus, setNewStatus] = useState('');
  const canEdit = access.can(CP.CONFIG_MANAGE);
  const list: (ClassRow & { is_default?: boolean })[] = draft ?? rows.data ?? [];
  const change = (i: number, patch: Partial<ClassRow>) =>
    setDraft(list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const start = () => setDraft((rows.data ?? []).map(({ is_default: _d, ...r }) => r));
  const save = async () => {
    if (!draft) return;
    await run(
      { path: '/status-classifications', method: 'PUT', body: { rows: draft } },
      'Status classification saved',
    );
    setDraft(null);
  };
  return (
    <QueryState isLoading={rows.isLoading} error={rows.error}>
      <Text size="xs" c="dimmed" mb="xs">
        How each machine operational status counts in the time ledger. Unmapped statuses count as
        unknown (an availability loss), never as running. Changes apply to calculations from now on;
        recalculate earlier days to apply them there.
      </Text>
      <Table striped fz="sm" aria-label="Status classification">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Status</Table.Th>
            <Table.Th>Time class</Table.Th>
            <Table.Th>OEE treatment</Table.Th>
            <Table.Th>Downtime category</Table.Th>
            <Table.Th>Planned</Table.Th>
            {!draft && <Table.Th>Source</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {list.map((r, i) => (
            <Table.Tr key={r.operational_status}>
              <Table.Td>{label(r.operational_status)}</Table.Td>
              {draft ? (
                <>
                  <Table.Td>
                    <Select
                      size="xs"
                      aria-label={`Time class of ${label(r.operational_status)}`}
                      data={opts([...TIME_CLASSES])}
                      value={r.time_class}
                      allowDeselect={false}
                      onChange={(v) => {
                        if (!v) return;
                        const time_class = v as ClassRow['time_class'];
                        // operating time and the operating treatment go together (server rule)
                        change(i, {
                          time_class,
                          oee_treatment:
                            time_class === 'operating'
                              ? 'operating'
                              : r.oee_treatment === 'operating'
                                ? 'availability_loss'
                                : r.oee_treatment,
                        });
                      }}
                    />
                  </Table.Td>
                  <Table.Td>
                    {r.time_class === 'operating' ? (
                      <Text size="sm">Operating</Text>
                    ) : (
                      <Select
                        size="xs"
                        aria-label={`OEE treatment of ${label(r.operational_status)}`}
                        data={opts([...TREATMENTS])}
                        value={r.oee_treatment}
                        allowDeselect={false}
                        onChange={(v) =>
                          v && change(i, { oee_treatment: v as ClassRow['oee_treatment'] })
                        }
                      />
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Select
                      size="xs"
                      clearable
                      placeholder="None"
                      aria-label={`Downtime category of ${label(r.operational_status)}`}
                      data={opts(CATEGORIES)}
                      value={r.downtime_category}
                      onChange={(v) =>
                        change(i, {
                          downtime_category: (v || null) as ClassRow['downtime_category'],
                        })
                      }
                    />
                  </Table.Td>
                  <Table.Td>
                    <Checkbox
                      aria-label={`${label(r.operational_status)} is planned`}
                      checked={r.is_planned}
                      onChange={(e) => change(i, { is_planned: e.currentTarget.checked })}
                    />
                  </Table.Td>
                </>
              ) : (
                <>
                  <Table.Td>{label(r.time_class)}</Table.Td>
                  <Table.Td>{label(r.oee_treatment)}</Table.Td>
                  <Table.Td>{r.downtime_category ? label(r.downtime_category) : '–'}</Table.Td>
                  <Table.Td>{r.is_planned ? 'yes' : 'no'}</Table.Td>
                  <Table.Td>{r.is_default ? 'default' : 'organization'}</Table.Td>
                </>
              )}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {canEdit && !draft && (
        <Button mt="sm" variant="default" onClick={start}>
          Edit classification
        </Button>
      )}
      {draft && (
        <Group mt="sm" align="flex-end">
          <TextInput
            size="xs"
            label="Another status"
            description="A status resources reports that is not listed"
            placeholder="e.g. cleaning"
            value={newStatus}
            onChange={(e) => setNewStatus(e.currentTarget.value)}
          />
          <Button
            size="xs"
            variant="default"
            disabled={
              !/^[a-z][a-z0-9_]{0,39}$/.test(newStatus.trim()) ||
              draft.some((r) => r.operational_status === newStatus.trim())
            }
            onClick={() => {
              setDraft([
                ...draft,
                {
                  operational_status: newStatus.trim(),
                  time_class: 'unknown',
                  oee_treatment: 'availability_loss',
                  downtime_category: null,
                  is_planned: false,
                },
              ]);
              setNewStatus('');
            }}
          >
            Add status
          </Button>
          <div style={{ flex: 1 }} />
          <Button variant="default" onClick={() => setDraft(null)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} loading={busy}>
            Save classification
          </Button>
        </Group>
      )}
    </QueryState>
  );
}

function KpiPanel() {
  const kpis = useKpiDefinitions();
  return (
    <QueryState isLoading={kpis.isLoading} error={kpis.error}>
      <Table striped fz="sm">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>KPI</Table.Th>
            <Table.Th>Formula</Table.Th>
            <Table.Th>Unit</Table.Th>
            <Table.Th>Basis</Table.Th>
            <Table.Th>Interpretation</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {(kpis.data ?? []).map((k) => (
            <Table.Tr key={k.code}>
              <Table.Td>
                {k.name}
                <Text size="xs" c="dimmed">
                  {k.group}
                </Text>
              </Table.Td>
              <Table.Td>
                <Code>{k.formula}</Code>
              </Table.Td>
              <Table.Td>{k.unit}</Table.Td>
              <Table.Td>
                <Text size="xs">{k.basis}</Text>
              </Table.Td>
              <Table.Td>
                <Text size="xs">{k.interpretation}</Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </QueryState>
  );
}
