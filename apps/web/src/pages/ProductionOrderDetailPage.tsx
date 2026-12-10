import { useState } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  NumberInput,
  Progress,
  SimpleGrid,
  Stack,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useNavigate, useParams } from '@tanstack/react-router';
import type {
  OrderAction,
  OrderOperation,
  ProductionOrder,
  ProductionRecord,
  ReleaseRequest,
  WorkOrder,
} from '@mom/contracts';
import { describeError } from '../api/client';
import { useAccess } from '../api/access';
import {
  useCreateWorkOrder,
  useOperationAction,
  useOrderAction,
  useOrderHistory,
  useOrderMaterials,
  useOrderOperations,
  useOrderProgress,
  useOrderRecords,
  useOrderWip,
  useOrderWorkOrders,
  useProductionOrder,
  useReleaseRequest,
  useReleaseRequestAction,
  useUpdateProductionOrder,
  useFollowPlanning,
  useUpdateWorkOrder,
} from '../api/production';
import { useMembers } from '../api/platform';
import { InWorkflowNote } from '../components/InWorkflowNote';
import { LifecycleActions } from '../components/LifecycleActions';
import { WorkstationPicker } from '../components/Pickers';
import { HistoryTable } from '../components/HistoryTable';
import {
  RecordDialog,
  ReverseDialog,
  WipTable,
  WorkOrderActions,
} from '../components/ProductionParts';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { RECORD_TYPE_LABELS, formatDateTime, formatOptionalDateTime, qty } from '../lib/labels';
import { fromLocalInput, toLocalInput } from './ProductionOrdersPage';

/** Orders that can have recorded activity, so a cost (Cost & Performance, §K). */
const COSTED_STATUSES: string[] = ['released', 'in_progress', 'on_hold', 'completed', 'closed'];

const ORDER_ACTION_PERMISSION: Record<OrderAction, string> = {
  confirm: 'production.order.confirm',
  reopen: 'production.order.confirm',
  reject: 'production.order.confirm',
  plan: 'production.order.plan',
  release: 'production.order.release',
  unrelease: 'production.order.release',
  start: 'production.work_order.execute',
  hold: 'production.order.hold',
  resume: 'production.order.hold',
  complete: 'production.order.complete',
  close: 'production.order.close',
  cancel: 'production.order.cancel',
};

function Figure({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text fw={600} c={color}>
        {value}
      </Text>
    </div>
  );
}

