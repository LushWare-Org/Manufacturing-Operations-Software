/** My organizations, pending invitations, and creating a new organization. */
import { useState } from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  Badge,
  Button,
  Card,
  Group,
  Modal,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { describeError } from '../api/client';
import {
  useCreateOrganization,
  useMyInvitations,
  useMyOrganizations,
  useRespondToInvitation,
} from '../api/platform';
import { setSession, useSession } from '../api/session';
import { QueryState } from '../components/QueryState';
import { applyServerErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime } from '../lib/labels';

const OrgForm = z.object({
  code: z
    .string()
    .trim()
    .min(2, 'At least 2 characters')
    .max(40)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Letters, digits, '.', '_' and '-'"),
  name: z.string().trim().min(1, 'Required').max(200),
  time_zone: z.string().min(1, 'Required'),
  default_currency: z.string().regex(/^[A-Za-z]{3}$/, 'ISO 4217 code, e.g. USD'),
});
type OrgForm = z.infer<typeof OrgForm>;

function CreateOrganizationModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const create = useCreateOrganization();
  const choose = useChooseOrganization();
  const form = useForm<OrgForm>({
    resolver: zodResolver(OrgForm),
    defaultValues: {
      code: '',
      name: '',
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      default_currency: 'USD',
    },
  });
  const submit = form.handleSubmit(async (values) => {
    try {
      const org = await create.mutateAsync({
        ...values,
        default_currency: values.default_currency.toUpperCase(),
      });
      notifySuccess(`${org.name} created. You are its owner.`);
      form.reset();
      onClose();
      choose(org.id, '/organization');
    } catch (error) {
      applyServerErrors(error, form.setError, ['code', 'name', 'time_zone', 'default_currency']);
    }
  });
  const errors = form.formState.errors;
  return (
    <Modal opened={opened} onClose={onClose} title="New organization" centered>
      <Stack component="form" onSubmit={submit}>
        <TextInput
          label="Name"
          {...form.register('name')}
          error={errors.name?.message}
          data-autofocus
        />
        <TextInput
          label="Code"
          description="Short unique identifier, e.g. ACME"
          {...form.register('code')}
          error={errors.code?.message}
        />
        <Controller
          control={form.control}
          name="time_zone"
          render={({ field }) => (
            <Select
              label="Time zone"
              data={Intl.supportedValuesOf('timeZone')}
              searchable
              value={field.value}
              onChange={(v) => field.onChange(v ?? '')}
              error={errors.time_zone?.message}
            />
          )}
        />
        <TextInput
          label="Default currency"
          maxLength={3}
          {...form.register('default_currency')}
          error={errors.default_currency?.message}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.isPending}>
            Create organization
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Switch the active organization (clears cached data of the previous one). */
export function useChooseOrganization() {
  const client = useQueryClient();
  const navigate = useNavigate();
  return (organizationId: string, to = '/sites') => {
    setSession({ organizationId, siteId: '' });
    client.removeQueries({
      predicate: (q) =>
        !['me', 'my-organizations', 'my-invitations', 'notifications'].includes(
          String(q.queryKey[0]),
        ),
    });
    void navigate({ to });
  };
}

export function OrganizationsPage() {
  const session = useSession();
  const organizations = useMyOrganizations();
  const invitations = useMyInvitations();
  const respond = useRespondToInvitation();
  const choose = useChooseOrganization();
  const [creating, setCreating] = useState(false);

  const answer = async (id: string, value: 'accept' | 'decline') => {
    try {
      const result = await respond.mutateAsync({ id, answer: value });
      if (value === 'accept') {
        notifySuccess('Invitation accepted');
        choose(result.organization_id);
      } else notifySuccess('Invitation declined');
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Organizations</Title>
          <Text c="dimmed" size="sm">
            Choose the organization to work in, or create a new one.
          </Text>
        </div>
        <Button onClick={() => setCreating(true)}>New organization</Button>
      </Group>

      {(invitations.data?.length ?? 0) > 0 && (
        <Stack gap="xs">
          <Title order={4}>Invitations</Title>
          {invitations.data!.map((inv) => (
            <Card key={inv.id} withBorder>
              <Group justify="space-between" wrap="nowrap">
                <div>
                  <Text fw={600}>{inv.organization_name}</Text>
                  <Text size="sm" c="dimmed">
                    {inv.invited_by_name
                      ? `${inv.invited_by_name} invited you`
                      : 'You were invited'}{' '}
                    as {inv.role_name}
                    {inv.site_id ? ' for one plant' : ''} · expires {formatDateTime(inv.expires_at)}
                  </Text>
                  {inv.message && <Text size="sm">“{inv.message}”</Text>}
                </div>
                <Group gap="xs" wrap="nowrap">
                  <Button
                    variant="default"
                    onClick={() => void answer(inv.id, 'decline')}
                    disabled={respond.isPending}
                  >
                    Decline
                  </Button>
                  <Button onClick={() => void answer(inv.id, 'accept')} loading={respond.isPending}>
                    Accept
                  </Button>
                </Group>
              </Group>
            </Card>
          ))}
        </Stack>
      )}

      <QueryState isLoading={organizations.isLoading} error={organizations.error}>
        {organizations.data?.length === 0 ? (
          <Card withBorder>
            <Text>You are not a member of any organization yet.</Text>
            <Text size="sm" c="dimmed">
              Create one, or ask an administrator to invite {session.user?.email}.
            </Text>
          </Card>
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }}>
            {organizations.data?.map((org) => (
              <Card key={org.id} withBorder>
                <Stack gap="xs">
                  <Group justify="space-between">
                    <Text fw={600}>{org.name}</Text>
                    {org.id === session.organizationId && <Badge variant="light">Current</Badge>}
                  </Group>
                  <Text size="sm" c="dimmed" ff="monospace">
                    {org.code}
                  </Text>
                  <Text size="sm">{org.roles.join(', ') || 'No role'}</Text>
                  {org.status !== 'active' || org.membership_status !== 'active' ? (
                    <Badge color="orange" variant="light">
                      {org.status !== 'active' ? 'Organization suspended' : 'Membership suspended'}
                    </Badge>
                  ) : (
                    <Button variant="light" onClick={() => choose(org.id)}>
                      Open
                    </Button>
                  )}
                </Stack>
              </Card>
            ))}
          </SimpleGrid>
        )}
      </QueryState>
      <CreateOrganizationModal opened={creating} onClose={() => setCreating(false)} />
    </Stack>
  );
}
