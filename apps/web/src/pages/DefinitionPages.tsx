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
  MultiSelect,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  DefinitionStatus,
  type Bom,
  type BomLine,
  type DefinitionAction,
  type Routing,
  type RoutingOperation,
  type UpdateBomBody,
  type UpdateBomLineBody,
  type UpdateRoutingBody,
  type UpdateRoutingOperationBody,
} from '@mom/contracts';
import { describeError } from '../api/client';
import { useAccess } from '../api/access';
import {
  useBom,
  useBomAction,
  useBomExplosion,
  useBomHistory,
  useBomLine,
  useBomRevisions,
  useBomValidation,
  useBoms,
  useCreateBom,
  useCreateRouting,
  useDuplicateBom,
  useDuplicateRouting,
  useNewBomRevision,
  useNewRoutingRevision,
  useRouting,
  useRoutingAction,
  useRoutingHistory,
  useRoutingOperation,
  useRoutingRevisions,
  useRoutingValidation,
  useRoutings,
  useSetRoutingDependencies,
  useUpdateBom,
  useUpdateRouting,
  useWhereUsed,
} from '../api/production';
import { HistoryTable } from '../components/HistoryTable';
import { LifecycleActions } from '../components/LifecycleActions';
import {
  ItemPicker,
  PlantPicker,
  WorkCenterPicker,
  WorkstationPicker,
} from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { RoutingFlow, flowPredecessors } from '../components/RoutingFlow';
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

// -- shared definition modals --------------------------------------------------------------------
/** 'YYYY-MM-DD' for a date input, from an ISO date or timestamp. */
const dateInput = (value: string | null) => (value ? value.slice(0, 10) : '');

