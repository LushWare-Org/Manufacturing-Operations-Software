/** Plants (sites): list, create, edit, activate/deactivate. */
import { useEffect, useMemo, useState } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Button,
  Divider,
  Group,
  Modal,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { SITE_TYPES, type AddressView, type Site, type SiteType } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useCreateSite, useSiteAction, useSites } from '../api/hooks';
import { useUpdateSite } from '../api/platform';
import { AddressFields, EMPTY_ADDRESS, nullifyBlanks } from '../components/FormParts';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { applyServerErrors, notifyError, notifySuccess } from '../lib/forms';
import { options } from '../lib/labels';

const SiteForm = z.object({
  code: z
    .string()
    .trim()
    .min(1, 'Required')
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Letters, digits, '.', '_' and '-'"),
  name: z.string().trim().min(1, 'Required').max(200),
  site_type: z.enum(Object.keys(SITE_TYPES) as [SiteType]),
  time_zone: z.string().min(1, 'Required'),
  description: z.string().max(2000).nullable(),
  email: z.string().max(254).nullable(),
  phone: z.string().max(40).nullable(),
  address: z.custom<AddressView>(),
});
type SiteForm = z.infer<typeof SiteForm>;
const FIELDS = ['code', 'name', 'site_type', 'time_zone', 'description', 'email', 'phone'] as const;

const blank = (): SiteForm => ({
  code: '',
  name: '',
  site_type: 'plant',
  time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  description: null,
  email: null,
  phone: null,
  address: EMPTY_ADDRESS,
});

const valuesOf = (s: Site): SiteForm => ({
  code: s.code,
  name: s.name,
  site_type: s.site_type,
  time_zone: s.time_zone,
  description: s.description,
  email: s.email,
  phone: s.phone,
  address: s.address,
});

