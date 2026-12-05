/**
 * Machine master data: catalogs (categories, manufacturers, downtime reasons, capability
 * and specification definitions), asset locations and sensor integrations (plan §6.7).
 */
import { useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  CopyButton,
  Group,
  Modal,
  Select,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import {
  CapabilityType,
  DowntimeReasonCategory,
  IntegrationType,
  ValueKind,
  type AssetLocation,
  type IntegrationWithKey,
  type LocationType,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  CATALOGS,
  useAssetLocations,
  useCatalog,
  useCatalogAction,
  useCreateIntegration,
  useIntegrations,
  useLocationAction,
  useMachines,
  useRevokeIntegration,
  useRotateIntegrationKey,
  useSaveCatalogEntry,
  useSaveLocation,
  type CatalogEntry,
  type CatalogPath,
} from '../api/machines';
import { useSession } from '../api/session';
import { LocationPicker, OperationalBadge } from '../components/MachineParts';
import { PlantPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatOptionalDateTime, options } from '../lib/labels';
import { LOCATION_TYPE_LABELS } from '../lib/machine-labels';

// -- catalogs ----------------------------------------------------------------------------------------
/** The extra field each catalog carries besides code / name / description. */
const EXTRA: Partial<
  Record<CatalogPath, { field: string; label: string; data: readonly string[] }>
> = {
  'downtime-reasons': {
    field: 'reason_category',
    label: 'Category',
    data: DowntimeReasonCategory.options,
  },
  'capability-definitions': {
    field: 'capability_type',
    label: 'Type',
    data: CapabilityType.options,
  },
  'specification-definitions': {
    field: 'value_kind',
    label: 'Value kind',
    data: ValueKind.options,
  },
};

function CatalogModal({
  path,
  entry,
  onClose,
}: {
  path: CatalogPath;
  entry: CatalogEntry | null;
  onClose: () => void;
}) {
  const save = useSaveCatalogEntry();
  const extra = EXTRA[path];
  const record = entry as (CatalogEntry & Record<string, unknown>) | null;
  const [code, setCode] = useState(entry?.code ?? '');
  const [name, setName] = useState(entry?.name ?? '');
  const [description, setDescription] = useState(entry?.description ?? '');
  const [extraValue, setExtraValue] = useState<string | null>(
    extra ? ((record?.[extra.field] as string | undefined) ?? extra.data[0] ?? null) : null,
  );
  const [unit, setUnit] = useState((record?.unit as string | null | undefined) ?? '');
  const [country, setCountry] = useState((record?.country_code as string | null | undefined) ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    const body: Record<string, unknown> = { name, description: description || null };
    if (!entry) body.code = code;
    // The value kind of a specification definition is fixed once created.
    if (extra && extraValue && !(entry && extra.field === 'value_kind'))
      body[extra.field] = extraValue;
    if (path === 'specification-definitions') body.unit = unit || null;
    if (path === 'machine-manufacturers') body.country_code = country || null;
    try {
      await save.mutateAsync({ path, entry: entry ?? undefined, body });
      notifySuccess(`${CATALOGS[path].label}: ${entry?.code ?? code} saved`);
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['code', 'name', 'description', 'unit', 'country_code']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={entry ? `Edit ${entry.code}` : `New ${CATALOGS[path].label.toLowerCase()}`}
      centered
    >
      <Stack>
        <TextInput
          label="Code"
          value={code}
          disabled={Boolean(entry)}
          onChange={(e) => setCode(e.currentTarget.value)}
          error={errors.code}
          data-autofocus
        />
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        {extra && (
          <Select
            label={extra.label}
            data={[...extra.data]}
            value={extraValue}
            disabled={Boolean(entry) && extra.field === 'value_kind'}
            onChange={setExtraValue}
          />
        )}
        {path === 'specification-definitions' && (
          <TextInput
            label="Unit"
            value={unit}
            onChange={(e) => setUnit(e.currentTarget.value)}
            error={errors.unit}
          />
        )}
        {path === 'machine-manufacturers' && (
          <TextInput
            label="Country code"
            maxLength={2}
            value={country}
            onChange={(e) => setCountry(e.currentTarget.value)}
            error={errors.country_code}
          />
        )}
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
          <Button loading={save.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function CatalogPanel({ path, canManage }: { path: CatalogPath; canManage: boolean }) {
  const entries = useCatalog(path);
  const action = useCatalogAction();
  const [editing, setEditing] = useState<CatalogEntry | 'new' | null>(null);
  const extra = EXTRA[path];
  return (
    <Stack>
      {canManage && (
        <Group>
          <Button size="xs" onClick={() => setEditing('new')}>
            Add
          </Button>
        </Group>
      )}
      <QueryState isLoading={entries.isLoading} error={entries.error}>
        <Table verticalSpacing={4} highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Code</Table.Th>
              <Table.Th>Name</Table.Th>
              {extra && <Table.Th>{extra.label}</Table.Th>}
              {path === 'machine-categories' && <Table.Th ta="right">Machines</Table.Th>}
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(entries.data ?? []).map((e) => {
              const r = e as CatalogEntry & Record<string, unknown>;
              return (
                <Table.Tr key={e.id}>
                  <Table.Td ff="monospace">{e.code}</Table.Td>
                  <Table.Td>{e.name}</Table.Td>
                  {extra && <Table.Td>{String(r[extra.field] ?? '')}</Table.Td>}
                  {path === 'machine-categories' && (
                    <Table.Td ta="right">{String(r.machine_count ?? 0)}</Table.Td>
                  )}
                  <Table.Td>
                    <StatusBadge status={e.status} />
                  </Table.Td>
                  <Table.Td>
                    {canManage && (
                      <Group gap={4} justify="flex-end">
                        <Button size="compact-xs" variant="subtle" onClick={() => setEditing(e)}>
                          Edit
                        </Button>
                        {e.allowed_actions.map((a) => (
                          <Button
                            key={a}
                            size="compact-xs"
                            variant="subtle"
                            color={a === 'deactivate' ? 'red' : undefined}
                            onClick={() =>
                              action.mutateAsync({ path, entry: e, action: a }).then(
                                () => notifySuccess(`${e.code} ${a}d`),
                                (err: unknown) => notifyError(describeError(err)),
                              )
                            }
                          >
                            {a}
                          </Button>
                        ))}
                      </Group>
                    )}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </QueryState>
      {editing && (
        <CatalogModal
          path={path}
          entry={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// -- integrations --------------------------------------------------------------------------------------
function KeyReveal({
  integration,
  onClose,
}: {
  integration: IntegrationWithKey;
  onClose: () => void;
}) {
  return (
    <Modal opened onClose={onClose} title={`API key for ${integration.code}`} centered size="lg">
      <Stack>
        <Alert color="orange" title="Shown once">
          Copy this key into the gateway now. It is stored only as a hash and cannot be shown again;
          rotate the key if it is lost.
        </Alert>
        <Code block>{integration.api_key}</Code>
        <Text size="sm">
          Send telemetry to <Code>POST /api/v1/integrations/telemetry</Code> with headers{' '}
          <Code>X-Api-Key</Code> and <Code>X-Organization-Id</Code>.
        </Text>
        <Group justify="flex-end">
          <CopyButton value={integration.api_key}>
            {({ copied, copy }) => <Button onClick={copy}>{copied ? 'Copied' : 'Copy key'}</Button>}
          </CopyButton>
          <Button variant="default" onClick={onClose}>
            Done
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function IntegrationsPanel() {
  const session = useSession();
  const access = useAccess();
  const integrations = useIntegrations(session.siteId || null);
  const create = useCreateIntegration();
  const rotate = useRotateIntegrationKey();
  const revoke = useRevokeIntegration();
  const [revealed, setRevealed] = useState<IntegrationWithKey | null>(null);
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<string | null>('edge_device');
  const canManage = access.canAny('resources.integration.manage');
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Each integration is one gateway or system that sends telemetry for one plant with its own
        API key. Only sensors linked to the integration are accepted.
      </Text>
      {canManage && (
        <Group align="flex-end">
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} w={200} />
          <TextInput
            label="Code"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            w={140}
          />
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <Select
            label="Type"
            data={IntegrationType.options}
            value={type}
            onChange={setType}
            w={170}
          />
          <Button
            loading={create.isPending}
            onClick={() =>
              create
                .mutateAsync({
                  site_id: siteId ?? '',
                  code,
                  name,
                  integration_type: (type ?? 'edge_device') as IntegrationType,
                })
                .then(
                  (i) => {
                    setRevealed(i);
                    setCode('');
                    setName('');
                  },
                  (e: unknown) => notifyError(describeError(e)),
                )
            }
          >
            Create
          </Button>
        </Group>
      )}
      <QueryState isLoading={integrations.isLoading} error={integrations.error}>
        <Table verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Code</Table.Th>
              <Table.Th>Name</Table.Th>
              <Table.Th>Type</Table.Th>
              <Table.Th>Key</Table.Th>
              <Table.Th ta="right">Sensors</Table.Th>
              <Table.Th>Last used</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(integrations.data ?? []).map((i) => (
              <Table.Tr key={i.id} c={i.status === 'revoked' ? 'dimmed' : undefined}>
                <Table.Td ff="monospace">{i.code}</Table.Td>
                <Table.Td>{i.name}</Table.Td>
                <Table.Td>{i.integration_type.replace(/_/g, ' ')}</Table.Td>
                <Table.Td ff="monospace">…{i.key_hint}</Table.Td>
                <Table.Td ta="right">{i.sensor_count ?? 0}</Table.Td>
                <Table.Td>{formatOptionalDateTime(i.last_used_at)}</Table.Td>
                <Table.Td>
                  <Badge color={i.status === 'active' ? 'green' : 'gray'} variant="light">
                    {i.status}
                  </Badge>
                </Table.Td>
                <Table.Td>
                  {canManage && i.status === 'active' && (
                    <Group gap={4} justify="flex-end">
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() =>
                          rotate
                            .mutateAsync(i)
                            .then(setRevealed, (e: unknown) => notifyError(describeError(e)))
                        }
                      >
                        Rotate key
                      </Button>
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() =>
                          revoke.mutateAsync({ integration: i }).then(
                            () => notifySuccess(`${i.code} revoked`),
                            (e: unknown) => notifyError(describeError(e)),
                          )
                        }
                      >
                        Revoke
                      </Button>
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
      {revealed && <KeyReveal integration={revealed} onClose={() => setRevealed(null)} />}
    </Stack>
  );
}

export function MachineSettingsPage() {
  const access = useAccess();
  const canManage = access.canAny('resources.machine_catalog.manage');
  return (
    <Stack>
      <div>
        <Title order={2}>Machine settings</Title>
        <Text c="dimmed" size="sm">
          Organization-wide catalogs used by every plant, and telemetry integrations.
        </Text>
      </div>
      <Tabs defaultValue="machine-categories" keepMounted={false}>
        <Tabs.List>
          {(Object.keys(CATALOGS) as CatalogPath[]).map((p) => (
            <Tabs.Tab key={p} value={p}>
              {CATALOGS[p].label}
            </Tabs.Tab>
          ))}
          {access.canAny('resources.sensor.read') && (
            <Tabs.Tab value="integrations">Sensor integrations</Tabs.Tab>
          )}
        </Tabs.List>
        {(Object.keys(CATALOGS) as CatalogPath[]).map((p) => (
          <Tabs.Panel key={p} value={p} pt="md">
            <CatalogPanel path={p} canManage={canManage} />
          </Tabs.Panel>
        ))}
        <Tabs.Panel value="integrations" pt="md">
          <IntegrationsPanel />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

// -- asset locations -------------------------------------------------------------------------------------
function LocationModal({
  location,
  onClose,
}: {
  location: AssetLocation | null;
  onClose: () => void;
}) {
  const session = useSession();
  const save = useSaveLocation();
  const [siteId, setSiteId] = useState<string | null>(
    location?.site_id ?? (session.siteId || null),
  );
  const [parentId, setParentId] = useState<string | null>(location?.parent_location_id ?? null);
  const [code, setCode] = useState(location?.code ?? '');
  const [name, setName] = useState(location?.name ?? '');
  const [type, setType] = useState<LocationType>(location?.location_type ?? 'area');
  const [description, setDescription] = useState(location?.description ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (location) {
        await save.mutateAsync({
          location,
          changes: {
            name,
            location_type: type,
            description: description || null,
            parent_location_id: parentId,
          },
        });
      } else {
        await save.mutateAsync({
          create: {
            site_id: siteId ?? '',
            parent_location_id: parentId,
            code,
            name,
            location_type: type,
            description: description || null,
          },
        });
      }
      notifySuccess(`Location ${location?.code ?? code} saved`);
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['site_id', 'parent_location_id', 'code', 'name']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={location ? `Edit ${location.code}` : 'New location'}
      centered
    >
      <Stack>
        <PlantPicker
          label="Plant"
          value={siteId}
          onChange={setSiteId}
          disabled={Boolean(location)}
          error={errors.site_id}
        />
        <LocationPicker
          label="Inside"
          siteId={siteId}
          value={parentId}
          onChange={setParentId}
          error={errors.parent_location_id}
        />
        <TextInput
          label="Code"
          value={code}
          disabled={Boolean(location)}
          onChange={(e) => setCode(e.currentTarget.value)}
          error={errors.code}
        />
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <Select
          label="Type"
          data={options(LOCATION_TYPE_LABELS)}
          value={type}
          onChange={(v) => v && setType(v as LocationType)}
        />
        <Textarea
          label="Description"
          autosize
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function LocationMachines({ location }: { location: AssetLocation }) {
  const navigate = useNavigate();
  const machines = useMachines({ locationId: location.id });
  return (
    <Card withBorder>
      <Text fw={600} mb="xs">
        Machines in {location.code} · {location.name}
        <Text span size="xs" c="dimmed">
          {' '}
          (including sub-locations)
        </Text>
      </Text>
      <QueryState isLoading={machines.isLoading} error={machines.error}>
        {(machines.data ?? []).length === 0 ? (
          <Text size="sm" c="dimmed">
            No machines here.
          </Text>
        ) : (
          <Table verticalSpacing={4} highlightOnHover>
            <Table.Tbody>
              {(machines.data ?? []).map((m) => (
                <Table.Tr
                  key={m.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({ to: '/machines/$machineId', params: { machineId: m.id } })
                  }
                >
                  <Table.Td ff="monospace">{m.machine_code}</Table.Td>
                  <Table.Td>{m.name}</Table.Td>
                  <Table.Td>{m.location_name ?? ''}</Table.Td>
                  <Table.Td>
                    <OperationalBadge status={m.operational_status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
    </Card>
  );
}

export function AssetLocationsPage() {
  const session = useSession();
  const access = useAccess();
  const locations = useAssetLocations(session.siteId || null);
  const action = useLocationAction();
  const [editing, setEditing] = useState<AssetLocation | 'new' | null>(null);
  const [selected, setSelected] = useState<AssetLocation | null>(null);
  const canManage = access.canAny('resources.asset_location.manage');
  const rows = useMemo(() => {
    const all = locations.data ?? [];
    const byParent = new Map<string | null, AssetLocation[]>();
    for (const l of all) {
      const key = all.some((p) => p.id === l.parent_location_id) ? l.parent_location_id : null;
      byParent.set(key, [...(byParent.get(key) ?? []), l]);
    }
    const out: { location: AssetLocation; depth: number }[] = [];
    const walk = (parent: string | null, depth: number) => {
      for (const l of (byParent.get(parent) ?? []).sort((a, b) => a.code.localeCompare(b.code))) {
        out.push({ location: l, depth });
        walk(l.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [locations.data]);
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>Asset locations</Title>
          <Text c="dimmed" size="sm">
            Buildings, areas and cells where machines stand, per plant.
          </Text>
        </div>
        {canManage && <Button onClick={() => setEditing('new')}>New location</Button>}
      </Group>
      <QueryState isLoading={locations.isLoading} error={locations.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">No locations yet.</Text>
        ) : (
          <Table verticalSpacing={4} highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Location</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th ta="right">Machines</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map(({ location: l, depth }) => (
                <Table.Tr
                  key={l.id}
                  style={{ cursor: 'pointer' }}
                  bg={selected?.id === l.id ? 'var(--mantine-color-default-hover)' : undefined}
                  onClick={() => setSelected(selected?.id === l.id ? null : l)}
                >
                  <Table.Td style={{ paddingLeft: 8 + depth * 20 }}>
                    {depth > 0 && (
                      <Text span c="dimmed">
                        └{' '}
                      </Text>
                    )}
                    <Text span ff="monospace">
                      {l.code}
                    </Text>{' '}
                    {l.name}
                  </Table.Td>
                  <Table.Td>{LOCATION_TYPE_LABELS[l.location_type]}</Table.Td>
                  <Table.Td ta="right">{l.machine_count ?? 0}</Table.Td>
                  <Table.Td>
                    <StatusBadge status={l.status} />
                  </Table.Td>
                  <Table.Td>
                    {canManage && (
                      <Group gap={4} justify="flex-end" onClick={(e) => e.stopPropagation()}>
                        <Button size="compact-xs" variant="subtle" onClick={() => setEditing(l)}>
                          Edit
                        </Button>
                        {l.allowed_actions.map((a) => (
                          <Button
                            key={a}
                            size="compact-xs"
                            variant="subtle"
                            color={a === 'deactivate' ? 'red' : undefined}
                            onClick={() =>
                              action.mutateAsync({ location: l, action: a }).then(
                                () => notifySuccess(`${l.code} ${a}d`),
                                (e: unknown) => notifyError(describeError(e)),
                              )
                            }
                          >
                            {a}
                          </Button>
                        ))}
                      </Group>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {selected && <LocationMachines location={selected} />}
      {editing && (
        <LocationModal
          location={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}
