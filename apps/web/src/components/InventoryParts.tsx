/**
 * Shared parts of the inventory screens: status badges, quantity / money formatting, pickers
 * for inventory master data, a command runner and the movement line editor.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActionIcon,
  Anchor,
  Badge,
  Button,
  Group,
  Popover,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  type SelectProps,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate } from '@tanstack/react-router';
import type { InventoryItemRef, LocationRefSummary, LotRefSummary } from '@mom/contracts';
import { describeError } from '../api/client';
import {
  useInvCommand,
  useInventoryItems,
  useLocations,
  useLookup,
  useLots,
  useWarehouses,
  type InvCommand,
} from '../api/inventory';
import { notifyError, notifySuccess } from '../lib/forms';
import { getDisplayLocale } from '../lib/preferences';
import { label } from './WorkforceParts';

export { label };

const DONE: Record<string, string> = {
  cancel: 'cancelled',
  submit: 'submitted',
  reject: 'rejected',
  reopen: 'reopened',
  allocate: 'allocated',
};
/** Past tense of a lifecycle action for success messages ("reverse" → "reversed"). */
export const done = (action: string) =>
  DONE[action] ?? (action.endsWith('e') ? `${action}d` : `${action}ed`);

const COLORS: Record<string, string> = {
  // stock status
  available: 'teal',
  inspection: 'blue',
  quarantine: 'orange',
  blocked: 'red',
  rejected: 'red',
  // documents
  draft: 'gray',
  posted: 'teal',
  cancelled: 'gray',
  pending_approval: 'yellow',
  approved: 'blue',
  reserved: 'blue',
  partially_issued: 'violet',
  fully_issued: 'teal',
  released: 'gray',
  expired: 'red',
  open: 'blue',
  closed: 'gray',
  // stock state / expiry
  in_stock: 'teal',
  low: 'yellow',
  out: 'red',
  no_policy: 'gray',
  ok: 'teal',
  expiring: 'yellow',
  none: 'gray',
  // allocation
  full: 'teal',
  partial: 'yellow',
  // lifecycle
  active: 'teal',
  inactive: 'gray',
  // serials
  issued: 'violet',
  dispatched: 'blue',
  scrapped: 'red',
  returned_to_supplier: 'orange',
  written_off: 'red',
};

export function InvBadge({
  value,
  size = 'sm',
}: {
  value: string | null | undefined;
  size?: 'xs' | 'sm' | 'md';
}) {
  if (!value) return <Text size="sm">–</Text>;
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

// -- formatting ----------------------------------------------------------------------------------
/** "1500.000000" → "1,500"; keeps up to six decimals, never rounds stock. */
export function q(value: string | null | undefined, uom?: string | null): string {
  if (value === null || value === undefined || value === '') return '–';
  const [int, frac = ''] = value.replace(/^-/, '').split('.');
  const grouped = Number(int).toLocaleString(getDisplayLocale());
  const decimals = frac.replace(/0+$/, '');
  const text = `${value.startsWith('-') ? '−' : ''}${grouped}${decimals ? `.${decimals}` : ''}`;
  return uom ? `${text} ${uom}` : text;
}

/** "= 120 EA" under a quantity entered in a unit other than the item's base unit. */
export function BaseHint({
  line,
}: {
  line: { uom: string; base_uom?: string | null; base_quantity?: string | null };
}) {
  if (!line.base_uom || line.base_uom === line.uom) return null;
  return (
    <Text size="xs" c="dimmed">
      = {q(line.base_quantity, line.base_uom)}
    </Text>
  );
}

export function money(value: string | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined) return '–';
  return Number(value).toLocaleString(getDisplayLocale(), {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  });
}

export const day = (iso: string | null | undefined) =>
  iso
    ? new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).toLocaleDateString(getDisplayLocale())
    : '–';

// -- links ---------------------------------------------------------------------------------------
export function ItemLink({ item }: { item: InventoryItemRef }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({ to: '/inventory/items/$itemId', params: { itemId: item.id } });
      }}
    >
      <Text span ff="monospace" size="sm">
        {item.code}
      </Text>{' '}
      <Text span size="xs" c="dimmed">
        {item.name}
      </Text>
    </Anchor>
  );
}