function SiteModal({
  site,
  opened,
  onClose,
}: {
  site: Site | null;
  opened: boolean;
  onClose: () => void;
}) {
  const create = useCreateSite();
  const update = useUpdateSite();
  const timeZones = useMemo(() => Intl.supportedValuesOf('timeZone'), []);
  const form = useForm<SiteForm>({ resolver: zodResolver(SiteForm), defaultValues: blank() });
  useEffect(() => form.reset(site ? valuesOf(site) : blank()), [site, opened, form]);

  const submit = form.handleSubmit(async (values) => {
    const details = {
      ...nullifyBlanks({
        description: values.description,
        email: values.email,
        phone: values.phone,
      }),
      name: values.name,
      site_type: values.site_type,
      time_zone: values.time_zone,
      address: nullifyBlanks(values.address),
    };
    try {
      if (site) {
        await update.mutateAsync({ site, changes: details });
        notifySuccess(`Plant ${site.code} saved`);
      } else {
        const created = await create.mutateAsync({ ...details, code: values.code });
        notifySuccess(`Plant ${created.code} created`);
      }
      onClose();
    } catch (error) {
      applyServerErrors(error, form.setError, FIELDS);
    }
  });
  const errors = form.formState.errors;
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={site ? `Edit ${site.code}` : 'New plant'}
      size="lg"
      centered
    >
      <Stack component="form" onSubmit={submit}>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput
            label="Code"
            placeholder="PLANT-01"
            disabled={Boolean(site)}
            {...form.register('code')}
            error={errors.code?.message}
            data-autofocus
          />
          <TextInput label="Name" {...form.register('name')} error={errors.name?.message} />
          <Controller
            control={form.control}
            name="site_type"
            render={({ field }) => (
              <Select
                label="Type"
                data={options(SITE_TYPES)}
                value={field.value}
                onChange={(v) => field.onChange(v ?? 'plant')}
              />
            )}
          />
          <Controller
            control={form.control}
            name="time_zone"
            render={({ field }) => (
              <Select
                label="Time zone"
                description="Shifts and calendars use the plant's local time"
                data={timeZones}
                searchable
                value={field.value}
                onChange={(v) => field.onChange(v ?? '')}
                error={errors.time_zone?.message}
              />
            )}
          />
          <TextInput label="Email" {...form.register('email')} error={errors.email?.message} />
          <TextInput label="Phone" {...form.register('phone')} error={errors.phone?.message} />
        </SimpleGrid>
        <Textarea label="Description" autosize minRows={2} {...form.register('description')} />
        <Divider label="Address" labelPosition="left" />
        <AddressFields register={form.register} prefix="address" />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.isPending || update.isPending}>
            {site ? 'Save' : 'Create plant'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function SitesPage() {
  const access = useAccess();
  const sites = useSites();
  const action = useSiteAction();
  const [editing, setEditing] = useState<Site | null | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  // Plants are few and already cached for the pickers, so filtering happens here.
  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (sites.data ?? []).filter(
      (s) =>
        (!statusFilter || s.status === statusFilter) &&
        (!typeFilter || s.site_type === typeFilter) &&
        (!term ||
          [s.code, s.name, s.address.city ?? ''].some((v) => v.toLowerCase().includes(term))),
    );
  }, [sites.data, search, statusFilter, typeFilter]);
  const filtering = Boolean(search.trim() || statusFilter || typeFilter);

  const runAction = async (site: Site, name: Site['allowed_actions'][number], reason?: string) => {
    try {
      const updated = await action.mutateAsync({ site, action: name, reason });
      notifySuccess(`Plant ${updated.code} is now ${updated.status}`);
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Plants</Title>
          <Text c="dimmed" size="sm">
            Plants, warehouses and offices. Operational records belong to a plant.
          </Text>
        </div>
        {access.can('organization.site.create') && (
          <Button onClick={() => setEditing(null)}>New plant</Button>
        )}
      </Group>
      {(sites.data?.length ?? 0) > 0 && (
        <Group gap="sm" align="flex-end">
          <TextInput
            label="Search"
            placeholder="Code, name or city"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            w={240}
          />
          <Select
            label="Type"
            placeholder="All types"
            data={options(SITE_TYPES)}
            value={typeFilter}
            onChange={setTypeFilter}
            clearable
            w={200}
          />
          <Select
            label="Status"
            placeholder="All statuses"
            data={[
              { value: 'active', label: 'Active' },
              { value: 'inactive', label: 'Inactive' },
            ]}
            value={statusFilter}
            onChange={setStatusFilter}
            clearable
            w={160}
          />
          {filtering && (
            <Button
              variant="subtle"
              onClick={() => {
                setSearch('');
                setStatusFilter(null);
                setTypeFilter(null);
              }}
            >
              Clear filters
            </Button>
          )}
        </Group>
      )}
      <QueryState isLoading={sites.isLoading} error={sites.error}>
        {sites.data?.length === 0 ? (
          <Text c="dimmed">No plants yet.</Text>
        ) : visible.length === 0 ? (
          <Text c="dimmed">No plants match these filters.</Text>
        ) : (
          <Table.ScrollContainer minWidth={720}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>City</Table.Th>
                  <Table.Th>Time zone</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {visible.map((site) => (
                  <Table.Tr key={site.id}>
                    <Table.Td ff="monospace">{site.code}</Table.Td>
                    <Table.Td>{site.name}</Table.Td>
                    <Table.Td>{SITE_TYPES[site.site_type]}</Table.Td>
                    <Table.Td>{site.address.city ?? '—'}</Table.Td>
                    <Table.Td>{site.time_zone}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={site.status} />
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap" justify="flex-end">
                        {access.can('organization.site.update', site.id) && (
                          <Button size="xs" variant="default" onClick={() => setEditing(site)}>
                            Edit
                          </Button>
                        )}
                        {access.can('organization.site.change_status', site.id) && (
                          <LifecycleActions
                            size="xs"
                            entityLabel={`plant ${site.code}`}
                            actions={site.allowed_actions}
                            loading={action.isPending}
                            onRun={(name, reason) => runAction(site, name, reason)}
                          />
                        )}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      <SiteModal
        site={editing ?? null}
        opened={editing !== undefined}
        onClose={() => setEditing(undefined)}
      />
    </Stack>
  );
}
