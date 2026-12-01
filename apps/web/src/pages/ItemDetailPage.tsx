import { useEffect } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Anchor,
  Button,
  Card,
  Group,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { ProcurementType, type Item } from '@mom/contracts';
import { ApiError, describeError } from '../api/client';
import { useItem, useItemAction, useUpdateItem } from '../api/hooks';
import { hasPermission, useSession } from '../api/session';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { applyServerErrors, notifyError, notifySuccess } from '../lib/forms';
import { diffItem, type ItemEdit } from '../lib/item-diff';
import {
  ITEM_TYPE_LABELS,
  PROCUREMENT_LABELS,
  TRACKING_LABELS,
  formatDateTime,
  options,
} from '../lib/labels';

const EditForm = z.object({
  name: z.string().trim().min(1, 'Required').max(200),
  description: z.string().max(4000),
  procurement: ProcurementType,
  shelf_life_days: z.number().int().positive().nullable(),
});
type EditForm = ItemEdit;

const toForm = (item: Item): EditForm => ({
  name: item.name,
  description: item.description ?? '',
  procurement: item.procurement,
  shelf_life_days: item.shelf_life_days,
});

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {label}
      </Text>
      <Text>{children}</Text>
    </div>
  );
}

function EditCard({ item, canEdit }: { item: Item; canEdit: boolean }) {
  const update = useUpdateItem();
  const queryClient = useQueryClient();
  const form = useForm<EditForm>({ resolver: zodResolver(EditForm), defaultValues: toForm(item) });
  useEffect(() => form.reset(toForm(item)), [item, form]);
  const errors = form.formState.errors;
  const frozen = item.status === 'obsolete' || !canEdit;

  const submit = form.handleSubmit(async (values) => {
    const changes = diffItem(item, values);
    if (Object.keys(changes).length === 1 && changes.clear?.length === 0) return;
    try {
      await update.mutateAsync({ item, changes });
      notifySuccess('Saved');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') {
        notifyError(describeError(error));
        void queryClient.invalidateQueries({ queryKey: ['item'] });
        return;
      }
      applyServerErrors(error, form.setError, Object.keys(EditForm.shape));
    }
  });

  return (
    <Card withBorder component="form" onSubmit={submit}>
      <Stack>
        <Title order={4}>Details</Title>
        {item.status === 'obsolete' && (
          <Text size="sm" c="dimmed">
            Obsolete items are read-only.
          </Text>
        )}
        <TextInput
          label="Name"
          disabled={frozen}
          {...form.register('name')}
          error={errors.name?.message}
        />
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <Controller
            control={form.control}
            name="procurement"
            render={({ field }) => (
              <Select
                label="Procurement"
                disabled={frozen}
                data={options(PROCUREMENT_LABELS)}
                value={field.value}
                onChange={(v) => field.onChange(v)}
                allowDeselect={false}
                error={errors.procurement?.message}
              />
            )}
          />
          <Controller
            control={form.control}
            name="shelf_life_days"
            render={({ field }) => (
              <NumberInput
                label="Shelf life (days)"
                disabled={frozen}
                min={1}
                allowDecimal={false}
                value={field.value ?? ''}
                onChange={(v) => field.onChange(typeof v === 'number' ? v : null)}
                error={errors.shelf_life_days?.message}
              />
            )}
          />
        </SimpleGrid>
        <Textarea
          label="Description"
          disabled={frozen}
          autosize
          minRows={3}
          {...form.register('description')}
          error={errors.description?.message}
        />
        {!frozen && (
          <Group justify="flex-end">
            <Button
              variant="default"
              onClick={() => form.reset(toForm(item))}
              disabled={!form.formState.isDirty}
            >
              Discard
            </Button>
            <Button type="submit" loading={update.isPending} disabled={!form.formState.isDirty}>
              Save changes
            </Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}

export function ItemDetailPage() {
  const { itemId } = useParams({ from: '/items/$itemId' });
  const navigate = useNavigate();
  const session = useSession();
  const item = useItem(itemId);
  const action = useItemAction();
  const canEdit = hasPermission(session, 'product_definition.item.update');

  return (
    <Stack maw={960}>
      <Anchor size="sm" onClick={() => void navigate({ to: '/items' })}>
        ← Items
      </Anchor>
      <QueryState isLoading={item.isLoading} error={item.error}>
        {item.data && (
          <>
            <Group justify="space-between" align="flex-start">
              <div>
                <Group gap="sm">
                  <Title order={2} ff="monospace">
                    {item.data.code}
                  </Title>
                  <StatusBadge status={item.data.status} />
                </Group>
                <Text c="dimmed">{item.data.name}</Text>
              </div>
              {canEdit && (
                <LifecycleActions
                  entityLabel={`item ${item.data.code}`}
                  actions={item.data.allowed_actions}
                  loading={action.isPending}
                  onRun={async (name, reason) => {
                    try {
                      const updated = await action.mutateAsync({
                        item: item.data!,
                        action: name,
                        reason,
                      });
                      notifySuccess(`Item is now ${updated.status}`);
                    } catch (error) {
                      notifyError(describeError(error));
                      throw error;
                    }
                  }}
                />
              )}
            </Group>
            <Card withBorder>
              <SimpleGrid cols={{ base: 2, sm: 4 }}>
                <Field label="Type">{ITEM_TYPE_LABELS[item.data.item_type]}</Field>
                <Field label="Base unit">{item.data.base_uom}</Field>
                <Field label="Tracking">{TRACKING_LABELS[item.data.tracking]}</Field>
                <Field label="Version">{item.data.version}</Field>
                <Field label="Created">{formatDateTime(item.data.created_at)}</Field>
                <Field label="Updated">{formatDateTime(item.data.updated_at)}</Field>
              </SimpleGrid>
            </Card>
            <EditCard item={item.data} canEdit={canEdit} />
          </>
        )}
      </QueryState>
    </Stack>
  );
}
