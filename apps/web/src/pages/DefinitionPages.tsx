/**
 * Engineering master data: bills of materials and routings. Revisions are edited
 * while in draft, then submitted, approved and activated (one active revision per
 * product and plant). Production orders freeze the active revisions at confirm.
 */
import { useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Group,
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
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams } from '@tanstack/react-router';
import { DefinitionStatus, type Bom, type DefinitionAction, type Routing } from '@mom/contracts';
import { describeError } from '../api/client';
import { useAccess } from '../api/access';
import {
  useBom,
  useBomAction,
  useBomExplosion,
  useBomLine,
  useBomRevisions,
  useBomValidation,
  useBoms,
  useCreateBom,
  useCreateRouting,
  useNewBomRevision,
  useNewRoutingRevision,
  useRouting,
  useRoutingAction,
  useRoutingOperation,
  useRoutingValidation,
  useRoutings,
  useWhereUsed,
} from '../api/production';
import { LifecycleActions } from '../components/LifecycleActions';
import {
  ItemPicker,
  PlantPicker,
  WorkCenterPicker,
  WorkstationPicker,
} from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatOptionalDateTime, qty } from '../lib/labels';

const ACTION_PERMISSION = (kind: 'bom' | 'routing', action: DefinitionAction) =>
  `product_definition.${kind}.${action === 'submit' ? 'update' : 'approve'}`;

function ValidationAlert({
  report,
}: {
  report?: { valid: boolean; problems: { message: string }[] };
}) {
  if (!report || report.valid) return null;
  return (
    <Alert color="orange" title="Not ready for approval">
      <Stack gap={2}>
        {report.problems.map((p, i) => (
          <Text key={i} size="sm">
            {p.message}
          </Text>
        ))}
      </Stack>
    </Alert>
  );
}

