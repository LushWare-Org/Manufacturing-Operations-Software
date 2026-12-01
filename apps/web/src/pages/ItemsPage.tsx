import { useState } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Button,
  Group,
  Modal,
  NumberInput,
  Select,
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
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { ItemStatus, ItemType, ProcurementType, TrackingMode } from '@mom/contracts';
import { useCreateItem, useItems } from '../api/hooks';
import { hasPermission, useSession } from '../api/session';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { applyServerErrors, blankToUndefined, notifySuccess } from '../lib/forms';
import { ITEM_TYPE_LABELS, PROCUREMENT_LABELS, TRACKING_LABELS, options } from '../lib/labels';

const ItemForm = z.object({
  code: z
    .string()
    .trim()
    .min(1, 'Required')
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "Letters, digits, '.', '_', '/' and '-'"),
  name: z.string().trim().min(1, 'Required').max(200),
  item_type: ItemType,
  base_uom: z
    .string()
    .trim()
    .min(1, 'Required')
    .max(10)
    .regex(/^[A-Za-z0-9]+$/, 'Letters and digits, e.g. EA, KG, M'),
  tracking: TrackingMode,
  procurement: ProcurementType.nullable(),
  shelf_life_days: z.number().int().positive().nullable(),
  description: z.string().max(4000),
});
type ItemForm = z.infer<typeof ItemForm>;
const FIELDS = Object.keys(ItemForm.shape);

function CreateItemModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const create = useCreateItem();
  const navigate = useNavigate();
  const form = useForm<ItemForm>({
    resolver: zodResolver(ItemForm),
    defaultValues: {
      code: '',
      name: '',
      item_type: 'component',
      base_uom: 'EA',
      tracking: 'none',
      procurement: null,
      shelf_life_days: null,
      description: '',
    },
  });
  const errors = form.formState.errors;

  const submit = form.handleSubmit(async (values) => {
    try {
      const item = await create.mutateAsync({
        ...values,
        base_uom: values.base_uom.toUpperCase(),
        description: blankToUndefined(values.description),
      });
      notifySuccess(`Item ${item.code} created`);
      form.reset();
      onClose();
      void navigate({ to: '/items/$itemId', params: { itemId: item.id } });
    } catch (error) {
      applyServerErrors(error, form.setError, FIELDS);
    }
  });

  return (
    <Modal opened={opened} onClose={onClose} title="New item" size="lg" centered>
      <Stack component="form" onSubmit={submit}>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput
            label="Code"
            placeholder="BRK-100"
            {...form.register('code')}
            error={errors.code?.message}
            data-autofocus
          />
          <TextInput
            label="Base unit"
            placeholder="EA"
            {...form.register('base_uom')}
            error={errors.base_uom?.message}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="Steel bracket, powder coated"
          {...form.register('name')}
          error={errors.name?.message}
        />
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          <Controller
            control={form.control}
            name="item_type"
            render={({ field }) => (
              <Select
                label="Type"
                data={options(ITEM_TYPE_LABELS)}
                value={field.value}
                onChange={(v) => field.onChange(v)}
                allowDeselect={false}
                error={errors.item_type?.message}
              />
            )}
          />
          <Controller
            control={form.control}
            name="tracking"
            render={({ field }) => (
              <Select
                label="Tracking"
                data={options(TRACKING_LABELS)}
                value={field.value}
                onChange={(v) => field.onChange(v)}
                allowDeselect={false}
                error={errors.tracking?.message}
              />
            )}
          />
          <Controller
            control={form.control}
            name="procurement"
            render={({ field }) => (
              <Select
                label="Procurement"
                placeholder="From type"
                data={options(PROCUREMENT_LABELS)}
                value={field.value}
                onChange={(v) => field.onChange(v)}
                clearable
                error={errors.procurement?.message}
              />
            )}
          />
        </SimpleGrid>
        <Controller
          control={form.control}
          name="shelf_life_days"
          render={({ field }) => (
            <NumberInput
              label="Shelf life (days)"
              description="Needs lot or serial tracking: expiry is tracked per lot"
              min={1}
              allowDecimal={false}
              value={field.value ?? ''}
              onChange={(v) => field.onChange(typeof v === 'number' ? v : null)}
              error={errors.shelf_life_days?.message}
            />
          )}
        />
        <Textarea
          label="Description"
          autosize
          minRows={2}
          {...form.register('description')}
          error={errors.description?.message}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.isPending}>
            Create item
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function ItemsPage() {
  const session = useSession();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 300);
  const [itemType, setItemType] = useState<ItemType | null>(null);
  const [status, setStatus] = useState<ItemStatus | null>(null);
  const [creating, setCreating] = useState(false);
  const items = useItems({ q, itemType, status });
  const rows = items.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Items</Title>
          <Text c="dimmed" size="sm">
            Everything you stock or make: materials, components, products, spares, tools.
          </Text>
        </div>
        {hasPermission(session, 'product_definition.item.create') && (
          <Button onClick={() => setCreating(true)}>New item</Button>
        )}
      </Group>
      <Group grow preventGrowOverflow={false} wrap="wrap">
        <TextInput
          placeholder="Search code or name"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          miw={200}
        />
        <Select
          placeholder="All types"
          data={options(ITEM_TYPE_LABELS)}
          value={itemType}
          onChange={(v) => setItemType(v as ItemType | null)}
          clearable
          miw={160}
        />
        <Select
          placeholder="All statuses"
          data={ItemStatus.options.map((s) => ({ value: s, label: s }))}
          value={status}
          onChange={(v) => setStatus(v as ItemStatus | null)}
          clearable
          miw={140}
        />
      </Group>
      <QueryState isLoading={items.isLoading} error={items.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No items match.</Text>
        ) : (
          <Table.ScrollContainer minWidth={720}>
            <Table highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Unit</Table.Th>
                  <Table.Th>Tracking</Table.Th>
                  <Table.Th>Status</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((item) => (
                  <Table.Tr
                    key={item.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({ to: '/items/$itemId', params: { itemId: item.id } })
                    }
                  >
                    <Table.Td ff="monospace">{item.code}</Table.Td>
                    <Table.Td>{item.name}</Table.Td>
                    <Table.Td>{ITEM_TYPE_LABELS[item.item_type]}</Table.Td>
                    <Table.Td>{item.base_uom}</Table.Td>
                    <Table.Td>{TRACKING_LABELS[item.tracking]}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={item.status} />
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
        {items.hasNextPage && (
          <Group justify="center">
            <Button
              variant="default"
              loading={items.isFetchingNextPage}
              onClick={() => void items.fetchNextPage()}
            >
              Load more
            </Button>
          </Group>
        )}
      </QueryState>
      <CreateItemModal opened={creating} onClose={() => setCreating(false)} />
    </Stack>
  );
}
