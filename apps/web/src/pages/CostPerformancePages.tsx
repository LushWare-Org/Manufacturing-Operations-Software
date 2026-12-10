/**
 * Cost & Performance Management — cost screens (docs/DEV_SECTIONS/K §3): overview, production
 * costs and their detail, material, labor, maintenance and quality costs.
 *
 * Every figure shows its completeness: missing rates or source data are listed as issues, never
 * shown as zero. Charts use the platform palette (components/viz.css) and always carry a table or
 * labelled legend with the exact values.
 */
import { useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Card,
  Group,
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
import type { CostGroupRow, CpCostLine, ProductionCostSummary } from '@mom/contracts';
import { useAccess } from '../api/access';
import { ApiError, describeError } from '../api/client';
import {
  downloadOrderCostsCsv,
  useCostByOperation,
  useCostByProduct,
  useCostTrend,
  useCpDashboard,
  useKpiDefinitions,
  useKpiValues,
  useLaborCosts,
  useMaintenanceCosts,
  useMaterialCosts,
  useOrderCost,
  useOrderCostHistory,
  useOrderCosts,
  usePriceHistory,
  useQualityCosts,
} from '../api/costPerformance';
import {
  COMPONENTS,
  CompletenessBadge,
  CostComponentBar,
  CP,
  CpBadge,
  SourceBadge,
  dateTime,
  day,
  Empty,
  Facts,
  FieldsModal,
  hoursOf,
  Kpi,
  LoadMore,
  money,
  num,
  opts,
  pct,
  PlantName,
  RangeFilter,
  RankedBars,
  ratioPct,
  useCpRun,
  useRange,
} from '../components/CostParts';
import { ColumnChart, LineChart } from '../components/MachineParts';
import { QueryState } from '../components/QueryState';
import { RunDrawer } from '../components/CostRunDrawer';
import { OpenInsights, RecordInsightModal } from './CostInsightsPage';
import { notifyError } from '../lib/forms';

const go = (navigate: ReturnType<typeof useNavigate>, to: string) => void navigate({ to } as never);

// -- overview --------------------------------------------------------------------------------------
export function CostOverviewPage() {
  const [range, setRange] = useRange();
  const dashboard = useCpDashboard(range);
  const kpis = useKpiValues(range);
  const definitions = useKpiDefinitions();
  const navigate = useNavigate();
  const d = dashboard.data;
  const cur = d?.currency ?? 'USD';
  const name = new Map((definitions.data ?? []).map((k) => [k.code, k]));
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Cost & performance</Title>
        <RangeFilter value={range} onChange={setRange} />
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Kpi
                label="Production cost"
                value={money(d.total_cost, cur, 0)}
                hint={`${d.orders} orders · ${d.complete_orders} complete`}
                onClick={() => go(navigate, '/cost-performance/production-costs')}
              />
              <Kpi
                label="Cost per unit"
                value={money(d.cost_per_unit, cur)}
                hint={`${num(d.good_quantity, 0)} good units`}
              />
              <Kpi
                label="Variance vs standard"
                value={money(d.variance_vs_standard, cur, 0)}
                color={Number(d.variance_vs_standard ?? 0) > 0 ? 'red' : undefined}
                hint={
                  d.standard_total
                    ? `standard ${money(d.standard_total, cur, 0)}`
                    : 'no standard costs'
                }
              />
              <Kpi
                label="OEE"
                value={ratioPct(d.oee.oee)}
                hint={`A ${ratioPct(d.oee.availability, 0)} · P ${ratioPct(d.oee.performance, 0)} · Q ${ratioPct(d.oee.quality, 0)}`}
                onClick={() => go(navigate, '/cost-performance/oee')}
              />
              <Kpi
                label="Unplanned downtime"
                value={hoursOf(d.unplanned_downtime_s)}
                hint={`${d.open_downtime} open incidents`}
                color={d.open_downtime ? 'orange' : undefined}
                onClick={() => go(navigate, '/cost-performance/downtime')}
              />
              <Kpi
                label="Data quality issues"
                value={d.open_issues}
                color={d.open_issues ? 'orange' : undefined}
                onClick={() => go(navigate, '/cost-performance/runs')}
              />
              <Kpi
                label="Maintenance cost"
                value={money(d.maintenance_cost, cur, 0)}
                onClick={() => go(navigate, '/cost-performance/maintenance-costs')}
              />
              <Kpi
                label="Scrap loss"
                value={money(d.scrap_loss, cur, 0)}
                onClick={() => go(navigate, '/cost-performance/quality-costs')}
              />
              <Kpi label="Rework (est.)" value={money(d.rework_estimated, cur, 0)} />
              <Kpi label="Cost of poor quality" value={money(d.copq, cur, 0)} />
              <Kpi label="Utilization" value={ratioPct(d.oee.utilization)} />
              <Kpi label="Planned cost" value={money(d.planned_total, cur, 0)} />
            </SimpleGrid>
            <OpenInsights siteId={range.site_id} />
            <Card withBorder>
              <Title order={5} mb="xs">
                Cost by component
              </Title>
              <CostComponentBar
                currency={cur}
                values={Object.fromEntries(d.component_share.map((c) => [c.component, c.amount]))}
              />
            </Card>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Highest-cost orders
                </Title>
                <OrderMiniTable
                  rows={d.highest_cost_orders}
                  value={(o) => money(o.actual.total, o.currency, 0)}
                />
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Largest variances vs standard
                </Title>
                <OrderMiniTable
                  rows={d.largest_variances}
                  value={(o) =>
                    `${money(o.variance_vs_standard, o.currency, 0)} (${pct(o.variance_vs_standard_pct)})`
                  }
                />
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Lowest OEE machines
                </Title>
                <RankedBars
                  rows={d.lowest_oee_machines
                    .filter((m) => m.oee !== null)
                    .map((m) => ({
                      key: m.machine.id,
                      label: m.machine.code ?? m.machine.name ?? '',
                      value: Number(m.oee) * 100,
                    }))}
                  format={(v) => `${v.toFixed(1)} %`}
                  emptyText="No machine-days with complete OEE data."
                />
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Highest machine operating cost
                </Title>
                <RankedBars
                  rows={d.highest_cost_machines.map((m) => ({
                    key: m.machine.id,
                    label: m.machine.code ?? m.machine.name ?? '',
                    value: Number(m.operating_cost),
                    hint: `maintenance ${money(m.maintenance_cost, cur, 0)}`,
                  }))}
                  format={(v) => money(String(v), cur, 0)}
                />
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                KPIs
              </Title>
              <QueryState isLoading={kpis.isLoading} error={kpis.error}>
                <Table striped>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>KPI</Table.Th>
                      <Table.Th>Value</Table.Th>
                      <Table.Th>Data</Table.Th>
                      <Table.Th>Formula</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {(kpis.data ?? []).map((k) => (
                      <Table.Tr key={k.code}>
                        <Table.Td>{name.get(k.code)?.name ?? k.code}</Table.Td>
                        <Table.Td style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {k.value === null
                            ? '–'
                            : k.unit === 'ratio'
                              ? ratioPct(k.value)
                              : `${num(k.value)} ${k.unit}`}
                        </Table.Td>
                        <Table.Td>
                          <CompletenessBadge value={k.completeness} />
                        </Table.Td>
                        <Table.Td>
                          <Text size="xs" c="dimmed">
                            {name.get(k.code)?.formula}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </QueryState>
            </Card>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

function OrderMiniTable({
  rows,
  value,
}: {
  rows: ProductionCostSummary[];
  value: (o: ProductionCostSummary) => string;
}) {
  const navigate = useNavigate();
  if (rows.length === 0) return <Empty>No calculated orders in this period.</Empty>;
  return (
    <Table highlightOnHover>
      <Table.Tbody>
        {rows.map((o) => (
          <Table.Tr
            key={o.order_id}
            style={{ cursor: 'pointer' }}
            onClick={() => go(navigate, `/cost-performance/production-costs/${o.order_id}`)}
          >
            <Table.Td>{o.order_number}</Table.Td>
            <Table.Td>{o.item.code}</Table.Td>
            <Table.Td ta="right" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {value(o)}
            </Table.Td>
            <Table.Td>
              <CompletenessBadge value={o.completeness} />
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

// -- production costs ----------------------------------------------------------------------------------
export function ProductionCostsPage() {
  const [range, setRange] = useRange(90);
  const [sort, setSort] = useState<string>('recent');
  const [completeness, setCompleteness] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<string | null>('orders');
  const access = useAccess();
  const { run, busy } = useCpRun();
  const navigate = useNavigate();
  const params = { ...range, sort, completeness, q: search || null };
  const list = useOrderCosts(params);
  const trend = useCostTrend(range, 'week');
  const products = useCostByProduct(range);
  const operations = useCostByOperation(range, access.canAny(CP.BREAKDOWN_READ));
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const recalc = async () => {
    if (!range.site_id || !range.from || !range.to) {
      notifyError('Choose a plant and a period to recalculate');
      return;
    }
    await run(
      {
        path: '/production-costs/calculate',
        body: {
          site_id: range.site_id,
          from: range.from,
          to: range.to,
          reason: 'manual recalculation',
        },
      },
      'Recalculation queued',
    );
  };
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Production costs</Title>
        <Group gap="xs">
          {access.canAny(CP.REPORT_EXPORT) && (
            <Button
              variant="default"
              onClick={() =>
                downloadOrderCostsCsv(params).catch((e) => notifyError(describeError(e)))
              }
            >
              Export CSV
            </Button>
          )}
          {access.canAny(CP.CALCULATION_RUN) && (
            <Button loading={busy} onClick={() => void recalc()}>
              Recalculate period
            </Button>
          )}
        </Group>
      </Group>
      <RangeFilter value={range} onChange={setRange}>
        <TextInput
          label="Order"
          placeholder="Number"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          w={140}
        />
        <Select
          label="Data"
          placeholder="Any"
          clearable
          data={opts(['complete', 'partial', 'incomplete'])}
          value={completeness}
          onChange={setCompleteness}
          w={140}
        />
        <Select
          label="Sort"
          data={[
            { value: 'recent', label: 'Most recent' },
            { value: 'total', label: 'Highest cost' },
            { value: 'variance', label: 'Largest variance' },
            { value: 'unit_cost', label: 'Cost per unit' },
          ]}
          value={sort}
          onChange={(v) => setSort(v ?? 'recent')}
          w={170}
        />
      </RangeFilter>
      <Tabs value={tab} onChange={setTab}>
        <Tabs.List>
          <Tabs.Tab value="orders">Orders</Tabs.Tab>
          <Tabs.Tab value="trend">Trend</Tabs.Tab>
          <Tabs.Tab value="products">By product</Tabs.Tab>
          {access.canAny(CP.BREAKDOWN_READ) && <Tabs.Tab value="operations">By operation</Tabs.Tab>}
        </Tabs.List>
        <Tabs.Panel value="orders" pt="sm">
          <QueryState isLoading={list.isLoading} error={list.error}>
            {rows.length === 0 ? (
              <Empty>
                No calculated orders match. Costs appear when production starts recording material,
                time or output.
              </Empty>
            ) : (
              <Table striped highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Order</Table.Th>
                    <Table.Th>Product</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th ta="right">Good / scrap</Table.Th>
                    <Table.Th ta="right">Actual</Table.Th>
                    <Table.Th ta="right">Standard</Table.Th>
                    <Table.Th ta="right">Variance</Table.Th>
                    <Table.Th ta="right">Per unit</Table.Th>
                    <Table.Th>Data</Table.Th>
                    <Table.Th>Calculated</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {rows.map((o) => (
                    <Table.Tr
                      key={o.order_id}
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        go(navigate, `/cost-performance/production-costs/${o.order_id}`)
                      }
                    >
                      <Table.Td>{o.order_number}</Table.Td>
                      <Table.Td>
                        {o.item.code}{' '}
                        <Text span size="xs" c="dimmed">
                          {o.item.name}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <CpBadge status={o.order_status} />
                      </Table.Td>
                      <Table.Td ta="right">
                        {num(o.finished_good_quantity)} / {num(o.scrap_quantity)}
                      </Table.Td>
                      <Table.Td ta="right">{money(o.actual.total, o.currency)}</Table.Td>
                      <Table.Td ta="right">{money(o.standard?.total, o.currency)}</Table.Td>
                      <Table.Td
                        ta="right"
                        c={Number(o.variance_vs_standard ?? 0) > 0 ? 'red' : undefined}
                      >
                        {money(o.variance_vs_standard, o.currency)}
                      </Table.Td>
                      <Table.Td ta="right">{money(o.cost_per_unit, o.currency)}</Table.Td>
                      <Table.Td>
                        <CompletenessBadge value={o.completeness} />
                      </Table.Td>
                      <Table.Td>{dateTime(o.calculated_at)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            <LoadMore query={list} />
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="trend" pt="sm">
          <QueryState isLoading={trend.isLoading} error={trend.error}>
            <Card withBorder>
              <Title order={6} mb="xs">
                Production cost per week
              </Title>
              <ColumnChart
                unit="cost"
                data={(trend.data ?? []).map((t) => ({ label: t.period, value: Number(t.total) }))}
              />
              <Table mt="sm" fz="xs">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Week</Table.Th>
                    <Table.Th ta="right">Orders</Table.Th>
                    {COMPONENTS.map((c) => (
                      <Table.Th key={c} ta="right" tt="capitalize">
                        {c}
                      </Table.Th>
                    ))}
                    <Table.Th ta="right">Total</Table.Th>
                    <Table.Th ta="right">Per unit</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {(trend.data ?? []).map((t) => (
                    <Table.Tr key={t.period}>
                      <Table.Td>{t.period}</Table.Td>
                      <Table.Td ta="right">{t.orders}</Table.Td>
                      {COMPONENTS.map((c) => (
                        <Table.Td key={c} ta="right">
                          {num(t[c], 0)}
                        </Table.Td>
                      ))}
                      <Table.Td ta="right">{num(t.total, 0)}</Table.Td>
                      <Table.Td ta="right">{num(t.cost_per_unit)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="products" pt="sm">
          <QueryState isLoading={products.isLoading} error={products.error}>
            <GroupTable rows={products.data ?? []} keyLabel="Product" />
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="operations" pt="sm">
          <QueryState isLoading={operations.isLoading} error={operations.error}>
            <GroupTable rows={operations.data ?? []} keyLabel="Operation" />
          </QueryState>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function GroupTable({ rows, keyLabel }: { rows: CostGroupRow[]; keyLabel: string }) {
  if (rows.length === 0) return <Empty>No costs in this period.</Empty>;
  return (
    <Table striped>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>{keyLabel}</Table.Th>
          <Table.Th ta="right">Orders</Table.Th>
          <Table.Th ta="right">Quantity</Table.Th>
          {COMPONENTS.map((c) => (
            <Table.Th key={c} ta="right" tt="capitalize">
              {c}
            </Table.Th>
          ))}
          <Table.Th ta="right">Total</Table.Th>
          <Table.Th ta="right">Per unit</Table.Th>
          <Table.Th ta="right">Variance</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((r) => (
          <Table.Tr key={r.key}>
            <Table.Td>{r.label}</Table.Td>
            <Table.Td ta="right">{r.orders}</Table.Td>
            <Table.Td ta="right">{num(r.quantity)}</Table.Td>
            {COMPONENTS.map((c) => (
              <Table.Td key={c} ta="right">
                {num(r[c], 0)}
              </Table.Td>
            ))}
            <Table.Td ta="right">{num(r.total, 0)}</Table.Td>
            <Table.Td ta="right">{num(r.cost_per_unit)}</Table.Td>
            <Table.Td ta="right">{num(r.variance, 0)}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

export function ProductionCostDetailPage() {
  const { orderId } = useParams({ strict: false }) as { orderId: string };
  const cost = useOrderCost(orderId);
  const history = useOrderCostHistory(orderId);
  const access = useAccess();
  const { run, busy } = useCpRun();
  const [adjusting, setAdjusting] = useState(false);
  const [lineTab, setLineTab] = useState<string | null>('material');
  const [runId, setRunId] = useState<string | null>(null);
  const [observing, setObserving] = useState(false);
  const navigate = useNavigate();
  const o = cost.data;
  const cur = o?.currency ?? 'USD';
  const toOrder = () => void navigate({ to: `/production-orders/${orderId}` } as never);
  if (cost.error instanceof ApiError && cost.error.code === 'COST_NOT_CALCULATED') {
    return (
      <Stack>
        <Title order={2}>Production cost</Title>
        <Alert color="blue" title="Not calculated yet">
          <Stack gap="xs" align="flex-start">
            <Text size="sm">
              This order has no cost calculation yet. Costs are calculated once material, labor,
              machine time or output is recorded against it.
            </Text>
            <Group gap="xs">
              {access.canAny(CP.CALCULATION_RUN) && (
                <Button
                  size="xs"
                  loading={busy}
                  onClick={() =>
                    void run(
                      {
                        path: '/production-costs/calculate',
                        body: { order_ids: [orderId], reason: 'manual calculation' },
                      },
                      'Order calculated',
                    )
                  }
                >
                  Calculate now
                </Button>
              )}
              {access.can('production.order.read') && (
                <Button size="xs" variant="default" onClick={toOrder}>
                  Production order
                </Button>
              )}
            </Group>
          </Stack>
        </Alert>
      </Stack>
    );
  }
  return (
    <Stack>
      <QueryState isLoading={cost.isLoading} error={cost.error}>
        {o && (
          <>
            <Group justify="space-between" align="flex-end">
              <div>
                <Title order={2}>
                  {o.order_number} · {o.item.code}
                </Title>
                <Group gap="xs">
                  <CpBadge status={o.order_status} />
                  <CompletenessBadge value={o.completeness} />
                  <Text size="sm" c="dimmed">
                    calculated {dateTime(o.calculated_at)} · <PlantName siteId={o.site_id} />
                  </Text>
                </Group>
                <Group gap="xs">
                  {access.can('production.order.read', o.site_id) && (
                    <Anchor size="sm" onClick={toOrder}>
                      Production order
                    </Anchor>
                  )}
                  <Anchor size="sm" onClick={() => setRunId(o.run.id)}>
                    How it was calculated
                  </Anchor>
                  {access.can(CP.CALCULATION_RUN, o.site_id) && (
                    <Anchor size="sm" onClick={() => setObserving(true)}>
                      Record an observation
                    </Anchor>
                  )}
                </Group>
              </div>
              <Group gap="xs">
                {access.can(CP.ADJUSTMENT_CREATE, o.site_id) && (
                  <Button variant="default" onClick={() => setAdjusting(true)}>
                    Cost adjustment
                  </Button>
                )}
                {access.can(CP.CALCULATION_RUN, o.site_id) && (
                  <Button
                    loading={busy}
                    onClick={() =>
                      void run(
                        {
                          path: '/production-costs/calculate',
                          body: { order_ids: [o.order_id], reason: 'manual recalculation' },
                        },
                        'Order recalculated',
                      )
                    }
                  >
                    Recalculate
                  </Button>
                )}
              </Group>
            </Group>
            {o.incomplete_components.length > 0 && (
              <Alert color="yellow" title="Incomplete cost">
                Missing data for {o.incomplete_components.join(', ')}. The totals are a lower bound
                until the issues below are fixed.
              </Alert>
            )}
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Kpi label="Actual cost" value={money(o.actual.total, cur)} />
              <Kpi label="Standard cost" value={money(o.standard?.total, cur)} />
              <Kpi
                label="Variance vs standard"
                value={money(o.variance_vs_standard, cur)}
                hint={pct(o.variance_vs_standard_pct)}
                color={Number(o.variance_vs_standard ?? 0) > 0 ? 'red' : undefined}
              />
              <Kpi
                label="Cost per unit"
                value={money(o.cost_per_unit, cur)}
                hint={`standard ${money(o.standard_cost_per_unit, cur)}`}
              />
              <Kpi
                label="Scrap loss"
                value={money(o.scrap_loss, cur)}
                hint={`${num(o.scrap_quantity)} scrapped`}
              />
              <Kpi label="Cost efficiency" value={pct(o.cost_efficiency_pct)} />
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                Cost by component
              </Title>
              <CostComponentBar currency={cur} values={o.actual} />
              <Table mt="sm" fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th />
                    {[...COMPONENTS, 'adjustment', 'total'].map((c) => (
                      <Table.Th key={c} ta="right" tt="capitalize">
                        {c}
                      </Table.Th>
                    ))}
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {(
                    [
                      ['Actual', o.actual],
                      ['Standard', o.standard],
                      ['Planned', o.planned],
                    ] as const
                  ).map(([labelText, a]) => (
                    <Table.Tr key={labelText}>
                      <Table.Td>{labelText}</Table.Td>
                      {([...COMPONENTS, 'adjustment', 'total'] as const).map((c) => (
                        <Table.Td key={c} ta="right" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {a ? money(a[c], cur) : '–'}
                        </Table.Td>
                      ))}
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
            {o.issues.length > 0 && (
              <Card withBorder>
                <Title order={5} mb="xs">
                  Data quality
                </Title>
                <Stack gap={4}>
                  {o.issues.map((i) => (
                    <Group key={i.id} gap="xs" wrap="nowrap">
                      <CpBadge status={i.severity} />
                      <Text size="sm">{i.message}</Text>
                    </Group>
                  ))}
                </Stack>
              </Card>
            )}
            <Card withBorder>
              <Title order={5} mb="xs">
                Cost lines{' '}
                {o.labor_masked && (
                  <Text span size="xs" c="dimmed">
                    (labor shown per operation)
                  </Text>
                )}
              </Title>
              {o.lines.length === 0 ? (
                <Empty>Cost lines are visible with the cost breakdown permission.</Empty>
              ) : (
                <Tabs value={lineTab} onChange={setLineTab}>
                  <Tabs.List>
                    {[...COMPONENTS, 'adjustment', 'analysis'].map((c) => (
                      <Tabs.Tab key={c} value={c} tt="capitalize">
                        {c} ({linesOf(o.lines, c).length})
                      </Tabs.Tab>
                    ))}
                  </Tabs.List>
                  {[...COMPONENTS, 'adjustment', 'analysis'].map((c) => (
                    <Tabs.Panel key={c} value={c} pt="xs">
                      <LineTable lines={linesOf(o.lines, c)} currency={cur} />
                    </Tabs.Panel>
                  ))}
                </Tabs>
              )}
            </Card>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Material variances
                </Title>
                {o.material_variances.length === 0 ? (
                  <Empty>No bill of materials or standard prices to compare with.</Empty>
                ) : (
                  <Table fz="xs">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Item</Table.Th>
                        <Table.Th ta="right">Actual qty</Table.Th>
                        <Table.Th ta="right">Std qty</Table.Th>
                        <Table.Th ta="right">Price var.</Table.Th>
                        <Table.Th ta="right">Usage var.</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {o.material_variances.map((m) => (
                        <Table.Tr key={m.item.id}>
                          <Table.Td>
                            {m.item.code} {m.substitute && <CpBadge status="substitute" />}
                          </Table.Td>
                          <Table.Td ta="right">{num(m.actual_quantity)}</Table.Td>
                          <Table.Td ta="right">{num(m.standard_quantity)}</Table.Td>
                          <Table.Td ta="right">{money(m.price_variance, cur)}</Table.Td>
                          <Table.Td ta="right">{money(m.usage_variance, cur)}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Labor efficiency
                </Title>
                {o.labor_variances.length === 0 ? (
                  <Empty>No labor time recorded.</Empty>
                ) : (
                  <Table fz="xs">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Operation</Table.Th>
                        <Table.Th ta="right">Std h</Table.Th>
                        <Table.Th ta="right">Actual h</Table.Th>
                        <Table.Th ta="right">Efficiency</Table.Th>
                        <Table.Th ta="right">Cost</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {o.labor_variances.map((l) => (
                        <Table.Tr key={l.operation_code}>
                          <Table.Td>{l.operation_code}</Table.Td>
                          <Table.Td ta="right">{num(l.standard_hours)}</Table.Td>
                          <Table.Td ta="right">{num(l.actual_hours)}</Table.Td>
                          <Table.Td ta="right">{pct(l.efficiency_pct)}</Table.Td>
                          <Table.Td ta="right">{money(l.actual_cost, cur)}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Adjustments
                </Title>
                {o.adjustments.length === 0 ? (
                  <Empty>No cost adjustments.</Empty>
                ) : (
                  <Table fz="xs">
                    <Table.Tbody>
                      {o.adjustments.map((a) => (
                        <Table.Tr key={a.id}>
                          <Table.Td>{a.number}</Table.Td>
                          <Table.Td>{a.component}</Table.Td>
                          <Table.Td ta="right">{money(a.amount, a.currency)}</Table.Td>
                          <Table.Td>
                            <Group gap={4} wrap="nowrap">
                              <CpBadge status={a.status} />
                              <SourceBadge source={a.source} />
                            </Group>
                          </Table.Td>
                          <Table.Td>{a.reason}</Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Calculation history
                </Title>
                <Table fz="xs">
                  <Table.Tbody>
                    {(history.data ?? []).map((hst) => (
                      <Table.Tr key={hst.run_id}>
                        <Table.Td>{dateTime(hst.calculated_at)}</Table.Td>
                        <Table.Td>
                          <CpBadge status={hst.is_current ? 'active' : hst.status} />
                        </Table.Td>
                        <Table.Td ta="right">{money(hst.actual_total, cur)}</Table.Td>
                        <Table.Td>{hst.reason}</Table.Td>
                        <Table.Td>
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            aria-label={`Run of ${dateTime(hst.calculated_at)}`}
                            onClick={() => setRunId(hst.run_id)}
                          >
                            Details
                          </Button>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Facts
                rows={[
                  ['Planned quantity', num(o.planned_quantity)],
                  [
                    'Good / scrap / rework',
                    `${num(o.finished_good_quantity)} / ${num(o.scrap_quantity)} / ${num(o.rework_quantity)}`,
                  ],
                  ['Activity', `${dateTime(o.activity_from)} – ${dateTime(o.activity_to)}`],
                  [
                    'Calculation run',
                    <Anchor key="run" size="sm" onClick={() => setRunId(o.run.id)}>
                      {o.run.id} (method {o.run.method_version})
                    </Anchor>,
                  ],
                ]}
              />
            </Card>
            <RunDrawer runId={runId} onClose={() => setRunId(null)} />
            {observing && (
              <RecordInsightModal
                siteId={o.site_id}
                subject={{
                  type: 'production_order',
                  id: o.order_id,
                  label: `${o.order_number} · ${o.item.code}`,
                }}
                onClose={() => setObserving(false)}
              />
            )}
            {adjusting && (
              <FieldsModal
                title={`Cost adjustment · ${o.order_number}`}
                intro="Adjustments are approved by someone other than the requester and are corrected only by reversal."
                fields={[
                  {
                    name: 'component',
                    label: 'Component',
                    type: 'select',
                    required: true,
                    options: opts([...COMPONENTS, 'adjustment']),
                  },
                  {
                    name: 'classification',
                    label: 'Classification',
                    type: 'select',
                    options: opts(['direct', 'indirect']),
                    initial: 'direct',
                  },
                  {
                    name: 'amount',
                    label: `Amount (${cur}, negative to reduce)`,
                    type: 'decimal',
                    required: true,
                  },
                  { name: 'reason', label: 'Reason', type: 'textarea', required: true, wide: true },
                ]}
                submitLabel="Save draft"
                onClose={() => setAdjusting(false)}
                onSubmit={(v) =>
                  run(
                    { path: '/cost-adjustments', body: { ...v, order_id: o.order_id } },
                    'Adjustment drafted',
                  )
                }
              />
            )}
          </>
        )}
      </QueryState>
    </Stack>
  );
}

const linesOf = (lines: CpCostLine[], tab: string) =>
  tab === 'analysis'
    ? lines.filter((l) => l.is_analysis)
    : lines.filter((l) => !l.is_analysis && l.component === tab);

function LineTable({ lines, currency }: { lines: CpCostLine[]; currency: string }) {
  if (lines.length === 0) return <Empty>No lines.</Empty>;
  return (
    <Table fz="xs" striped>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Source</Table.Th>
          <Table.Th>Operation</Table.Th>
          <Table.Th>Subject</Table.Th>
          <Table.Th ta="right">Quantity</Table.Th>
          <Table.Th ta="right">Rate</Table.Th>
          <Table.Th ta="right">Amount</Table.Th>
          <Table.Th>Method</Table.Th>
          <Table.Th>Notes</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {lines.map((l) => (
          <Table.Tr key={l.id}>
            <Table.Td>
              {l.source_ref ?? l.source_type.replaceAll('_', ' ')}
              <Text size="xs" c="dimmed">
                {day(l.occurred_at)}
              </Text>
            </Table.Td>
            <Table.Td>{l.operation_code ?? '–'}</Table.Td>
            <Table.Td>{l.item?.code ?? l.machine?.code ?? l.employee?.name ?? '–'}</Table.Td>
            <Table.Td ta="right">
              {num(l.quantity, 3)} {l.uom}
            </Table.Td>
            <Table.Td ta="right">{num(l.rate, 4)}</Table.Td>
            <Table.Td ta="right">
              {l.amount === null ? (
                <Text c="red" size="xs">
                  missing
                </Text>
              ) : (
                money(l.amount, currency)
              )}
            </Table.Td>
            <Table.Td>{l.method.replaceAll('_', ' ')}</Table.Td>
            <Table.Td>
              <Text size="xs" c="dimmed">
                {l.notes}
              </Text>
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

// -- material ----------------------------------------------------------------------------------------
export function MaterialCostsPage() {
  const [range, setRange] = useRange(90);
  const materials = useMaterialCosts(range);
  const [itemId, setItemId] = useState<string | null>(null);
  const prices = usePriceHistory(range, itemId);
  const rows = materials.data ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Material costs</Title>
        <RangeFilter value={range} onChange={setRange} />
      </Group>
      <QueryState isLoading={materials.isLoading} error={materials.error}>
        {rows.length === 0 ? (
          <Empty>No material issued to production orders in this period.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Item</Table.Th>
                <Table.Th ta="right">Orders</Table.Th>
                <Table.Th ta="right">Quantity</Table.Th>
                <Table.Th ta="right">Cost</Table.Th>
                <Table.Th ta="right">Share</Table.Th>
                <Table.Th ta="right">Avg. unit cost</Table.Th>
                <Table.Th ta="right">Standard</Table.Th>
                <Table.Th ta="right">Price var.</Table.Th>
                <Table.Th ta="right">Usage var.</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.item.id}
                  style={{ cursor: 'pointer' }}
                  bg={r.item.id === itemId ? 'var(--mantine-color-blue-light)' : undefined}
                  onClick={() => setItemId(r.item.id)}
                >
                  <Table.Td>
                    {r.item.code}{' '}
                    <Text span size="xs" c="dimmed">
                      {r.item.name}
                    </Text>
                  </Table.Td>
                  <Table.Td ta="right">{r.orders}</Table.Td>
                  <Table.Td ta="right">
                    {num(r.quantity)} {r.uom}
                  </Table.Td>
                  <Table.Td ta="right">{money(r.cost)}</Table.Td>
                  <Table.Td ta="right">{pct(r.share_pct)}</Table.Td>
                  <Table.Td ta="right">{num(r.average_unit_cost, 4)}</Table.Td>
                  <Table.Td ta="right">{num(r.standard_price, 4)}</Table.Td>
                  <Table.Td ta="right">{money(r.price_variance)}</Table.Td>
                  <Table.Td ta="right">{money(r.usage_variance)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {itemId && (
        <Card withBorder>
          <Title order={5} mb="xs">
            Unit cost history · {rows.find((r) => r.item.id === itemId)?.item.code}
          </Title>
          <QueryState isLoading={prices.isLoading} error={prices.error}>
            <LineChart
              unit="per unit"
              points={(prices.data ?? []).map((p) => ({
                at: new Date(p.occurred_at),
                value: Number(p.unit_cost),
              }))}
            />
          </QueryState>
        </Card>
      )}
    </Stack>
  );
}

// -- labor -------------------------------------------------------------------------------------------
export function LaborCostsPage() {
  const [range, setRange] = useRange(30);
  const [by, setBy] = useState<'operation' | 'employee' | 'product'>('operation');
  const labor = useLaborCosts(range, by);
  const access = useAccess();
  const rows = labor.data ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Labor costs</Title>
        <RangeFilter value={range} onChange={setRange}>
          <SegmentedControl
            value={by}
            onChange={(v) => setBy(v as typeof by)}
            data={[
              { value: 'operation', label: 'Operation' },
              { value: 'product', label: 'Product' },
              ...(access.canAny(CP.COMPENSATION_VIEW)
                ? [{ value: 'employee', label: 'Employee' }]
                : []),
            ]}
          />
        </RangeFilter>
      </Group>
      <QueryState isLoading={labor.isLoading} error={labor.error}>
        {rows.length === 0 ? (
          <Empty>No labor time on production orders in this period.</Empty>
        ) : (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th tt="capitalize">{by}</Table.Th>
                <Table.Th ta="right">Hours</Table.Th>
                <Table.Th ta="right">Standard h</Table.Th>
                <Table.Th ta="right">Efficiency</Table.Th>
                <Table.Th ta="right">Good units</Table.Th>
                <Table.Th ta="right">Units / h</Table.Th>
                <Table.Th ta="right">Cost</Table.Th>
                <Table.Th ta="right">Overtime premium</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.key}>
                  <Table.Td>{r.label}</Table.Td>
                  <Table.Td ta="right">{num(r.hours)}</Table.Td>
                  <Table.Td ta="right">{num(r.standard_hours)}</Table.Td>
                  <Table.Td ta="right">{pct(r.efficiency_pct)}</Table.Td>
                  <Table.Td ta="right">{num(r.good_quantity)}</Table.Td>
                  <Table.Td ta="right">{num(r.productivity)}</Table.Td>
                  <Table.Td ta="right">{money(r.cost)}</Table.Td>
                  <Table.Td ta="right">{money(r.overtime_premium)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Stack>
  );
}

// -- maintenance and quality ---------------------------------------------------------------------------
export function MaintenanceCostsPage() {
  const [range, setRange] = useRange(90);
  const m = useMaintenanceCosts(range);
  const d = m.data;
  const cur = d?.currency ?? 'USD';
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Maintenance costs</Title>
        <RangeFilter value={range} onChange={setRange} />
      </Group>
      <QueryState isLoading={m.isLoading} error={m.error}>
        {d && (
          <>
            {d.unconverted_currencies.length > 0 && (
              <Alert color="yellow">
                Costs in {d.unconverted_currencies.join(', ')} have no exchange rate and are not
                included.
              </Alert>
            )}
            <SimpleGrid cols={{ base: 2, md: 4 }}>
              <Kpi label="Maintenance cost" value={money(d.total, cur, 0)} />
              <Kpi label="Preventive share" value={pct(d.preventive_share_pct)} />
              <Kpi label="Share of production cost" value={pct(d.share_of_production_cost_pct)} />
              <Kpi label="Machines" value={d.by_machine.length} />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  By cost type
                </Title>
                <RankedBars
                  rows={d.by_component.map((c) => ({
                    key: c.key,
                    label: c.key,
                    value: Number(c.amount),
                  }))}
                  format={(v) => money(String(v), cur, 0)}
                />
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  By work order category
                </Title>
                <RankedBars
                  rows={d.by_category.map((c) => ({
                    key: c.key,
                    label: c.key,
                    value: Number(c.amount),
                    hint: `${c.work_orders} work orders`,
                  }))}
                  format={(v) => money(String(v), cur, 0)}
                />
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                By machine
              </Title>
              <Table striped fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Machine</Table.Th>
                    <Table.Th ta="right">Work orders</Table.Th>
                    <Table.Th ta="right">Preventive</Table.Th>
                    <Table.Th ta="right">Corrective</Table.Th>
                    <Table.Th ta="right">Total</Table.Th>
                    <Table.Th ta="right">Operating h</Table.Th>
                    <Table.Th ta="right">Per operating h</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {d.by_machine.map((r) => (
                    <Table.Tr key={r.machine.id}>
                      <Table.Td>
                        {r.machine.code}{' '}
                        <Text span size="xs" c="dimmed">
                          {r.machine.name}
                        </Text>
                      </Table.Td>
                      <Table.Td ta="right">{r.work_orders}</Table.Td>
                      <Table.Td ta="right">{money(r.preventive, cur, 0)}</Table.Td>
                      <Table.Td ta="right">{money(r.corrective, cur, 0)}</Table.Td>
                      <Table.Td ta="right">{money(r.amount, cur, 0)}</Table.Td>
                      <Table.Td ta="right">{num(r.operating_hours, 1)}</Table.Td>
                      <Table.Td ta="right">{money(r.per_operating_hour, cur)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          </>
        )}
      </QueryState>
    </Stack>
  );
}

export function QualityCostsPage() {
  const [range, setRange] = useRange(90);
  const q = useQualityCosts(range);
  const d = q.data;
  const cur = d?.currency ?? 'USD';
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Scrap & rework</Title>
        <RangeFilter value={range} onChange={setRange} />
      </Group>
      <QueryState isLoading={q.isLoading} error={q.error}>
        {d && (
          <>
            <SimpleGrid cols={{ base: 2, md: 5 }}>
              <Kpi
                label="Scrap rate"
                value={ratioPct(d.scrap_rate)}
                hint={`${num(d.scrap_quantity)} units`}
              />
              <Kpi
                label="Rework rate"
                value={ratioPct(d.rework_rate)}
                hint={`${num(d.rework_quantity)} units`}
              />
              <Kpi label="Scrap loss" value={money(d.scrap_loss, cur, 0)} />
              <Kpi label="Rework (est.)" value={money(d.rework_estimated, cur, 0)} />
              <Kpi label="Cost of poor quality" value={money(d.copq, cur, 0)} />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 2 }}>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Cost of poor quality by product
                </Title>
                <RankedBars
                  rows={d.by_product.map((r) => ({
                    key: r.key,
                    label: r.label,
                    value: Number(r.copq),
                    hint: `scrap ${num(r.scrap_qty)} · rework ${num(r.rework_qty)}`,
                  }))}
                  format={(v) => money(String(v), cur, 0)}
                />
              </Card>
              <Card withBorder>
                <Title order={5} mb="xs">
                  Defects by code
                </Title>
                <RankedBars
                  rows={d.by_defect.map((r) => ({
                    key: r.key,
                    label: r.label,
                    value: r.defects,
                    hint: `${num(r.quantity)} units`,
                  }))}
                  format={(v) => `${v}`}
                  emptyText="No defects reported by quality in this period."
                />
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Title order={5} mb="xs">
                Scrap and rework by machine
              </Title>
              <Table fz="sm" striped>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Machine</Table.Th>
                    <Table.Th ta="right">Scrap</Table.Th>
                    <Table.Th ta="right">Rework</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {d.by_machine.map((r) => (
                    <Table.Tr key={r.key}>
                      <Table.Td>{r.label}</Table.Td>
                      <Table.Td ta="right">{num(r.scrap_qty)}</Table.Td>
                      <Table.Td ta="right">{num(r.rework_qty)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          </>
        )}
      </QueryState>
    </Stack>
  );
}
