import { zodResolver } from '@hookform/resolvers/zod';
import {
  Alert,
  Button,
  Card,
  Code,
  Group,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { setSession, useSession } from '../api/session';
import { notifySuccess } from '../lib/forms';

const ROLES = [
  { value: 'tenant_admin', label: 'Tenant admin (everything)' },
  { value: 'process_engineer', label: 'Process engineer (items)' },
  { value: 'plant_manager', label: 'Plant manager (read + approve)' },
  { value: 'viewer', label: 'Viewer (read only)' },
];

const Form = z.object({
  tenantId: z.uuid('Paste the tenant id printed by organization-admin'),
  user: z.string().trim().min(1, 'Required').max(100),
  roles: z.string().min(1),
});
type Form = z.infer<typeof Form>;

export function SettingsPage() {
  const session = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const form = useForm<Form>({ resolver: zodResolver(Form), defaultValues: session });

  const save = form.handleSubmit((values) => {
    setSession(values);
    queryClient.clear();
    notifySuccess('Connected');
    void navigate({ to: '/items' });
  });

  return (
    <Stack maw={640}>
      <Title order={2}>Settings</Title>
      <Alert color="blue" title="Development sign-in">
        <Text size="sm">
          Local services accept dev authentication. Create a tenant once, then paste its id here:
        </Text>
        <Code block mt="xs">
          pnpm --filter @mom/organization-service admin create-tenant --code DEMO --name "Demo"
        </Code>
        <Text size="sm" mt="xs">
          Production uses Keycloak (OIDC): the tenant and roles then come from the access token.
        </Text>
      </Alert>
      <Card withBorder component="form" onSubmit={save}>
        <Stack>
          <TextInput
            label="Tenant id"
            placeholder="01a2…"
            {...form.register('tenantId')}
            error={form.formState.errors.tenantId?.message}
          />
          <TextInput
            label="User name"
            description="Recorded in the audit log as the actor"
            {...form.register('user')}
            error={form.formState.errors.user?.message}
          />
          <Controller
            control={form.control}
            name="roles"
            render={({ field }) => (
              <Select
                label="Role"
                description="Try a viewer to see permission checks in action"
                data={ROLES}
                value={field.value}
                onChange={(v) => field.onChange(v ?? 'tenant_admin')}
                allowDeselect={false}
              />
            )}
          />
          <Group justify="flex-end">
            <Button type="submit">Connect</Button>
          </Group>
        </Stack>
      </Card>
    </Stack>
  );
}