// -- lists ---------------------------------------------------------------------------------------
function DefinitionList({ kind }: { kind: 'bom' | 'routing' }) {
  const access = useAccess();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 300);
  const [status, setStatus] = useState<DefinitionStatus | null>(null);
  const [creating, setCreating] = useState(false);
  const boms = useBoms({ q, status });
  const routings = useRoutings({ q, status });
  const list = kind === 'bom' ? boms : routings;
  const rows = (list.data?.items ?? []) as (Bom | Routing)[];
  const title = kind === 'bom' ? 'Bills of materials' : 'Routings';
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>{title}</Title>
          <Text c="dimmed" size="sm">
            {kind === 'bom'
              ? 'What goes into each product: components, quantities, scrap and alternatives.'
              : 'How each product is made: operations, work centers and standard times.'}
          </Text>
        </div>
        {access.can(`product_definition.${kind}.create`) && (
          <Button onClick={() => setCreating(true)}>
            New {kind === 'bom' ? 'BOM' : 'routing'}
          </Button>
        )}
      </Group>
      <Group grow preventGrowOverflow={false}>
        <TextInput
          placeholder="Search number or name"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          miw={220}
        />
        <Select
          placeholder="All statuses"
          data={DefinitionStatus.options.map((s) => ({ value: s, label: s.replace('_', ' ') }))}
          value={status}
          onChange={(v) => setStatus(v as DefinitionStatus | null)}
          clearable
          miw={160}
        />
      </Group>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Text c="dimmed">Nothing matches.</Text>
        ) : (
          <Table highlightOnHover verticalSpacing="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Rev</Table.Th>
                <Table.Th>Product</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th ta="right">{kind === 'bom' ? 'Lines' : 'Operations'}</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr
                  key={d.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void (kind === 'bom'
                      ? navigate({ to: '/boms/$bomId', params: { bomId: d.id } })
                      : navigate({ to: '/routings/$routingId', params: { routingId: d.id } }))
                  }
                >
                  <Table.Td ff="monospace">
                    {'bom_number' in d ? d.bom_number : d.routing_number}
                  </Table.Td>
                  <Table.Td>{d.revision}</Table.Td>
                  <Table.Td>
                    {d.item.code} · {d.item.name}
                  </Table.Td>
                  <Table.Td>{d.name}</Table.Td>
                  <Table.Td ta="right">
                    {'line_count' in d ? d.line_count : d.operation_count}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={d.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && <CreateDefinitionModal kind={kind} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

export const BomsPage = () => <DefinitionList kind="bom" />;
export const RoutingsPage = () => <DefinitionList kind="routing" />;

function CreateDefinitionModal({
  kind,
  onClose,
}: {
  kind: 'bom' | 'routing';
  onClose: () => void;
}) {
  const createBom = useCreateBom();
  const createRouting = useCreateRouting();
  const navigate = useNavigate();
  const [itemId, setItemId] = useState<string | null>(null);
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [phantom, setPhantom] = useState(false);
  const [network, setNetwork] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const numberField = kind === 'bom' ? 'bom_number' : 'routing_number';
  const submit = async () => {
    try {
      if (kind === 'bom') {
        const bom = await createBom.mutateAsync({
          item_id: itemId ?? '',
          bom_number: number,
          name,
          site_id: siteId,
          bom_type: phantom ? 'phantom' : 'production',
        });
        notifySuccess(`BOM ${bom.bom_number} created`);
        void navigate({ to: '/boms/$bomId', params: { bomId: bom.id } });
      } else {
        const routing = await createRouting.mutateAsync({
          item_id: itemId ?? '',
          routing_number: number,
          name,
          site_id: siteId,
          sequencing: network ? 'network' : 'sequential',
        });
        notifySuccess(`Routing ${routing.routing_number} created`);
        void navigate({ to: '/routings/$routingId', params: { routingId: routing.id } });
      }
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['item_id', numberField, 'name', 'site_id']));
    }
  };
  return (
    <Modal opened onClose={onClose} title={kind === 'bom' ? 'New BOM' : 'New routing'} centered>
      <Stack>
        <ItemPicker label="Product" value={itemId} onChange={setItemId} error={errors.item_id} />
        <TextInput
          label="Number"
          placeholder={kind === 'bom' ? 'BOM-PUMP-100' : 'RT-PUMP-100'}
          value={number}
          onChange={(e) => setNumber(e.currentTarget.value)}
          error={errors[numberField]}
        />
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
          error={errors.site_id}
        />
        {kind === 'bom' ? (
          <Checkbox
            label="Phantom (kit: its components go straight into the parent)"
            checked={phantom}
            onChange={(e) => setPhantom(e.currentTarget.checked)}
          />
        ) : (
          <Checkbox
            label="Network (operations with explicit predecessors)"
            checked={network}
            onChange={(e) => setNetwork(e.currentTarget.checked)}
          />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={createBom.isPending || createRouting.isPending}
            onClick={() => void submit()}
          >
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- BOM detail ----------------------------------------------------------------------------------
function AddLineModal({ bom, onClose }: { bom: Bom; onClose: () => void }) {
  const line = useBomLine();
  const [itemId, setItemId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState<number | string>(1);
  const [scrap, setScrap] = useState<number | string>(0);
  const [operation, setOperation] = useState('');
  const [backflush, setBackflush] = useState(false);
  const [optional, setOptional] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      await line.mutateAsync({
        bom,
        add: {
          component_item_id: itemId ?? '',
          quantity: String(quantity),
          scrap_percentage: String(scrap || 0),
          consume_at_operation: operation.trim() || null,
          issue_method: backflush ? 'backflush' : 'manual',
          is_optional: optional,
        },
      });
      notifySuccess('Line added');
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'component_item_id',
          'quantity',
          'scrap_percentage',
          'consume_at_operation',
        ]),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title="Add component" centered>
      <Stack>
        <ItemPicker
          label="Component"
          value={itemId}
          onChange={setItemId}
          error={errors.component_item_id}
        />
        <SimpleGrid cols={2}>
          <NumberInput
            label={`Quantity per ${qty(bom.base_quantity)}`}
            min={0}
            value={quantity}
            onChange={setQuantity}
            error={errors.quantity}
          />
          <NumberInput
            label="Scrap %"
            min={0}
            max={99}
            value={scrap}
            onChange={setScrap}
            error={errors.scrap_percentage}
          />
        </SimpleGrid>
        <TextInput
          label="Consumed at operation"
          placeholder="e.g. 0010"
          value={operation}
          onChange={(e) => setOperation(e.currentTarget.value)}
          error={errors.consume_at_operation}
        />
        <Group>
          <Checkbox
            label="Backflush"
            checked={backflush}
            onChange={(e) => setBackflush(e.currentTarget.checked)}
          />
          <Checkbox
            label="Optional"
            checked={optional}
            onChange={(e) => setOptional(e.currentTarget.checked)}
          />
        </Group>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={line.isPending} onClick={() => void submit()}>
            Add
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function ExplosionTab({ bom }: { bom: Bom }) {
  const [quantity, setQuantity] = useState<number | string>(Number(bom.base_quantity) || 1);
  const explosion = useBomExplosion(bom.id, String(quantity || 1));
  return (
    <Stack>
      <NumberInput
        label={`Explode for quantity (${bom.item.base_uom})`}
        min={0}
        value={quantity}
        onChange={setQuantity}
        w={240}
      />
      <QueryState isLoading={explosion.isLoading} error={explosion.error}>
        <Table verticalSpacing="xs">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Level</Table.Th>
              <Table.Th>Component</Table.Th>
              <Table.Th ta="right">Per parent</Table.Th>
              <Table.Th ta="right">Scrap %</Table.Th>
              <Table.Th ta="right">Required</Table.Th>
              <Table.Th>Make / buy</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(explosion.data?.lines ?? []).map((l, i) => (
              <Table.Tr key={i}>
                <Table.Td>{l.level}</Table.Td>
                <Table.Td style={{ paddingLeft: 8 + (l.level - 1) * 20 }}>
                  {l.item.code} · {l.item.name}
                </Table.Td>
                <Table.Td ta="right">{qty(l.quantity_per)}</Table.Td>
                <Table.Td ta="right">{qty(l.scrap_percentage)}</Table.Td>
                <Table.Td ta="right">
                  {qty(l.required_quantity)} {l.uom}
                </Table.Td>
                <Table.Td>
                  {l.make ? `make${l.bom_revision ? ` (rev ${l.bom_revision})` : ''}` : 'buy'}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        <Text fw={600} mt="md">
          Totals
        </Text>
        <Table verticalSpacing="xs">
          <Table.Tbody>
            {(explosion.data?.totals ?? []).map((t) => (
              <Table.Tr key={t.item.id}>
                <Table.Td>
                  {t.item.code} · {t.item.name}
                </Table.Td>
                <Table.Td ta="right">
                  {qty(t.required_quantity)} {t.uom}
                </Table.Td>
                <Table.Td>{t.make ? 'make' : 'buy'}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </QueryState>
    </Stack>
  );
}

function WhereUsedTab({ itemId }: { itemId: string }) {
  const usage = useWhereUsed(itemId);
  return (
    <QueryState isLoading={usage.isLoading} error={usage.error}>
      {(usage.data ?? []).length === 0 ? (
        <Text c="dimmed">This product is not used in any other BOM.</Text>
      ) : (
        <Table verticalSpacing="xs">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Level</Table.Th>
              <Table.Th>Parent</Table.Th>
              <Table.Th>BOM</Table.Th>
              <Table.Th ta="right">Quantity</Table.Th>
              <Table.Th>Status</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(usage.data ?? []).map((u, i) => (
              <Table.Tr key={i}>
                <Table.Td>{u.level}</Table.Td>
                <Table.Td>
                  {u.parent.code} · {u.parent.name}
                </Table.Td>
                <Table.Td>
                  {u.bom_number} rev {u.revision}
                </Table.Td>
                <Table.Td ta="right">
                  {qty(u.quantity)} {u.uom}
                </Table.Td>
                <Table.Td>
                  <StatusBadge status={u.status} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}

export function BomDetailPage() {
  const { bomId } = useParams({ from: '/app/boms/$bomId' });
  const access = useAccess();
  const navigate = useNavigate();
  const bom = useBom(bomId);
  const b = bom.data;
  const draft = b?.status === 'draft';
  const validation = useBomValidation(
    bomId,
    Boolean(b && ['draft', 'under_review'].includes(b.status)),
  );
  const revisions = useBomRevisions(bomId);
  const run = useBomAction();
  const lines = useBomLine();
  const newRevision = useNewBomRevision();
  const [adding, setAdding] = useState(false);
  const canEdit = access.can('product_definition.bom.update');
  return (
    <QueryState isLoading={bom.isLoading} error={bom.error}>
      {b && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {b.bom_number}
                </Title>
                <Text c="dimmed">rev {b.revision}</Text>
                <StatusBadge status={b.status} />
              </Group>
              <Text c="dimmed">
                {b.name} · {b.item.code} {b.item.name} · per {qty(b.base_quantity)}{' '}
                {b.item.base_uom} · {b.bom_type}
              </Text>
              <Text size="sm" c="dimmed">
                Approved {formatOptionalDateTime(b.approved_at)} · Activated{' '}
                {formatOptionalDateTime(b.activated_at)}
              </Text>
            </div>
            <Group gap="xs">
              {access.can('product_definition.bom.create') && !draft && (
                <Button
                  variant="default"
                  loading={newRevision.isPending}
                  onClick={() =>
                    void newRevision
                      .mutateAsync(b)
                      .then((r) => navigate({ to: '/boms/$bomId', params: { bomId: r.id } }))
                      .catch((e: unknown) => notifyError(describeError(e)))
                  }
                >
                  New revision
                </Button>
              )}
              <LifecycleActions
                actions={b.allowed_actions.filter((a) => access.can(ACTION_PERMISSION('bom', a)))}
                entityLabel={`BOM ${b.bom_number}`}
                loading={run.isPending}
                onRun={async (action, reason) => {
                  try {
                    await run.mutateAsync({ bom: b, action, reason });
                    notifySuccess(`BOM ${b.bom_number}: ${action}`);
                  } catch (error) {
                    notifyError(describeError(error));
                    throw error;
                  }
                }}
              />
            </Group>
          </Group>
          <ValidationAlert report={validation.data} />
          <Tabs defaultValue="lines" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="lines">Components ({b.line_count})</Tabs.Tab>
              <Tabs.Tab value="explosion">Explosion</Tabs.Tab>
              <Tabs.Tab value="where-used">Where used</Tabs.Tab>
              <Tabs.Tab value="revisions">Revisions</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              <Stack>
                {draft && canEdit && (
                  <Button variant="light" w="fit-content" onClick={() => setAdding(true)}>
                    Add component
                  </Button>
                )}
                <Table verticalSpacing="xs">
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Line</Table.Th>
                      <Table.Th>Component</Table.Th>
                      <Table.Th ta="right">Quantity</Table.Th>
                      <Table.Th ta="right">Scrap %</Table.Th>
                      <Table.Th>At op</Table.Th>
                      <Table.Th>Issue</Table.Th>
                      <Table.Th>Alternatives</Table.Th>
                      <Table.Th />
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {(b.lines ?? []).map((l) => (
                      <Table.Tr key={l.id}>
                        <Table.Td>{l.line_no}</Table.Td>
                        <Table.Td>
                          {l.component.code} · {l.component.name}
                          {l.has_bom && (
                            <Text size="xs" c="dimmed">
                              subassembly
                            </Text>
                          )}
                          {l.is_optional && (
                            <Text size="xs" c="dimmed">
                              optional
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">
                          {qty(l.quantity)} {l.uom}
                        </Table.Td>
                        <Table.Td ta="right">{qty(l.scrap_percentage)}</Table.Td>
                        <Table.Td>{l.consume_at_operation ?? '–'}</Table.Td>
                        <Table.Td>{l.issue_method}</Table.Td>
                        <Table.Td>
                          {l.alternatives.map((a) => a.item.code).join(', ') || '–'}
                        </Table.Td>
                        <Table.Td>
                          {draft && canEdit && (
                            <Button
                              size="xs"
                              variant="subtle"
                              color="red"
                              loading={lines.isPending}
                              onClick={() =>
                                void lines
                                  .mutateAsync({ bom: b, removeLineId: l.id })
                                  .catch((e: unknown) => notifyError(describeError(e)))
                              }
                            >
                              Remove
                            </Button>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="explosion" pt="md">
              <ExplosionTab bom={b} />
            </Tabs.Panel>
            <Tabs.Panel value="where-used" pt="md">
              <WhereUsedTab itemId={b.item.id} />
            </Tabs.Panel>
            <Tabs.Panel value="revisions" pt="md">
              <Table verticalSpacing="xs" highlightOnHover>
                <Table.Tbody>
                  {(revisions.data ?? []).map((r) => (
                    <Table.Tr
                      key={r.id}
                      style={{ cursor: 'pointer' }}
                      onClick={() => void navigate({ to: '/boms/$bomId', params: { bomId: r.id } })}
                    >
                      <Table.Td>rev {r.revision}</Table.Td>
                      <Table.Td>{r.name}</Table.Td>
                      <Table.Td>
                        <StatusBadge status={r.status} />
                      </Table.Td>
                      <Table.Td>{formatOptionalDateTime(r.activated_at)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Tabs.Panel>
          </Tabs>
          {adding && <AddLineModal bom={b} onClose={() => setAdding(false)} />}
        </Stack>
      )}
    </QueryState>
  );
}

// -- routing detail ------------------------------------------------------------------------------
function AddOperationModal({ routing, onClose }: { routing: Routing; onClose: () => void }) {
  const op = useRoutingOperation();
  const next = Math.max(0, ...(routing.operations ?? []).map((o) => o.sequence)) + 10;
  const [code, setCode] = useState(String(next).padStart(4, '0'));
  const [sequence, setSequence] = useState<number | string>(next);
  const [name, setName] = useState('');
  const [workCenterId, setWorkCenterId] = useState<string | null>(null);
  const [workstationId, setWorkstationId] = useState<string | null>(null);
  const [setup, setSetup] = useState<number | string>(0);
  const [run, setRun] = useState<number | string>(0);
  const [mandatory, setMandatory] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      await op.mutateAsync({
        routing,
        add: {
          operation_code: code,
          sequence: Number(sequence),
          name,
          work_center_id: workCenterId ?? '',
          workstation_id: workstationId,
          setup_minutes: String(setup || 0),
          run_minutes_per_unit: String(run || 0),
          is_mandatory: mandatory,
        },
      });
      notifySuccess('Operation added');
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'operation_code',
          'sequence',
          'name',
          'work_center_id',
          'workstation_id',
          'setup_minutes',
          'run_minutes_per_unit',
        ]),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title="Add operation" centered size="lg">
      <Stack>
        <SimpleGrid cols={3}>
          <TextInput
            label="Code"
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            error={errors.operation_code}
          />
          <NumberInput
            label="Sequence"
            min={1}
            value={sequence}
            onChange={setSequence}
            error={errors.sequence}
          />
          <Checkbox
            label="Mandatory"
            mt={30}
            checked={mandatory}
            onChange={(e) => setMandatory(e.currentTarget.checked)}
          />
        </SimpleGrid>
        <TextInput
          label="Name"
          placeholder="e.g. Machine casing"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <SimpleGrid cols={2}>
          <WorkCenterPicker
            label="Work center"
            siteId={routing.site_id}
            value={workCenterId}
            onChange={(v) => {
              setWorkCenterId(v);
              setWorkstationId(null);
            }}
            error={errors.work_center_id}
          />
          <WorkstationPicker
            label="Default workstation"
            siteId={routing.site_id}
            workCenterId={workCenterId}
            value={workstationId}
            onChange={setWorkstationId}
            error={errors.workstation_id}
          />
        </SimpleGrid>
        <SimpleGrid cols={2}>
          <NumberInput
            label="Setup (min)"
            min={0}
            value={setup}
            onChange={setSetup}
            error={errors.setup_minutes}
          />
          <NumberInput
            label="Run (min per unit)"
            min={0}
            value={run}
            onChange={setRun}
            error={errors.run_minutes_per_unit}
          />
        </SimpleGrid>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={op.isPending} onClick={() => void submit()}>
            Add
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function RoutingDetailPage() {
  const { routingId } = useParams({ from: '/app/routings/$routingId' });
  const access = useAccess();
  const navigate = useNavigate();
  const routing = useRouting(routingId);
  const r = routing.data;
  const draft = r?.status === 'draft';
  const validation = useRoutingValidation(
    routingId,
    Boolean(r && ['draft', 'under_review'].includes(r.status)),
  );
  const run = useRoutingAction();
  const ops = useRoutingOperation();
  const newRevision = useNewRoutingRevision();
  const [adding, setAdding] = useState(false);
  const canEdit = access.can('product_definition.routing.update');
  const byId = new Map((r?.operations ?? []).map((o) => [o.id, o.operation_code]));
  return (
    <QueryState isLoading={routing.isLoading} error={routing.error}>
      {r && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {r.routing_number}
                </Title>
                <Text c="dimmed">rev {r.revision}</Text>
                <StatusBadge status={r.status} />
              </Group>
              <Text c="dimmed">
                {r.name} · {r.item.code} {r.item.name} · {r.sequencing}
              </Text>
            </div>
            <Group gap="xs">
              {access.can('product_definition.routing.create') && !draft && (
                <Button
                  variant="default"
                  loading={newRevision.isPending}
                  onClick={() =>
                    void newRevision
                      .mutateAsync(r)
                      .then((n) =>
                        navigate({ to: '/routings/$routingId', params: { routingId: n.id } }),
                      )
                      .catch((e: unknown) => notifyError(describeError(e)))
                  }
                >
                  New revision
                </Button>
              )}
              <LifecycleActions
                actions={r.allowed_actions.filter((a) =>
                  access.can(ACTION_PERMISSION('routing', a)),
                )}
                entityLabel={`routing ${r.routing_number}`}
                loading={run.isPending}
                onRun={async (action, reason) => {
                  try {
                    await run.mutateAsync({ routing: r, action, reason });
                    notifySuccess(`Routing ${r.routing_number}: ${action}`);
                  } catch (error) {
                    notifyError(describeError(error));
                    throw error;
                  }
                }}
              />
            </Group>
          </Group>
          <ValidationAlert report={validation.data} />
          {draft && canEdit && (
            <Button variant="light" w="fit-content" onClick={() => setAdding(true)}>
              Add operation
            </Button>
          )}
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Seq</Table.Th>
                <Table.Th>Operation</Table.Th>
                <Table.Th>Work center</Table.Th>
                <Table.Th>Workstation</Table.Th>
                <Table.Th ta="right">Setup min</Table.Th>
                <Table.Th ta="right">Run min/unit</Table.Th>
                <Table.Th>After</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(r.operations ?? []).map((o) => (
                <Table.Tr key={o.id}>
                  <Table.Td>{o.sequence}</Table.Td>
                  <Table.Td>
                    <Text size="sm" ff="monospace">
                      {o.operation_code}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {o.name}
                      {!o.is_mandatory && ' · optional'}
                    </Text>
                  </Table.Td>
                  <Table.Td>{o.work_center.code}</Table.Td>
                  <Table.Td>{o.workstation?.code ?? '–'}</Table.Td>
                  <Table.Td ta="right">{qty(o.setup_minutes)}</Table.Td>
                  <Table.Td ta="right">{qty(o.run_minutes_per_unit)}</Table.Td>
                  <Table.Td>
                    {o.predecessor_ids.map((id) => byId.get(id)).join(', ') || '–'}
                  </Table.Td>
                  <Table.Td>
                    {draft && canEdit && (
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        loading={ops.isPending}
                        onClick={() =>
                          void ops
                            .mutateAsync({ routing: r, removeOperationId: o.id })
                            .catch((e: unknown) => notifyError(describeError(e)))
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {adding && <AddOperationModal routing={r} onClose={() => setAdding(false)} />}
        </Stack>
      )}
    </QueryState>
  );
}
