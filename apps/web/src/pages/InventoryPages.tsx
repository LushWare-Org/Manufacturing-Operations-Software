/**
 * Inventory & Materials Management (docs/DEV_SECTIONS/E-inventory-materials-management.md §3):
 * overview, items, warehouses and locations, stock and ledger, reports and settings.
 * Movements, reservations, lots, consumption and adjustments live in InventoryOpsPages.
 */
import { useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  Alert,
  Button,
  Card,
  Group,
  MultiSelect,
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
import { useDebouncedValue } from '@mantine/hooks';
import {
  AdjustmentApprovalMode,
  AllocationStrategy,
  CompatibilityTarget,
  ItemIdentifierType,
  ItemType,
  StockState,
  StockStatus,
  StorageLocationType,
  UomDimension,
  WarehouseType,
  type InventoryPolicy,
  type ItemSupplier,
  type StorageLocation,
  type Uom,
  type UomConversion,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSession } from '../api/session';
import {
  REPORTS,
  toCsv,
  useConversions,
  useConvert,
  useInventoryDashboard,
  useInventoryItem,
  useInventoryItems,
  useItemReservations,
  useLots,
  useSerials,
  useItemCompatibility,
  useItemSuppliers,
  useLedger,
  useLocations,
  usePolicy,
  useReport,
  useStock,
  useUoms,
  useWarehouses,
  type ReportName,
} from '../api/inventory';
import {
  CodeLookup,
  Facts,
  InvBadge,
  ItemLink,
  LoadMore,
  LocationText,
  InventoryItemPicker,
  LotText,
  day,
  done,
  label,
  money,
  q,
  useInvRun,
} from '../components/InventoryParts';
import { AttachedDocuments } from '../components/AttachedDocuments';
import { CategoryPicker, MachinePicker } from '../components/MachineParts';
import { PlantPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  Empty,
  FormModal,
  PlantName,
  Stat,
  dateTime,
  type FieldSpec,
  type FieldValues,
} from '../components/WorkforceParts';

const P = {
  itemManage: 'inventory.item.manage',
  stockPolicy: 'inventory.stock_policy.manage',
  policy: 'inventory.policy.manage',
  warehouseManage: 'inventory.warehouse.manage',
  reservationRead: 'inventory.reservation.read',
} as const;

function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

const opts = (values: readonly string[]) => values.map((v) => ({ value: v, label: label(v) }));

// -- overview ------------------------------------------------------------------------------------
export function InventoryDashboardPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const dashboard = useInventoryDashboard(siteId);
  const navigate = useNavigate();
  const d = dashboard.data;
  const cur = d?.currency_code ?? 'USD';
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Inventory</Title>
        <Group align="flex-end">
          <CodeLookup />
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
        </Group>
      </Group>
      <QueryState isLoading={dashboard.isLoading} error={dashboard.error}>
        {d && (
          <Stack>
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }}>
              <Stat label="Items in stock" value={d.items_in_stock} hint={`of ${d.items} items`} />
              <Stat
                label="Stock value"
                value={d.stock_value === null ? 'hidden' : money(d.stock_value, cur)}
              />
              <Stat
                label="Low stock"
                value={d.low_stock}
                color={d.low_stock ? 'yellow.8' : undefined}
              />
              <Stat
                label="Out of stock"
                value={d.out_of_stock}
                color={d.out_of_stock ? 'red' : undefined}
              />
              <Stat
                label="Reserved lines"
                value={d.reserved_lines}
                hint={d.reserved_value ? money(d.reserved_value, cur) : undefined}
              />
              <Stat
                label="Quarantine / blocked"
                value={d.restricted_lines}
                color={d.restricted_lines ? 'orange' : undefined}
                hint={d.restricted_value ? money(d.restricted_value, cur) : undefined}
              />
              <Stat
                label="Expiring lots"
                value={d.expiring_lots}
                color={d.expiring_lots ? 'yellow.8' : undefined}
              />
              <Stat
                label="Expired lots"
                value={d.expired_lots}
                color={d.expired_lots ? 'red' : undefined}
              />
              <Stat label="Open reservations" value={d.open_reservations} />
              <Stat label="Adjustments to decide" value={d.pending_adjustments} />
              <Stat label="Draft movements" value={d.draft_movements} />
            </SimpleGrid>
            <SimpleGrid cols={{ base: 1, md: 3 }}>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  By item type
                </Text>
                {d.by_item_type.length === 0 && <Empty>No stock yet.</Empty>}
                {d.by_item_type.map((t) => (
                  <Group key={t.item_type} justify="space-between">
                    <Text size="sm">{label(t.item_type)}</Text>
                    <Text size="sm" fw={600}>
                      {t.items} items{t.value !== null ? ` · ${money(t.value, cur)}` : ''}
                    </Text>
                  </Group>
                ))}
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Value by warehouse
                </Text>
                {d.value_by_warehouse.length === 0 && <Empty>No stock yet.</Empty>}
                {d.value_by_warehouse.map((w) => (
                  <Group key={w.warehouse_id} justify="space-between">
                    <Text size="sm">
                      {w.code} · {w.name}
                    </Text>
                    <Text size="sm" fw={600}>
                      {w.value === null ? '–' : money(w.value, cur)}
                    </Text>
                  </Group>
                ))}
              </Card>
              <Card withBorder>
                <Text fw={600} mb="xs">
                  Movements per day (14 days)
                </Text>
                {d.movements_by_day.length === 0 && <Empty>No movements.</Empty>}
                <Table fz="sm">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Day</Table.Th>
                      <Table.Th ta="right">In</Table.Th>
                      <Table.Th ta="right">Out</Table.Th>
                      <Table.Th ta="right">Internal</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {d.movements_by_day.map((m) => (
                      <Table.Tr key={m.day}>
                        <Table.Td>{day(m.day)}</Table.Td>
                        <Table.Td ta="right">{m.inbound}</Table.Td>
                        <Table.Td ta="right">{m.outbound}</Table.Td>
                        <Table.Td ta="right">{m.internal}</Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Card>
            </SimpleGrid>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Recent movements
              </Text>
              {d.recent_movements.length === 0 ? (
                <Empty>No movements yet.</Empty>
              ) : (
                <Table highlightOnHover fz="sm">
                  <Table.Tbody>
                    {d.recent_movements.map((m) => (
                      <Table.Tr
                        key={m.id}
                        style={{ cursor: 'pointer' }}
                        onClick={() =>
                          void navigate({
                            to: '/inventory/movements/$movementId',
                            params: { movementId: m.id },
                          })
                        }
                      >
                        <Table.Td ff="monospace">{m.movement_number}</Table.Td>
                        <Table.Td>{label(m.movement_type)}</Table.Td>
                        <Table.Td>{m.reference_number ?? '–'}</Table.Td>
                        <Table.Td>
                          <InvBadge value={m.status} />
                        </Table.Td>
                        <Table.Td>{dateTime(m.posted_at ?? m.created_at)}</Table.Td>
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

// -- items ---------------------------------------------------------------------------------------
export function InventoryItemsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [itemType, setItemType] = useState<string | null>(null);
  const [stockState, setStockState] = useState<string | null>(null);
  const items = useInventoryItems({ q: term, itemType, siteId, stockState });
  const navigate = useNavigate();
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Inventory items</Title>
        <Group align="flex-end">
          <CodeLookup />
          <Button variant="light" onClick={() => void navigate({ to: '/items' })}>
            Register item (item master)
          </Button>
        </Group>
      </Group>
      <Group align="flex-end">
        <TextInput
          label="Search"
          placeholder="Code or name"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <Select
          label="Item type"
          clearable
          data={opts(ItemType.options)}
          value={itemType}
          onChange={setItemType}
        />
        <Select
          label="Stock"
          clearable
          data={opts(StockState.options)}
          value={stockState}
          onChange={setStockState}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
      </Group>
      <QueryState isLoading={items.isLoading} error={items.error}>
        {rows.length === 0 ? (
          <Empty>No items match.</Empty>
        ) : (
          <Table.ScrollContainer minWidth={800}>
            <Table striped highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Tracking</Table.Th>
                  <Table.Th ta="right">On hand</Table.Th>
                  <Table.Th ta="right">Reserved</Table.Th>
                  <Table.Th ta="right">Available</Table.Th>
                  <Table.Th ta="right">Value</Table.Th>
                  <Table.Th>Stock</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((i) => (
                  <Table.Tr
                    key={i.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({ to: '/inventory/items/$itemId', params: { itemId: i.id } })
                    }
                  >
                    <Table.Td>
                      <Text ff="monospace" size="sm">
                        {i.code}
                      </Text>
                      <Text size="xs" c="dimmed">
                        {i.name}
                      </Text>
                    </Table.Td>
                    <Table.Td>{label(i.item_type)}</Table.Td>
                    <Table.Td>{label(i.tracking)}</Table.Td>
                    <Table.Td ta="right">{q(i.totals.on_hand, i.base_uom)}</Table.Td>
                    <Table.Td ta="right">{q(i.totals.reserved)}</Table.Td>
                    <Table.Td ta="right">{q(i.totals.available)}</Table.Td>
                    <Table.Td ta="right">{money(i.totals.value)}</Table.Td>
                    <Table.Td>
                      <InvBadge value={i.stock_state} />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
        <LoadMore query={items} />
      </QueryState>
    </Stack>
  );
}

const SETTING_FIELDS: FieldSpec[] = [
  {
    name: 'allocation_strategy',
    label: 'Allocation strategy',
    kind: 'select',
    data: opts(AllocationStrategy.options),
    clearable: true,
    description: 'Empty: organization default',
  },
  {
    name: 'inspection_on_receipt',
    label: 'Inspect on receipt',
    kind: 'switch',
    description: 'Purchase receipts and customer returns arrive in inspection',
  },
  { name: 'shelf_life_days', label: 'Shelf life (days)', kind: 'number', min: 1 },
  {
    name: 'standard_cost',
    label: 'Standard cost',
    kind: 'text',
    description: 'Used when stock arrives without a cost',
  },
  { name: 'material_group', label: 'Material group', kind: 'text' },
  { name: 'product_family', label: 'Product family', kind: 'text' },
  { name: 'purchase_uom', label: 'Purchase unit', kind: 'text' },
  { name: 'consumption_uom', label: 'Consumption unit', kind: 'text' },
  { name: 'manufacturer', label: 'Manufacturer', kind: 'text' },
  { name: 'hazard_class', label: 'Hazard class', kind: 'text' },
  { name: 'storage_requirements', label: 'Storage requirements', kind: 'textarea' },
  { name: 'handling_requirements', label: 'Handling requirements', kind: 'textarea' },
  { name: 'notes', label: 'Notes', kind: 'textarea' },
];

export function InventoryItemPage() {
  const { itemId } = useParams({ from: '/app/inventory/items/$itemId' });
  const item = useInventoryItem(itemId);
  const access = useAccess();
  const { submit, run } = useInvRun();
  const [editing, setEditing] = useState<string | null>(null);
  const i = item.data;
  return (
    <QueryState isLoading={item.isLoading} error={item.error}>
      {i && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2}>
                <Text span ff="monospace" inherit>
                  {i.code}
                </Text>{' '}
                {i.name}
              </Title>
              <Group gap="xs">
                <InvBadge value={i.status} />
                <Text size="sm" c="dimmed">
                  {label(i.item_type)} · {label(i.tracking)} tracking · base unit {i.base_uom}
                </Text>
                <InvBadge value={i.stock_state} />
              </Group>
            </div>
          </Group>
          <SimpleGrid cols={{ base: 2, md: 5 }}>
            <Stat label="On hand" value={q(i.totals.on_hand, i.base_uom)} />
            <Stat label="Available" value={q(i.totals.available)} color="teal" />
            <Stat label="Reserved" value={q(i.totals.reserved)} />
            <Stat
              label="Restricted"
              value={q(i.totals.restricted)}
              color={Number(i.totals.restricted) ? 'orange' : undefined}
            />
            <Stat label="Value" value={money(i.totals.value)} />
          </SimpleGrid>
          <Tabs defaultValue="stock" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="stock">Stock</Tabs.Tab>
              {i.tracking !== 'none' && <Tabs.Tab value="lots">Lots & serials</Tabs.Tab>}
              <Tabs.Tab value="settings">Settings</Tabs.Tab>
              <Tabs.Tab value="planning">Planning</Tabs.Tab>
              <Tabs.Tab value="movements">Movements</Tabs.Tab>
              {access.canAny(P.reservationRead) && (
                <Tabs.Tab value="reservations">Reservations</Tabs.Tab>
              )}
              <Tabs.Tab value="suppliers">Suppliers</Tabs.Tab>
              <Tabs.Tab value="identifiers">Identifiers</Tabs.Tab>
              <Tabs.Tab value="compatibility">Compatibility</Tabs.Tab>
              <Tabs.Tab value="documents">Documents</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="stock" pt="md">
              <BalanceTable itemId={itemId} />
            </Tabs.Panel>
            <Tabs.Panel value="lots" pt="md">
              <ItemLotsTab itemId={itemId} serials={i.tracking === 'serial'} />
            </Tabs.Panel>
            <Tabs.Panel value="reservations" pt="md">
              <ItemReservationsTab itemId={itemId} />
            </Tabs.Panel>
            <Tabs.Panel value="documents" pt="md">
              <AttachedDocuments
                entityType="item"
                entityId={i.id}
                siteId={null}
                metadata={{ item_code: i.code }}
                defaultType="specification"
                hint="Specifications, safety data sheets, drawings and certificates for this item. They also appear under Documents."
              />
            </Tabs.Panel>
            <Tabs.Panel value="settings" pt="md">
              <Stack>
                {i.settings ? (
                  <Facts
                    rows={[
                      [
                        'Allocation',
                        `${label(i.settings.effective_allocation_strategy)}${i.settings.allocation_strategy ? '' : ' (default)'}`,
                      ],
                      ['Inspect on receipt', i.settings.inspection_on_receipt ? 'Yes' : 'No'],
                      [
                        'Shelf life',
                        i.settings.shelf_life_days ? `${i.settings.shelf_life_days} days` : '–',
                      ],
                      ['Standard cost', money(i.settings.standard_cost)],
                      ['Material group', i.settings.material_group ?? '–'],
                      [
                        'Purchase / consumption unit',
                        `${i.settings.purchase_uom ?? '–'} / ${i.settings.consumption_uom ?? '–'}`,
                      ],
                      ['Manufacturer', i.settings.manufacturer ?? '–'],
                      ['Hazard class', i.settings.hazard_class ?? '–'],
                      ['Storage', i.settings.storage_requirements ?? '–'],
                    ]}
                  />
                ) : (
                  <Empty>No inventory settings yet: organization defaults apply.</Empty>
                )}
                {access.can(P.itemManage) && (
                  <Button w="fit-content" onClick={() => setEditing('settings')}>
                    Edit settings
                  </Button>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="planning" pt="md">
              <Table fz="sm">
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Plant</Table.Th>
                    <Table.Th ta="right">Available</Table.Th>
                    <Table.Th ta="right">Min</Table.Th>
                    <Table.Th ta="right">Reorder point</Table.Th>
                    <Table.Th ta="right">Reorder qty</Table.Th>
                    <Table.Th ta="right">Max</Table.Th>
                    <Table.Th ta="right">Safety</Table.Th>
                    <Table.Th>Lead time</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {i.by_site.map((s) => {
                    const p = i.stock_policies.find((x) => x.site_id === s.site_id);
                    return (
                      <Table.Tr key={s.site_id}>
                        <Table.Td>
                          <PlantName siteId={s.site_id} />
                        </Table.Td>
                        <Table.Td ta="right">{q(s.totals.available)}</Table.Td>
                        <Table.Td ta="right">{q(p?.min_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(p?.reorder_point)}</Table.Td>
                        <Table.Td ta="right">{q(p?.reorder_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(p?.max_quantity)}</Table.Td>
                        <Table.Td ta="right">{q(p?.safety_stock)}</Table.Td>
                        <Table.Td>{p?.lead_time_days ?? '–'} d</Table.Td>
                        <Table.Td>
                          {access.can(P.stockPolicy, s.site_id) && (
                            <Button
                              size="xs"
                              variant="light"
                              onClick={() => setEditing(`policy:${s.site_id}`)}
                            >
                              Edit
                            </Button>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    );
                  })}
                </Table.Tbody>
              </Table>
              {access.can(P.stockPolicy) && (
                <Button mt="sm" size="xs" variant="subtle" onClick={() => setEditing('policy:new')}>
                  Add plant policy
                </Button>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="movements" pt="md">
              <LedgerTable itemId={itemId} />
            </Tabs.Panel>
            <Tabs.Panel value="suppliers" pt="md">
              <SupplierTab itemId={itemId} canManage={access.can(P.itemManage)} />
            </Tabs.Panel>
            <Tabs.Panel value="identifiers" pt="md">
              <Stack>
                {i.identifiers.length === 0 && <Empty>No barcodes or SKUs.</Empty>}
                {i.identifiers.map((x) => (
                  <Group key={x.id} justify="space-between">
                    <Text size="sm">
                      {label(x.identifier_type)} ·{' '}
                      <Text span ff="monospace">
                        {x.value}
                      </Text>
                    </Text>
                    {access.can(P.itemManage) && (
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          void run({ path: `/item-identifiers/${x.id}/remove` }, 'Removed')
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </Group>
                ))}
                {access.can(P.itemManage) && (
                  <Button w="fit-content" size="xs" onClick={() => setEditing('identifier')}>
                    Add identifier
                  </Button>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="compatibility" pt="md">
              <CompatibilityTab itemId={itemId} canManage={access.can(P.itemManage)} />
            </Tabs.Panel>
          </Tabs>
          {editing === 'settings' && (
            <FormModal
              title="Inventory settings"
              fields={SETTING_FIELDS}
              initial={{ inspection_on_receipt: false, ...(i.settings ?? {}) }}
              onClose={() => setEditing(null)}
              onSubmit={(v) => {
                const body = Object.fromEntries(
                  SETTING_FIELDS.map((f) => [f.name, v[f.name] ?? null]),
                );
                body.inspection_on_receipt = Boolean(v.inspection_on_receipt);
                body.shelf_life_days = v.shelf_life_days ? Number(v.shelf_life_days) : null;
                return submit(
                  {
                    path: `/items/${itemId}/settings`,
                    method: 'PUT',
                    body,
                    version: i.settings?.version ?? 0,
                  },
                  'Settings saved',
                );
              }}
            />
          )}
          {editing?.startsWith('policy:') && (
            <FormModal
              title="Stock policy"
              fields={[
                ...(editing === 'policy:new'
                  ? [
                      {
                        name: 'site_id',
                        label: 'Plant',
                        kind: 'custom' as const,
                        render: (v: unknown, set: (x: unknown) => void) => (
                          <PlantPicker label="Plant" value={(v as string) ?? null} onChange={set} />
                        ),
                      },
                    ]
                  : []),
                { name: 'min_quantity', label: 'Minimum', kind: 'text' },
                { name: 'reorder_point', label: 'Reorder point', kind: 'text' },
                { name: 'reorder_quantity', label: 'Reorder quantity', kind: 'text' },
                { name: 'max_quantity', label: 'Maximum', kind: 'text' },
                { name: 'safety_stock', label: 'Safety stock', kind: 'text' },
                { name: 'lead_time_days', label: 'Lead time (days)', kind: 'number', min: 0 },
              ]}
              initial={i.stock_policies.find((p) => `policy:${p.site_id}` === editing) ?? {}}
              onClose={() => setEditing(null)}
              onSubmit={(v) => {
                const site = editing === 'policy:new' ? (v.site_id as string) : editing.slice(7);
                const existing = i.stock_policies.find((p) => p.site_id === site);
                const { site_id: _s, ...rest } = v;
                return submit(
                  {
                    path: `/items/${itemId}/stock-policies/${site}`,
                    method: 'PUT',
                    body: {
                      ...pick(rest, [
                        'min_quantity',
                        'reorder_point',
                        'reorder_quantity',
                        'max_quantity',
                        'safety_stock',
                      ]),
                      lead_time_days: rest.lead_time_days ? Number(rest.lead_time_days) : null,
                    },
                    version: existing?.version ?? 0,
                  },
                  'Stock policy saved',
                );
              }}
            />
          )}
          {editing === 'identifier' && (
            <FormModal
              title="Add identifier"
              fields={[
                {
                  name: 'identifier_type',
                  label: 'Type',
                  kind: 'select',
                  data: opts(ItemIdentifierType.options),
                  required: true,
                },
                { name: 'value', label: 'Value', kind: 'text', required: true },
              ]}
              onClose={() => setEditing(null)}
              onSubmit={(v) =>
                submit({ path: `/items/${itemId}/identifiers`, body: v }, 'Identifier added')
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

const pick = (v: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.map((k) => [k, v[k] ?? null]));

/** Lots of one item (and its serial numbers when serial-tracked). */
function ItemLotsTab({ itemId, serials }: { itemId: string; serials: boolean }) {
  const lots = useLots({ itemId });
  const units = useSerials({ itemId });
  const navigate = useNavigate();
  const lotRows = lots.data?.pages.flatMap((p) => p.items) ?? [];
  const serialRows = units.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <QueryState isLoading={lots.isLoading} error={lots.error}>
        {lotRows.length === 0 ? (
          <Empty>No lots yet.</Empty>
        ) : (
          <Table fz="sm" striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Lot</Table.Th>
                <Table.Th>Origin</Table.Th>
                <Table.Th>Supplier lot</Table.Th>
                <Table.Th>Expires</Table.Th>
                <Table.Th>Quality</Table.Th>
                <Table.Th ta="right">On hand</Table.Th>
                <Table.Th ta="right">Reserved</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {lotRows.map((l) => (
                <Table.Tr
                  key={l.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/inventory/lots/$lotId', params: { lotId: l.id } })
                  }
                >
                  <Table.Td ff="monospace">{l.lot_number}</Table.Td>
                  <Table.Td>{label(l.origin)}</Table.Td>
                  <Table.Td>{l.supplier_lot_number ?? '–'}</Table.Td>
                  <Table.Td>
                    {l.expires_on ? day(l.expires_on) : '–'}{' '}
                    {l.expiry_state !== 'ok' && l.expiry_state !== 'none' && (
                      <InvBadge value={l.expiry_state} size="xs" />
                    )}
                  </Table.Td>
                  <Table.Td>
                    <InvBadge value={l.quality_status} />
                  </Table.Td>
                  <Table.Td ta="right">{q(l.on_hand, l.item.base_uom)}</Table.Td>
                  <Table.Td ta="right">{q(l.reserved)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={lots} />
      </QueryState>
      {serials && (
        <QueryState isLoading={units.isLoading} error={units.error}>
          <Title order={5}>Serial numbers</Title>
          {serialRows.length === 0 ? (
            <Empty>No serial numbers yet.</Empty>
          ) : (
            <Table fz="sm" striped highlightOnHover>
              <Table.Tbody>
                {serialRows.map((s) => (
                  <Table.Tr
                    key={s.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({
                        to: '/inventory/serials/$serialId',
                        params: { serialId: s.id },
                      })
                    }
                  >
                    <Table.Td ff="monospace">{s.serial_number}</Table.Td>
                    <Table.Td>
                      <InvBadge value={s.status} />
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={s.location} />
                    </Table.Td>
                    <Table.Td>
                      {s.stock_status ? <InvBadge value={s.stock_status} /> : null}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <LoadMore query={units} />
        </QueryState>
      )}
    </Stack>
  );
}

/** Reservations with a line for this item, newest first. */
function ItemReservationsTab({ itemId }: { itemId: string }) {
  const reservations = useItemReservations(itemId);
  const navigate = useNavigate();
  const rows = reservations.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <QueryState isLoading={reservations.isLoading} error={reservations.error}>
      {rows.length === 0 ? (
        <Empty>No reservations for this item.</Empty>
      ) : (
        <Table fz="sm" striped highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Reservation</Table.Th>
              <Table.Th>For</Table.Th>
              <Table.Th>Plant</Table.Th>
              <Table.Th>Required</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Allocation</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((r) => (
              <Table.Tr
                key={r.id}
                style={{ cursor: 'pointer' }}
                onClick={() =>
                  void navigate({
                    to: '/inventory/reservations/$reservationId',
                    params: { reservationId: r.id },
                  })
                }
              >
                <Table.Td ff="monospace">{r.reservation_number}</Table.Td>
                <Table.Td>
                  {label(r.reference_type)} {r.reference_number ?? ''}
                </Table.Td>
                <Table.Td>
                  <PlantName siteId={r.site_id} />
                </Table.Td>
                <Table.Td>{r.required_date ? day(r.required_date) : '–'}</Table.Td>
                <Table.Td>
                  <InvBadge value={r.status} />
                </Table.Td>
                <Table.Td>
                  <InvBadge value={r.allocation_status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <LoadMore query={reservations} />
    </QueryState>
  );
}

const SUPPLIER_FIELDS: FieldSpec[] = [
  { name: 'supplier_name', label: 'Supplier name', kind: 'text', required: true },
  { name: 'supplier_item_code', label: 'Supplier item code', kind: 'text' },
  { name: 'lead_time_days', label: 'Lead time (days)', kind: 'number', min: 0 },
  { name: 'minimum_order_quantity', label: 'Minimum order quantity', kind: 'text' },
  { name: 'purchase_uom', label: 'Purchase unit', kind: 'text' },
  { name: 'last_unit_price', label: 'Last unit price', kind: 'text' },
  { name: 'currency_code', label: 'Currency (e.g. USD)', kind: 'text' },
  { name: 'is_preferred', label: 'Preferred supplier', kind: 'switch' },
];

/** Form values → supplier body (numbers, upper-case codes, boolean flag). */
function supplierBody(v: FieldValues) {
  const upper = (x: unknown) => (typeof x === 'string' && x ? x.toUpperCase() : null);
  return {
    ...v,
    is_preferred: Boolean(v.is_preferred),
    lead_time_days:
      v.lead_time_days === null || v.lead_time_days === undefined || v.lead_time_days === ''
        ? null
        : Number(v.lead_time_days),
    purchase_uom: upper(v.purchase_uom),
    currency_code: upper(v.currency_code),
  };
}

function SupplierTab({ itemId, canManage }: { itemId: string; canManage: boolean }) {
  const suppliers = useItemSuppliers(itemId);
  const { submit } = useInvRun();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ItemSupplier | null>(null);
  return (
    <QueryState isLoading={suppliers.isLoading} error={suppliers.error}>
      <Stack>
        {(suppliers.data ?? []).length === 0 && <Empty>No suppliers listed.</Empty>}
        <Table fz="sm">
          <Table.Tbody>
            {(suppliers.data ?? []).map((s) => (
              <Table.Tr key={s.id}>
                <Table.Td ff="monospace">{s.supplier_code}</Table.Td>
                <Table.Td>{s.supplier_name}</Table.Td>
                <Table.Td>{s.supplier_item_code ?? '–'}</Table.Td>
                <Table.Td>{s.lead_time_days ?? '–'} d</Table.Td>
                <Table.Td>
                  {s.minimum_order_quantity
                    ? `MOQ ${q(s.minimum_order_quantity, s.purchase_uom ?? '')}`
                    : ''}
                </Table.Td>
                <Table.Td>
                  {s.last_unit_price ? money(s.last_unit_price, s.currency_code ?? 'USD') : '–'}
                </Table.Td>
                <Table.Td>{s.is_preferred ? <InvBadge value="preferred" /> : null}</Table.Td>
                <Table.Td>
                  <InvBadge value={s.status} />
                </Table.Td>
                <Table.Td>
                  {canManage && (
                    <Group gap={4} justify="flex-end">
                      <Button size="xs" variant="subtle" onClick={() => setEditing(s)}>
                        Edit
                      </Button>
                      <ActionBar
                        actions={[s.status === 'active' ? 'deactivate' : 'activate']}
                        onAction={(a) =>
                          submit(
                            { path: `/item-suppliers/${s.id}/${a}`, version: s.version },
                            `Supplier ${done(a)}`,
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
        {canManage && (
          <Button w="fit-content" size="xs" onClick={() => setAdding(true)}>
            Add supplier
          </Button>
        )}
        {adding && (
          <FormModal
            title="Add supplier"
            fields={[
              { name: 'supplier_code', label: 'Supplier code', kind: 'text', required: true },
              ...SUPPLIER_FIELDS,
            ]}
            onClose={() => setAdding(false)}
            onSubmit={(v) =>
              submit(
                { path: `/items/${itemId}/suppliers`, body: supplierBody(v) },
                'Supplier added',
              )
            }
          />
        )}
        {editing && (
          <FormModal
            title={`Edit supplier ${editing.supplier_code}`}
            initial={{
              supplier_name: editing.supplier_name,
              supplier_item_code: editing.supplier_item_code ?? '',
              lead_time_days: editing.lead_time_days ?? '',
              minimum_order_quantity: editing.minimum_order_quantity ?? '',
              purchase_uom: editing.purchase_uom ?? '',
              last_unit_price: editing.last_unit_price ?? '',
              currency_code: editing.currency_code ?? '',
              is_preferred: editing.is_preferred,
            }}
            fields={SUPPLIER_FIELDS}
            onClose={() => setEditing(null)}
            onSubmit={(v) =>
              submit(
                {
                  path: `/item-suppliers/${editing.id}`,
                  method: 'PATCH',
                  body: supplierBody(v),
                  version: editing.version,
                },
                'Supplier saved',
              )
            }
          />
        )}
      </Stack>
    </QueryState>
  );
}

function CompatibilityTab({ itemId, canManage }: { itemId: string; canManage: boolean }) {
  const list = useItemCompatibility(itemId);
  const { submit, run } = useInvRun();
  const [adding, setAdding] = useState(false);
  return (
    <QueryState isLoading={list.isLoading} error={list.error}>
      <Stack>
        <Text size="sm" c="dimmed">
          Spare parts with entries here can only be reserved for these machines or machine
          categories (or with an override reason).
        </Text>
        {(list.data ?? []).length === 0 && (
          <Empty>No restriction: compatible with every machine.</Empty>
        )}
        {(list.data ?? []).map((c) => (
          <Group key={c.id} justify="space-between">
            <Text size="sm">
              {label(c.target_type)} · {c.target_label ?? c.target_id}
            </Text>
            {canManage && (
              <Button
                size="xs"
                variant="subtle"
                color="red"
                onClick={() => void run({ path: `/item-compatibility/${c.id}/remove` }, 'Removed')}
              >
                Remove
              </Button>
            )}
          </Group>
        ))}
        {canManage && (
          <Button w="fit-content" size="xs" onClick={() => setAdding(true)}>
            Add machine or category
          </Button>
        )}
        {adding && (
          <FormModal
            title="Add compatibility"
            fields={[
              {
                name: 'target_type',
                label: 'Target',
                kind: 'select',
                data: opts(CompatibilityTarget.options),
                required: true,
              },
              {
                name: 'target_id',
                label: 'Machine or category',
                kind: 'custom',
                required: true,
                render: (v, set, error, values) =>
                  values.target_type === 'machine_category' ? (
                    <CategoryPicker
                      label="Machine category"
                      withAsterisk
                      value={(v as string) || null}
                      onChange={set}
                      error={error}
                    />
                  ) : (
                    <MachinePicker
                      label="Machine"
                      withAsterisk
                      disabled={!values.target_type}
                      placeholder={
                        values.target_type ? 'Choose machine' : 'Choose the target first'
                      }
                      value={(v as string) || null}
                      onChange={set}
                      error={error}
                    />
                  ),
              },
              { name: 'notes', label: 'Notes', kind: 'textarea' },
            ]}
            onClose={() => setAdding(false)}
            onSubmit={(v) =>
              submit({ path: `/items/${itemId}/compatibility`, body: v }, 'Compatibility added')
            }
          />
        )}
      </Stack>
    </QueryState>
  );
}

// -- stock and ledger tables (shared) -----------------------------------------------------------
export function BalanceTable({
  itemId,
  warehouseId,
  siteId,
  status,
  search,
  lotId,
}: {
  itemId?: string | null;
  warehouseId?: string | null;
  siteId?: string | null;
  status?: string | null;
  search?: string;
  lotId?: string | null;
}) {
  const stock = useStock({ itemId, warehouseId, siteId, status, q: search, lotId });
  const rows = stock.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <QueryState isLoading={stock.isLoading} error={stock.error}>
      {rows.length === 0 ? (
        <Empty>No stock.</Empty>
      ) : (
        <Table.ScrollContainer minWidth={760}>
          <Table striped fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Item</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Location</Table.Th>
                <Table.Th>Lot</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th ta="right">On hand</Table.Th>
                <Table.Th ta="right">Reserved</Table.Th>
                <Table.Th ta="right">Free</Table.Th>
                <Table.Th>Last movement</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((b) => (
                <Table.Tr key={b.id}>
                  <Table.Td>
                    <ItemLink item={b.item} />
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={b.site_id} />
                  </Table.Td>
                  <Table.Td>
                    <LocationText location={b.location} />
                  </Table.Td>
                  <Table.Td>
                    <LotText lot={b.lot} />
                  </Table.Td>
                  <Table.Td>
                    <InvBadge value={b.stock_status} />
                  </Table.Td>
                  <Table.Td ta="right">{q(b.on_hand, b.item.base_uom)}</Table.Td>
                  <Table.Td ta="right">{q(b.reserved)}</Table.Td>
                  {/* Unreserved, but only "available" stock can be issued or reserved. */}
                  <Table.Td
                    ta="right"
                    c={b.stock_status === 'available' ? undefined : 'dimmed'}
                    title={
                      b.stock_status === 'available'
                        ? undefined
                        : `Not usable while ${label(b.stock_status)}`
                    }
                  >
                    {q(b.free)}
                  </Table.Td>
                  <Table.Td>{dateTime(b.last_movement_at)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      <LoadMore query={stock} />
    </QueryState>
  );
}

export function LedgerTable({
  itemId,
  lotId,
  siteId,
}: {
  itemId?: string | null;
  lotId?: string | null;
  siteId?: string | null;
}) {
  const ledger = useLedger({ itemId, lotId, siteId });
  const navigate = useNavigate();
  const rows = ledger.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <QueryState isLoading={ledger.isLoading} error={ledger.error}>
      {rows.length === 0 ? (
        <Empty>No ledger entries.</Empty>
      ) : (
        <Table.ScrollContainer minWidth={760}>
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Posted</Table.Th>
                <Table.Th>Movement</Table.Th>
                <Table.Th>Item</Table.Th>
                <Table.Th>Location</Table.Th>
                <Table.Th>Lot</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th ta="right">Quantity</Table.Th>
                <Table.Th ta="right">Balance after</Table.Th>
                <Table.Th ta="right">Value</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((e) => (
                <Table.Tr
                  key={e.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/movements/$movementId',
                      params: { movementId: e.movement_id },
                    })
                  }
                >
                  <Table.Td>{dateTime(e.posted_at)}</Table.Td>
                  <Table.Td>
                    <Text size="sm" ff="monospace">
                      {e.movement_number}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {label(e.movement_type)}
                      {e.is_reversal ? ' (reversal)' : ''}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <ItemLink item={e.item} />
                  </Table.Td>
                  <Table.Td>
                    <LocationText location={e.location} />
                  </Table.Td>
                  <Table.Td>
                    <LotText lot={e.lot} />
                  </Table.Td>
                  <Table.Td>
                    <InvBadge value={e.stock_status} />
                  </Table.Td>
                  <Table.Td ta="right" c={e.quantity.startsWith('-') ? 'red' : 'teal'}>
                    {q(e.quantity)}
                  </Table.Td>
                  <Table.Td ta="right">{q(e.balance_after)}</Table.Td>
                  <Table.Td ta="right">{money(e.value)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      <LoadMore query={ledger} />
    </QueryState>
  );
}

export function StockPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [view, setView] = useState('balances');
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Stock</Title>
        <SegmentedControl
          value={view}
          onChange={setView}
          data={[
            { value: 'balances', label: 'Balances' },
            { value: 'ledger', label: 'Ledger' },
          ]}
        />
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        {view === 'balances' && (
          <>
            <TextInput
              label="Search"
              placeholder="Item code or name"
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
            />
            <Select
              label="Status"
              clearable
              data={opts(StockStatus.options)}
              value={status}
              onChange={setStatus}
            />
          </>
        )}
      </Group>
      {view === 'balances' ? (
        <BalanceTable siteId={siteId} status={status} search={term} />
      ) : (
        <LedgerTable siteId={siteId} />
      )}
    </Stack>
  );
}

// -- warehouses ----------------------------------------------------------------------------------
export function WarehousesPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const warehouses = useWarehouses(siteId);
  const access = useAccess();
  const navigate = useNavigate();
  const { submit } = useInvRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Warehouses</Title>
        <Group align="flex-end">
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
          {access.canAny(P.warehouseManage) && (
            <Button onClick={() => setCreating(true)}>New warehouse</Button>
          )}
        </Group>
      </Group>
      <QueryState isLoading={warehouses.isLoading} error={warehouses.error}>
        {(warehouses.data ?? []).length === 0 ? (
          <Empty>No warehouses yet.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th ta="right">Locations</Table.Th>
                <Table.Th ta="right">Stock lines</Table.Th>
                <Table.Th ta="right">Value</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(warehouses.data ?? []).map((w) => (
                <Table.Tr
                  key={w.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/warehouses/$warehouseId',
                      params: { warehouseId: w.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{w.code}</Table.Td>
                  <Table.Td>{w.name}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={w.site_id} />
                  </Table.Td>
                  <Table.Td>{label(w.warehouse_type)}</Table.Td>
                  <Table.Td ta="right">{w.location_count}</Table.Td>
                  <Table.Td ta="right">{w.stock_lines}</Table.Td>
                  <Table.Td ta="right">{money(w.value)}</Table.Td>
                  <Table.Td>
                    <InvBadge value={w.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FormModal
          title="New warehouse"
          initial={{ site_id: siteId, warehouse_type: 'raw_material' }}
          fields={[
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
              render: (v, set, error) => (
                <PlantPicker
                  label="Plant"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'warehouse_type',
              label: 'Type',
              kind: 'select',
              data: opts(WarehouseType.options),
              required: true,
            },
            { name: 'address', label: 'Address', kind: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/warehouses', body: v }, 'Warehouse created')}
        />
      )}
    </Stack>
  );
}

function locationTree(list: StorageLocation[]) {
  const children = new Map<string | null, StorageLocation[]>();
  for (const l of list) children.set(l.parent_id, [...(children.get(l.parent_id) ?? []), l]);
  const out: { l: StorageLocation; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const l of (children.get(parent) ?? []).sort((a, b) => a.code.localeCompare(b.code))) {
      out.push({ l, depth });
      walk(l.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function WarehouseDetailPage() {
  const { warehouseId } = useParams({ from: '/app/inventory/warehouses/$warehouseId' });
  const warehouses = useWarehouses();
  const locations = useLocations(warehouseId);
  const access = useAccess();
  const { submit } = useInvRun();
  const [creating, setCreating] = useState<{ parent: StorageLocation | null } | null>(null);
  const [editingWarehouse, setEditingWarehouse] = useState(false);
  const [editingLocation, setEditingLocation] = useState<StorageLocation | null>(null);
  const w = warehouses.data?.find((x) => x.id === warehouseId);
  const canManage = Boolean(w && access.can(P.warehouseManage, w.site_id));
  return (
    <QueryState
      isLoading={warehouses.isLoading || locations.isLoading}
      error={warehouses.error ?? locations.error}
    >
      {w ? (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2}>
                <Text span ff="monospace" inherit>
                  {w.code}
                </Text>{' '}
                {w.name}
              </Title>
              <Group gap="xs">
                <InvBadge value={w.status} />
                <Text size="sm" c="dimmed">
                  {label(w.warehouse_type)} · <PlantName siteId={w.site_id} />
                </Text>
              </Group>
            </div>
            {canManage && (
              <Group gap="xs">
                <Button size="xs" variant="light" onClick={() => setEditingWarehouse(true)}>
                  Edit
                </Button>
                <ActionBar
                  actions={[w.status === 'active' ? 'deactivate' : 'activate']}
                  onAction={(a, reason) =>
                    submit(
                      { path: `/warehouses/${w.id}/${a}`, body: { reason }, version: w.version },
                      'Warehouse updated',
                    )
                  }
                />
              </Group>
            )}
          </Group>
          <Tabs defaultValue="locations">
            <Tabs.List>
              <Tabs.Tab value="locations">Locations</Tabs.Tab>
              <Tabs.Tab value="stock">Stock</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="locations" pt="md">
              <Stack>
                {canManage && (
                  <Button w="fit-content" size="xs" onClick={() => setCreating({ parent: null })}>
                    Add zone or location
                  </Button>
                )}
                {(locations.data ?? []).length === 0 && <Empty>No locations yet.</Empty>}
                <Table fz="sm">
                  <Table.Tbody>
                    {locationTree(locations.data ?? []).map(({ l, depth }) => (
                      <Table.Tr key={l.id}>
                        <Table.Td style={{ paddingLeft: 12 + depth * 20 }} ff="monospace">
                          {l.full_code}
                        </Table.Td>
                        <Table.Td>{label(l.location_type)}</Table.Td>
                        <Table.Td>{l.name ?? ''}</Table.Td>
                        <Table.Td>{l.is_storable ? 'storable' : 'grouping'}</Table.Td>
                        <Table.Td ta="right">{l.stock_lines} lines</Table.Td>
                        <Table.Td>
                          <InvBadge value={l.status} />
                        </Table.Td>
                        <Table.Td>
                          {canManage && (
                            <Group gap={4}>
                              {l.location_type !== 'bin' && (
                                <Button
                                  size="xs"
                                  variant="subtle"
                                  onClick={() => setCreating({ parent: l })}
                                >
                                  Add child
                                </Button>
                              )}
                              <Button
                                size="xs"
                                variant="subtle"
                                onClick={() => setEditingLocation(l)}
                              >
                                Edit
                              </Button>
                              <ActionBar
                                actions={
                                  l.status === 'active' ? ['block', 'deactivate'] : ['activate']
                                }
                                onAction={(a, reason) =>
                                  submit(
                                    {
                                      path: `/locations/${l.id}/${a}`,
                                      body: { reason },
                                      version: l.version,
                                    },
                                    'Location updated',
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
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="stock" pt="md">
              <BalanceTable warehouseId={warehouseId} />
            </Tabs.Panel>
          </Tabs>
          {creating && (
            <FormModal
              title={
                creating.parent ? `New location under ${creating.parent.full_code}` : 'New location'
              }
              initial={{ location_type: creating.parent ? 'bin' : 'zone', allowed_item_types: [] }}
              fields={[
                {
                  name: 'location_type',
                  label: 'Type',
                  kind: 'select',
                  data: opts(StorageLocationType.options),
                  required: true,
                },
                { name: 'code', label: 'Code', kind: 'text', required: true },
                { name: 'name', label: 'Name', kind: 'text' },
                { name: 'capacity_quantity', label: 'Capacity', kind: 'text' },
                { name: 'storage_conditions', label: 'Storage conditions', kind: 'text' },
              ]}
              onClose={() => setCreating(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/warehouses/${warehouseId}/locations`,
                    body: { ...v, parent_id: creating.parent?.id ?? null, allowed_item_types: [] },
                  },
                  'Location created',
                )
              }
            />
          )}
          {editingWarehouse && (
            <FormModal
              title={`Edit ${w.code}`}
              initial={{
                name: w.name,
                warehouse_type: w.warehouse_type,
                address: w.address ?? '',
                description: w.description ?? '',
              }}
              fields={[
                { name: 'name', label: 'Name', kind: 'text', required: true },
                {
                  name: 'warehouse_type',
                  label: 'Type',
                  kind: 'select',
                  data: opts(WarehouseType.options),
                  required: true,
                },
                { name: 'address', label: 'Address', kind: 'textarea' },
                { name: 'description', label: 'Description', kind: 'textarea' },
              ]}
              onClose={() => setEditingWarehouse(false)}
              onSubmit={(v) =>
                submit(
                  { path: `/warehouses/${w.id}`, method: 'PATCH', body: v, version: w.version },
                  'Warehouse saved',
                )
              }
            />
          )}
          {editingLocation && (
            <FormModal
              title={`Edit ${editingLocation.full_code}`}
              initial={{
                name: editingLocation.name,
                is_storable: editingLocation.is_storable,
                capacity_quantity: editingLocation.capacity_quantity ?? '',
                capacity_uom: editingLocation.capacity_uom ?? '',
                max_weight_kg: editingLocation.max_weight_kg ?? '',
                storage_conditions: editingLocation.storage_conditions ?? '',
                allowed_item_types: editingLocation.allowed_item_types,
              }}
              fields={[
                { name: 'name', label: 'Name', kind: 'text' },
                {
                  name: 'is_storable',
                  label: 'Storable (stock can be put here)',
                  kind: 'switch',
                },
                { name: 'capacity_quantity', label: 'Capacity', kind: 'text' },
                { name: 'capacity_uom', label: 'Capacity unit', kind: 'text' },
                { name: 'max_weight_kg', label: 'Max weight (kg)', kind: 'text' },
                { name: 'storage_conditions', label: 'Storage conditions', kind: 'text' },
                {
                  name: 'allowed_item_types',
                  label: 'Allowed item types',
                  kind: 'custom',
                  render: (v, set) => (
                    <MultiSelect
                      label="Allowed item types"
                      description="Empty: any item type"
                      data={opts(ItemType.options)}
                      value={(v as string[] | undefined) ?? []}
                      onChange={set}
                      clearable
                    />
                  ),
                },
              ]}
              onClose={() => setEditingLocation(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/locations/${editingLocation.id}`,
                    method: 'PATCH',
                    body: { ...v, allowed_item_types: v.allowed_item_types ?? [] },
                    version: editingLocation.version,
                  },
                  'Location saved',
                )
              }
            />
          )}
        </Stack>
      ) : (
        <Alert color="orange">Warehouse not found.</Alert>
      )}
    </QueryState>
  );
}

// -- reports -------------------------------------------------------------------------------------
export function InventoryReportsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [name, setName] = useState<ReportName>('stock-summary');
  const [itemType, setItemType] = useState<string | null>(null);
  const report = useReport(name, { siteId, itemType });
  const rows = (report.data?.rows ?? []) as Record<string, unknown>[];
  const download = () => {
    const blob = new Blob([toCsv(rows)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const columns = rows.length ? Object.keys(rows[0]!) : [];
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return '–';
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if ('code' in o) return String(o.code);
      if ('lot_number' in o) return String(o.lot_number);
      if ('item' in o) return cell(o.item);
      return Object.entries(o)
        .map(([k, x]) => `${k}: ${typeof x === 'object' ? '…' : String(x)}`)
        .join(', ');
    }
    return String(v);
  };
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Inventory reports</Title>
        <Button variant="light" disabled={rows.length === 0} onClick={download}>
          Export CSV
        </Button>
      </Group>
      <Group align="flex-end">
        <Select
          label="Report"
          data={Object.entries(REPORTS).map(([k, r]) => ({ value: k, label: r.label }))}
          value={name}
          onChange={(v) => v && setName(v as ReportName)}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Item type"
          clearable
          data={opts(ItemType.options)}
          value={itemType}
          onChange={setItemType}
        />
      </Group>
      <QueryState isLoading={report.isLoading} error={report.error}>
        {report.data?.truncated && (
          <Alert color="yellow">Only the first rows are shown; narrow the filters.</Alert>
        )}
        {rows.length === 0 ? (
          <Empty>No rows.</Empty>
        ) : (
          <Table.ScrollContainer minWidth={900}>
            <Table striped fz="sm">
              <Table.Thead>
                <Table.Tr>
                  {columns.map((c) => (
                    <Table.Th key={c}>{c === 'site_id' ? 'plant' : label(c)}</Table.Th>
                  ))}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((r, i) => (
                  <Table.Tr key={i}>
                    {columns.map((c) => (
                      <Table.Td key={c}>
                        {c === 'site_id' ? <PlantName siteId={r[c] as string} /> : cell(r[c])}
                      </Table.Td>
                    ))}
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

// -- settings ------------------------------------------------------------------------------------
export function InventorySettingsPage() {
  const policy = usePolicy();
  const uoms = useUoms();
  const conversions = useConversions();
  const access = useAccess();
  const { submit, run } = useInvRun();
  const [editing, setEditing] = useState<string | null>(null);
  const [editUom, setEditUom] = useState<Uom | null>(null);
  const [editConversion, setEditConversion] = useState<UomConversion | null>(null);
  const canItems = access.can(P.itemManage);
  const statusActions = (status: string) => [status === 'active' ? 'deactivate' : 'activate'];
  return (
    <Stack>
      <Title order={2}>Inventory settings</Title>
      <Tabs defaultValue="policy">
        <Tabs.List>
          <Tabs.Tab value="policy">Policy</Tabs.Tab>
          <Tabs.Tab value="uoms">Units</Tabs.Tab>
          <Tabs.Tab value="conversions">Conversions</Tabs.Tab>
          <Tabs.Tab value="convert">Converter</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="policy" pt="md">
          <QueryState isLoading={policy.isLoading} error={policy.error}>
            {policy.data && (
              <Stack>
                <Facts
                  rows={[
                    ['Allocation', label(policy.data.default_allocation_strategy)],
                    ['Expiry warning', `${policy.data.expiry_warning_days} days`],
                    ['Block expired stock', policy.data.auto_block_expired ? 'Yes' : 'No'],
                    [
                      'Reservation approval',
                      policy.data.reservation_approval_types.map(label).join(', ') || 'Never',
                    ],
                    ['Adjustment approval', label(policy.data.adjustment_approval_mode)],
                    ['Value threshold', policy.data.adjustment_value_threshold ?? '–'],
                    ['Quantity threshold', policy.data.adjustment_quantity_threshold ?? '–'],
                    ['Currency', policy.data.currency_code],
                  ]}
                />
                {access.can(P.policy) && (
                  <Button w="fit-content" onClick={() => setEditing('policy')}>
                    Edit policy
                  </Button>
                )}
              </Stack>
            )}
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="uoms" pt="md">
          <QueryState isLoading={uoms.isLoading} error={uoms.error}>
            <Stack>
              {canItems && (
                <Group>
                  <Button size="xs" onClick={() => setEditing('uom')}>
                    New unit
                  </Button>
                  <Button
                    size="xs"
                    variant="light"
                    onClick={() => void run({ path: '/uoms/seed-defaults' }, 'Default units added')}
                  >
                    Add default units
                  </Button>
                </Group>
              )}
              <Table fz="sm" striped>
                <Table.Tbody>
                  {(uoms.data ?? []).map((u) => (
                    <Table.Tr key={u.id}>
                      <Table.Td ff="monospace">{u.code}</Table.Td>
                      <Table.Td>{u.name}</Table.Td>
                      <Table.Td>{label(u.dimension)}</Table.Td>
                      <Table.Td>{u.decimals} decimals</Table.Td>
                      <Table.Td>
                        <InvBadge value={u.status} />
                      </Table.Td>
                      <Table.Td>
                        {canItems && (
                          <Group gap={4} justify="flex-end">
                            <Button size="xs" variant="subtle" onClick={() => setEditUom(u)}>
                              Edit
                            </Button>
                            <ActionBar
                              actions={statusActions(u.status)}
                              onAction={(a) =>
                                submit(
                                  { path: `/uoms/${u.id}/${a}`, version: u.version },
                                  `Unit ${done(a)}`,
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
            </Stack>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="conversions" pt="md">
          <QueryState isLoading={conversions.isLoading} error={conversions.error}>
            <Stack>
              {canItems && (
                <Button w="fit-content" size="xs" onClick={() => setEditing('conversion')}>
                  New conversion
                </Button>
              )}
              <Table fz="sm" striped>
                <Table.Tbody>
                  {(conversions.data ?? []).map((c) => (
                    <Table.Tr key={c.id}>
                      <Table.Td>
                        1 {c.from_uom} = {q(c.factor)} {c.to_uom}
                      </Table.Td>
                      <Table.Td>{c.item ? `${c.item.code} only` : 'All items'}</Table.Td>
                      <Table.Td>
                        <InvBadge value={c.status} />
                      </Table.Td>
                      <Table.Td>
                        {canItems && (
                          <Group gap={4} justify="flex-end">
                            <Button size="xs" variant="subtle" onClick={() => setEditConversion(c)}>
                              Edit factor
                            </Button>
                            <ActionBar
                              actions={statusActions(c.status)}
                              onAction={(a) =>
                                submit(
                                  { path: `/uom-conversions/${c.id}/${a}`, version: c.version },
                                  `Conversion ${done(a)}`,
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
            </Stack>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="convert" pt="md">
          <UnitConverter />
        </Tabs.Panel>
      </Tabs>
      {editUom && (
        <FormModal
          title={`Edit unit ${editUom.code}`}
          initial={{ name: editUom.name, dimension: editUom.dimension, decimals: editUom.decimals }}
          fields={[
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'dimension',
              label: 'Dimension',
              kind: 'select',
              data: opts(UomDimension.options),
              required: true,
            },
            { name: 'decimals', label: 'Decimals', kind: 'number', min: 0, max: 6 },
          ]}
          onClose={() => setEditUom(null)}
          onSubmit={(v) =>
            submit(
              {
                path: `/uoms/${editUom.id}`,
                method: 'PATCH',
                body: { ...v, decimals: Number(v.decimals ?? 0) },
                version: editUom.version,
              },
              'Unit saved',
            )
          }
        />
      )}
      {editConversion && (
        <FormModal
          title={`1 ${editConversion.from_uom} = ? ${editConversion.to_uom}`}
          initial={{ factor: editConversion.factor }}
          fields={[{ name: 'factor', label: 'Factor', kind: 'text', required: true }]}
          onClose={() => setEditConversion(null)}
          onSubmit={(v) =>
            submit(
              {
                path: `/uom-conversions/${editConversion.id}`,
                method: 'PATCH',
                body: { factor: String(v.factor) },
                version: editConversion.version,
              },
              'Conversion saved',
            )
          }
        />
      )}
      {editing === 'policy' && policy.data && (
        <PolicyForm policy={policy.data} onClose={() => setEditing(null)} />
      )}
      {editing === 'uom' && (
        <FormModal
          title="New unit"
          initial={{ dimension: 'count', decimals: 0 }}
          fields={[
            { name: 'code', label: 'Code', kind: 'text', required: true },
            { name: 'name', label: 'Name', kind: 'text', required: true },
            {
              name: 'dimension',
              label: 'Dimension',
              kind: 'select',
              data: opts(UomDimension.options),
              required: true,
            },
            { name: 'decimals', label: 'Decimals', kind: 'number', min: 0, max: 6 },
          ]}
          onClose={() => setEditing(null)}
          onSubmit={(v) =>
            submit(
              {
                path: '/uoms',
                body: {
                  ...v,
                  code: String(v.code ?? '').toUpperCase(),
                  decimals: Number(v.decimals ?? 0),
                },
              },
              'Unit created',
            )
          }
        />
      )}
      {editing === 'conversion' && (
        <FormModal
          title="New conversion"
          fields={[
            { name: 'from_uom', label: 'From unit', kind: 'text', required: true },
            { name: 'to_uom', label: 'To unit', kind: 'text', required: true },
            {
              name: 'factor',
              label: 'Factor (1 from = factor × to)',
              kind: 'text',
              required: true,
            },
            {
              name: 'item_id',
              label: 'Item',
              kind: 'custom',
              render: (v, set, error) => (
                <InventoryItemPicker
                  label="Item"
                  description="Empty: the conversion applies to all items"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
          ]}
          onClose={() => setEditing(null)}
          onSubmit={(v) =>
            submit(
              {
                path: '/uom-conversions',
                body: {
                  ...v,
                  from_uom: String(v.from_uom ?? '').toUpperCase(),
                  to_uom: String(v.to_uom ?? '').toUpperCase(),
                },
              },
              'Conversion created',
            )
          }
        />
      )}
    </Stack>
  );
}

/** Converts a quantity of an item between units (item conversions first, then global ones). */
function UnitConverter() {
  const [itemId, setItemId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState('1');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [args] = useDebouncedValue({ itemId, quantity, from, to }, 300);
  const result = useConvert(args);
  return (
    <Stack maw={720}>
      <Group grow align="flex-end">
        <InventoryItemPicker label="Item" value={itemId} onChange={setItemId} />
        <TextInput
          label="Quantity"
          value={quantity}
          onChange={(e) => setQuantity(e.currentTarget.value)}
        />
        <TextInput
          label="From unit"
          value={from}
          onChange={(e) => setFrom(e.currentTarget.value.toUpperCase())}
        />
        <TextInput
          label="To unit"
          placeholder="Base unit"
          value={to}
          onChange={(e) => setTo(e.currentTarget.value.toUpperCase())}
        />
      </Group>
      {result.error ? (
        <Alert color="orange">{describeError(result.error)}</Alert>
      ) : result.data ? (
        <Text size="lg">
          {q(result.data.quantity)} {result.data.from} ={' '}
          <b>
            {q(result.data.result)} {result.data.to}
          </b>{' '}
          <Text span size="sm" c="dimmed">
            (factor {result.data.factor})
          </Text>
        </Text>
      ) : (
        <Text size="sm" c="dimmed">
          Choose an item, a quantity and the unit to convert from.
        </Text>
      )}
    </Stack>
  );
}

function PolicyForm({ policy, onClose }: { policy: InventoryPolicy; onClose: () => void }) {
  const { submit } = useInvRun();
  return (
    <FormModal
      title="Inventory policy"
      initial={{
        ...policy,
        reservation_approval_types: policy.reservation_approval_types.join(','),
        adjustment_approval_item_types: policy.adjustment_approval_item_types.join(','),
      }}
      fields={[
        {
          name: 'default_allocation_strategy',
          label: 'Default allocation',
          kind: 'select',
          data: opts(AllocationStrategy.options),
          required: true,
        },
        {
          name: 'expiry_warning_days',
          label: 'Expiry warning (days)',
          kind: 'number',
          min: 0,
          max: 365,
        },
        { name: 'auto_block_expired', label: 'Block expired stock automatically', kind: 'switch' },
        {
          name: 'reservation_approval_types',
          label: 'Reservations needing approval',
          kind: 'text',
          description:
            'Comma-separated: production_order, maintenance_work_order, internal, project, other',
        },
        {
          name: 'adjustment_approval_mode',
          label: 'Adjustment approval',
          kind: 'select',
          data: opts(AdjustmentApprovalMode.options),
          required: true,
        },
        { name: 'adjustment_value_threshold', label: 'Value threshold', kind: 'text' },
        { name: 'adjustment_quantity_threshold', label: 'Quantity threshold', kind: 'text' },
        {
          name: 'adjustment_approval_item_types',
          label: 'Item types always needing approval',
          kind: 'text',
          description: 'Comma-separated item types',
        },
        { name: 'currency_code', label: 'Currency', kind: 'text' },
      ]}
      onClose={onClose}
      onSubmit={(v) => {
        const list = (x: unknown) =>
          String(x ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        return submit(
          {
            path: '/policy',
            method: 'PUT',
            version: policy.version,
            body: {
              default_allocation_strategy: v.default_allocation_strategy,
              expiry_warning_days: Number(v.expiry_warning_days ?? 30),
              auto_block_expired: Boolean(v.auto_block_expired),
              reservation_approval_types: list(v.reservation_approval_types),
              adjustment_approval_mode: v.adjustment_approval_mode,
              adjustment_value_threshold: v.adjustment_value_threshold ?? null,
              adjustment_quantity_threshold: v.adjustment_quantity_threshold ?? null,
              adjustment_approval_item_types: list(v.adjustment_approval_item_types),
              currency_code: String(v.currency_code ?? 'USD').toUpperCase(),
            },
          },
          'Policy saved',
        );
      }}
    />
  );
}