function EditOrderModal({ order, onClose }: { order: ProductionOrder; onClose: () => void }) {
  const update = useUpdateProductionOrder();
  const draft = order.status === 'draft';
  const [quantity, setQuantity] = useState<number | string>(Number(order.planned_quantity));
  const [start, setStart] = useState(toLocalInput(order.planned_start_at));
  const [end, setEnd] = useState(toLocalInput(order.planned_end_at));
  const [priority, setPriority] = useState<number | string>(order.priority);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      await update.mutateAsync({
        order,
        changes: {
          ...(draft ? { planned_quantity: String(quantity) } : {}),
          planned_start_at: fromLocalInput(start),
          planned_end_at: fromLocalInput(end),
          priority: Number(priority) || order.priority,
        },
      });
      notifySuccess('Order updated');
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, ['planned_quantity', 'planned_start_at', 'planned_end_at', 'priority']),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Edit ${order.order_number}`} centered>
      <Stack>
        <NumberInput
          label="Quantity"
          description={draft ? undefined : 'Fixed once the order is confirmed (reopen to change)'}
          disabled={!draft}
          min={0}
          value={quantity}
          onChange={setQuantity}
          error={errors.planned_quantity}
        />
        <TextInput
          type="datetime-local"
          label="Planned start"
          value={start}
          onChange={(e) => setStart(e.currentTarget.value)}
          error={errors.planned_start_at}
        />
        <TextInput
          type="datetime-local"
          label="Planned end"
          value={end}
          onChange={(e) => setEnd(e.currentTarget.value)}
          error={errors.planned_end_at}
        />
        <NumberInput
          label="Priority (1 = highest)"
          min={1}
          max={5}
          value={priority}
          onChange={setPriority}
          error={errors.priority}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={update.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Split: a new work order for part of an operation, optionally on another workstation. */
function SplitModal({
  operation,
  siteId,
  onClose,
}: {
  operation: OrderOperation;
  siteId: string;
  onClose: () => void;
}) {
  const create = useCreateWorkOrder();
  const [quantity, setQuantity] = useState<number | string>('');
  const [workstationId, setWorkstationId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      const wo = await create.mutateAsync({
        operation_id: operation.id,
        planned_quantity: String(quantity),
        workstation_id: workstationId,
      });
      notifySuccess(`Work order ${wo.work_order_number} created`);
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['planned_quantity', 'workstation_id']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={`Add work order · ${operation.operation_code} ${operation.name}`}
      centered
    >
      <Stack>
        <Text size="sm" c="dimmed">
          The operation's work orders together may not plan more than the order's quantity. Reduce
          an existing work order first to split it.
        </Text>
        <NumberInput
          label="Quantity"
          min={0}
          value={quantity}
          onChange={setQuantity}
          error={errors.planned_quantity}
          data-autofocus
        />
        <WorkstationPicker
          label="Workstation"
          siteId={siteId}
          workCenterId={operation.work_center.id}
          value={workstationId}
          onChange={setWorkstationId}
          error={errors.workstation_id}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={() => void submit()}>
            Create work order
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function AssignModal({
  workOrder,
  operation,
  onClose,
}: {
  workOrder: WorkOrder;
  operation?: OrderOperation;
  onClose: () => void;
}) {
  const update = useUpdateWorkOrder();
  const [quantity, setQuantity] = useState<number | string>(Number(workOrder.planned_quantity));
  const [workstationId, setWorkstationId] = useState<string | null>(
    workOrder.workstation?.id ?? null,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      await update.mutateAsync({
        workOrder,
        changes: { planned_quantity: String(quantity), workstation_id: workstationId },
      });
      notifySuccess(`${workOrder.work_order_number} updated`);
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['planned_quantity', 'workstation_id']));
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Plan ${workOrder.work_order_number}`} centered>
      <Stack>
        <NumberInput
          label="Planned quantity"
          min={0}
          value={quantity}
          onChange={setQuantity}
          error={errors.planned_quantity}
        />
        <WorkstationPicker
          label="Workstation"
          siteId={workOrder.site_id}
          workCenterId={operation?.work_center.id ?? workOrder.work_center.id}
          value={workstationId}
          onChange={setWorkstationId}
          error={errors.workstation_id}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={update.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function OperationsTab({ order }: { order: ProductionOrder }) {
  const access = useAccess();
  const operations = useOrderOperations(order.id);
  const run = useOperationAction();
  const [splitting, setSplitting] = useState<OrderOperation | null>(null);
  const canComplete = access.can('production.work_order.complete', order.site_id);
  const canManage = access.can('production.work_order.manage', order.site_id);
  const byId = new Map((operations.data ?? []).map((o) => [o.id, o]));
  const executing = ['released', 'in_progress'].includes(order.status);
  return (
    <QueryState isLoading={operations.isLoading} error={operations.error}>
      {(operations.data ?? []).length === 0 ? (
        <Text c="dimmed">
          Operations appear once the order is confirmed (from the routing snapshot).
        </Text>
      ) : (
        <Table.ScrollContainer minWidth={1100}>
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Op</Table.Th>
                <Table.Th>Work center</Table.Th>
                <Table.Th>After</Table.Th>
                <Table.Th ta="right">Input</Table.Th>
                <Table.Th ta="right">Queue</Table.Th>
                <Table.Th ta="right">Good</Table.Th>
                <Table.Th ta="right">Scrap</Table.Th>
                <Table.Th ta="right">Rework</Table.Th>
                <Table.Th ta="right">Planned min</Table.Th>
                <Table.Th>Scheduled</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(operations.data ?? []).map((op) => (
                <Table.Tr key={op.id}>
                  <Table.Td>
                    <Text size="sm" ff="monospace">
                      {op.operation_code}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {op.name}
                      {!op.is_mandatory && ' · optional'}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    {op.work_center.code}
                    {op.workstation && (
                      <Text size="xs" c="dimmed">
                        {op.workstation.code}
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Text size="xs">
                      {op.predecessor_ids.map((id) => byId.get(id)?.operation_code).join(', ') ||
                        '–'}
                    </Text>
                  </Table.Td>
                  <Table.Td ta="right">{qty(op.input_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(op.queue_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(op.good_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(op.scrap_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(op.rework_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(op.planned_duration_minutes)}</Table.Td>
                  <Table.Td>
                    {op.schedule ? (
                      <Text
                        size="xs"
                        c={op.is_behind_schedule ? 'orange' : undefined}
                        style={{ whiteSpace: 'nowrap' }}
                      >
                        {formatDateTime(op.schedule.start_at)} →
                        <br />
                        {formatDateTime(op.schedule.end_at)}
                        {op.is_behind_schedule && ' · behind'}
                      </Text>
                    ) : (
                      <Text size="xs" c="dimmed">
                        –
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={op.status} />
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs" wrap="nowrap" justify="flex-end">
                      {canManage &&
                        executing &&
                        !['completed', 'skipped', 'cancelled'].includes(op.status) && (
                          <Button size="xs" variant="subtle" onClick={() => setSplitting(op)}>
                            Add work order
                          </Button>
                        )}
                      {canComplete && (
                        <LifecycleActions
                          size="xs"
                          actions={op.allowed_actions}
                          entityLabel={`operation ${op.operation_code}`}
                          loading={run.isPending}
                          needsReason={(a) => a === 'complete' && Number(op.queue_quantity) > 0}
                          onRun={async (action, reason) => {
                            try {
                              await run.mutateAsync({ operation: op, action, reason });
                              notifySuccess(`Operation ${op.operation_code}: ${action}`);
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
        </Table.ScrollContainer>
      )}
      {splitting && (
        <SplitModal
          operation={splitting}
          siteId={order.site_id}
          onClose={() => setSplitting(null)}
        />
      )}
    </QueryState>
  );
}

export function WorkOrdersTable({
  workOrders,
  showOrder = false,
}: {
  workOrders: WorkOrder[];
  showOrder?: boolean;
}) {
  const access = useAccess();
  const navigate = useNavigate();
  const [recording, setRecording] = useState<WorkOrder | null>(null);
  const [assigning, setAssigning] = useState<WorkOrder | null>(null);
  const follow = useFollowPlanning();
  const followPlanning = async (wo: WorkOrder) => {
    try {
      const done = await follow.mutateAsync(wo);
      notifySuccess(
        `${wo.work_order_number} follows ${done.planned_dates_source === 'schedule' ? 'the schedule' : "the order's dates"}`,
      );
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <>
      <Table.ScrollContainer minWidth={1000}>
        <Table verticalSpacing="xs" highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Work order</Table.Th>
              {showOrder && <Table.Th>Order · product</Table.Th>}
              <Table.Th>Operation</Table.Th>
              <Table.Th>Workstation</Table.Th>
              <Table.Th ta="right">Planned</Table.Th>
              <Table.Th ta="right">Processed</Table.Th>
              <Table.Th ta="right">Available</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {workOrders.map((wo) => {
              const canRecord =
                ['in_progress', 'partially_completed'].includes(wo.status) &&
                access.can('production.work_order.execute', wo.site_id);
              const canPlan =
                !['completed', 'cancelled', 'rejected'].includes(wo.status) &&
                access.can('production.work_order.manage', wo.site_id);
              return (
                <Table.Tr key={wo.id}>
                  <Table.Td>
                    <Text size="sm" ff="monospace">
                      {wo.work_order_number}
                    </Text>
                    {wo.is_delayed && (
                      <Badge color="red" size="xs">
                        late
                      </Badge>
                    )}
                    {wo.planned_dates_source === 'schedule' && (
                      <Text size="xs" c="dimmed">
                        dates from schedule
                      </Text>
                    )}
                    {wo.planned_dates_source === 'user' && (
                      <Group gap={4} wrap="nowrap">
                        <Text size="xs" c="dimmed">
                          dates set by hand
                        </Text>
                        {canPlan && ['pending', 'ready'].includes(wo.status) && (
                          <Anchor
                            size="xs"
                            component="button"
                            disabled={follow.isPending}
                            onClick={() => void followPlanning(wo)}
                          >
                            · follow planning
                          </Anchor>
                        )}
                      </Group>
                    )}
                  </Table.Td>
                  {showOrder && (
                    <Table.Td>
                      <Anchor
                        size="sm"
                        onClick={() =>
                          void navigate({
                            to: '/production-orders/$orderId',
                            params: { orderId: wo.order_id },
                          })
                        }
                      >
                        {wo.order_number}
                      </Anchor>
                      <Text size="xs" c="dimmed">
                        {wo.item.code} · {wo.item.name}
                      </Text>
                    </Table.Td>
                  )}
                  <Table.Td>
                    <Text size="sm">
                      {wo.operation_code} {wo.operation_name}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {wo.work_center.code}
                    </Text>
                  </Table.Td>
                  <Table.Td>{wo.workstation?.code ?? '–'}</Table.Td>
                  <Table.Td ta="right">
                    {qty(wo.planned_quantity)} {wo.uom}
                  </Table.Td>
                  <Table.Td ta="right">{qty(wo.processed_quantity)}</Table.Td>
                  <Table.Td ta="right">
                    {qty(wo.available_quantity)}
                    {Number(wo.operation_rework_quantity) > 0 && (
                      <Text size="xs" c="grape">
                        {qty(wo.operation_rework_quantity)} in rework
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={wo.status} />
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs" wrap="nowrap" justify="flex-end">
                      {canRecord && (
                        <Button size="xs" onClick={() => setRecording(wo)}>
                          Record
                        </Button>
                      )}
                      {canPlan && (
                        <Button size="xs" variant="subtle" onClick={() => setAssigning(wo)}>
                          Plan
                        </Button>
                      )}
                      <WorkOrderActions workOrder={wo} />
                    </Group>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {recording && <RecordDialog workOrder={recording} onClose={() => setRecording(null)} />}
      {assigning && <AssignModal workOrder={assigning} onClose={() => setAssigning(null)} />}
    </>
  );
}

function WorkOrdersTab({ order }: { order: ProductionOrder }) {
  const workOrders = useOrderWorkOrders(order.id);
  return (
    <QueryState isLoading={workOrders.isLoading} error={workOrders.error}>
      {(workOrders.data ?? []).length === 0 ? (
        <Text c="dimmed">
          Work orders are created when the order is released: one per operation.
        </Text>
      ) : (
        <WorkOrdersTable workOrders={workOrders.data ?? []} />
      )}
    </QueryState>
  );
}

function MaterialsTab({ order }: { order: ProductionOrder }) {
  const materials = useOrderMaterials(order.id);
  return (
    <QueryState isLoading={materials.isLoading} error={materials.error}>
      {(materials.data ?? []).length === 0 ? (
        <Text c="dimmed">
          Material requirements appear once the order is confirmed (from the BOM snapshot).
        </Text>
      ) : (
        <Stack gap="xs">
          <Text size="sm" c="dimmed">
            Requirements for the order quantity including component scrap. Issuing and consuming
            material belongs to the Inventory module.
          </Text>
          <Table.ScrollContainer minWidth={800}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Line</Table.Th>
                  <Table.Th>Component</Table.Th>
                  <Table.Th ta="right">Per unit</Table.Th>
                  <Table.Th ta="right">Scrap %</Table.Th>
                  <Table.Th ta="right">Required</Table.Th>
                  <Table.Th>At operation</Table.Th>
                  <Table.Th>Issue</Table.Th>
                  <Table.Th>Source</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {(materials.data ?? []).map((m) => (
                  <Table.Tr key={m.id}>
                    <Table.Td>{m.line_no}</Table.Td>
                    <Table.Td>
                      {m.item.code} · {m.item.name}
                      {m.phantom_path.length > 0 && (
                        <Text size="xs" c="dimmed">
                          via phantom {m.phantom_path.join(' › ')}
                        </Text>
                      )}
                      {m.is_optional && (
                        <Badge size="xs" variant="outline">
                          optional
                        </Badge>
                      )}
                    </Table.Td>
                    <Table.Td ta="right">{qty(m.quantity_per)}</Table.Td>
                    <Table.Td ta="right">{qty(m.scrap_percentage)}</Table.Td>
                    <Table.Td ta="right">
                      {qty(m.required_quantity)} {m.uom}
                    </Table.Td>
                    <Table.Td>{m.consume_at_operation_code ?? '–'}</Table.Td>
                    <Table.Td>{m.issue_method}</Table.Td>
                    <Table.Td>{m.procurement}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </Stack>
      )}
    </QueryState>
  );
}

function RecordsTab({ order }: { order: ProductionOrder }) {
  const access = useAccess();
  const records = useOrderRecords(order.id);
  const [reversing, setReversing] = useState<ProductionRecord | null>(null);
  const canCorrect = access.can('production.record.correct', order.site_id);
  return (
    <QueryState isLoading={records.isLoading} error={records.error}>
      {(records.data ?? []).length === 0 ? (
        <Text c="dimmed">No production recorded yet.</Text>
      ) : (
        <Table.ScrollContainer minWidth={900}>
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Work order</Table.Th>
                <Table.Th>Workstation</Table.Th>
                <Table.Th ta="right">Good</Table.Th>
                <Table.Th ta="right">Scrap</Table.Th>
                <Table.Th ta="right">Rework</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(records.data ?? []).map((r) => (
                <Table.Tr key={r.id} opacity={r.reversed_by_record_id ? 0.55 : 1}>
                  <Table.Td>{formatDateTime(r.occurred_at)}</Table.Td>
                  <Table.Td>
                    {RECORD_TYPE_LABELS[r.record_type]}
                    {r.reversed_by_record_id && (
                      <Badge size="xs" color="gray" ml={4}>
                        reversed
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>
                    {r.work_order_number} · {r.operation_code}
                  </Table.Td>
                  <Table.Td>{r.workstation?.code ?? '–'}</Table.Td>
                  <Table.Td ta="right">{qty(r.good_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(r.scrap_quantity)}</Table.Td>
                  <Table.Td ta="right">{qty(r.rework_quantity)}</Table.Td>
                  <Table.Td>{r.scrap_reason ?? r.notes ?? ''}</Table.Td>
                  <Table.Td>
                    {canCorrect && r.record_type !== 'reversal' && !r.reversed_by_record_id && (
                      <Button
                        size="xs"
                        variant="subtle"
                        color="red"
                        onClick={() => setReversing(r)}
                      >
                        Reverse
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      {reversing && <ReverseDialog record={reversing} onClose={() => setReversing(null)} />}
    </QueryState>
  );
}

function WipTab({ order }: { order: ProductionOrder }) {
  const wip = useOrderWip(order.id);
  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Units of this order between operations or in rework, per operation. Released units that no
        first operation has processed yet are shown as not started.
      </Text>
      <QueryState isLoading={wip.isLoading} error={wip.error}>
        <WipTable rows={wip.data ?? []} groupBy="operation" />
      </QueryState>
    </Stack>
  );
}

function HistoryTab({ order }: { order: ProductionOrder }) {
  const history = useOrderHistory(order.id);
  const operations = useOrderOperations(order.id);
  const workOrders = useOrderWorkOrders(order.id);
  const names = new Map<string, string>([[order.id, order.order_number]]);
  for (const o of operations.data ?? []) names.set(o.id, `Operation ${o.operation_code}`);
  for (const w of workOrders.data ?? []) names.set(w.id, w.work_order_number);
  return (
    <HistoryTable
      transitions={history.data}
      isLoading={history.isLoading}
      error={history.error}
      names={names}
    />
  );
}

const RELEASE_COLORS: Record<ReleaseRequest['status'], string> = {
  awaiting_approval: 'yellow',
  released: 'teal',
  rejected: 'red',
  cancelled: 'gray',
  failed: 'red',
};

/**
 * The order's release request when releasing needs an approval (J §13.1): who asked, where it
 * is decided, and approve / reject / cancel for a Production approver.
 */
function ReleaseRequestPanel({ order }: { order: ProductionOrder }) {
  const request = useReleaseRequest(order.id);
  const members = useMembers();
  const act = useReleaseRequestAction();
  const access = useAccess();
  const [deciding, setDeciding] = useState<'approve' | 'reject' | 'cancel' | null>(null);
  const [comments, setComments] = useState('');
  const r = request.data?.release_request;
  // Closed requests matter only while the order is still waiting to be released.
  if (!r || (r.status !== 'awaiting_approval' && order.status !== 'planned')) return null;
  const who = (id: string | null) => {
    if (!id) return '–';
    const m = members.data?.find((x) => x.user_id === id);
    return m ? m.full_name || m.email : id.slice(0, 8);
  };
  const awaiting = r.status === 'awaiting_approval';
  const canCancel = awaiting && access.can('production.order.release', order.site_id);
  const go = async () => {
    if (!deciding) return;
    try {
      await act.mutateAsync({ request: r, action: deciding, comments });
      notifySuccess(
        `${r.request_number}: ${deciding === 'approve' ? 'released' : deciding === 'reject' ? 'rejected' : 'cancelled'}`,
      );
      setDeciding(null);
      setComments('');
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <Card withBorder>
      <Stack gap="xs">
        <Group justify="space-between">
          <Group gap="xs">
            <Text fw={600}>Release approval {r.request_number}</Text>
            <Badge color={RELEASE_COLORS[r.status]}>{r.status.replace('_', ' ')}</Badge>
            <Badge variant="light" color={r.engine === 'workflow' ? 'indigo' : 'gray'}>
              {r.engine === 'workflow' ? 'Workflow & Approval' : 'Production'}
            </Badge>
          </Group>
          {awaiting && (
            <Group gap="xs">
              {r.engine === 'module' && r.can_decide && (
                <>
                  <Button size="xs" color="teal" onClick={() => setDeciding('approve')}>
                    Approve and release
                  </Button>
                  <Button
                    size="xs"
                    variant="light"
                    color="red"
                    onClick={() => setDeciding('reject')}
                  >
                    Reject
                  </Button>
                </>
              )}
              {canCancel && (
                <Button size="xs" variant="default" onClick={() => setDeciding('cancel')}>
                  Withdraw
                </Button>
              )}
            </Group>
          )}
        </Group>
        <Text size="sm" c="dimmed">
          Requested by {who(r.requested_by)} on {formatDateTime(r.requested_at)}
          {r.reason ? ` · ${r.reason}` : ''}
          {r.decided_at
            ? ` · decided by ${who(r.decided_by)} on ${formatDateTime(r.decided_at)}`
            : ''}
        </Text>
        {awaiting && r.engine === 'workflow' && <InWorkflowNote />}
        {awaiting && r.engine === 'module' && !r.can_decide && r.blocked_reason && (
          <Text size="xs" c="dimmed">
            You cannot decide: {r.blocked_reason}
          </Text>
        )}
        {r.outcome_reason && !awaiting && (
          <Alert color={r.status === 'released' ? 'teal' : 'red'} p="xs">
            {r.outcome_reason}
          </Alert>
        )}
      </Stack>
      <Modal
        opened={deciding !== null}
        onClose={() => setDeciding(null)}
        title={
          deciding === 'approve'
            ? `Approve and release ${order.order_number}`
            : deciding === 'reject'
              ? `Reject the release of ${order.order_number}`
              : `Withdraw ${r.request_number}`
        }
        centered
      >
        <Stack>
          {deciding === 'approve' && (
            <Text size="sm">
              The order is checked again and released to the shop floor in your name.
            </Text>
          )}
          <Textarea
            label={deciding === 'reject' ? 'Reason' : 'Comments'}
            required={deciding === 'reject'}
            value={comments}
            onChange={(e) => setComments(e.currentTarget.value)}
            autosize
            minRows={2}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setDeciding(null)}>
              Back
            </Button>
            <Button
              color={deciding === 'approve' ? 'teal' : deciding === 'reject' ? 'red' : undefined}
              loading={act.isPending}
              disabled={deciding === 'reject' && !comments.trim()}
              onClick={() => void go()}
            >
              {deciding === 'approve' ? 'Release' : deciding === 'reject' ? 'Reject' : 'Withdraw'}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Card>
  );
}

export function ProductionOrderDetailPage() {
  const { orderId } = useParams({ from: '/app/production-orders/$orderId' });
  const access = useAccess();
  const navigate = useNavigate();
  const order = useProductionOrder(orderId);
  const progress = useOrderProgress(orderId);
  const run = useOrderAction();
  const [editing, setEditing] = useState(false);
  const o = order.data;

  return (
    <QueryState isLoading={order.isLoading} error={order.error}>
      {o && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <div>
              <Group gap="xs">
                <Title order={2} ff="monospace">
                  {o.order_number}
                </Title>
                <StatusBadge status={o.status} />
                {o.held_from_status && (
                  <Text size="sm" c="dimmed">
                    (was {o.held_from_status.replace('_', ' ')})
                  </Text>
                )}
                {o.is_delayed && <Badge color="red">late</Badge>}
                {o.is_behind_schedule && <Badge color="orange">behind schedule</Badge>}
              </Group>
              <Text c="dimmed">
                {o.item.code} · {o.item.name} · {qty(o.planned_quantity)} {o.uom} · priority{' '}
                {o.priority}
              </Text>
              <Text size="sm" c="dimmed">
                BOM {o.bom ? `${o.bom.number} rev ${o.bom.revision}` : 'none'} · Routing{' '}
                {o.routing ? `${o.routing.number} rev ${o.routing.revision}` : 'none'}
                {o.snapshot_at && ` · frozen ${formatDateTime(o.snapshot_at)}`}
              </Text>
            </div>
            <Group gap="xs">
              {access.can('cost_performance.cost.read', o.site_id) &&
                COSTED_STATUSES.includes(o.status) && (
                  <Button
                    variant="default"
                    onClick={() =>
                      void navigate({
                        to: `/cost-performance/production-costs/${o.id}`,
                      } as never)
                    }
                  >
                    Cost
                  </Button>
                )}
              {access.can('production.order.update', o.site_id) &&
                ['draft', 'confirmed', 'planned', 'released', 'in_progress', 'on_hold'].includes(
                  o.status,
                ) && (
                  <Button variant="default" onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                )}
              <LifecycleActions
                actions={o.allowed_actions.filter((a) =>
                  access.can(ORDER_ACTION_PERMISSION[a], o.site_id),
                )}
                entityLabel={`order ${o.order_number}`}
                loading={run.isPending}
                needsReason={(a) =>
                  a === 'complete' && Number(o.finished_good_quantity) < Number(o.planned_quantity)
                }
                onRun={async (action, reason) => {
                  try {
                    await run.mutateAsync({ order: o, action, reason });
                    notifySuccess(`${o.order_number}: ${action}`);
                  } catch (error) {
                    notifyError(describeError(error));
                    throw error;
                  }
                }}
              />
            </Group>
          </Group>

          {progress.data && (
            <Card withBorder>
              <Stack gap="sm">
                <Group justify="space-between">
                  <Text fw={600}>Progress</Text>
                  <Text size="sm" c="dimmed">
                    {progress.data.completed_mandatory_operations}/
                    {progress.data.mandatory_operations} mandatory operations done
                  </Text>
                </Group>
                <Progress.Root size="lg">
                  <Progress.Section
                    value={Number(progress.data.quantity_progress_pct)}
                    color="teal"
                  />
                </Progress.Root>
                <SimpleGrid cols={{ base: 2, sm: 4, md: 7 }}>
                  <Figure label="Planned" value={qty(progress.data.planned_quantity)} />
                  <Figure label="Released" value={qty(progress.data.released_quantity)} />
                  <Figure
                    label="Finished good"
                    value={qty(progress.data.finished_good_quantity)}
                    color="teal"
                  />
                  <Figure label="Scrap" value={qty(progress.data.scrap_quantity)} color="red" />
                  <Figure
                    label="In rework"
                    value={qty(progress.data.rework_pending_quantity)}
                    color="grape"
                  />
                  <Figure label="In process" value={qty(progress.data.in_process_quantity)} />
                  <Figure label="Not started" value={qty(progress.data.not_started_quantity)} />
                </SimpleGrid>
                <Group gap="lg">
                  <Text size="sm">
                    Planned: {formatOptionalDateTime(o.planned_start_at)} →{' '}
                    {formatOptionalDateTime(o.planned_end_at)}
                  </Text>
                  {o.schedule && (
                    <Text size="sm">
                      Scheduled: {formatOptionalDateTime(o.schedule.start_at)} →{' '}
                      {formatOptionalDateTime(o.schedule.end_at)}{' '}
                      <Anchor
                        size="sm"
                        onClick={() =>
                          void navigate({
                            to: '/planning/schedules/$scheduleId',
                            params: { scheduleId: o.schedule!.schedule_id },
                          })
                        }
                      >
                        ({o.schedule.schedule_number} v{o.schedule.version_no})
                      </Anchor>
                    </Text>
                  )}
                  <Text size="sm">
                    Actual: {formatOptionalDateTime(o.actual_start_at)} →{' '}
                    {formatOptionalDateTime(o.actual_end_at)}
                  </Text>
                </Group>
              </Stack>
            </Card>
          )}
          <ReleaseRequestPanel order={o} />
          {o.status === 'draft' && (
            <Alert color="blue">
              Confirm the order to freeze its BOM and routing and create its operations and material
              requirements. Plan needs planned start and end dates.
            </Alert>
          )}

          <Tabs defaultValue="operations" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="operations">Operations</Tabs.Tab>
              <Tabs.Tab value="work-orders">Work orders</Tabs.Tab>
              <Tabs.Tab value="materials">Materials</Tabs.Tab>
              <Tabs.Tab value="wip">Work in progress</Tabs.Tab>
              <Tabs.Tab value="records">Records</Tabs.Tab>
              <Tabs.Tab value="history">History</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="operations" pt="md">
              <OperationsTab order={o} />
            </Tabs.Panel>
            <Tabs.Panel value="work-orders" pt="md">
              <WorkOrdersTab order={o} />
            </Tabs.Panel>
            <Tabs.Panel value="materials" pt="md">
              <MaterialsTab order={o} />
            </Tabs.Panel>
            <Tabs.Panel value="wip" pt="md">
              <WipTab order={o} />
            </Tabs.Panel>
            <Tabs.Panel value="records" pt="md">
              <RecordsTab order={o} />
            </Tabs.Panel>
            <Tabs.Panel value="history" pt="md">
              <HistoryTab order={o} />
            </Tabs.Panel>
          </Tabs>
          {editing && <EditOrderModal order={o} onClose={() => setEditing(false)} />}
        </Stack>
      )}
    </QueryState>
  );
}
