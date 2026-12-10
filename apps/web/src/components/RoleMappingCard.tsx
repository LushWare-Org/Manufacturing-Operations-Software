/**
 * Role mapping (docs/DEV_SECTIONS/J §13.3): the role codes workflows use (from templates such as
 * factory_manager) mapped to the roles the organization actually gives its people. A mapped code
 * resolves to everyone holding one of the target roles, in the plant where they hold it.
 */
import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  MultiSelect,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
} from '@mantine/core';
import type { WfRoleMapping } from '@mom/contracts';
import { describeError } from '../api/client';
import { useWfRoleMappings } from '../api/workflow';
import { QueryState } from './QueryState';
import { useWfRun } from './WorkflowParts';

type Editing = { mapping?: WfRoleMapping; roleCode?: string } | null;

export function RoleMappingCard({ canManage }: { canManage: boolean }) {
  const overview = useWfRoleMappings();
  const { run } = useWfRun();
  const [editing, setEditing] = useState<Editing>(null);
  const data = overview.data;
  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <div>
          <Text fw={600}>Role mapping</Text>
          <Text size="xs" c="dimmed">
            Map the role codes used by workflows and templates to the roles your people hold.
          </Text>
        </div>
        {canManage && (
          <Button size="xs" onClick={() => setEditing({})}>
            Add mapping
          </Button>
        )}
      </Group>
      <QueryState isLoading={overview.isLoading} error={overview.error}>
        {data && (
          <Stack gap="sm">
            {data.unresolved.length > 0 && (
              <Alert color="yellow" title="Roles nobody holds yet">
                <Stack gap={6}>
                  {data.unresolved.map((u) => (
                    <Group key={u.role_code} justify="space-between" wrap="nowrap">
                      <Text size="sm">
                        <Text span ff="monospace" fw={600}>
                          {u.role_code}
                        </Text>{' '}
                        used by {u.definitions.map((d) => d.name).join(', ')}
                      </Text>
                      {canManage && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          onClick={() => setEditing({ roleCode: u.role_code })}
                        >
                          Map
                        </Button>
                      )}
                    </Group>
                  ))}
                </Stack>
              </Alert>
            )}
            {data.items.length === 0 ? (
              <Text size="sm" c="dimmed">
                No mappings: workflows route only to the roles people hold under the same code.
              </Text>
            ) : (
              <Table highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Workflow role</Table.Th>
                    <Table.Th>Resolves to</Table.Th>
                    <Table.Th>People</Table.Th>
                    <Table.Th>Note</Table.Th>
                    <Table.Th />
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {data.items.map((m) => (
                    <Table.Tr key={m.id}>
                      <Table.Td ff="monospace">{m.role_code}</Table.Td>
                      <Table.Td>
                        <Group gap={4}>
                          {m.maps_to.map((r) => (
                            <Badge key={r} variant="light" tt="none">
                              {r}
                            </Badge>
                          ))}
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        {m.holder_count === 0 ? (
                          <Badge color="red" variant="light">
                            nobody
                          </Badge>
                        ) : (
                          m.holder_count
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Text size="xs" c="dimmed">
                          {m.description ?? ''}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        {canManage && (
                          <Group gap={4} justify="flex-end" wrap="nowrap">
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              onClick={() => setEditing({ mapping: m })}
                            >
                              Edit
                            </Button>
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              color="red"
                              onClick={() =>
                                void run(
                                  {
                                    path: `/role-mappings/${encodeURIComponent(m.role_code)}`,
                                    method: 'DELETE',
                                    version: m.version,
                                  },
                                  `Mapping of ${m.role_code} removed`,
                                ).catch(() => undefined)
                              }
                            >
                              Remove
                            </Button>
                          </Group>
                        )}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Stack>
        )}
      </QueryState>
      {editing && data && (
        <MappingModal
          mapping={editing.mapping}
          roleCode={editing.roleCode}
          heldRoles={data.held_roles}
          onClose={() => setEditing(null)}
        />
      )}
    </Card>
  );
}

function MappingModal({
  mapping,
  roleCode,
  heldRoles,
  onClose,
}: {
  mapping?: WfRoleMapping;
  roleCode?: string;
  heldRoles: { role_code: string; role_name: string | null; holders: number }[];
  onClose: () => void;
}) {
  const { submit, isPending } = useWfRun();
  const [code, setCode] = useState(mapping?.role_code ?? roleCode ?? '');
  const [targets, setTargets] = useState<string[]>(mapping?.maps_to ?? []);
  const [description, setDescription] = useState(mapping?.description ?? '');
  const [error, setError] = useState<string | null>(null);
  // Mapped codes stay selectable when nobody holds them any more.
  const options = [
    ...heldRoles.map((r) => ({
      value: r.role_code,
      label: `${r.role_name ?? r.role_code} (${r.role_code}) · ${r.holders} ${r.holders === 1 ? 'person' : 'people'}`,
    })),
    ...targets
      .filter((t) => !heldRoles.some((r) => r.role_code === t))
      .map((t) => ({ value: t, label: `${t} · nobody` })),
  ].filter((o) => o.value !== code);
  const save = async () => {
    setError(null);
    try {
      await submit(
        {
          path: '/role-mappings',
          method: 'PUT',
          body: { role_code: code.trim(), maps_to: targets, description: description || null },
          version: mapping?.version,
        },
        `${code.trim()} mapped`,
      );
      onClose();
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={mapping ? `Mapping of ${mapping.role_code}` : 'Map a workflow role'}
      centered
    >
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <TextInput
          label="Workflow role code"
          description="As used in workflow steps, e.g. factory_manager"
          required
          disabled={Boolean(mapping || roleCode)}
          value={code}
          onChange={(e) => setCode(e.currentTarget.value.toLowerCase())}
        />
        <MultiSelect
          label="Resolves to the organization's roles"
          description="Anyone holding one of these roles in the request's plant (or organization-wide) is an approver."
          required
          searchable
          data={options}
          value={targets}
          onChange={setTargets}
          maxValues={20}
        />
        <Textarea
          label="Note"
          autosize
          minRows={2}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={isPending}
            disabled={!code.trim() || targets.length === 0}
            onClick={() => void save()}
          >
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