export const LocationText = ({ location }: { location: LocationRefSummary | null }) =>
  location ? (
    <Text size="sm" ff="monospace">
      {location.warehouse_code}/{location.full_code}
    </Text>
  ) : (
    <Text size="sm">–</Text>
  );

export function LotText({ lot }: { lot: LotRefSummary | null }) {
  const navigate = useNavigate();
  if (!lot) return <Text size="sm">–</Text>;
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({ to: '/inventory/lots/$lotId', params: { lotId: lot.id } });
      }}
    >
      {lot.lot_number}
    </Anchor>
  );
}

// -- command runner ------------------------------------------------------------------------------
/** Runs an inventory command with uniform success / error notifications. */
export function useInvRun() {
  const command = useInvCommand();
  const run = async (c: InvCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  /** For FormModal: field violations land on the form. */
  const submit = async (c: InvCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

// -- pickers -------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Inventory items (item master + inventory totals), searched on the server. */
export function InventoryItemPicker({
  value,
  onChange,
  itemType,
  selectedLabel,
  ...props
}: PickerProps & {
  itemType?: string | null;
  /** Label for a value set from outside (e.g. pre-filled) that the search has not loaded. */
  selectedLabel?: string;
}) {
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  // After a pick the search box shows the option label: don't search for that.
  const items = useInventoryItems({ q: term.includes(' · ') ? '' : term, itemType });
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];
  const data = rows.map((i) => ({ value: i.id, label: `${i.code} · ${i.name} (${i.base_uom})` }));
  if (value && selectedLabel && !data.some((o) => o.value === value))
    data.unshift({ value, label: selectedLabel });
  return (
    <Select
      searchable
      clearable
      placeholder="Search code or name"
      nothingFoundMessage={items.isLoading ? 'Loading…' : 'No item matches'}
      {...props}
      data={data}
      value={value}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ options }) => options}
      onChange={onChange}
    />
  );
}

