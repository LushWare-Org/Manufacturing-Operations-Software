/** Production dashboard, operator work queue and work-in-progress views. */
import { useState } from 'react';
import {
  Anchor,
  Badge,
  Card,
  Group,
  Progress,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Title,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { WipGroupBy, WipRow } from '@mom/contracts';
import { useProductionDashboard, useWip, useWorkOrders } from '../api/production';
import { useSession } from '../api/session';
import { WorkCenterPicker, WorkstationPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { ORDER_STATUS_LABELS, qty } from '../lib/labels';
import { WorkOrdersTable } from './ProductionOrderDetailPage';

function Stat({ label, value, color }: { label: string; value: string | number; color?: string }) {
  return (
    <Card withBorder padding="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {label}
      </Text>
      <Text size="xl" fw={700} c={color}>
        {value}
      </Text>
    </Card>
  );
}

function WipTable({ rows, groupBy }: { rows: WipRow[]; groupBy: WipGroupBy | 'work_center' }) {
  if (rows.length === 0) return <Text c="dimmed">Nothing in process.</Text>;
  const stations = groupBy === 'workstation';
  return (
    <Table.ScrollContainer minWidth={760}>
      <Table verticalSpacing="xs">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{groupBy.replace('_', ' ')}</Table.Th>
            <Table.Th ta="right">Waiting</Table.Th>
            <Table.Th ta="right">In rework</Table.Th>
            <Table.Th ta="right">In process</Table.Th>
            <Table.Th ta="right">Not started</Table.Th>
            {stations && <Table.Th ta="right">Assigned open</Table.Th>}
            <Table.Th ta="right">Running WOs</Table.Th>
            <Table.Th ta="right">Orders</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={`${r.key}-${r.context ?? ''}`}>
              <Table.Td>
                <Text size="sm" ff="monospace">
                  {r.code}
                </Text>
                <Text size="xs" c="dimmed">
                  {r.name}
                  {r.context && ` · ${r.context}`}
                </Text>
              </Table.Td>
              <Table.Td ta="right">{qty(r.awaiting_quantity)}</Table.Td>
              <Table.Td ta="right">{qty(r.rework_quantity)}</Table.Td>
              <Table.Td ta="right" fw={600}>
                {qty(r.in_process_quantity)} {r.uom ?? ''}
              </Table.Td>
              <Table.Td ta="right">{qty(r.not_started_quantity)}</Table.Td>
              {stations && <Table.Td ta="right">{qty(r.assigned_open_quantity)}</Table.Td>}
              <Table.Td ta="right">{r.running_work_orders}</Table.Td>
              <Table.Td ta="right">{r.orders}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export function ProductionDashboardPage() {
  const session = useSession();
  const navigate = useNavigate();
  const dashboard = useProductionDashboard(session.siteId || null);
  const d = dashboard.data;
  const wo = d?.work_orders_by_status ?? {};
  return (
    <Stack>
      <div>
        <Title order={2}>Production</Title>
        <Text c="dimmed" size="sm">
          Orders on the floor, what is late, and where work is waiting.
        </Text>
      </div>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <SimpleGrid cols={{ base: 2, md: 5 }}>
              <Stat label="Active orders" value={d.active_orders} />
              <Stat
                label="Delayed"
                value={d.delayed_orders.length}
                color={d.delayed_orders.length ? 'red' : undefined}
              />
              <Stat label="Work orders running" value={wo.in_progress ?? 0} color="violet" />
              <Stat label="Ready to start" value={wo.ready ?? 0} color="blue" />
              <Stat
                label="On hold"
                value={(wo.on_hold ?? 0) + (d.orders_by_status.on_hold ?? 0)}
                color="orange"
              />
            </SimpleGrid>
            <Group gap="xs">
              {Object.entries(d.orders_by_status).map(([status, n]) => (
                <Badge key={status} variant="light" size="lg">
                  {ORDER_STATUS_LABELS[status as keyof typeof ORDER_STATUS_LABELS] ?? status}: {n}
                </Badge>
              ))}
            </Group>
            <Card withBorder>
              <Text fw={600} mb="sm">
                Active orders
              </Text>
              {d.active_order_quantities.length === 0 ? (
                <Text c="dimmed">No active orders.</Text>
              ) : (
                <Table verticalSpacing="xs" highlightOnHover>
                  <Table.Tbody>
                    {d.active_order_quantities.map((o) => (
                      <Table.Tr
                        key={o.id}
                        style={{ cursor: 'pointer' }}
                        onClick={() =>
                          void navigate({
                            to: '/production-orders/$orderId',
                            params: { orderId: o.id },
                          })
                        }
                      >
                        <Table.Td ff="monospace" w={150}>
                          {o.order_number}
                        </Table.Td>
                        <Table.Td>
                          {o.item.code} · {o.item.name}
                        </Table.Td>
                        <Table.Td w={120}>
                          <StatusBadge status={o.status} />
                        </Table.Td>
                        <Table.Td ta="right" w={140}>
                          {qty(o.finished_good_quantity)} / {qty(o.planned_quantity)}
                        </Table.Td>
                        <Table.Td w={180}>
                          <Progress
                            value={Math.min(100, Number(o.quantity_progress_pct))}
                            color={o.is_delayed ? 'red' : 'teal'}
                          />
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </Card>
            <Card withBorder>
              <Text fw={600} mb="sm">
                Work in progress by work center
              </Text>
              <WipTable rows={d.wip_by_work_center} groupBy="work_center" />
            </Card>
            {d.delayed_orders.length > 0 && (
              <Card withBorder>
                <Text fw={600} mb="sm" c="red">
                  Delayed orders
                </Text>
                <Stack gap={4}>
                  {d.delayed_orders.map((o) => (
                    <Anchor
                      key={o.id}
                      size="sm"
                      onClick={() =>
                        void navigate({
                          to: '/production-orders/$orderId',
                          params: { orderId: o.id },
                        })
                      }
                    >
                      {o.order_number} · {o.item.code} · due{' '}
                      {o.planned_end_at ? new Date(o.planned_end_at).toLocaleString() : '–'}
                    </Anchor>
                  ))}
                </Stack>
              </Card>
            )}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

export function WorkQueuePage() {
  const session = useSession();
  const siteId = session.siteId || null;
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const [workstationId, setWorkstationId] = useState<string | null>(null);
  const workOrders = useWorkOrders({ siteId, workCenterId, workstationId, queue: true });
  const rows = workOrders.data?.items ?? [];
  return (
    <Stack>
      <div>
        <Title order={2}>Work queue</Title>
        <Text c="dimmed" size="sm">
          Work orders ready or running, by priority and due date. Start, record output, complete.
        </Text>
      </div>
      <Group grow preventGrowOverflow={false} wrap="wrap">
        <WorkCenterPicker
          placeholder="All work centers"
          clearable
          siteId={siteId}
          value={workCenterId}
          onChange={(v) => {
            setWorkCenterId(v);
            setWorkstationId(null);
          }}
          miw={220}
        />
        <WorkstationPicker
          placeholder="All workstations"
          siteId={siteId}
          workCenterId={workCenterId}
          value={workstationId}
          onChange={setWorkstationId}
          miw={220}
        />
      </Group>
      <QueryState isLoading={workOrders.isLoading} error={workOrders.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">The queue is empty.</Text>
        ) : (
          <WorkOrdersTable workOrders={rows} showOrder />
        )}
      </QueryState>
    </Stack>
  );
}

const WIP_GROUPS: { value: WipGroupBy; label: string }[] = [
  { value: 'operation', label: 'Operation' },
  { value: 'workstation', label: 'Workstation' },
  { value: 'order', label: 'Order' },
  { value: 'product', label: 'Product' },
  { value: 'plant', label: 'Plant' },
];

export function WipPage() {
  const session = useSession();
  const [groupBy, setGroupBy] = useState<WipGroupBy>('operation');
  const wip = useWip(groupBy, session.siteId || null);
  return (
    <Stack>
      <div>
        <Title order={2}>Work in progress</Title>
        <Text c="dimmed" size="sm">
          Units that passed an operation and wait for the next, plus units in rework. Released units
          not yet processed by a first operation are shown separately as not started.
        </Text>
      </div>
      <SegmentedControl
        value={groupBy}
        onChange={(v) => setGroupBy(v as WipGroupBy)}
        data={WIP_GROUPS}
        w="fit-content"
      />
      <QueryState isLoading={wip.isLoading} error={wip.error}>
        <WipTable rows={wip.data ?? []} groupBy={groupBy} />
      </QueryState>
    </Stack>
  );
}
