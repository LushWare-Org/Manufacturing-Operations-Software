import { useState } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  NumberInput,
  Progress,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate } from '@tanstack/react-router';
import { useAccess } from '../api/access';
import { useCreateProductionOrder, useProductionOrders } from '../api/production';
import { useSession } from '../api/session';
import { ItemPicker, PlantPicker } from '../components/Pickers';
import { ProductionPolicyModal } from '../components/ProductionPolicyModal';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifySuccess } from '../lib/forms';
import { ORDER_STATUS_LABELS, formatOptionalDateTime, options, qty } from '../lib/labels';

const OPEN_STATUSES = ['draft', 'confirmed', 'planned', 'released', 'in_progress', 'on_hold'];

/** datetime-local value ↔ ISO string. */
export const toLocalInput = (iso: string | null | undefined) =>
  iso
    ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16)
    : '';
export const fromLocalInput = (value: string) => (value ? new Date(value).toISOString() : null);

function CreateOrderModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const session = useSession();
  const create = useCreateProductionOrder();
  const navigate = useNavigate();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [uom, setUom] = useState('');
  const [quantity, setQuantity] = useState<number | string>('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [priority, setPriority] = useState<number | string>(3);
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const submit = async () => {
    setErrors({});
    try {
      const order = await create.mutateAsync({
        site_id: siteId ?? '',
        item_id: itemId ?? '',
        planned_quantity: String(quantity),
        planned_start_at: fromLocalInput(start),
        planned_end_at: fromLocalInput(end),
        priority: Number(priority) || 3,
        notes: notes.trim() || null,
      });
      notifySuccess(`Production order ${order.order_number} created`);
      onClose();
      void navigate({ to: '/production-orders/$orderId', params: { orderId: order.id } });
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'site_id',
          'item_id',
          'planned_quantity',
          'planned_start_at',
          'planned_end_at',
        ]),
      );
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="New production order" size="lg" centered>
      <Stack>
        <Text size="sm" c="dimmed">
          The product's active BOM and routing for the plant are used. Confirming the order freezes
          them into the order (snapshot), so later engineering changes do not affect it.
        </Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
          <ItemPicker
            label="Product"
            value={itemId}
            onChange={setItemId}
            onItem={(item) => setUom(item?.base_uom ?? '')}
            error={errors.item_id}
          />
        </SimpleGrid>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <NumberInput
            label="Quantity"
            min={0}
            value={quantity}
            onChange={setQuantity}
            rightSection={<Text size="xs">{uom}</Text>}
            error={errors.planned_quantity}
            data-autofocus
          />
          <NumberInput
            label="Priority (1 = highest)"
            min={1}
            max={5}
            value={priority}
            onChange={setPriority}
          />
        </SimpleGrid>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput
            type="datetime-local"
            label="Planned start"
            value={start}
            onChange={(e) => setStart(e.currentTarget.value)}
            error={errors.planned_start_at}
          />
          <TextInput
            type="datetime-local"
            label="Planned end"
            value={end}
            onChange={(e) => setEnd(e.currentTarget.value)}
            error={errors.planned_end_at}
          />
        </SimpleGrid>
        <Textarea
          label="Notes"
          autosize
          minRows={2}
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={() => void submit()}>
            Create order
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function ProductionOrdersPage() {
  const access = useAccess();
  const session = useSession();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 300);
  const [statuses, setStatuses] = useState<string[]>(OPEN_STATUSES);
  const [delayed, setDelayed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);
  const orders = useProductionOrders({ siteId: session.siteId || null, statuses, q, delayed });
  const rows = orders.data?.items ?? [];

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Production orders</Title>
          <Text c="dimmed" size="sm">
            What to make, how many, and where it stands.
          </Text>
        </div>
        <Group gap="xs">
          {access.canAny('production.config.manage') && (
            <Button variant="default" onClick={() => setSettings(true)}>
              Release approval
            </Button>
          )}
          {access.canAny('production.order.create') && (
            <Button onClick={() => setCreating(true)}>New order</Button>
          )}
        </Group>
      </Group>
      {settings && <ProductionPolicyModal onClose={() => setSettings(false)} />}
      <Group grow preventGrowOverflow={false} wrap="wrap" align="flex-end">
        <TextInput
          placeholder="Search order number"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          miw={200}
        />
        <MultiSelect
          placeholder="All statuses"
          data={options(ORDER_STATUS_LABELS)}
          value={statuses}
          onChange={setStatuses}
          clearable
          miw={260}
        />
        <Checkbox
          label="Delayed only"
          checked={delayed}
          onChange={(e) => setDelayed(e.currentTarget.checked)}
          style={{ flexGrow: 0 }}
        />
      </Group>
      <QueryState isLoading={orders.isLoading} error={orders.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No production orders match.</Text>
        ) : (
          <Table.ScrollContainer minWidth={900}>
            <Table highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Order</Table.Th>
                  <Table.Th>Product</Table.Th>
                  <Table.Th ta="right">Planned</Table.Th>
                  <Table.Th ta="right">Good</Table.Th>
                  <Table.Th w={140}>Progress</Table.Th>
                  <Table.Th>Planned end</Table.Th>
                  <Table.Th>Status</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((o) => (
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
                    <Table.Td ff="monospace">{o.order_number}</Table.Td>
                    <Table.Td>
                      {o.item.code} · {o.item.name}
                    </Table.Td>
                    <Table.Td ta="right">
                      {qty(o.planned_quantity)} {o.uom}
                    </Table.Td>
                    <Table.Td ta="right">{qty(o.finished_good_quantity)}</Table.Td>
                    <Table.Td>
                      <Progress value={Math.min(100, Number(o.quantity_progress_pct))} size="sm" />
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <Text size="sm">{formatOptionalDateTime(o.planned_end_at)}</Text>
                        {o.is_delayed && (
                          <Badge color="red" size="xs">
                            late
                          </Badge>
                        )}
                        {o.is_behind_schedule && (
                          <Badge color="orange" size="xs">
                            behind schedule
                          </Badge>
                        )}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <StatusBadge status={o.status} />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      {creating && <CreateOrderModal opened onClose={() => setCreating(false)} />}
    </Stack>
  );
}