/** Edit the header of a draft BOM or routing revision. */
function EditHeaderModal({
  kind,
  definition,
  onClose,
}: {
  kind: 'bom' | 'routing';
  definition: Bom | Routing;
  onClose: () => void;
}) {
  const updateBom = useUpdateBom();
  const updateRouting = useUpdateRouting();
  const bom = kind === 'bom' ? (definition as Bom) : null;
  const routing = kind === 'routing' ? (definition as Routing) : null;
  const [name, setName] = useState(definition.name);
  const [description, setDescription] = useState(definition.description ?? '');
  const [siteId, setSiteId] = useState<string | null>(definition.site_id);
  const [from, setFrom] = useState(dateInput(definition.effective_from));
  const [to, setTo] = useState(dateInput(definition.effective_to));
  const [phantom, setPhantom] = useState(bom?.bom_type === 'phantom');
  const [baseQuantity, setBaseQuantity] = useState<number | string>(
    bom ? Number(bom.base_quantity) : 1,
  );
  const [network, setNetwork] = useState(routing?.sequencing === 'network');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    const common: Pick<
      UpdateRoutingBody,
      'name' | 'description' | 'site_id' | 'effective_from' | 'effective_to'
    > = {};
    if (name !== definition.name) common.name = name;
    if ((description || null) !== definition.description) common.description = description || null;
    if (siteId !== definition.site_id) common.site_id = siteId;
    if (from !== dateInput(definition.effective_from)) common.effective_from = from || null;
    if (to !== dateInput(definition.effective_to)) common.effective_to = to || null;
    try {
      if (bom) {
        const changes: UpdateBomBody = { ...common };
        const type = phantom ? 'phantom' : 'production';
        if (type !== bom.bom_type) changes.bom_type = type;
        if (Number(baseQuantity) !== Number(bom.base_quantity))
          changes.base_quantity = String(baseQuantity);
        if (Object.keys(changes).length) await updateBom.mutateAsync({ bom, changes });
      } else if (routing) {
        const changes: UpdateRoutingBody = { ...common };
        const sequencing = network ? 'network' : 'sequential';
        if (sequencing !== routing.sequencing) changes.sequencing = sequencing;
        if (Object.keys(changes).length) await updateRouting.mutateAsync({ routing, changes });
      }
      notifySuccess('Saved');
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'name',
          'description',
          'site_id',
          'effective_from',
          'effective_to',
          'base_quantity',
          'bom_type',
          'sequencing',
        ]),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Edit ${kind === 'bom' ? 'BOM' : 'routing'}`} centered>
      <Stack>
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
          data-autofocus
        />
        <Textarea
          label="Description"
          autosize
          minRows={2}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
          error={errors.description}
        />
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
          error={errors.site_id}
        />
        <SimpleGrid cols={2}>
          <TextInput
            type="date"
            label="Effective from"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
            error={errors.effective_from}
          />
          <TextInput
            type="date"
            label="Effective to"
            value={to}
            onChange={(e) => setTo(e.currentTarget.value)}
            error={errors.effective_to}
          />
        </SimpleGrid>
        {bom ? (
          <>
            <NumberInput
              label={`Base quantity (${bom.item.base_uom})`}
              description="Component quantities are per this many units of the product."
              min={0}
              value={baseQuantity}
              onChange={setBaseQuantity}
              error={errors.base_quantity}
            />
            <Checkbox
              label="Phantom (kit: its components go straight into the parent)"
              checked={phantom}
              onChange={(e) => setPhantom(e.currentTarget.checked)}
            />
          </>
        ) : (
          <Checkbox
            label="Network (operations with explicit predecessors)"
            description={
              routing?.sequencing === 'network'
                ? 'Switching to sequential removes the dependencies: operations then follow the sequence.'
                : undefined
            }
            checked={network}
            onChange={(e) => setNetwork(e.currentTarget.checked)}
            error={errors.sequencing}
          />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={updateBom.isPending || updateRouting.isPending}
            onClick={() => void submit()}
          >
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Copy a BOM or routing (any revision) into a new number, optionally for another product. */
function DuplicateModal({
  kind,
  definition,
  onClose,
}: {
  kind: 'bom' | 'routing';
  definition: Bom | Routing;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const duplicateBom = useDuplicateBom();
  const duplicateRouting = useDuplicateRouting();
  const [number, setNumber] = useState('');
  const [itemId, setItemId] = useState<string | null>(null);
  const [name, setName] = useState(definition.name);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const numberField = kind === 'bom' ? 'bom_number' : 'routing_number';
  const submit = async () => {
    try {
      if (kind === 'bom') {
        const copy = await duplicateBom.mutateAsync({
          bom: definition as Bom,
          body: { bom_number: number, item_id: itemId, name: name || null },
        });
        notifySuccess(`BOM ${copy.bom_number} created`);
        void navigate({ to: '/boms/$bomId', params: { bomId: copy.id } });
      } else {
        const copy = await duplicateRouting.mutateAsync({
          routing: definition as Routing,
          body: { routing_number: number, item_id: itemId, name: name || null },
        });
        notifySuccess(`Routing ${copy.routing_number} created`);
        void navigate({ to: '/routings/$routingId', params: { routingId: copy.id } });
      }
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, [numberField, 'item_id', 'name']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={`Duplicate ${kind === 'bom' ? 'BOM' : 'routing'} ${
        'bom_number' in definition ? definition.bom_number : definition.routing_number
      } rev ${definition.revision}`}
      centered
    >
      <Stack>
        <Text size="sm" c="dimmed">
          Creates revision 1 of a new {kind === 'bom' ? 'BOM' : 'routing'} as a draft, with the same{' '}
          {kind === 'bom' ? 'components and alternatives' : 'operations and dependencies'}.
        </Text>
        <TextInput
          label="New number"
          value={number}
          onChange={(e) => setNumber(e.currentTarget.value)}
          error={errors[numberField]}
          data-autofocus
        />
        <ItemPicker
          label="Product"
          placeholder={`Same product (${definition.item.code})`}
          value={itemId}
          onChange={setItemId}
          error={errors.item_id}
        />
        <TextInput
          label="Name"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          error={errors.name}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={duplicateBom.isPending || duplicateRouting.isPending}
            disabled={!number.trim()}
            onClick={() => void submit()}
          >
            Duplicate
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- BOM detail ----------------------------------------------------------------------------------
interface AlternativeRow {
  key: string;
  itemId: string | null;
  /** Fixed label of an alternative already on the line (its item cannot be changed). */
  label: string | null;
  quantity: number | string;
  priority: number | string;
  /** Empty: the component's base unit; another unit needs a conversion in Inventory. */
  uom: string | null;
  notes: string | null;
}

const toAlternativeRows = (line: BomLine | null): AlternativeRow[] =>
  (line?.alternatives ?? []).map((a) => ({
    key: a.id,
    itemId: a.item.id,
    label: `${a.item.code} · ${a.item.name}`,
    quantity: Number(a.quantity),
    priority: a.priority,
    uom: a.uom,
    notes: a.notes,
  }));

const alternativesBody = (rows: AlternativeRow[]) =>
  rows
    .filter((r) => r.itemId)
    .map((r) => ({
      item_id: r.itemId ?? '',
      quantity: String(r.quantity || 0),
      priority: Number(r.priority) || 1,
      uom: r.uom?.trim().toUpperCase() || null,
      notes: r.notes?.trim() || null,
    }));

/** Substitute components: used instead of the line's component, lowest priority number first. */
function AlternativesEditor({
  rows,
  onChange,
  error,
}: {
  rows: AlternativeRow[];
  onChange: (rows: AlternativeRow[]) => void;
  error?: string;
}) {
  const set = (key: string, patch: Partial<AlternativeRow>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Text size="sm" fw={500}>
          Alternatives
        </Text>
        <Button
          size="xs"
          variant="subtle"
          disabled={rows.length >= 10}
          onClick={() =>
            onChange([
              ...rows,
              {
                key: crypto.randomUUID(),
                itemId: null,
                label: null,
                quantity: 1,
                priority: rows.length + 1,
                uom: null,
                notes: null,
              },
            ])
          }
        >
          Add alternative
        </Button>
      </Group>
      {rows.length === 0 && (
        <Text size="xs" c="dimmed">
          None. Add a substitute component that may be used when this one is not available.
        </Text>
      )}
      {rows.map((r) => (
        <Stack key={r.key} gap={4}>
          <Group gap="xs" align="flex-end" wrap="nowrap">
            {r.label ? (
              <TextInput label="Component" value={r.label} disabled style={{ flex: 1 }} />
            ) : (
              <ItemPicker
                label="Component"
                value={r.itemId}
                onChange={(v) => set(r.key, { itemId: v })}
                style={{ flex: 1 }}
              />
            )}
            <NumberInput
              label="Quantity"
              min={0}
              w={110}
              value={r.quantity}
              onChange={(v) => set(r.key, { quantity: v })}
            />
            <NumberInput
              label="Priority"
              min={1}
              max={99}
              allowDecimal={false}
              w={90}
              value={r.priority}
              onChange={(v) => set(r.key, { priority: v })}
            />
            <Button
              variant="subtle"
              color="red"
              onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
            >
              Remove
            </Button>
          </Group>
          <Group gap="xs" wrap="nowrap">
            <TextInput
              aria-label="Alternative unit"
              placeholder="Unit (base unit)"
              maxLength={10}
              w={140}
              value={r.uom ?? ''}
              onChange={(e) => set(r.key, { uom: e.currentTarget.value || null })}
            />
            <TextInput
              aria-label="Alternative notes"
              placeholder="Notes, e.g. when to use it"
              maxLength={1000}
              style={{ flex: 1 }}
              value={r.notes ?? ''}
              onChange={(e) => set(r.key, { notes: e.currentTarget.value || null })}
            />
          </Group>
        </Stack>
      ))}
      {error && (
        <Text size="xs" c="red">
          {error}
        </Text>
      )}
    </Stack>
  );
}

/** Add a component line, or edit one (its component stays; remove and re-add to change it). */
function LineModal({
  bom,
  line: existing,
  onClose,
}: {
  bom: Bom;
  line: BomLine | null;
  onClose: () => void;
}) {
  const line = useBomLine();
  const [itemId, setItemId] = useState<string | null>(existing?.component.id ?? null);
  const [lineNo, setLineNo] = useState<number | string>(existing?.line_no ?? '');
  const [quantity, setQuantity] = useState<number | string>(
    existing ? Number(existing.quantity) : 1,
  );
  const [scrap, setScrap] = useState<number | string>(
    existing ? Number(existing.scrap_percentage) : 0,
  );
  /** Empty: the component's base unit. */
  const [uom, setUom] = useState(existing?.uom ?? '');
  const [operation, setOperation] = useState(existing?.consume_at_operation ?? '');
  const [backflush, setBackflush] = useState(existing?.issue_method === 'backflush');
  const [optional, setOptional] = useState(existing?.is_optional ?? false);
  const [notes, setNotes] = useState(existing?.notes ?? '');
  const [alternatives, setAlternatives] = useState(() => toAlternativeRows(existing));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (existing) {
        const changes: UpdateBomLineBody = {};
        if (Number(lineNo) && Number(lineNo) !== existing.line_no) changes.line_no = Number(lineNo);
        if (Number(quantity) !== Number(existing.quantity)) changes.quantity = String(quantity);
        const unit = uom.trim().toUpperCase() || existing.base_uom || existing.uom;
        if (unit !== existing.uom) changes.uom = unit;
        if (Number(scrap || 0) !== Number(existing.scrap_percentage))
          changes.scrap_percentage = String(scrap || 0);
        if ((operation.trim() || null) !== existing.consume_at_operation)
          changes.consume_at_operation = operation.trim() || null;
        const issue = backflush ? 'backflush' : 'manual';
        if (issue !== existing.issue_method) changes.issue_method = issue;
        if (optional !== existing.is_optional) changes.is_optional = optional;
        if ((notes.trim() || null) !== existing.notes) changes.notes = notes.trim() || null;
        const alts = alternativesBody(alternatives);
        const before = alternativesBody(toAlternativeRows(existing));
        if (JSON.stringify(alts) !== JSON.stringify(before)) changes.alternatives = alts;
        // Saving a converted line unchanged takes inventory's current conversion factor.
        if (
          !Object.keys(changes).length &&
          existing.base_uom &&
          existing.uom !== existing.base_uom
        ) {
          changes.quantity = existing.quantity;
        }
        if (Object.keys(changes).length) {
          await line.mutateAsync({ bom, updateLineId: existing.id, changes });
        }
        notifySuccess(`Line ${existing.line_no} saved`);
      } else {
        await line.mutateAsync({
          bom,
          add: {
            component_item_id: itemId ?? '',
            line_no: Number(lineNo) || null,
            quantity: String(quantity),
            uom: uom.trim().toUpperCase() || null,
            scrap_percentage: String(scrap || 0),
            consume_at_operation: operation.trim() || null,
            issue_method: backflush ? 'backflush' : 'manual',
            is_optional: optional,
            notes: notes.trim() || null,
            alternatives: alternativesBody(alternatives),
          },
        });
        notifySuccess('Line added');
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'component_item_id',
          'line_no',
          'quantity',
          'uom',
          'scrap_percentage',
          'consume_at_operation',
          'notes',
          'alternatives',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={existing ? `Edit line ${existing.line_no}` : 'Add component'}
      centered
      size="lg"
    >
      <Stack>
        {existing ? (
          <TextInput
            label="Component"
            value={`${existing.component.code} · ${existing.component.name}`}
            disabled
          />
        ) : (
          <ItemPicker
            label="Component"
            value={itemId}
            onChange={setItemId}
            error={errors.component_item_id}
          />
        )}
        <SimpleGrid cols={4}>
          <NumberInput
            label="Line"
            placeholder="next"
            min={1}
            max={9999}
            allowDecimal={false}
            value={lineNo}
            onChange={setLineNo}
            error={errors.line_no}
          />
          <NumberInput
            label={`Quantity per ${qty(bom.base_quantity)}`}
            min={0}
            value={quantity}
            onChange={setQuantity}
            error={errors.quantity}
          />
          <TextInput
            label="Unit"
            placeholder={existing?.base_uom ?? 'base unit'}
            description={
              existing?.base_uom && existing.uom !== existing.base_uom
                ? `= ${qty(existing.base_quantity)} ${existing.base_uom}`
                : undefined
            }
            maxLength={10}
            value={uom}
            onChange={(e) => setUom(e.currentTarget.value)}
            error={errors.uom}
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
        <AlternativesEditor
          rows={alternatives}
          onChange={setAlternatives}
          error={errors.alternatives}
        />
        <Textarea
          label="Notes"
          autosize
          minRows={1}
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
          error={errors.notes}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={line.isPending} onClick={() => void submit()}>
            {existing ? 'Save' : 'Add'}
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

function BomHistory({ id }: { id: string }) {
  const history = useBomHistory(id);
  return (
    <HistoryTable transitions={history.data} isLoading={history.isLoading} error={history.error} />
  );
}

function RoutingHistory({ id }: { id: string }) {
  const history = useRoutingHistory(id);
  return (
    <HistoryTable transitions={history.data} isLoading={history.isLoading} error={history.error} />
  );
}

function RevisionsTable({
  revisions,
  onOpen,
}: {
  revisions: (Bom | Routing)[];
  onOpen: (id: string) => void;
}) {
  return (
    <Table verticalSpacing="xs" highlightOnHover>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Revision</Table.Th>
          <Table.Th>Name</Table.Th>
          <Table.Th>Status</Table.Th>
          <Table.Th>Effective</Table.Th>
          <Table.Th>Activated</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {revisions.map((r) => (
          <Table.Tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(r.id)}>
            <Table.Td>rev {r.revision}</Table.Td>
            <Table.Td>{r.name}</Table.Td>
            <Table.Td>
              <StatusBadge status={r.status} />
            </Table.Td>
            <Table.Td>
              {dateInput(r.effective_from) || '…'} – {dateInput(r.effective_to) || '…'}
            </Table.Td>
            <Table.Td>{formatOptionalDateTime(r.activated_at)}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

type BomEditing =
  { kind: 'line'; line: BomLine | null } | { kind: 'header' } | { kind: 'duplicate' };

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
  const [editing, setEditing] = useState<BomEditing | null>(null);
  const canEdit = access.can('product_definition.bom.update');
  const canCreate = access.can('product_definition.bom.create');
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
              {b.description && <Text size="sm">{b.description}</Text>}
              <Text size="sm" c="dimmed">
                Effective {dateInput(b.effective_from) || '…'} – {dateInput(b.effective_to) || '…'}{' '}
                · Approved {formatOptionalDateTime(b.approved_at)} · Activated{' '}
                {formatOptionalDateTime(b.activated_at)}
              </Text>
            </div>
            <Group gap="xs">
              {draft && canEdit && (
                <Button variant="default" onClick={() => setEditing({ kind: 'header' })}>
                  Edit
                </Button>
              )}
              {canCreate && (
                <Button variant="default" onClick={() => setEditing({ kind: 'duplicate' })}>
                  Duplicate
                </Button>
              )}
              {canCreate && !draft && (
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
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="lines" pt="md">
              <Stack>
                {draft && canEdit && (
                  <Button
                    variant="light"
                    w="fit-content"
                    onClick={() => setEditing({ kind: 'line', line: null })}
                  >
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
                          {l.notes && (
                            <Text size="xs" c="dimmed">
                              {l.notes}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">
                          {qty(l.quantity)} {l.uom}
                          {l.base_uom && l.uom !== l.base_uom && (
                            <Text size="xs" c="dimmed">
                              = {qty(l.base_quantity)} {l.base_uom}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td ta="right">{qty(l.scrap_percentage)}</Table.Td>
                        <Table.Td>{l.consume_at_operation ?? '–'}</Table.Td>
                        <Table.Td>{l.issue_method}</Table.Td>
                        <Table.Td>
                          {l.alternatives.length === 0
                            ? '–'
                            : l.alternatives.map((a) => (
                                <Text key={a.id} size="sm">
                                  {a.priority}. {a.item.code} × {qty(a.quantity)} {a.uom}
                                  {a.base_uom &&
                                    a.uom !== a.base_uom &&
                                    ` (= ${qty(a.base_quantity)} ${a.base_uom})`}
                                  {a.notes && (
                                    <Text span size="xs" c="dimmed">
                                      {' '}
                                      · {a.notes}
                                    </Text>
                                  )}
                                </Text>
                              ))}
                        </Table.Td>
                        <Table.Td>
                          {draft && canEdit && (
                            <Group gap={4} wrap="nowrap" justify="flex-end">
                              <Button
                                size="xs"
                                variant="subtle"
                                onClick={() => setEditing({ kind: 'line', line: l })}
                              >
                                Edit
                              </Button>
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
                            </Group>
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
              <QueryState isLoading={revisions.isLoading} error={revisions.error}>
                <RevisionsTable
                  revisions={revisions.data ?? []}
                  onOpen={(id) => void navigate({ to: '/boms/$bomId', params: { bomId: id } })}
                />
              </QueryState>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <BomHistory id={b.id} />
            </Tabs.Panel>
          </Tabs>
          {editing?.kind === 'line' && (
            <LineModal bom={b} line={editing.line} onClose={() => setEditing(null)} />
          )}
          {editing?.kind === 'header' && (
            <EditHeaderModal kind="bom" definition={b} onClose={() => setEditing(null)} />
          )}
          {editing?.kind === 'duplicate' && (
            <DuplicateModal kind="bom" definition={b} onClose={() => setEditing(null)} />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- routing detail ------------------------------------------------------------------------------
/** Add an operation, or edit one of a draft routing. */
function OperationModal({
  routing,
  operation: existing,
  onClose,
}: {
  routing: Routing;
  operation: RoutingOperation | null;
  onClose: () => void;
}) {
  const op = useRoutingOperation();
  const next = Math.max(0, ...(routing.operations ?? []).map((o) => o.sequence)) + 10;
  const [code, setCode] = useState(existing?.operation_code ?? String(next).padStart(4, '0'));
  const [sequence, setSequence] = useState<number | string>(existing?.sequence ?? next);
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  const [instructions, setInstructions] = useState(existing?.instructions ?? '');
  const [workCenterId, setWorkCenterId] = useState<string | null>(existing?.work_center.id ?? null);
  const [workstationId, setWorkstationId] = useState<string | null>(
    existing?.workstation?.id ?? null,
  );
  const [setup, setSetup] = useState<number | string>(
    existing ? Number(existing.setup_minutes) : 0,
  );
  const [run, setRun] = useState<number | string>(
    existing ? Number(existing.run_minutes_per_unit) : 0,
  );
  const [mandatory, setMandatory] = useState(existing?.is_mandatory ?? true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (existing) {
        const changes: UpdateRoutingOperationBody = {};
        if (code !== existing.operation_code) changes.operation_code = code;
        if (Number(sequence) !== existing.sequence) changes.sequence = Number(sequence);
        if (name !== existing.name) changes.name = name;
        if ((description.trim() || null) !== existing.description)
          changes.description = description.trim() || null;
        if ((instructions.trim() || null) !== existing.instructions)
          changes.instructions = instructions.trim() || null;
        if (workCenterId && workCenterId !== existing.work_center.id)
          changes.work_center_id = workCenterId;
        if (workstationId !== (existing.workstation?.id ?? null))
          changes.workstation_id = workstationId;
        if (Number(setup || 0) !== Number(existing.setup_minutes))
          changes.setup_minutes = String(setup || 0);
        if (Number(run || 0) !== Number(existing.run_minutes_per_unit))
          changes.run_minutes_per_unit = String(run || 0);
        if (mandatory !== existing.is_mandatory) changes.is_mandatory = mandatory;
        if (Object.keys(changes).length) {
          await op.mutateAsync({ routing, updateOperationId: existing.id, changes });
        }
        notifySuccess(`Operation ${code} saved`);
      } else {
        await op.mutateAsync({
          routing,
          add: {
            operation_code: code,
            sequence: Number(sequence),
            name,
            description: description.trim() || null,
            instructions: instructions.trim() || null,
            work_center_id: workCenterId ?? '',
            workstation_id: workstationId,
            setup_minutes: String(setup || 0),
            run_minutes_per_unit: String(run || 0),
            is_mandatory: mandatory,
          },
        });
        notifySuccess('Operation added');
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'operation_code',
          'sequence',
          'name',
          'description',
          'instructions',
          'work_center_id',
          'workstation_id',
          'setup_minutes',
          'run_minutes_per_unit',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={existing ? `Edit operation ${existing.operation_code}` : 'Add operation'}
      centered
      size="lg"
    >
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
            allowDecimal={false}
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
        <Textarea
          label="Description"
          autosize
          minRows={1}
          value={description}
          onChange={(e) => setDescription(e.currentTarget.value)}
          error={errors.description}
        />
        <Textarea
          label="Work instructions"
          autosize
          minRows={2}
          maxRows={10}
          value={instructions}
          onChange={(e) => setInstructions(e.currentTarget.value)}
          error={errors.instructions}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={op.isPending} onClick={() => void submit()}>
            {existing ? 'Save' : 'Add'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/**
 * Predecessors of every operation of a network routing, saved as one graph (the server
 * refuses cycles and dangling operations).
 */
function DependenciesModal({ routing, onClose }: { routing: Routing; onClose: () => void }) {
  const save = useSetRoutingDependencies();
  const operations = routing.operations ?? [];
  const [predecessors, setPredecessors] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(operations.map((o) => [o.id, o.predecessor_ids])),
  );
  const [error, setError] = useState<string | null>(null);
  // Diagram edit: an arrow from → to adds `from` to `to`'s predecessors, or removes it.
  const toggle = (from: string, to: string) =>
    setPredecessors((prev) => {
      const list = prev[to] ?? [];
      return {
        ...prev,
        [to]: list.includes(from) ? list.filter((p) => p !== from) : [...list, from],
      };
    });
  const submit = async () => {
    setError(null);
    try {
      await save.mutateAsync({
        routing,
        body: {
          dependencies: Object.entries(predecessors).flatMap(([successor, preds]) =>
            preds.map((p) => ({ predecessor_id: p, successor_id: successor })),
          ),
        },
      });
      notifySuccess('Dependencies saved');
      onClose();
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Operation dependencies" centered size="xl">
      <Stack>
        <Text size="sm" c="dimmed">
          An operation can start once all of its predecessors have produced output. Operations
          without predecessors start first; operations may run in parallel.
        </Text>
        <RoutingFlow operations={operations} predecessors={predecessors} onToggle={toggle} />
        {operations.map((o) => (
          <MultiSelect
            key={o.id}
            label={`${o.operation_code} · ${o.name}`}
            placeholder="No predecessor (starts first)"
            data={operations
              .filter((x) => x.id !== o.id)
              .map((x) => ({ value: x.id, label: `${x.operation_code} · ${x.name}` }))}
            value={predecessors[o.id] ?? []}
            onChange={(v) => setPredecessors((prev) => ({ ...prev, [o.id]: v }))}
            clearable
          />
        ))}
        {error && <Alert color="red">{error}</Alert>}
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

type RoutingEditing =
  | { kind: 'operation'; operation: RoutingOperation | null }
  | { kind: 'dependencies' }
  | { kind: 'header' }
  | { kind: 'duplicate' };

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
  const revisions = useRoutingRevisions(routingId);
  const run = useRoutingAction();
  const ops = useRoutingOperation();
  const newRevision = useNewRoutingRevision();
  const [editing, setEditing] = useState<RoutingEditing | null>(null);
  const canEdit = access.can('product_definition.routing.update');
  const canCreate = access.can('product_definition.routing.create');
  const byId = new Map((r?.operations ?? []).map((o) => [o.id, o.operation_code]));
  const close = () => setEditing(null);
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
              {r.description && <Text size="sm">{r.description}</Text>}
              <Text size="sm" c="dimmed">
                Effective {dateInput(r.effective_from) || '…'} – {dateInput(r.effective_to) || '…'}{' '}
                · Approved {formatOptionalDateTime(r.approved_at)} · Activated{' '}
                {formatOptionalDateTime(r.activated_at)}
              </Text>
            </div>
            <Group gap="xs">
              {draft && canEdit && (
                <Button variant="default" onClick={() => setEditing({ kind: 'header' })}>
                  Edit
                </Button>
              )}
              {canCreate && (
                <Button variant="default" onClick={() => setEditing({ kind: 'duplicate' })}>
                  Duplicate
                </Button>
              )}
              {canCreate && !draft && (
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
          <Tabs defaultValue="operations" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="operations">Operations ({r.operation_count})</Tabs.Tab>
              <Tabs.Tab value="flow">Flow</Tabs.Tab>
              <Tabs.Tab value="revisions">Revisions</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="operations" pt="md">
              <Stack>
                {draft && canEdit && (
                  <Group gap="xs">
                    <Button
                      variant="light"
                      onClick={() => setEditing({ kind: 'operation', operation: null })}
                    >
                      Add operation
                    </Button>
                    {r.sequencing === 'network' && (r.operations ?? []).length > 1 && (
                      <Button
                        variant="default"
                        onClick={() => setEditing({ kind: 'dependencies' })}
                      >
                        Edit dependencies
                      </Button>
                    )}
                  </Group>
                )}
                {r.sequencing === 'sequential' && (
                  <Text size="xs" c="dimmed">
                    Sequential: each operation follows the previous one by sequence. Switch the
                    routing to network (Edit) to run operations in parallel.
                  </Text>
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
                            <Group gap={4} wrap="nowrap" justify="flex-end">
                              <Button
                                size="xs"
                                variant="subtle"
                                onClick={() => setEditing({ kind: 'operation', operation: o })}
                              >
                                Edit
                              </Button>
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
                            </Group>
                          )}
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="flow" pt="md">
              <Stack gap="xs">
                <Text size="xs" c="dimmed">
                  {r.sequencing === 'network'
                    ? 'Each arrow runs from an operation to one that waits for it; operations in the same column may run in parallel.'
                    : 'Sequential: each operation follows the previous one by sequence.'}{' '}
                  Dashed: optional.
                </Text>
                <RoutingFlow
                  operations={r.operations ?? []}
                  predecessors={flowPredecessors(r.operations ?? [], r.sequencing)}
                />
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="revisions" pt="md">
              <QueryState isLoading={revisions.isLoading} error={revisions.error}>
                <RevisionsTable
                  revisions={revisions.data ?? []}
                  onOpen={(id) =>
                    void navigate({ to: '/routings/$routingId', params: { routingId: id } })
                  }
                />
              </QueryState>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <RoutingHistory id={r.id} />
            </Tabs.Panel>
          </Tabs>
          {editing?.kind === 'operation' && (
            <OperationModal routing={r} operation={editing.operation} onClose={close} />
          )}
          {editing?.kind === 'dependencies' && <DependenciesModal routing={r} onClose={close} />}
          {editing?.kind === 'header' && (
            <EditHeaderModal kind="routing" definition={r} onClose={close} />
          )}
          {editing?.kind === 'duplicate' && (
            <DuplicateModal kind="routing" definition={r} onClose={close} />
          )}
        </Stack>
      )}
    </QueryState>
  );
}
