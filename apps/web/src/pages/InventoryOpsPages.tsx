/**
 * Inventory operations (plan §3): stock movements, reservations, lots and serials,
 * material consumption and stock adjustments, each with a list and a detail screen.
 * Actions are shown only when the server lists them (`allowed_actions`) and the user holds
 * the permission in the plant; the server re-checks both.
 */
import { useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import {
  ActionIcon,
  Alert,
  Anchor,
  Button,
  Card,
  Group,
  Modal,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { z } from 'zod';
import {
  AdjustmentReason,
  ConsumptionReferenceType,
  ExpiryState,
  LotOrigin,
  MOVEMENT_DIRECTION,
  MOVEMENT_ENDPOINT_TYPES,
  OrderMaterial,
  ReservationReferenceType,
  SerialStatus,
  StockStatus,
  WastageReason,
  type MovementEndpoint,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { api, describeError } from '../api/client';
import {
  useAdjustment,
  useAdjustments,
  useAvailabilityCheck,
  useCompatibleParts,
  useConsumptionRecord,
  useConsumptionRecords,
  useLot,
  useLots,
  useMovement,
  useMovements,
  useReservation,
  useReservations,
  useSerial,
  useSerials,
  useTraceability,
} from '../api/inventory';
import { useSession } from '../api/session';
import {
  Facts,
  InvBadge,
  InventoryItemPicker,
  ItemLink,
  LineEditor,
  LoadMore,
  LocationPicker,
  LocationText,
  LotText,
  WarehousePicker,
  day,
  emptyLine,
  done,
  label,
  lineBody,
  money,
  q,
  useInvRun,
  type LineDraft,
} from '../components/InventoryParts';
import { MachinePicker } from '../components/MachineParts';
import { PlantPicker, ProductionOrderPicker } from '../components/Pickers';
import { LotQualityPanel } from '../components/QualityParts';
import { QueryState } from '../components/QueryState';
import {
  ActionBar,
  Empty,
  FormModal,
  PlantName,
  dateTime,
  type FieldSpec,
} from '../components/WorkforceParts';
import { fieldErrors } from '../lib/forms';
import { BalanceTable, LedgerTable } from './InventoryPages';

const opts = (values: readonly string[]) => values.map((v) => ({ value: v, label: label(v) }));

function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

/** Permission behind each lifecycle action (plan §9.1); the server enforces the same. */
const ACTION_PERMISSION: Record<string, string> = {
  post: 'inventory.movement.post',
  cancel: 'inventory.movement.create',
  reverse: 'inventory.movement.reverse',
};
const RESERVATION_PERMISSION: Record<string, string> = {
  submit: 'inventory.reservation.create',
  cancel: 'inventory.reservation.create',
  approve: 'inventory.reservation.approve',
  reject: 'inventory.reservation.approve',
  allocate: 'inventory.reservation.create',
  release: 'inventory.reservation.release',
  issue: 'inventory.reservation.issue',
};
/** Decisions that separation of duties keeps from the requester. */
const DECISIONS = new Set(['approve', 'reject']);
const ADJUSTMENT_PERMISSION: Record<string, string> = {
  submit: 'inventory.adjustment.create',
  cancel: 'inventory.adjustment.create',
  approve: 'inventory.adjustment.approve',
  reject: 'inventory.adjustment.approve',
  post: 'inventory.adjustment.post',
};

// -- movements -----------------------------------------------------------------------------------
const ENDPOINT_LABELS: Record<MovementEndpoint, string> = {
  receipts: 'Receipt',
  'production-receipts': 'Production receipt',
  issues: 'Issue',
  transfers: 'Transfer',
  returns: 'Return',
  scrap: 'Scrap',
  'status-changes': 'Status change',
};

export function MovementsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [type, setType] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [reference, setReference] = useState('');
  const [ref] = useDebouncedValue(reference, 250);
  const [creating, setCreating] = useState<MovementEndpoint | null>(null);
  const movements = useMovements({ siteId, type, status, reference: ref });
  const access = useAccess();
  const navigate = useNavigate();
  const rows = movements.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Stock movements</Title>
        {access.canAny('inventory.movement.create') && (
          <Group gap="xs">
            {(Object.keys(ENDPOINT_LABELS) as MovementEndpoint[]).map((e) => (
              <Button
                key={e}
                size="xs"
                variant={e === 'receipts' ? 'filled' : 'light'}
                onClick={() => setCreating(e)}
              >
                {ENDPOINT_LABELS[e]}
              </Button>
            ))}
          </Group>
        )}
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Type"
          clearable
          data={opts(Object.keys(MOVEMENT_DIRECTION))}
          value={type}
          onChange={setType}
        />
        <Select
          label="Status"
          clearable
          data={opts(['draft', 'posted', 'cancelled'])}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Reference"
          value={reference}
          onChange={(e) => setReference(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={movements.isLoading} error={movements.error}>
        {rows.length === 0 ? (
          <Empty>No movements.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Reference</Table.Th>
                <Table.Th ta="right">Lines</Table.Th>
                <Table.Th ta="right">Quantity</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>When</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((m) => (
                <Table.Tr
                  key={m.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/movements/$movementId',
                      params: { movementId: m.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{m.movement_number}</Table.Td>
                  <Table.Td>
                    {label(m.movement_type)}
                    {m.is_reversal ? ' (reversal)' : ''}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={m.site_id} />
                  </Table.Td>
                  <Table.Td>{m.reference_number ?? '–'}</Table.Td>
                  <Table.Td ta="right">{m.line_count}</Table.Td>
                  <Table.Td ta="right">{q(m.total_quantity)}</Table.Td>
                  <Table.Td>
                    <InvBadge value={m.status} />
                    {m.reversed_by_id && <InvBadge value="released" size="xs" />}
                  </Table.Td>
                  <Table.Td>{dateTime(m.occurred_at)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={movements} />
      </QueryState>
      {creating && (
        <NewMovementModal
          endpoint={creating}
          initialSite={siteId}
          onClose={() => setCreating(null)}
        />
      )}
    </Stack>
  );
}

function NewMovementModal({
  endpoint,
  initialSite,
  onClose,
}: {
  endpoint: MovementEndpoint;
  initialSite: string | null;
  onClose: () => void;
}) {
  const types = MOVEMENT_ENDPOINT_TYPES[endpoint] as readonly string[];
  const [type, setType] = useState(types[0]!);
  const [siteId, setSiteId] = useState<string | null>(initialSite);
  const [reference, setReference] = useState('');
  const [referenceType, setReferenceType] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [toStatus, setToStatus] = useState<string | null>(
    endpoint === 'status-changes' ? 'quarantine' : null,
  );
  const [post, setPost] = useState(true);
  const [lines, setLines] = useState<LineDraft[]>([emptyLine()]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const { submit } = useInvRun();
  const access = useAccess();
  const navigate = useNavigate();
  const dir = MOVEMENT_DIRECTION[type as keyof typeof MOVEMENT_DIRECTION];
  const direction = dir === 'both' ? 'in' : dir;
  const save = async () => {
    setBusy(true);
    try {
      const body = {
        site_id: siteId,
        movement_type: type,
        reference_type: referenceType,
        reference_number: reference.trim() || null,
        reason: reason.trim() || null,
        post,
        lines: lines.map((l) => ({
          ...lineBody(l, direction),
          ...(endpoint === 'status-changes'
            ? { from_status: 'available', to_status: toStatus }
            : {}),
        })),
      };
      const result = (await submit(
        { path: `/movements/${endpoint}`, body },
        post ? 'Movement posted' : 'Draft saved',
      )) as { id: string };
      onClose();
      void navigate({ to: '/inventory/movements/$movementId', params: { movementId: result.id } });
    } catch (error) {
      setErrors({ ...fieldErrors(error, []), _: describeError(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={`New ${ENDPOINT_LABELS[endpoint].toLowerCase()}`}
      size="xl"
      centered
    >
      <Stack>
        {errors._ && <Alert color="red">{errors._}</Alert>}
        <Group grow align="flex-end">
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} error={errors.site_id} />
          {types.length > 1 && (
            <Select
              label="Type"
              data={opts(types)}
              value={type}
              onChange={(v) => v && setType(v)}
            />
          )}
          <Select
            label="Reference type"
            clearable
            data={opts([
              'purchase_order',
              'production_order',
              'maintenance_work_order',
              'sales_order',
              'internal',
              'other',
            ])}
            value={referenceType}
            onChange={setReferenceType}
          />
          <TextInput
            label="Reference number"
            value={reference}
            onChange={(e) => setReference(e.currentTarget.value)}
          />
        </Group>
        {endpoint === 'status-changes' && (
          <Select
            label="New status"
            data={opts(StockStatus.options)}
            value={toStatus}
            onChange={setToStatus}
          />
        )}
        <LineEditor
          siteId={siteId}
          direction={direction}
          lines={lines}
          setLines={setLines}
          errors={errors}
        />
        <Textarea
          label="Reason / notes"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          error={errors.reason}
        />
        <Switch
          label="Post now (otherwise save a draft)"
          checked={post}
          disabled={!access.canAny('inventory.movement.post')}
          onChange={(e) => setPost(e.currentTarget.checked)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            {post ? 'Post' : 'Save draft'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function MovementDetailPage() {
  const { movementId } = useParams({ from: '/app/inventory/movements/$movementId' });
  const movement = useMovement(movementId);
  const access = useAccess();
  const { submit } = useInvRun();
  const navigate = useNavigate();
  const m = movement.data;
  return (
    <QueryState isLoading={movement.isLoading} error={movement.error}>
      {m && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2} ff="monospace">
                {m.movement_number}
              </Title>
              <Group gap="xs">
                <InvBadge value={m.status} />
                <Text size="sm" c="dimmed">
                  {label(m.movement_type)} · <PlantName siteId={m.site_id} />
                </Text>
              </Group>
            </div>
            <ActionBar
              actions={m.allowed_actions.filter((a) =>
                access.can(ACTION_PERMISSION[a] ?? '', m.site_id),
              )}
              reasonRequired={['reverse']}
              confirm={{
                post: 'Posting updates stock, lots and values now. Only a reversal can undo it.',
              }}
              onAction={(a, reason) =>
                submit(
                  {
                    path: `/movements/${m.id}/${a}`,
                    body: a === 'post' ? {} : { reason },
                    version: m.version,
                  },
                  `Movement ${done(a)}`,
                )
              }
            />
          </Group>
          <Facts
            rows={[
              [
                'Reference',
                `${m.reference_type ? label(m.reference_type) : '–'} ${m.reference_number ?? ''}`,
              ],
              ['Occurred', dateTime(m.occurred_at)],
              ['Posted', dateTime(m.posted_at)],
              ['Reason', m.reason ?? '–'],
              ['External id', m.external_id ? `${m.external_source}:${m.external_id}` : '–'],
              [
                'Reversal',
                m.reversal_of_id ? (
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    onClick={() =>
                      void navigate({
                        to: '/inventory/movements/$movementId',
                        params: { movementId: m.reversal_of_id! },
                      })
                    }
                  >
                    reverses another movement
                  </Button>
                ) : m.reversed_by_id ? (
                  <Button
                    size="compact-xs"
                    variant="subtle"
                    onClick={() =>
                      void navigate({
                        to: '/inventory/movements/$movementId',
                        params: { movementId: m.reversed_by_id! },
                      })
                    }
                  >
                    reversed — open reversal
                  </Button>
                ) : (
                  '–'
                ),
              ],
            ]}
          />
          <Card withBorder>
            <Text fw={600} mb="xs">
              Lines
            </Text>
            <Table fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>#</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th ta="right">Quantity</Table.Th>
                  <Table.Th>From</Table.Th>
                  <Table.Th>To</Table.Th>
                  <Table.Th>Lot / serials</Table.Th>
                  <Table.Th ta="right">Unit cost</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {m.lines.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.line_no}</Table.Td>
                    <Table.Td>
                      <ItemLink item={l.item} />
                    </Table.Td>
                    <Table.Td ta="right">
                      {q(l.quantity, l.uom)}
                      {l.uom !== l.base_uom && (
                        <Text size="xs" c="dimmed">
                          = {q(l.base_quantity, l.base_uom)}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={l.from_location} />
                      {l.from_status && <InvBadge value={l.from_status} size="xs" />}
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={l.to_location} />
                      {l.to_status && <InvBadge value={l.to_status} size="xs" />}
                    </Table.Td>
                    <Table.Td>
                      {l.lot ? <LotText lot={l.lot} /> : (l.lot_number ?? '')}
                      {l.serial_numbers.length > 0 && (
                        <Text size="xs" c="dimmed">
                          {l.serial_numbers.join(', ')}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td ta="right">{money(l.unit_cost)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Card>
          {m.entries.length > 0 && (
            <Card withBorder>
              <Text fw={600} mb="xs">
                Ledger entries
              </Text>
              <Table fz="sm">
                <Table.Tbody>
                  {m.entries.map((e) => (
                    <Table.Tr key={e.id}>
                      <Table.Td>
                        <ItemLink item={e.item} />
                      </Table.Td>
                      <Table.Td>
                        <LocationText location={e.location} />
                      </Table.Td>
                      <Table.Td>
                        <LotText lot={e.lot} />
                      </Table.Td>
                      <Table.Td>
                        <InvBadge value={e.stock_status} />
                      </Table.Td>
                      <Table.Td ta="right" c={e.quantity.startsWith('-') ? 'red' : 'teal'}>
                        {q(e.quantity)}
                      </Table.Td>
                      <Table.Td ta="right">{money(e.value)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Card>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- reservations --------------------------------------------------------------------------------
export function ReservationsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const reservations = useReservations({ siteId, status, q: term });
  const access = useAccess();
  const navigate = useNavigate();
  const rows = reservations.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Material reservations</Title>
        {access.canAny('inventory.reservation.create') && (
          <Button onClick={() => setCreating(true)}>New reservation</Button>
        )}
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Status"
          clearable
          data={opts([
            'draft',
            'pending_approval',
            'reserved',
            'partially_issued',
            'fully_issued',
            'released',
            'cancelled',
            'expired',
          ])}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Number or reference"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={reservations.isLoading} error={reservations.error}>
        {rows.length === 0 ? (
          <Empty>No reservations.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Reference</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Required</Table.Th>
                <Table.Th>Priority</Table.Th>
                <Table.Th>Allocation</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/reservations/$reservationId',
                      params: { reservationId: r.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{r.reservation_number}</Table.Td>
                  <Table.Td>
                    {label(r.reference_type)} {r.reference_number ?? ''}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={r.site_id} />
                  </Table.Td>
                  <Table.Td>{day(r.required_date)}</Table.Td>
                  <Table.Td>{r.priority}</Table.Td>
                  <Table.Td>
                    <InvBadge value={r.allocation_status} />
                  </Table.Td>
                  <Table.Td>
                    <InvBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={reservations} />
      </QueryState>
      {creating && <NewReservationModal initialSite={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

interface ReservationLineDraft {
  key: number;
  item_id: string | null;
  /** Picker label for items filled in from an order or a compatibility list. */
  item_label?: string;
  quantity: string;
  uom: string;
  override: string;
}
const emptyReservationLine = (): ReservationLineDraft => ({
  key: Date.now() + Math.random(),
  item_id: null,
  quantity: '',
  uom: '',
  override: '',
});

function NewReservationModal({
  initialSite,
  onClose,
}: {
  initialSite: string | null;
  onClose: () => void;
}) {
  const [siteId, setSiteId] = useState<string | null>(initialSite);
  const [referenceType, setReferenceType] = useState<string>('production_order');
  const [orderId, setOrderId] = useState('');
  const [reference, setReference] = useState('');
  const [machineId, setMachineId] = useState('');
  const [warehouseId, setWarehouseId] = useState<string | null>(null);
  const [requiredDate, setRequiredDate] = useState('');
  const [lines, setLinesState] = useState<ReservationLineDraft[]>([emptyReservationLine()]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filling, setFilling] = useState(false);
  const { submit } = useInvRun();
  const navigate = useNavigate();
  const check = useAvailabilityCheck();
  const parts = useCompatibleParts(
    referenceType === 'maintenance_work_order' ? machineId || null : null,
  );
  /** Any change to the lines makes an earlier availability result stale. */
  const setLines = (next: ReservationLineDraft[]) => {
    setLinesState(next);
    check.reset();
  };
  const patch = (key: number, change: Partial<ReservationLineDraft>) =>
    setLines(lines.map((x) => (x.key === key ? { ...x, ...change } : x)));
  const filled = lines.filter((l) => l.item_id && Number(l.quantity) > 0);
  /** Adds lines, replacing a still-empty first line. */
  const addLines = (extra: ReservationLineDraft[]) =>
    setLines([...lines.filter((l) => l.item_id || l.quantity), ...extra]);

  const fillFromOrder = async () => {
    setFilling(true);
    setError(null);
    try {
      const materials = await api(`/api/v1/production-orders/${orderId}/materials`, {
        schema: z.array(OrderMaterial),
      });
      const wanted = materials.filter((m) => !m.is_optional && Number(m.required_quantity) > 0);
      if (wanted.length === 0) setError('The order has no required materials.');
      else
        setLines(
          wanted.map((m) => ({
            ...emptyReservationLine(),
            item_id: m.item.id,
            item_label: `${m.item.code} · ${m.item.name}`,
            quantity: m.required_quantity,
            uom: m.uom,
          })),
        );
    } catch (e) {
      setError(describeError(e));
    } finally {
      setFilling(false);
    }
  };

  const runCheck = () => {
    if (!siteId) return setError('Choose a plant first.');
    setError(null);
    check.mutate({
      site_id: siteId,
      warehouse_id: warehouseId,
      required_date: requiredDate || null,
      lines: filled.map((l) => ({
        item_id: l.item_id!,
        quantity: l.quantity.trim(),
        uom: l.uom.trim() || null,
      })),
    });
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = (await submit(
        {
          path: '/reservations',
          body: {
            site_id: siteId,
            reference_type: referenceType,
            production_order_id:
              referenceType === 'production_order' ? orderId.trim() || null : null,
            reference_number: reference.trim() || null,
            machine_id: machineId.trim() || null,
            warehouse_id: warehouseId,
            required_date: requiredDate || null,
            lines: lines.map((l) => ({
              item_id: l.item_id,
              quantity: l.quantity,
              uom: l.uom.trim() || null,
              compatibility_override_reason: l.override.trim() || null,
            })),
          },
        },
        'Reservation created',
      )) as { id: string };
      onClose();
      void navigate({
        to: '/inventory/reservations/$reservationId',
        params: { reservationId: result.id },
      });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="New reservation" size="xl" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group grow align="flex-end">
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} />
          <Select
            label="For"
            data={opts(ReservationReferenceType.options)}
            value={referenceType}
            onChange={(v) => v && setReferenceType(v)}
          />
          <WarehousePicker
            siteId={siteId}
            label="Only from warehouse"
            value={warehouseId}
            onChange={setWarehouseId}
          />
        </Group>
        <Group grow align="flex-end">
          {referenceType === 'production_order' && (
            <ProductionOrderPicker
              siteId={siteId}
              label="Production order"
              value={orderId || null}
              onChange={(v) => setOrderId(v ?? '')}
            />
          )}
          <TextInput
            label="Reference number"
            value={reference}
            onChange={(e) => setReference(e.currentTarget.value)}
          />
          {referenceType === 'maintenance_work_order' && (
            <MachinePicker
              siteId={siteId}
              label="Machine"
              value={machineId || null}
              onChange={(v) => setMachineId(v ?? '')}
            />
          )}
          <TextInput
            label="Required date"
            type="date"
            value={requiredDate}
            onChange={(e) => setRequiredDate(e.currentTarget.value)}
          />
        </Group>
        {referenceType === 'production_order' && orderId && (
          <Button
            variant="light"
            size="xs"
            w="fit-content"
            loading={filling}
            onClick={() => void fillFromOrder()}
          >
            Fill lines from the order's materials
          </Button>
        )}
        {referenceType === 'maintenance_work_order' && machineId && (
          <Card withBorder padding="xs">
            <Text size="sm" fw={600} mb={4}>
              Spare parts that fit this machine
            </Text>
            {parts.isLoading ? (
              <Text size="sm" c="dimmed">
                Loading…
              </Text>
            ) : (parts.data ?? []).length === 0 ? (
              <Text size="sm" c="dimmed">
                No compatible parts are listed for this machine or its category.
              </Text>
            ) : (
              <Group gap={6}>
                {(parts.data ?? []).map((p) => (
                  <Button
                    key={p.item.id}
                    size="compact-xs"
                    variant="light"
                    disabled={lines.some((l) => l.item_id === p.item.id)}
                    onClick={() =>
                      addLines([
                        {
                          ...emptyReservationLine(),
                          item_id: p.item.id,
                          item_label: `${p.item.code} · ${p.item.name}`,
                          quantity: '1',
                        },
                      ])
                    }
                  >
                    {p.item.code} · {q(p.available, p.item.base_uom)} free
                  </Button>
                ))}
              </Group>
            )}
          </Card>
        )}
        {lines.map((l, i) => (
          <Group key={l.key} grow align="flex-end">
            <InventoryItemPicker
              label={`Item ${i + 1}`}
              value={l.item_id}
              selectedLabel={l.item_label}
              onChange={(v) => patch(l.key, { item_id: v, item_label: undefined })}
            />
            <TextInput
              label="Quantity"
              value={l.quantity}
              onChange={(e) => patch(l.key, { quantity: e.currentTarget.value })}
            />
            <TextInput
              label="Unit"
              placeholder="Base unit"
              maw={110}
              value={l.uom}
              onChange={(e) => patch(l.key, { uom: e.currentTarget.value.toUpperCase() })}
            />
            {referenceType === 'maintenance_work_order' && (
              <TextInput
                label="Compatibility override reason"
                value={l.override}
                onChange={(e) => patch(l.key, { override: e.currentTarget.value })}
              />
            )}
            {lines.length > 1 && (
              <ActionIcon
                variant="subtle"
                color="red"
                maw={28}
                aria-label={`Remove line ${i + 1}`}
                onClick={() => setLines(lines.filter((x) => x.key !== l.key))}
              >
                ×
              </ActionIcon>
            )}
          </Group>
        ))}
        <Group gap="xs">
          <Button
            variant="subtle"
            size="xs"
            onClick={() => setLines([...lines, emptyReservationLine()])}
          >
            Add line
          </Button>
          <Button
            variant="light"
            size="xs"
            disabled={filled.length === 0}
            loading={check.isPending}
            onClick={runCheck}
          >
            Check availability
          </Button>
        </Group>
        {check.error && <Alert color="orange">{describeError(check.error)}</Alert>}
        {check.data && (
          <Card withBorder padding="xs">
            <Text size="sm" fw={600} c={check.data.sufficient ? 'teal' : 'orange'} mb={4}>
              {check.data.sufficient
                ? 'Enough free stock for every line.'
                : 'Not enough free stock for some lines.'}
            </Text>
            <Table fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Item</Table.Th>
                  <Table.Th ta="right">Requested</Table.Th>
                  <Table.Th ta="right">Free</Table.Th>
                  <Table.Th ta="right">Shortage</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {check.data.lines.map((l, i) => (
                  <Table.Tr key={`${l.item.id}-${i}`}>
                    <Table.Td>
                      <ItemLink item={l.item} />
                    </Table.Td>
                    <Table.Td ta="right">{q(l.base_quantity, l.item.base_uom)}</Table.Td>
                    <Table.Td ta="right">{q(l.available)}</Table.Td>
                    <Table.Td ta="right" c={l.sufficient ? undefined : 'red'}>
                      {l.sufficient ? '–' : q(l.shortage)}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Card>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            Reserve
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function ReservationDetailPage() {
  const { reservationId } = useParams({ from: '/app/inventory/reservations/$reservationId' });
  const reservation = useReservation(reservationId);
  const access = useAccess();
  const { submit } = useInvRun();
  const [issuing, setIssuing] = useState(false);
  const r = reservation.data;
  return (
    <QueryState isLoading={reservation.isLoading} error={reservation.error}>
      {r && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2} ff="monospace">
                {r.reservation_number}
              </Title>
              <Group gap="xs">
                <InvBadge value={r.status} />
                <InvBadge value={r.allocation_status} />
                <Text size="sm" c="dimmed">
                  {label(r.reference_type)} {r.reference_number ?? ''} ·{' '}
                  <PlantName siteId={r.site_id} />
                </Text>
              </Group>
            </div>
            <Group gap="xs">
              {r.allowed_actions.includes('issue') &&
                access.can(RESERVATION_PERMISSION.issue!, r.site_id) && (
                  <Button size="xs" onClick={() => setIssuing(true)}>
                    Issue
                  </Button>
                )}
              <ActionBar
                actions={r.allowed_actions.filter(
                  (a) =>
                    a !== 'issue' &&
                    access.can(RESERVATION_PERMISSION[a] ?? '', r.site_id) &&
                    // The requester cannot decide their own request (the server refuses too).
                    !(DECISIONS.has(a) && r.requested_by === access.grant?.user_id),
                )}
                confirm={{
                  approve: 'Approving allocates stock to this reservation for the requested lines.',
                }}
                onAction={(a, reason) =>
                  submit(
                    { path: `/reservations/${r.id}/${a}`, body: { reason }, version: r.version },
                    `Reservation ${done(a)}`,
                  )
                }
              />
            </Group>
          </Group>
          {r.status === 'pending_approval' && r.requested_by === access.grant?.user_id && (
            <Alert color="yellow">
              Waiting for approval by someone other than you: requesters cannot approve their own
              reservations.
            </Alert>
          )}
          <Facts
            rows={[
              ['Required date', day(r.required_date)],
              ['Expires', dateTime(r.expires_at)],
              ['Priority', String(r.priority)],
              [
                'Decision',
                r.decided_at ? `${dateTime(r.decided_at)} ${r.decision_note ?? ''}` : '–',
              ],
              ['Release reason', r.release_reason ?? '–'],
            ]}
          />
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Item</Table.Th>
                <Table.Th ta="right">Required</Table.Th>
                <Table.Th ta="right">Reserved</Table.Th>
                <Table.Th ta="right">Issued</Table.Th>
                <Table.Th ta="right">Remaining</Table.Th>
                <Table.Th ta="right">Shortage</Table.Th>
                <Table.Th>Allocations</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {r.lines.map((l) => (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    <ItemLink item={l.item} />
                  </Table.Td>
                  <Table.Td ta="right">{q(l.required_quantity, l.uom)}</Table.Td>
                  <Table.Td ta="right">{q(l.reserved_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.issued_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.remaining_quantity)}</Table.Td>
                  <Table.Td ta="right" c={Number(l.shortage_quantity) > 0 ? 'red' : undefined}>
                    {q(l.shortage_quantity)}
                  </Table.Td>
                  <Table.Td>
                    {l.allocations.map((a) => (
                      <Text key={a.id} size="xs">
                        {a.location.warehouse_code}/{a.location.full_code}{' '}
                        {a.lot ? `· ${a.lot.lot_number}` : ''} · {q(a.open_quantity)} open
                      </Text>
                    ))}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {issuing && (
            <FormModal
              title="Issue reserved material"
              // Only stock already reserved for a line can be issued (in the item's base unit).
              fields={r.lines
                .filter((l) => Number(l.reserved_quantity) > 0)
                .flatMap((l) => [
                  {
                    name: `qty_${l.id}`,
                    label: `${l.item.code} quantity (reserved ${q(l.reserved_quantity, l.item.base_uom)})`,
                    kind: 'text' as const,
                  },
                  ...(l.item.tracking === 'serial'
                    ? [
                        {
                          name: `sn_${l.id}`,
                          label: `${l.item.code} serial numbers`,
                          kind: 'text' as const,
                        },
                      ]
                    : []),
                ])}
              initial={Object.fromEntries(
                r.lines
                  .filter((l) => Number(l.reserved_quantity) > 0)
                  .map((l) => [`qty_${l.id}`, l.reserved_quantity]),
              )}
              onClose={() => setIssuing(false)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/reservations/${r.id}/issue`,
                    version: r.version,
                    body: {
                      lines: r.lines
                        .filter((l) => v[`qty_${l.id}`] && Number(v[`qty_${l.id}`]) > 0)
                        .map((l) => ({
                          reservation_line_id: l.id,
                          quantity: String(v[`qty_${l.id}`]),
                          serial_numbers: v[`sn_${l.id}`]
                            ? String(v[`sn_${l.id}`])
                                .split(/[\s,;]+/)
                                .filter(Boolean)
                            : null,
                        })),
                    },
                  },
                  'Material issued',
                )
              }
            >
              <Text size="sm" c="dimmed">
                {r.lines.some((l) => Number(l.reserved_quantity) > 0)
                  ? "Issue up to the reserved quantity of each line, in the item's base unit. Lines without reserved stock (shortages) cannot be issued yet."
                  : 'No stock is reserved for this reservation yet, so nothing can be issued.'}
              </Text>
            </FormModal>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- lots and serials ----------------------------------------------------------------------------
export function LotsPage() {
  const [view, setView] = useState<string | null>('lots');
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [expiry, setExpiry] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const lots = useLots({ q: term, itemId, expiry, status });
  const serials = useSerials({ q: term, itemId, status: view === 'serials' ? status : null });
  const navigate = useNavigate();
  const lotRows = lots.data?.pages.flatMap((p) => p.items) ?? [];
  const serialRows = serials.data?.pages.flatMap((p) => p.items) ?? [];
  const access = useAccess();
  const { submit } = useInvRun();
  const [registering, setRegistering] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Lots & serial numbers</Title>
        {access.canAny(LOT_MANAGE) && (
          <Button onClick={() => setRegistering(true)}>Register lot</Button>
        )}
      </Group>
      {registering && (
        <FormModal
          title="Register lot"
          initial={{ origin: 'purchase' }}
          fields={[
            {
              name: 'item_id',
              label: 'Item',
              kind: 'custom',
              render: (v, set, error) => (
                <InventoryItemPicker
                  label="Item"
                  withAsterisk
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'lot_number',
              label: 'Lot number',
              kind: 'text',
              description: 'Leave empty to number it automatically',
            },
            {
              name: 'origin',
              label: 'Origin',
              kind: 'select',
              data: opts(LotOrigin.options),
              required: true,
            },
            ...LOT_DETAIL_FIELDS,
          ]}
          onClose={() => setRegistering(false)}
          onSubmit={async (v) => {
            const lot = (await submit({ path: '/lots', body: v }, 'Lot registered')) as {
              id: string;
            };
            void navigate({ to: '/inventory/lots/$lotId', params: { lotId: lot.id } });
          }}
        >
          <Text size="sm" c="dimmed">
            Registers the lot ahead of its receipt (for example from an advance shipping notice).
            Stock arrives with a receipt that names this lot number.
          </Text>
        </FormModal>
      )}
      <Tabs
        value={view}
        onChange={(v) => {
          setView(v);
          setStatus(null);
        }}
      >
        <Tabs.List>
          <Tabs.Tab value="lots">Lots</Tabs.Tab>
          <Tabs.Tab value="serials">Serial numbers</Tabs.Tab>
        </Tabs.List>
      </Tabs>
      <Group align="flex-end">
        <TextInput
          label="Search"
          placeholder={view === 'lots' ? 'Lot number' : 'Serial number'}
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
        <InventoryItemPicker label="Item" value={itemId} onChange={setItemId} />
        {view === 'lots' ? (
          <>
            <Select
              label="Expiry"
              clearable
              data={opts(ExpiryState.options)}
              value={expiry}
              onChange={setExpiry}
            />
            <Select
              label="Quality"
              clearable
              data={opts(StockStatus.options)}
              value={status}
              onChange={setStatus}
            />
          </>
        ) : (
          <Select
            label="Status"
            clearable
            data={opts(SerialStatus.options)}
            value={status}
            onChange={setStatus}
          />
        )}
      </Group>
      {view === 'lots' ? (
        <QueryState isLoading={lots.isLoading} error={lots.error}>
          {lotRows.length === 0 ? (
            <Empty>No lots.</Empty>
          ) : (
            <Table striped highlightOnHover fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Lot</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Origin</Table.Th>
                  <Table.Th>Expires</Table.Th>
                  <Table.Th>Expiry</Table.Th>
                  <Table.Th>Quality</Table.Th>
                  <Table.Th ta="right">On hand</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {lotRows.map((l) => (
                  <Table.Tr
                    key={l.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({ to: '/inventory/lots/$lotId', params: { lotId: l.id } })
                    }
                  >
                    <Table.Td ff="monospace">{l.lot_number}</Table.Td>
                    <Table.Td>
                      <ItemLink item={l.item} />
                    </Table.Td>
                    <Table.Td>{label(l.origin)}</Table.Td>
                    <Table.Td>{day(l.expires_on)}</Table.Td>
                    <Table.Td>
                      <InvBadge value={l.expiry_state} />
                    </Table.Td>
                    <Table.Td>
                      <InvBadge value={l.quality_status} />
                    </Table.Td>
                    <Table.Td ta="right">{q(l.on_hand, l.item.base_uom)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <LoadMore query={lots} />
        </QueryState>
      ) : (
        <QueryState isLoading={serials.isLoading} error={serials.error}>
          {serialRows.length === 0 ? (
            <Empty>No serial numbers.</Empty>
          ) : (
            <Table striped fz="sm">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Serial</Table.Th>
                  <Table.Th>Item</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Location</Table.Th>
                  <Table.Th>Stock status</Table.Th>
                  <Table.Th>Updated</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {serialRows.map((s) => (
                  <Table.Tr
                    key={s.id}
                    style={{ cursor: 'pointer' }}
                    onClick={() =>
                      void navigate({
                        to: '/inventory/serials/$serialId',
                        params: { serialId: s.id },
                      })
                    }
                  >
                    <Table.Td ff="monospace">{s.serial_number}</Table.Td>
                    <Table.Td>
                      <ItemLink item={s.item} />
                    </Table.Td>
                    <Table.Td>
                      <InvBadge value={s.status} />
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={s.location} />
                    </Table.Td>
                    <Table.Td>
                      {s.stock_status ? <InvBadge value={s.stock_status} /> : '–'}
                    </Table.Td>
                    <Table.Td>{dateTime(s.updated_at)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <LoadMore query={serials} />
        </QueryState>
      )}
    </Stack>
  );
}

export function LotDetailPage() {
  const { lotId } = useParams({ from: '/app/inventory/lots/$lotId' });
  const lot = useLot(lotId);
  const trace = useTraceability(lotId);
  const access = useAccess();
  const { submit } = useInvRun();
  const [changing, setChanging] = useState(false);
  const [editing, setEditing] = useState(false);
  const l = lot.data;
  return (
    <QueryState isLoading={lot.isLoading} error={lot.error}>
      {l && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2} ff="monospace">
                {l.lot_number}
              </Title>
              <Group gap="xs">
                <InvBadge value={l.quality_status} />
                <InvBadge value={l.expiry_state} />
                <ItemLink item={l.item} />
              </Group>
            </div>
            <Group gap="xs">
              {access.canAny(LOT_MANAGE) && (
                <Button size="xs" variant="light" onClick={() => setEditing(true)}>
                  Edit details
                </Button>
              )}
              {access.canAny('inventory.quality.manage') && (
                <Button size="xs" onClick={() => setChanging(true)}>
                  Change quality status
                </Button>
              )}
            </Group>
          </Group>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Facts
              rows={[
                ['Origin', label(l.origin)],
                [
                  'Supplier',
                  l.supplier_name ? `${l.supplier_name} (${l.supplier_lot_number ?? '–'})` : '–',
                ],
                ['Manufactured', day(l.manufactured_on)],
                ['Received', day(l.received_on)],
                [
                  'Expires',
                  `${day(l.expires_on)}${l.days_to_expiry !== null ? ` (${l.days_to_expiry} days)` : ''}`,
                ],
              ]}
            />
            <Facts
              rows={[
                ['On hand', q(l.on_hand, l.item.base_uom)],
                ['Reserved', q(l.reserved)],
                ['Status reason', l.status_reason ?? '–'],
                ['Purchase order', l.purchase_order_reference ?? '–'],
                ['Manufacturer lot', l.manufacturer_lot_number ?? '–'],
                ['Notes', l.notes ?? '–'],
              ]}
            />
          </SimpleGrid>
          <Tabs defaultValue="stock" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="stock">Stock</Tabs.Tab>
              <Tabs.Tab value="trace">Traceability</Tabs.Tab>
              <Tabs.Tab value="ledger">Movements</Tabs.Tab>
              <Tabs.Tab value="quality">Quality</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="quality" pt="md">
              <LotQualityPanel lotId={lotId} />
            </Tabs.Panel>
            <Tabs.Panel value="stock" pt="md">
              <BalanceTable lotId={lotId} />
            </Tabs.Panel>
            <Tabs.Panel value="ledger" pt="md">
              <LedgerTable lotId={lotId} />
            </Tabs.Panel>
            <Tabs.Panel value="trace" pt="md">
              <QueryState isLoading={trace.isLoading} error={trace.error}>
                {trace.data && (
                  <SimpleGrid cols={{ base: 1, md: 2 }}>
                    {(
                      [
                        ['Made from (backward)', trace.data.backward],
                        ['Used in (forward)', trace.data.forward],
                      ] as const
                    ).map(([title, nodes]) => (
                      <Card withBorder key={title}>
                        <Text fw={600} mb="xs">
                          {title}
                        </Text>
                        {nodes.length === 0 && <Empty>Nothing.</Empty>}
                        {nodes.map((n) => (
                          <Group key={`${n.lot.id}-${n.depth}`} gap="xs" pl={(n.depth - 1) * 16}>
                            <LotText lot={n.lot} />
                            <Text size="xs" c="dimmed">
                              {n.item.code}{' '}
                              {n.production_order_number ? `· ${n.production_order_number}` : ''}{' '}
                              {n.quantity ? `· ${q(n.quantity)}` : ''}
                            </Text>
                          </Group>
                        ))}
                      </Card>
                    ))}
                    <Card withBorder>
                      <Text fw={600} mb="xs">
                        Usages
                      </Text>
                      {trace.data.usages.length === 0 && <Empty>Not issued yet.</Empty>}
                      {trace.data.usages.map((u) => (
                        <Text key={`${u.movement_id}-${u.lot_id}`} size="sm">
                          {u.movement_number} · {label(u.movement_type)} · {u.lot_number} ·{' '}
                          {q(u.quantity)} {u.reference_number ?? ''}
                        </Text>
                      ))}
                    </Card>
                    <Card withBorder>
                      <Text fw={600} mb="xs">
                        Receipts
                      </Text>
                      {trace.data.receipts.map((u) => (
                        <Text key={`${u.movement_id}-${u.lot_id}`} size="sm">
                          {u.movement_number} · {label(u.movement_type)} · {u.lot_number} ·{' '}
                          {q(u.quantity)} {u.reference_number ?? ''}
                        </Text>
                      ))}
                    </Card>
                  </SimpleGrid>
                )}
              </QueryState>
            </Tabs.Panel>
          </Tabs>
          {editing && (
            <FormModal
              title={`Edit lot ${l.lot_number}`}
              initial={{
                supplier_code: l.supplier_code ?? '',
                supplier_name: l.supplier_name ?? '',
                supplier_lot_number: l.supplier_lot_number ?? '',
                manufacturer_lot_number: l.manufacturer_lot_number ?? '',
                manufactured_on: l.manufactured_on ?? '',
                expires_on: l.expires_on ?? '',
                purchase_order_reference: l.purchase_order_reference ?? '',
                notes: l.notes ?? '',
              }}
              fields={LOT_DETAIL_FIELDS}
              onClose={() => setEditing(false)}
              onSubmit={(v) =>
                submit(
                  { path: `/lots/${l.id}`, method: 'PATCH', body: v, version: l.version },
                  'Lot saved',
                )
              }
            >
              <Text size="sm" c="dimmed">
                A new expiry date takes effect for FEFO picking and the expiry job straight away.
              </Text>
            </FormModal>
          )}
          {changing && (
            <FormModal
              title={`Quality status of ${l.lot_number}`}
              initial={{ quality_status: l.quality_status }}
              fields={[
                {
                  name: 'quality_status',
                  label: 'Status',
                  kind: 'select',
                  data: opts(StockStatus.options),
                  required: true,
                },
                { name: 'reason', label: 'Reason', kind: 'textarea', required: true },
              ]}
              onClose={() => setChanging(false)}
              onSubmit={(v) =>
                submit(
                  { path: `/lots/${l.id}/status`, body: v, version: l.version },
                  'Lot status changed',
                )
              }
            >
              <Text size="sm" c="dimmed">
                All unreserved stock of the lot moves to the new status with a status-change
                movement per plant.
              </Text>
            </FormModal>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

const LOT_MANAGE = 'inventory.lot.manage';
const LOT_DETAIL_FIELDS: FieldSpec[] = [
  { name: 'supplier_code', label: 'Supplier code', kind: 'text' },
  { name: 'supplier_name', label: 'Supplier name', kind: 'text' },
  { name: 'supplier_lot_number', label: 'Supplier lot number', kind: 'text' },
  { name: 'manufacturer_lot_number', label: 'Manufacturer lot number', kind: 'text' },
  { name: 'manufactured_on', label: 'Manufactured on', kind: 'date' },
  { name: 'expires_on', label: 'Expires on', kind: 'date' },
  { name: 'purchase_order_reference', label: 'Purchase order', kind: 'text' },
  { name: 'notes', label: 'Notes', kind: 'textarea' },
];

export function SerialDetailPage() {
  const { serialId } = useParams({ from: '/app/inventory/serials/$serialId' });
  const serial = useSerial(serialId);
  const navigate = useNavigate();
  const s = serial.data;
  return (
    <QueryState isLoading={serial.isLoading} error={serial.error}>
      {s && (
        <Stack>
          <div>
            <Title order={2} ff="monospace">
              {s.serial_number}
            </Title>
            <Group gap="xs">
              <InvBadge value={s.status} />
              {s.stock_status && <InvBadge value={s.stock_status} />}
              <ItemLink item={s.item} />
            </Group>
          </div>
          <Facts
            rows={[
              ['Plant', s.site_id ? <PlantName key="p" siteId={s.site_id} /> : '–'],
              ['Location', <LocationText key="l" location={s.location} />],
              ['Last change', dateTime(s.updated_at)],
            ]}
          />
          <Title order={4}>History</Title>
          {s.history.length === 0 ? (
            <Empty>No movements yet.</Empty>
          ) : (
            <Table fz="sm" striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>When</Table.Th>
                  <Table.Th>Movement</Table.Th>
                  <Table.Th>From</Table.Th>
                  <Table.Th>To</Table.Th>
                  <Table.Th>Status</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {s.history.map((h) => (
                  <Table.Tr key={h.id}>
                    <Table.Td>{dateTime(h.occurred_at)}</Table.Td>
                    <Table.Td>
                      <Anchor
                        size="sm"
                        ff="monospace"
                        onClick={() =>
                          void navigate({
                            to: '/inventory/movements/$movementId',
                            params: { movementId: h.movement_id },
                          })
                        }
                      >
                        {h.movement_number}
                      </Anchor>{' '}
                      {label(h.movement_type)}
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={h.from_location} />
                    </Table.Td>
                    <Table.Td>
                      <LocationText location={h.to_location} />
                    </Table.Td>
                    <Table.Td>
                      {h.from_status ? `${label(h.from_status)} → ` : ''}
                      {label(h.to_status)}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- consumption ---------------------------------------------------------------------------------
export function ConsumptionPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>('open');
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const [creating, setCreating] = useState(false);
  const records = useConsumptionRecords({ siteId, status, q: term });
  const access = useAccess();
  const { submit } = useInvRun();
  const navigate = useNavigate();
  const rows = records.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Material consumption</Title>
        {access.canAny('inventory.consumption.record') && (
          <Button onClick={() => setCreating(true)}>New record</Button>
        )}
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Status"
          clearable
          data={opts(['open', 'closed'])}
          value={status}
          onChange={setStatus}
        />
        <TextInput
          label="Search"
          placeholder="Number or reference"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
        />
      </Group>
      <QueryState isLoading={records.isLoading} error={records.error}>
        {rows.length === 0 ? (
          <Empty>
            No consumption records. They are created automatically by the first production issue.
          </Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Reference</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th ta="right">Planned lines</Table.Th>
                <Table.Th ta="right">Lines with variance</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr
                  key={r.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/consumption/$recordId',
                      params: { recordId: r.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{r.record_number}</Table.Td>
                  <Table.Td>
                    {label(r.reference_type)} {r.reference_number ?? ''}
                  </Table.Td>
                  <Table.Td>
                    <PlantName siteId={r.site_id} />
                  </Table.Td>
                  <Table.Td ta="right">{r.planned_lines}</Table.Td>
                  <Table.Td ta="right" c={r.lines_with_variance ? 'orange' : undefined}>
                    {r.lines_with_variance}
                  </Table.Td>
                  <Table.Td>
                    <InvBadge value={r.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={records} />
      </QueryState>
      {creating && (
        <FormModal
          title="New consumption record"
          initial={{ site_id: siteId, reference_type: 'production_order' }}
          fields={[
            {
              name: 'site_id',
              label: 'Plant',
              kind: 'custom',
              render: (v, set, error) => (
                <PlantPicker
                  label="Plant"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            {
              name: 'reference_type',
              label: 'For',
              kind: 'select',
              data: opts(ConsumptionReferenceType.options),
              required: true,
            },
            {
              name: 'production_order_id',
              label: 'Production order',
              kind: 'custom',
              render: (v, set, error, values) => (
                <ProductionOrderPicker
                  siteId={(values.site_id as string) ?? null}
                  label="Production order"
                  value={(v as string) ?? null}
                  onChange={set}
                  error={error}
                />
              ),
            },
            { name: 'reference_number', label: 'Reference number', kind: 'text' },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) =>
            submit({ path: '/consumption', body: { ...v, plan: [] } }, 'Record created')
          }
        />
      )}
    </Stack>
  );
}

export function ConsumptionDetailPage() {
  const { recordId } = useParams({ from: '/app/inventory/consumption/$recordId' });
  const record = useConsumptionRecord(recordId);
  const access = useAccess();
  const { submit } = useInvRun();
  const [dialog, setDialog] = useState<'wastage' | 'return' | 'plan' | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const r = record.data;
  const canRecord = Boolean(r && access.can('inventory.consumption.record', r.site_id));
  return (
    <QueryState isLoading={record.isLoading} error={record.error}>
      {r && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2} ff="monospace">
                {r.record_number}
              </Title>
              <Group gap="xs">
                <InvBadge value={r.status} />
                <Text size="sm" c="dimmed">
                  {label(r.reference_type)} {r.reference_number ?? ''} ·{' '}
                  <PlantName siteId={r.site_id} />
                </Text>
              </Group>
            </div>
            {canRecord && (
              <Group gap="xs">
                {r.status === 'open' && (
                  <>
                    <Button size="xs" variant="light" onClick={() => setDialog('plan')}>
                      Add plan line
                    </Button>
                    <Button size="xs" variant="light" onClick={() => setDialog('wastage')}>
                      Record wastage
                    </Button>
                    {access.can('inventory.movement.post', r.site_id) && (
                      <Button size="xs" variant="light" onClick={() => setDialog('return')}>
                        Return material
                      </Button>
                    )}
                  </>
                )}
                <ActionBar
                  actions={[r.status === 'open' ? 'close' : 'reopen']}
                  confirm={{
                    close:
                      'Closing fixes the actual consumption and variance of this record. It can be reopened later.',
                  }}
                  onAction={(a, reason) =>
                    submit(
                      { path: `/consumption/${r.id}/${a}`, body: { reason }, version: r.version },
                      `Record ${done(a)}`,
                    )
                  }
                />
              </Group>
            )}
          </Group>
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Item</Table.Th>
                <Table.Th ta="right">Planned</Table.Th>
                <Table.Th ta="right">Issued</Table.Th>
                <Table.Th ta="right">Returned</Table.Th>
                <Table.Th ta="right">Net</Table.Th>
                <Table.Th ta="right">Wasted</Table.Th>
                <Table.Th ta="right">Variance</Table.Th>
                <Table.Th ta="right">Value issued</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {r.lines.map((l) => (
                <Table.Tr key={l.item.id}>
                  <Table.Td>
                    <ItemLink item={l.item} />
                  </Table.Td>
                  <Table.Td ta="right">{q(l.planned_quantity, l.uom)}</Table.Td>
                  <Table.Td ta="right">{q(l.issued_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.returned_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.net_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.wasted_quantity)}</Table.Td>
                  <Table.Td
                    ta="right"
                    c={
                      Number(l.variance_quantity) > 0
                        ? 'red'
                        : Number(l.variance_quantity) < 0
                          ? 'teal'
                          : undefined
                    }
                  >
                    {q(l.variance_quantity)} {l.variance_pct !== null ? `(${l.variance_pct}%)` : ''}
                  </Table.Td>
                  <Table.Td ta="right">{money(l.issued_value)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Wastage
              </Text>
              {r.wastage.length === 0 && <Empty>None recorded.</Empty>}
              {r.wastage.map((w) => (
                <Text key={w.id} size="sm">
                  {w.item.code} · {q(w.quantity, w.item.base_uom)} · {label(w.reason_code)} ·{' '}
                  {dateTime(w.recorded_at)}
                </Text>
              ))}
            </Card>
            <Card withBorder>
              <Text fw={600} mb="xs">
                Movements
              </Text>
              {r.movements.map((m) => (
                <Group key={m.id} gap={6}>
                  <Text size="sm">
                    {m.movement_number} · {label(m.movement_type)} · {q(m.total_quantity)} ·
                  </Text>
                  <InvBadge value={m.status} size="xs" />
                </Group>
              ))}
            </Card>
          </SimpleGrid>
          {dialog === 'plan' && (
            <FormModal
              title="Planned quantity"
              fields={[
                {
                  name: 'item_id',
                  label: 'Item',
                  kind: 'custom',
                  render: (v, set, error) => (
                    <InventoryItemPicker
                      label="Item"
                      value={(v as string) ?? null}
                      onChange={set}
                      error={error}
                    />
                  ),
                },
                {
                  name: 'planned_quantity',
                  label: 'Planned quantity',
                  kind: 'text',
                  required: true,
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) => {
                const existing = r.lines
                  .filter((l) => l.item.id !== v.item_id)
                  .map((l) => ({ item_id: l.item.id, planned_quantity: l.planned_quantity }));
                return submit(
                  {
                    path: `/consumption/${r.id}/plan`,
                    method: 'PUT',
                    version: r.version,
                    body: {
                      lines: [
                        ...existing,
                        { item_id: v.item_id, planned_quantity: v.planned_quantity },
                      ],
                    },
                  },
                  'Plan updated',
                );
              }}
            />
          )}
          {dialog === 'wastage' && (
            <FormModal
              title="Record wastage"
              fields={[
                {
                  name: 'item_id',
                  label: 'Item',
                  kind: 'select',
                  data: r.lines.map((l) => ({ value: l.item.id, label: l.item.code })),
                  required: true,
                },
                { name: 'quantity', label: 'Quantity', kind: 'text', required: true },
                {
                  name: 'reason_code',
                  label: 'Reason',
                  kind: 'select',
                  data: opts(WastageReason.options),
                  required: true,
                },
                { name: 'notes', label: 'Notes', kind: 'textarea' },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit({ path: `/consumption/${r.id}/wastage`, body: v }, 'Wastage recorded')
              }
            />
          )}
          {dialog === 'return' && (
            <FormModal
              title="Return unused material"
              fields={[
                {
                  name: 'item_id',
                  label: 'Item',
                  kind: 'select',
                  data: r.lines
                    .filter((l) => Number(l.net_quantity) > 0)
                    .map((l) => ({
                      value: l.item.id,
                      label: `${l.item.code} (net ${q(l.net_quantity)})`,
                    })),
                  required: true,
                },
                { name: 'quantity', label: 'Quantity', kind: 'text', required: true },
                {
                  name: 'to',
                  label: 'Return to',
                  kind: 'custom',
                  render: () => (
                    <LocationPicker
                      siteId={r.site_id}
                      label="Return to"
                      value={returnTo}
                      onChange={setReturnTo}
                    />
                  ),
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/consumption/${r.id}/return`,
                    body: {
                      lines: [
                        { item_id: v.item_id, quantity: v.quantity, to_location_id: returnTo },
                      ],
                    },
                  },
                  'Material returned',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- adjustments ---------------------------------------------------------------------------------
export function AdjustmentsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const adjustments = useAdjustments({ siteId, status });
  const access = useAccess();
  const navigate = useNavigate();
  const rows = adjustments.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Stock adjustments</Title>
        {access.canAny('inventory.adjustment.create') && (
          <Button onClick={() => setCreating(true)}>New adjustment</Button>
        )}
      </Group>
      <Group align="flex-end">
        <PlantPicker
          label="Plant"
          placeholder="All plants"
          clearable
          value={siteId}
          onChange={setSiteId}
        />
        <Select
          label="Status"
          clearable
          data={opts(['draft', 'pending_approval', 'approved', 'posted', 'rejected', 'cancelled'])}
          value={status}
          onChange={setStatus}
        />
      </Group>
      <QueryState isLoading={adjustments.isLoading} error={adjustments.error}>
        {rows.length === 0 ? (
          <Empty>No adjustments.</Empty>
        ) : (
          <Table striped highlightOnHover fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th ta="right">Lines</Table.Th>
                <Table.Th ta="right">Δ quantity</Table.Th>
                <Table.Th ta="right">Δ value</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a) => (
                <Table.Tr
                  key={a.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() =>
                    void navigate({
                      to: '/inventory/adjustments/$adjustmentId',
                      params: { adjustmentId: a.id },
                    })
                  }
                >
                  <Table.Td ff="monospace">{a.adjustment_number}</Table.Td>
                  <Table.Td>{label(a.adjustment_type)}</Table.Td>
                  <Table.Td>{label(a.reason_code)}</Table.Td>
                  <Table.Td>
                    <PlantName siteId={a.site_id} />
                  </Table.Td>
                  <Table.Td ta="right">{a.line_count}</Table.Td>
                  <Table.Td ta="right">{q(a.total_quantity_delta)}</Table.Td>
                  <Table.Td ta="right">{money(a.total_value)}</Table.Td>
                  <Table.Td>
                    <InvBadge value={a.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={adjustments} />
      </QueryState>
      {creating && <NewAdjustmentModal initialSite={siteId} onClose={() => setCreating(false)} />}
    </Stack>
  );
}

function NewAdjustmentModal({
  initialSite,
  onClose,
}: {
  initialSite: string | null;
  onClose: () => void;
}) {
  const [siteId, setSiteId] = useState<string | null>(initialSite);
  const [type, setType] = useState<string>('count');
  const [reason, setReason] = useState<string>('physical_count');
  const [warehouseId, setWarehouseId] = useState<string | null>(null);
  const [populate, setPopulate] = useState(true);
  const [itemId, setItemId] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [delta, setDelta] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { submit } = useInvRun();
  const navigate = useNavigate();
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body =
        type === 'count' && populate
          ? {
              site_id: siteId,
              adjustment_type: 'count',
              reason_code: reason,
              warehouse_id: warehouseId,
              populate: { warehouse_id: warehouseId },
            }
          : {
              site_id: siteId,
              adjustment_type: type,
              reason_code: reason,
              warehouse_id: warehouseId,
              lines: [
                type === 'count'
                  ? { item_id: itemId, location_id: locationId, counted_quantity: delta }
                  : { item_id: itemId, location_id: locationId, quantity_delta: delta },
              ],
            };
      const result = (await submit({ path: '/adjustments', body }, 'Adjustment created')) as {
        id: string;
      };
      onClose();
      void navigate({
        to: '/inventory/adjustments/$adjustmentId',
        params: { adjustmentId: result.id },
      });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title="New stock adjustment" size="lg" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Group grow>
          <PlantPicker label="Plant" value={siteId} onChange={setSiteId} />
          <Select
            label="Type"
            data={opts(['count', 'delta'])}
            value={type}
            onChange={(v) => v && setType(v)}
          />
          <Select
            label="Reason"
            data={opts(AdjustmentReason.options)}
            value={reason}
            onChange={(v) => v && setReason(v)}
          />
        </Group>
        <WarehousePicker
          siteId={siteId}
          label="Warehouse"
          value={warehouseId}
          onChange={setWarehouseId}
        />
        {type === 'count' && (
          <Switch
            label="Count sheet: one line per stock balance in the warehouse"
            checked={populate}
            onChange={(e) => setPopulate(e.currentTarget.checked)}
          />
        )}
        {(type === 'delta' || !populate) && (
          <>
            <InventoryItemPicker label="Item" value={itemId} onChange={setItemId} />
            <LocationPicker
              siteId={siteId}
              label="Location"
              value={locationId}
              onChange={setLocationId}
            />
            <TextInput
              label={type === 'count' ? 'Counted quantity' : 'Change (negative to remove)'}
              value={delta}
              onChange={(e) => setDelta(e.currentTarget.value)}
            />
          </>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void save()}>
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function AdjustmentDetailPage() {
  const { adjustmentId } = useParams({ from: '/app/inventory/adjustments/$adjustmentId' });
  const adjustment = useAdjustment(adjustmentId);
  const access = useAccess();
  const { submit } = useInvRun();
  const [counting, setCounting] = useState(false);
  const a = adjustment.data;
  return (
    <QueryState isLoading={adjustment.isLoading} error={adjustment.error}>
      {a && (
        <Stack>
          <Group justify="space-between">
            <div>
              <Title order={2} ff="monospace">
                {a.adjustment_number}
              </Title>
              <Group gap="xs">
                <InvBadge value={a.status} />
                <Text size="sm" c="dimmed">
                  {label(a.adjustment_type)} · {label(a.reason_code)} ·{' '}
                  <PlantName siteId={a.site_id} />
                </Text>
              </Group>
            </div>
            <Group gap="xs">
              {a.status === 'draft' &&
                a.adjustment_type === 'count' &&
                access.can('inventory.adjustment.create', a.site_id) && (
                  <Button size="xs" variant="light" onClick={() => setCounting(true)}>
                    Enter counts
                  </Button>
                )}
              <ActionBar
                actions={a.allowed_actions.filter(
                  (x) =>
                    access.can(ADJUSTMENT_PERMISSION[x] ?? '', a.site_id) &&
                    // Four-eyes: whoever created or submitted it cannot decide it.
                    !(
                      DECISIONS.has(x) &&
                      [a.created_by, a.submitted_by].includes(access.grant?.user_id ?? '-')
                    ),
                )}
                confirm={{
                  approve: 'Approving lets this adjustment be posted to stock.',
                  post: 'Posting changes stock by the counted differences now. Only a new adjustment can undo it.',
                }}
                onAction={(x, reason) =>
                  submit(
                    {
                      path: `/adjustments/${a.id}/${x}`,
                      body: { note: reason },
                      version: a.version,
                    },
                    `Adjustment ${done(x)}`,
                  )
                }
              />
            </Group>
          </Group>
          {a.requires_approval && a.status !== 'posted' && (
            <Alert color="yellow">
              Needs approval by someone other than the creator and submitter (
              {a.approval_rule ?? 'policy'}).
            </Alert>
          )}
          <Facts
            rows={[
              ['Submitted', a.submitted_at ? dateTime(a.submitted_at) : '–'],
              [
                'Decided',
                a.decided_at ? `${dateTime(a.decided_at)} ${a.decision_note ?? ''}` : '–',
              ],
              ['Posted', a.posted_at ? dateTime(a.posted_at) : '–'],
              ['Total change', q(a.total_quantity_delta)],
              ['Total value', money(a.total_value)],
            ]}
          />
          <Table fz="sm" striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Item</Table.Th>
                <Table.Th>Location</Table.Th>
                <Table.Th>Lot</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th ta="right">Expected</Table.Th>
                <Table.Th ta="right">Counted</Table.Th>
                <Table.Th ta="right">Change</Table.Th>
                <Table.Th ta="right">Value</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {a.lines.map((l) => (
                <Table.Tr key={l.id}>
                  <Table.Td>
                    <ItemLink item={l.item} />
                  </Table.Td>
                  <Table.Td>
                    <LocationText location={l.location} />
                  </Table.Td>
                  <Table.Td>{l.lot ? <LotText lot={l.lot} /> : (l.lot_number ?? '–')}</Table.Td>
                  <Table.Td>
                    <InvBadge value={l.stock_status} />
                  </Table.Td>
                  <Table.Td ta="right">{q(l.expected_quantity)}</Table.Td>
                  <Table.Td ta="right">{q(l.counted_quantity)}</Table.Td>
                  <Table.Td
                    ta="right"
                    c={l.quantity_delta && Number(l.quantity_delta) < 0 ? 'red' : undefined}
                  >
                    {q(l.posted_delta ?? l.quantity_delta)}
                  </Table.Td>
                  <Table.Td ta="right">{money(l.value)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {counting && (
            <FormModal
              title="Enter counted quantities"
              fields={a.lines.map((l) => ({
                name: l.id,
                label: `${l.item.code} @ ${l.location.warehouse_code}/${l.location.full_code}${l.lot ? ` · ${l.lot.lot_number}` : ''} (expected ${q(l.expected_quantity)})`,
                kind: 'text' as const,
              }))}
              initial={Object.fromEntries(a.lines.map((l) => [l.id, l.counted_quantity ?? '']))}
              onClose={() => setCounting(false)}
              onSubmit={(v) =>
                submit(
                  {
                    path: `/adjustments/${a.id}`,
                    method: 'PATCH',
                    version: a.version,
                    body: {
                      lines: a.lines.map((l) => ({
                        item_id: l.item.id,
                        location_id: l.location.id,
                        lot_id: l.lot?.id ?? null,
                        stock_status: l.stock_status,
                        counted_quantity:
                          v[l.id] === null || v[l.id] === undefined ? null : String(v[l.id]),
                      })),
                    },
                  },
                  'Counts saved',
                )
              }
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}
