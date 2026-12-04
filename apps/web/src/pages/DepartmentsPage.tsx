/** Departments: an organization-wide or per-plant hierarchy. */
import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Group,
  Modal,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import type { Department } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSites } from '../api/hooks';
import {
  useCreateDepartment,
  useDepartmentAction,
  useDepartments,
  useUpdateDepartment,
} from '../api/platform';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { notifyError, notifySuccess } from '../lib/forms';

interface Row {
  department: Department;
  depth: number;
}

/** Depth-first order so children follow their parent. */
function tree(departments: Department[]): Row[] {
  const byParent = new Map<string | null, Department[]>();
  for (const d of departments) {
    const parent = departments.some((p) => p.id === d.parent_id) ? d.parent_id : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), d]);
  }
  const rows: Row[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const d of (byParent.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      rows.push({ department: d, depth });
      walk(d.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

function DepartmentModal({
  department,
  opened,
  onClose,
  departments,
}: {
  department: Department | null;
  opened: boolean;
  onClose: () => void;
  departments: Department[];
}) {
  const create = useCreateDepartment();
  const update = useUpdateDepartment();
  const sites = useSites();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [parentId, setParentId] = useState<string | null>(null);

  useEffect(() => {
    setCode(department?.code ?? '');
    setName(department?.name ?? '');
    setDescription(department?.description ?? '');
    setSiteId(department?.site_id ?? null);
    setParentId(department?.parent_id ?? null);
  }, [department, opened]);

  const parents = departments.filter(
    (d) =>
      d.status === 'active' &&
      d.id !== department?.id &&
      (d.site_id === null || d.site_id === siteId),
  );

  const save = async () => {
    try {
      if (department) {
        await update.mutateAsync({
          department,
          changes: { name, description: description || null, parent_id: parentId },
        });
        notifySuccess('Department saved');
      } else {
        await create.mutateAsync({
          code,
          name,
          description: description || null,
          site_id: siteId,
          parent_id: parentId,
        });
        notifySuccess('Department created');
      }
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={department ? `Edit ${department.code}` : 'New department'}
      centered
    >
      <Stack>
        <TextInput
          label="Code"
          value={code}
          onChange={(e) => setCode(e.currentTarget.value)}
          disabled={Boolean(department)}
          data-autofocus
        />
        <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
        <Select
          label="Plant"
          description="Empty = organization-wide"
          clearable
          disabled={Boolean(department)}
          data={(sites.data ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` }))}
          value={siteId}
          onChange={(v) => {
            setSiteId(v);
            setParentId(null);
          }}
        />
        <Select
          label="Parent department"
          clearable
          data={parents.map((d) => ({ value: d.id, label: `${d.code} · ${d.name}` }))}
          value={parentId}
          onChange={setParentId}
        />
        <Textarea
          label="Description"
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
            onClick={() => void save()}
            loading={create.isPending || update.isPending}
            disabled={!name.trim() || !code.trim()}
          >
            {department ? 'Save' : 'Create'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function DepartmentsPage() {
  const access = useAccess();
  const departments = useDepartments();
  const sites = useSites();
  const action = useDepartmentAction();
  const [editing, setEditing] = useState<Department | null | undefined>(undefined);
  const rows = useMemo(() => tree(departments.data ?? []), [departments.data]);
  const siteName = (id: string | null) =>
    id ? (sites.data?.find((s) => s.id === id)?.code ?? '—') : 'All plants';

  const run = async (
    department: Department,
    name: Department['allowed_actions'][number],
    reason?: string,
  ) => {
    try {
      await action.mutateAsync({ department, action: name, reason });
      notifySuccess(`Department ${department.code} updated`);
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Departments</Title>
          <Text c="dimmed" size="sm">
            Organization-wide or per-plant departments, nested up to six levels.
          </Text>
        </div>
        {access.canAny('organization.department.create') && (
          <Button onClick={() => setEditing(null)}>New department</Button>
        )}
      </Group>
      <QueryState isLoading={departments.isLoading} error={departments.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No departments yet.</Text>
        ) : (
          <Table.ScrollContainer minWidth={640}>
            <Table striped highlightOnHover verticalSpacing="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Plant</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map(({ department: d, depth }) => (
                  <Table.Tr key={d.id}>
                    <Table.Td style={{ paddingLeft: 12 + depth * 20 }}>
                      {depth > 0 ? '└ ' : ''}
                      {d.name}
                    </Table.Td>
                    <Table.Td ff="monospace">{d.code}</Table.Td>
                    <Table.Td>{siteName(d.site_id)}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={d.status} />
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" justify="flex-end" wrap="nowrap">
                        {access.can('organization.department.update', d.site_id) && (
                          <Button size="xs" variant="default" onClick={() => setEditing(d)}>
                            Edit
                          </Button>
                        )}
                        {access.can('organization.department.change_status', d.site_id) && (
                          <LifecycleActions
                            size="xs"
                            entityLabel={`department ${d.code}`}
                            actions={d.allowed_actions}
                            loading={action.isPending}
                            onRun={(name, reason) => run(d, name, reason)}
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
      <DepartmentModal
        department={editing ?? null}
        opened={editing !== undefined}
        onClose={() => setEditing(undefined)}
        departments={departments.data ?? []}
      />
    </Stack>
  );
}
