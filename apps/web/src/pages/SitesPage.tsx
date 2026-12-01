import { useMemo, useState } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { Button, Group, Modal, Select, Stack, Table, Text, TextInput, Title } from '@mantine/core';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import type { Site } from '@mom/contracts';
import { describeError } from '../api/client';
import { useCreateSite, useSiteAction, useSites } from '../api/hooks';
import { hasPermission, useSession } from '../api/session';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { applyServerErrors, notifyError, notifySuccess } from '../lib/forms';

const SiteForm = z.object({
  code: z
    .string()
    .trim()
    .min(1, 'Required')
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Letters, digits, '.', '_' and '-'"),
  name: z.string().trim().min(1, 'Required').max(200),
  time_zone: z.string().min(1, 'Required'),
});
type SiteForm = z.infer<typeof SiteForm>;

function CreateSiteModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const create = useCreateSite();
  const timeZones = useMemo(() => Intl.supportedValuesOf('timeZone'), []);
  const form = useForm<SiteForm>({
    resolver: zodResolver(SiteForm),
    defaultValues: {
      code: '',
      name: '',
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
  const submit = form.handleSubmit(async (values) => {
    try {
      const site = await create.mutateAsync(values);
      notifySuccess(`Site ${site.code} created`);
      form.reset();
      onClose();
    } catch (error) {
      applyServerErrors(error, form.setError, ['code', 'name', 'time_zone']);
    }
  });
  const errors = form.formState.errors;
  return (
    <Modal opened={opened} onClose={onClose} title="New site" centered>
      <Stack component="form" onSubmit={submit}>
        <TextInput
          label="Code"
          placeholder="PLANT-01"
          {...form.register('code')}
          error={errors.code?.message}
          data-autofocus
        />
        <TextInput
          label="Name"
          placeholder="Colombo fabrication plant"
          {...form.register('name')}
          error={errors.name?.message}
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
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.isPending}>
            Create site
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function SitesPage() {
  const session = useSession();
  const sites = useSites();
  const action = useSiteAction();
  const [creating, setCreating] = useState(false);
  const canManage = hasPermission(session, 'organization.site.create');

  const runAction = async (site: Site, name: Site['allowed_actions'][number], reason?: string) => {
    try {
      const updated = await action.mutateAsync({ site, action: name, reason });
      notifySuccess(`Site ${updated.code} is now ${updated.status}`);
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Sites</Title>
          <Text c="dimmed" size="sm">
            Plants and factories. Every operational record belongs to a site.
          </Text>
        </div>
        {canManage && <Button onClick={() => setCreating(true)}>New site</Button>}
      </Group>
      <QueryState isLoading={sites.isLoading} error={sites.error}>
        {sites.data?.length === 0 ? (
          <Text c="dimmed">No sites yet.</Text>
        ) : (
          <Table.ScrollContainer minWidth={640}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Time zone</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {sites.data?.map((site) => (
                  <Table.Tr key={site.id}>
                    <Table.Td ff="monospace">{site.code}</Table.Td>
                    <Table.Td>{site.name}</Table.Td>
                    <Table.Td>{site.time_zone}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={site.status} />
                    </Table.Td>
                    <Table.Td>
                      {canManage && (
                        <LifecycleActions
                          size="xs"
                          entityLabel={`site ${site.code}`}
                          actions={site.allowed_actions}
                          loading={action.isPending}
                          onRun={(name, reason) => runAction(site, name, reason)}
                        />
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
      </QueryState>
      <CreateSiteModal opened={creating} onClose={() => setCreating(false)} />
    </Stack>
  );
}
