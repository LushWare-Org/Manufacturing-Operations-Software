/** Work centers and workstations per plant (resources-service). */
import { useState } from 'react';
import {
  Button,
  Group,
  Menu,
  Modal,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { WorkstationType, type WorkstationAvailability } from '@mom/contracts';
import { describeError } from '../api/client';
import { useAccess } from '../api/access';
import {
  useCreateWorkCenter,
  useCreateWorkstation,
  useSetAvailability,
  useWorkCenterAction,
  useWorkCenters,
  useWorkstationAction,
  useWorkstations,
} from '../api/production';
import { useSession } from '../api/session';
import { useSites } from '../api/hooks';
import { LifecycleActions } from '../components/LifecycleActions';
import { PlantPicker, WorkCenterPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { qty } from '../lib/labels';

function CreateWorkCenterModal({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const create = useCreateWorkCenter();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState('general');
  const [capacity, setCapacity] = useState<number | string>(1);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      const wc = await create.mutateAsync({
        site_id: siteId ?? '',
        code,
        name,
        work_center_type: type || 'general',
        capacity_units: Number(capacity) || 1,
      });
      notifySuccess(`Work center ${wc.code} created`);
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, ['site_id', 'code', 'name', 'work_center_type', 'capacity_units']),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title="New work center" centered>
      <Stack>
        <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
        <SimpleGrid cols={2}>
          <TextInput
            label="Code"
            placeholder="MACH"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.code}
            data-autofocus
          />
          <TextInput
            label="Type"
            value={type}
            onChange={(e) => setType(e.currentTarget.value)}
            error={errors.work_center_type}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="Machining"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <NumberInput
          label="Capacity units"
          min={1}
          value={capacity}
          onChange={setCapacity}
          error={errors.capacity_units}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={() => void submit()}>
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function CreateWorkstationModal({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const create = useCreateWorkstation();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<WorkstationType>('other');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      const ws = await create.mutateAsync({
        site_id: siteId ?? '',
        work_center_id: workCenterId ?? '',
        code,
        name,
        workstation_type: type,
      });
      notifySuccess(`Workstation ${ws.code} created`);
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, ['site_id', 'work_center_id', 'code', 'name', 'workstation_type']),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title="New workstation" centered>
      <Stack>
        <PlantPicker
          label="Plant"
          value={siteId}
          onChange={(v) => {
            setSiteId(v);
            setWorkCenterId(null);
          }}
          error={errors.site_id}
        />
        <WorkCenterPicker
          label="Work center"
          siteId={siteId}
          value={workCenterId}
          onChange={setWorkCenterId}
          error={errors.work_center_id}
        />
        <SimpleGrid cols={2}>
          <TextInput
            label="Code"
            placeholder="CNC-01"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.code}
          />
          <Select
            label="Type"
            data={WorkstationType.options.map((t) => ({ value: t, label: t.replace('_', ' ') }))}
            value={type}
            onChange={(v) => v && setType(v as WorkstationType)}
            allowDeselect={false}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="CNC lathe 1"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={() => void submit()}>
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

const AVAILABILITY: WorkstationAvailability[] = ['available', 'unavailable', 'maintenance'];

export function ResourcesPage() {
  const access = useAccess();
  const session = useSession();
  const sites = useSites();
  const siteId = session.siteId || null;
  const centers = useWorkCenters(siteId);
  const stations = useWorkstations({ siteId });
  const centerAction = useWorkCenterAction();
  const stationAction = useWorkstationAction();
  const availability = useSetAvailability();
  const [creating, setCreating] = useState<'center' | 'station' | null>(null);
  const plant = (id: string) => sites.data?.find((s) => s.id === id)?.code ?? '';
  const centerCode = (id: string) => centers.data?.find((c) => c.id === id)?.code ?? '';

  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Work centers</Title>
          <Text c="dimmed" size="sm">
            Where work is done: work centers group workstations (machines, benches, lines) in a
            plant.
          </Text>
        </div>
        <Group gap="xs">
          {access.canAny('resources.work_center.manage') && (
            <Button variant="default" onClick={() => setCreating('center')}>
              New work center
            </Button>
          )}
          {access.canAny('resources.workstation.manage') && (
            <Button onClick={() => setCreating('station')}>New workstation</Button>
          )}
        </Group>
      </Group>
      <Tabs defaultValue="centers">
        <Tabs.List>
          <Tabs.Tab value="centers">Work centers</Tabs.Tab>
          <Tabs.Tab value="stations">Workstations</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="centers" pt="md">
          <QueryState isLoading={centers.isLoading} error={centers.error}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Plant</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th ta="right">Capacity</Table.Th>
                  <Table.Th ta="right">Efficiency %</Table.Th>
                  <Table.Th ta="right">Workstations</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(centers.data ?? []).map((c) => (
                  <Table.Tr key={c.id}>
                    <Table.Td ff="monospace">{c.code}</Table.Td>
                    <Table.Td>{c.name}</Table.Td>
                    <Table.Td>{plant(c.site_id)}</Table.Td>
                    <Table.Td>{c.work_center_type}</Table.Td>
                    <Table.Td ta="right">{c.capacity_units}</Table.Td>
                    <Table.Td ta="right">{qty(c.efficiency_pct)}</Table.Td>
                    <Table.Td ta="right">{c.workstation_count ?? ''}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={c.status} />
                    </Table.Td>
                    <Table.Td>
                      {access.can('resources.work_center.manage', c.site_id) && (
                        <LifecycleActions
                          size="xs"
                          actions={c.allowed_actions}
                          entityLabel={`work center ${c.code}`}
                          loading={centerAction.isPending}
                          onRun={async (action, reason) => {
                            try {
                              await centerAction.mutateAsync({ center: c, action, reason });
                            } catch (error) {
                              notifyError(describeError(error));
                              throw error;
                            }
                          }}
                        />
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </QueryState>
        </Tabs.Panel>
        <Tabs.Panel value="stations" pt="md">
          <QueryState isLoading={stations.isLoading} error={stations.error}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Code</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Work center</Table.Th>
                  <Table.Th>Type</Table.Th>
                  <Table.Th>Availability</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(stations.data ?? []).map((s) => (
                  <Table.Tr key={s.id}>
                    <Table.Td ff="monospace">{s.code}</Table.Td>
                    <Table.Td>{s.name}</Table.Td>
                    <Table.Td>{centerCode(s.work_center_id)}</Table.Td>
                    <Table.Td>{s.workstation_type.replace('_', ' ')}</Table.Td>
                    <Table.Td>
                      <StatusBadge status={s.availability} />
                      {s.availability_reason && (
                        <Text size="xs" c="dimmed">
                          {s.availability_reason}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <StatusBadge status={s.status} />
                    </Table.Td>
                    <Table.Td>
                      <Group gap="xs" wrap="nowrap" justify="flex-end">
                        {s.status === 'active' &&
                          access.can('resources.workstation.set_availability', s.site_id) && (
                            <Menu>
                              <Menu.Target>
                                <Button
                                  size="xs"
                                  variant="default"
                                  loading={availability.isPending}
                                >
                                  Set availability
                                </Button>
                              </Menu.Target>
                              <Menu.Dropdown>
                                {AVAILABILITY.filter((a) => a !== s.availability).map((a) => (
                                  <Menu.Item
                                    key={a}
                                    onClick={() =>
                                      void availability
                                        .mutateAsync({ station: s, availability: a })
                                        .catch((e: unknown) => notifyError(describeError(e)))
                                    }
                                  >
                                    {a}
                                  </Menu.Item>
                                ))}
                              </Menu.Dropdown>
                            </Menu>
                          )}
                        {access.can('resources.workstation.manage', s.site_id) && (
                          <LifecycleActions
                            size="xs"
                            actions={s.allowed_actions}
                            entityLabel={`workstation ${s.code}`}
                            loading={stationAction.isPending}
                            onRun={async (action, reason) => {
                              try {
                                await stationAction.mutateAsync({ station: s, action, reason });
                              } catch (error) {
                                notifyError(describeError(error));
                                throw error;
                              }
                            }}
                          />
                        )}
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </QueryState>
        </Tabs.Panel>
      </Tabs>
      {creating === 'center' && <CreateWorkCenterModal onClose={() => setCreating(null)} />}
      {creating === 'station' && <CreateWorkstationModal onClose={() => setCreating(null)} />}
    </Stack>
  );
}