export function WarehousePicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const warehouses = useWarehouses(siteId);
  return (
    <Select
      placeholder="Warehouse"
      clearable
      {...props}
      data={(warehouses.data ?? [])
        .filter((w) => w.status === 'active')
        .map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` }))}
    />
  );
}

/** A storable location: pick the warehouse, then the bin. */
export function LocationPicker({
  siteId,
  value,
  onChange,
  label: title,
  error,
}: {
  siteId: string | null;
  value: string | null;
  onChange: (value: string | null) => void;
  label?: string;
  error?: ReactNode;
}) {
  const [warehouseId, setWarehouseId] = useState<string | null>(null);
  const locations = useLocations(warehouseId);
  return (
    <Group grow align="flex-end" gap="xs">
      <WarehousePicker
        siteId={siteId}
        label={title}
        value={warehouseId}
        onChange={setWarehouseId}
      />
      <Select
        placeholder={warehouseId ? 'Location' : 'Choose a warehouse first'}
        searchable
        clearable
        error={error}
        disabled={!warehouseId}
        data={(locations.data ?? [])
          .filter((l) => l.status === 'active' && l.is_storable)
          .map((l) => ({ value: l.id, label: l.full_code }))}
        value={value}
        onChange={onChange}
      />
    </Group>
  );
}

export function LotPicker({ itemId, ...props }: PickerProps & { itemId: string | null }) {
  const lots = useLots({ itemId, expiry: null });
  const rows = lots.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Select
      placeholder={itemId ? 'Automatic (FEFO/FIFO)' : 'Choose an item first'}
      clearable
      searchable
      disabled={!itemId}
      {...props}
      data={rows.map((l) => ({
        value: l.id,
        label: `${l.lot_number}${l.expires_on ? ` · exp ${l.expires_on}` : ''} · ${q(l.on_hand)}`,
      }))}
    />
  );
}

// -- movement line editor ------------------------------------------------------------------------
export interface LineDraft {
  key: number;
  item_id: string | null;
  quantity: string;
  uom: string;
  from_location_id: string | null;
  to_location_id: string | null;
  lot_id: string | null;
  lot_number: string;
  expires_on: string;
  serial_numbers: string;
  unit_cost: string;
}

let nextKey = 1;
export const emptyLine = (): LineDraft => ({
  key: nextKey++,
  item_id: null,
  quantity: '',
  uom: '',
  from_location_id: null,
  to_location_id: null,
  lot_id: null,
  lot_number: '',
  expires_on: '',
  serial_numbers: '',
  unit_cost: '',
});

/** The body line a draft becomes for a movement of the given direction. */
export function lineBody(l: LineDraft, direction: 'in' | 'out' | 'transfer' | 'status') {
  const blank = (s: string) => (s.trim() === '' ? null : s.trim());
  const serials = l.serial_numbers
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    item_id: l.item_id,
    quantity: l.quantity,
    uom: blank(l.uom)?.toUpperCase() ?? null,
    from_location_id: direction === 'in' ? null : l.from_location_id,
    to_location_id:
      direction === 'out' ? null : direction === 'status' ? l.from_location_id : l.to_location_id,
    lot_id: direction === 'in' ? null : l.lot_id,
    lot_number: direction === 'in' ? blank(l.lot_number) : null,
    lot: direction === 'in' && blank(l.expires_on) ? { expires_on: l.expires_on } : null,
    serial_numbers: serials.length ? serials : null,
    unit_cost: direction === 'in' ? blank(l.unit_cost) : null,
  };
}

export function LineEditor({
  siteId,
  direction,
  lines,
  setLines,
  errors,
}: {
  siteId: string | null;
  direction: 'in' | 'out' | 'transfer' | 'status';
  lines: LineDraft[];
  setLines: (lines: LineDraft[]) => void;
  errors: Record<string, string>;
}) {
  const patch = (key: number, change: Partial<LineDraft>) =>
    setLines(lines.map((l) => (l.key === key ? { ...l, ...change } : l)));
  return (
    <Stack gap="xs">
      {lines.map((l, i) => (
        <Stack
          key={l.key}
          gap={4}
          p="xs"
          style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 6 }}
        >
          <Group justify="space-between">
            <Text size="sm" fw={600}>
              Line {i + 1}
            </Text>
            {lines.length > 1 && (
              <ActionIcon
                variant="subtle"
                color="red"
                onClick={() => setLines(lines.filter((x) => x.key !== l.key))}
              >
                ×
              </ActionIcon>
            )}
          </Group>
          <Group grow align="flex-end" gap="xs">
            <InventoryItemPicker
              label="Item"
              value={l.item_id}
              onChange={(v) => patch(l.key, { item_id: v, lot_id: null })}
              error={errors[`lines.${i}.item_id`]}
            />
            <TextInput
              label="Quantity"
              value={l.quantity}
              onChange={(e) => patch(l.key, { quantity: e.currentTarget.value })}
              error={errors[`lines.${i}.quantity`]}
            />
            <TextInput
              label="Unit"
              placeholder="Base unit"
              value={l.uom}
              onChange={(e) => patch(l.key, { uom: e.currentTarget.value })}
              maw={110}
            />
          </Group>
          {direction !== 'in' && (
            <LocationPicker
              siteId={siteId}
              label={direction === 'status' ? 'Location' : 'From'}
              value={l.from_location_id}
              onChange={(v) => patch(l.key, { from_location_id: v })}
              error={errors[`lines.${i}.from_location_id`]}
            />
          )}
          {(direction === 'in' || direction === 'transfer') && (
            <LocationPicker
              siteId={siteId}
              label="To"
              value={l.to_location_id}
              onChange={(v) => patch(l.key, { to_location_id: v })}
              error={errors[`lines.${i}.to_location_id`]}
            />
          )}
          <Group grow align="flex-end" gap="xs">
            {direction === 'in' ? (
              <>
                <TextInput
                  label="Lot number"
                  placeholder="Lot-tracked items"
                  value={l.lot_number}
                  onChange={(e) => patch(l.key, { lot_number: e.currentTarget.value })}
                  error={errors[`lines.${i}.lot_number`]}
                />
                <TextInput
                  label="Expires on"
                  type="date"
                  value={l.expires_on}
                  onChange={(e) => patch(l.key, { expires_on: e.currentTarget.value })}
                />
                <TextInput
                  label="Unit cost"
                  value={l.unit_cost}
                  onChange={(e) => patch(l.key, { unit_cost: e.currentTarget.value })}
                />
              </>
            ) : (
              <LotPicker
                label="Lot"
                itemId={l.item_id}
                value={l.lot_id}
                onChange={(v) => patch(l.key, { lot_id: v })}
                error={errors[`lines.${i}.lot_id`]}
              />
            )}
            <TextInput
              label="Serial numbers"
              placeholder="Serial-tracked items"
              value={l.serial_numbers}
              onChange={(e) => patch(l.key, { serial_numbers: e.currentTarget.value })}
              error={errors[`lines.${i}.serial_numbers`]}
            />
          </Group>
        </Stack>
      ))}
      <Button
        variant="subtle"
        size="xs"
        onClick={() => setLines([...lines, emptyLine()])}
        w="fit-content"
      >
        Add line
      </Button>
    </Stack>
  );
}

/** Compact two-column key/value table for detail headers. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <Table withRowBorders={false} verticalSpacing={2} fz="sm">
      <Table.Tbody>
        {rows.map(([k, v]) => (
          <Table.Tr key={k}>
            <Table.Td c="dimmed" w={180}>
              {k}
            </Table.Td>
            <Table.Td>{v}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** "Load more" for cursor-paged lists. */
export function LoadMore({
  query,
}: {
  query: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown };
}) {
  if (!query.hasNextPage) return null;
  return (
    <Button
      variant="subtle"
      loading={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}
    >
      Load more
    </Button>
  );
}

/**
 * Scan or type a code (item code, barcode / SKU / supplier code, lot or serial number) and press
 * Enter: one match opens it, several are listed to choose from.
 */
export function CodeLookup() {
  const [text, setText] = useState('');
  const [code, setCode] = useState('');
  const result = useLookup(code);
  const navigate = useNavigate();
  const matches = result.data?.code === code ? result.data.matches : [];
  type Match = (typeof matches)[number];
  const open = (m: Match) => {
    setText('');
    setCode('');
    if (m.serial_id)
      void navigate({ to: '/inventory/serials/$serialId', params: { serialId: m.serial_id } });
    else if (m.lot_id) void navigate({ to: '/inventory/lots/$lotId', params: { lotId: m.lot_id } });
    else void navigate({ to: '/inventory/items/$itemId', params: { itemId: m.item.id } });
  };
  // One match: open it straight away (a scanned barcode lands on its page).
  const only = matches.length === 1 ? matches[0] : undefined;
  useEffect(() => {
    if (only) open(only);
  }, [only]);
  return (
    <Popover
      opened={Boolean(code) && !result.isLoading && matches.length !== 1}
      onChange={(o) => !o && setCode('')}
      position="bottom-start"
      width={360}
    >
      <Popover.Target>
        <TextInput
          label="Find by code"
          placeholder="Scan or type, then Enter"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setCode(text.trim());
            if (e.key === 'Escape') setCode('');
          }}
          w={240}
        />
      </Popover.Target>
      <Popover.Dropdown p="xs">
        {result.error ? (
          <Text size="sm" c="red">
            {describeError(result.error)}
          </Text>
        ) : matches.length === 0 ? (
          <Text size="sm" c="dimmed">
            Nothing has the code “{code}”.
          </Text>
        ) : (
          <Stack gap={4}>
            {matches.map((m) => (
              <Button
                key={`${m.kind}-${m.serial_id ?? m.lot_id ?? m.item.id}`}
                variant="subtle"
                size="compact-sm"
                justify="flex-start"
                onClick={() => open(m)}
              >
                {label(m.kind)} · {m.label}
              </Button>
            ))}
          </Stack>
        )}
      </Popover.Dropdown>
    </Popover>
  );
}
