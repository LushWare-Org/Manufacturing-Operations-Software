/** Searchable pickers for master data used by the production screens. */
import { useState } from 'react';
import { Select, type SelectProps } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import type { Item } from '@mom/contracts';
import { useItems, useSites } from '../api/hooks';
import {
  useProductionLines,
  useProductionOrders,
  useWorkCenters,
  useWorkstations,
} from '../api/production';

type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Active items, searched on the server by code or name. */
export function ItemPicker({
  value,
  onChange,
  onItem,
  ...props
}: PickerProps & { onItem?: (item: Item | null) => void }) {
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 250);
  const items = useItems({ q, status: 'active' });
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Select
      searchable
      clearable
      placeholder="Search code or name"
      nothingFoundMessage={items.isLoading ? 'Loading…' : 'No active item matches'}
      {...props}
      data={rows.map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` }))}
      value={value}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ options }) => options}
      onChange={(v) => {
        onChange(v);
        onItem?.(rows.find((i) => i.id === v) ?? null);
      }}
    />
  );
}

export function PlantPicker(props: PickerProps) {
  const sites = useSites();
  return (
    <Select
      placeholder="Choose plant"
      {...props}
      data={(sites.data ?? [])
        .filter((s) => s.status === 'active')
        .map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
    />
  );
}

/** Orders that can still take material (not closed, cancelled or rejected). */
const OPEN_ORDER_STATUSES = [
  'draft',
  'confirmed',
  'planned',
  'released',
  'in_progress',
  'on_hold',
  'completed',
];

/**
 * Production orders of a plant, searched by number on the server: those still open, unless other
 * statuses are given.
 */
export function ProductionOrderPicker({
  siteId,
  statuses = OPEN_ORDER_STATUSES,
  ...props
}: PickerProps & { siteId?: string | null; statuses?: string[] }) {
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 250);
  // After a pick the search box shows the option label: don't search for that.
  const orders = useProductionOrders({
    siteId,
    statuses,
    q: q.includes(' · ') ? '' : q,
  });
  return (
    <Select
      searchable
      clearable
      placeholder="Search order number"
      nothingFoundMessage={orders.isLoading ? 'Loading…' : 'No order matches'}
      {...props}
      data={(orders.data?.items ?? []).map((o) => ({
        value: o.id,
        label: `${o.order_number} · ${o.item.code} · ${o.status.replaceAll('_', ' ')}`,
      }))}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ options }) => options}
    />
  );
}

export function WorkCenterPicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const centers = useWorkCenters(siteId);
  return (
    <Select
      placeholder="Choose work center"
      searchable
      {...props}
      data={(centers.data ?? [])
        .filter((c) => c.status === 'active')
        .map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

export function WorkstationPicker({
  siteId,
  workCenterId,
  ...props
}: PickerProps & { siteId?: string | null; workCenterId?: string | null }) {
  const stations = useWorkstations({ siteId, workCenterId });
  return (
    <Select
      placeholder="Any workstation"
      clearable
      searchable
      {...props}
      data={(stations.data ?? [])
        .filter((s) => s.status === 'active')
        .map((s) => ({
          value: s.id,
          label: `${s.code} · ${s.name}${s.availability === 'available' ? '' : ` (${s.availability})`}`,
        }))}
    />
  );
}

export function ProductionLinePicker({
  siteId,
  ...props
}: PickerProps & { siteId?: string | null }) {
  const lines = useProductionLines(siteId);
  return (
    <Select
      placeholder="No production line"
      clearable
      searchable
      {...props}
      data={(lines.data ?? [])
        .filter((l) => l.status === 'active' || l.id === props.value)
        .map((l) => ({ value: l.id, label: `${l.code} · ${l.name}` }))}
    />
  );
}
