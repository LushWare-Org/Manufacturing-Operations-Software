/** Roles and the permission matrix. System roles are read-only; custom roles are editable. */
import { useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  Grid,
  Group,
  NavLink,
  Paper,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import type { Permission, Role } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useCreateRole,
  useDeleteRole,
  usePermissions,
  useRoles,
  useSaveRole,
} from '../api/platform';
import { QueryState } from '../components/QueryState';
import { notifyError, notifySuccess } from '../lib/forms';

/** Permissions grouped by "<module>.<resource>". */
function groupPermissions(permissions: Permission[]) {
  const groups = new Map<string, Permission[]>();
  for (const p of permissions) {
    const key = `${p.module} · ${p.resource}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups];
}

function RoleEditor({
  role,
  permissions,
  canManage,
  onSaved,
}: {
  role: Role | null;
  permissions: Permission[];
  canManage: boolean;
  onSaved: (role: Role | null) => void;
}) {
  const create = useCreateRole();
  const save = useSaveRole();
  const remove = useDeleteRole();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    setCode(role?.code ?? '');
    setName(role?.name ?? '');
    setDescription(role?.description ?? '');
    setSelected(new Set(role?.permissions ?? []));
  }, [role]);

  const readOnly = !canManage || Boolean(role?.is_system);
  const groups = useMemo(() => groupPermissions(permissions), [permissions]);
  const toggle = (code: string) => {
    const next = new Set(selected);
    if (next.has(code)) next.delete(code);
    else next.add(code);
    setSelected(next);
  };

  const submit = async () => {
    try {
      if (role) {
        onSaved(
          await save.mutateAsync({
            role,
            name,
            description: description || null,
            permissions: [...selected],
          }),
        );
      } else {
        onSaved(
          await create.mutateAsync({
            code,
            name,
            description: description || null,
            permissions: [...selected],
          }),
        );
      }
      notifySuccess('Role saved');
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  const del = async () => {
    if (!role) return;
    try {
      await remove.mutateAsync(role);
      notifySuccess(`Role ${role.name} deleted`);
      onSaved(null);
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Stack>
      <Group justify="space-between">
        <Title order={3}>{role ? role.name : 'New role'}</Title>
        {role?.is_system && <Badge variant="light">System role · read-only</Badge>}
      </Group>
      {role?.all_permissions ? (
        <Text>The Owner holds every permission, including ones added by future modules.</Text>
      ) : null}
      <Group grow>
        <TextInput
          label="Code"
          description="a-z, 0-9, _"
          value={code}
          disabled={Boolean(role)}
          onChange={(e) => setCode(e.currentTarget.value)}
        />
        <TextInput
          label="Name"
          value={name}
          disabled={readOnly}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </Group>
      <Textarea
        label="Description"
        autosize
        minRows={1}
        value={description}
        disabled={readOnly}
        onChange={(e) => setDescription(e.currentTarget.value)}
      />
      {!role?.all_permissions && (
        <Table verticalSpacing={4}>
          <Table.Tbody>
            {groups.map(([group, perms]) => (
              <Table.Tr key={group}>
                <Table.Td w={220}>
                  <Text size="sm" fw={500}>
                    {group}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Group gap="md">
                    {perms.map((p) => (
                      <Checkbox
                        key={p.code}
                        label={p.action}
                        title={`${p.description}${p.scope === 'site' ? ' (can be limited to a plant)' : ''}`}
                        checked={selected.has(p.code)}
                        disabled={readOnly}
                        onChange={() => toggle(p.code)}
                      />
                    ))}
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {!readOnly && (
        <Group justify="space-between">
          {role ? (
            <Button
              variant="light"
              color="red"
              onClick={() => void del()}
              loading={remove.isPending}
              disabled={role.member_count > 0}
              title={role.member_count > 0 ? 'Remove it from every member first' : undefined}
            >
              Delete role
            </Button>
          ) : (
            <span />
          )}
          <Button
            onClick={() => void submit()}
            loading={save.isPending || create.isPending}
            disabled={!name.trim() || !code.trim()}
          >
            {role ? 'Save role' : 'Create role'}
          </Button>
        </Group>
      )}
    </Stack>
  );
}

export function RolesPage() {
  const access = useAccess();
  const roles = useRoles();
  const permissions = usePermissions();
  const [selectedId, setSelectedId] = useState<string | 'new' | null>(null);
  const canManage = access.can('organization.role.manage');
  const selected = roles.data?.find((r) => r.id === selectedId) ?? null;
  useEffect(() => {
    if (selectedId === null && roles.data?.[0]) setSelectedId(roles.data[0].id);
  }, [roles.data, selectedId]);

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Roles & permissions</Title>
          <Text c="dimmed" size="sm">
            A role is a set of permissions. Assign roles to people organization-wide or for one
            plant.
          </Text>
        </div>
        {canManage && <Button onClick={() => setSelectedId('new')}>New role</Button>}
      </Group>
      <QueryState
        isLoading={roles.isLoading || permissions.isLoading}
        error={roles.error ?? permissions.error}
      >
        <Grid>
          <Grid.Col span={{ base: 12, md: 3 }}>
            <Paper withBorder p={4}>
              {roles.data?.map((r) => (
                <NavLink
                  key={r.id}
                  label={r.name}
                  description={`${r.member_count} member${r.member_count === 1 ? '' : 's'}${r.is_system ? ' · system' : ''}`}
                  active={r.id === selectedId}
                  onClick={() => setSelectedId(r.id)}
                />
              ))}
            </Paper>
          </Grid.Col>
          <Grid.Col span={{ base: 12, md: 9 }}>
            <Paper withBorder p="md">
              {(selected || selectedId === 'new') && (
                <RoleEditor
                  role={selectedId === 'new' ? null : selected}
                  permissions={permissions.data ?? []}
                  canManage={canManage}
                  onSaved={(role) => setSelectedId(role?.id ?? null)}
                />
              )}
            </Paper>
          </Grid.Col>
        </Grid>
      </QueryState>
    </Stack>
  );
}
