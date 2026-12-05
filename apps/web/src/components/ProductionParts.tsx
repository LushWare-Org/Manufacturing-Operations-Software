/**
 * Shop-floor building blocks shared by the order detail and the work queue:
 * recording output (good / scrap / rework, or resolving rework), work order
 * actions, and reversing a record.
 */
import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Textarea,
} from '@mantine/core';
import type {
  ProductionRecord,
  WipGroupBy,
  WipRow,
  WorkOrder,
  WorkOrderAction,
} from '@mom/contracts';
import { newIdempotencyKey } from '../api/client';
import { useAccess } from '../api/access';
import { useRecordProduction, useReverseRecord, useWorkOrderAction } from '../api/production';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { describeError } from '../api/client';
import { qty } from '../lib/labels';
import { LifecycleActions } from './LifecycleActions';

const EXECUTE_ACTIONS = new Set<WorkOrderAction>(['start', 'pause', 'resume']);
const COMPLETE_ACTIONS = new Set<WorkOrderAction>(['complete']);

/** Work order actions the user may run (by permission at the work order's plant). */
export function WorkOrderActions({
  workOrder,
  size = 'xs',
}: {
  workOrder: WorkOrder;
  size?: 'xs' | 'sm';
}) {
  const access = useAccess();
  const run = useWorkOrderAction();
  const permissionFor = (a: WorkOrderAction) =>
    EXECUTE_ACTIONS.has(a)
      ? 'production.work_order.execute'
      : COMPLETE_ACTIONS.has(a)
        ? 'production.work_order.complete'
        : 'production.work_order.manage';
  const actions = workOrder.allowed_actions.filter((a) =>
    access.can(permissionFor(a), workOrder.site_id),
  );
  return (
    <LifecycleActions
      size={size}
      actions={actions}
      entityLabel={`work order ${workOrder.work_order_number}`}
      loading={run.isPending}
      onRun={async (action, reason) => {
        try {
          await run.mutateAsync({ workOrder, action, reason });
          notifySuccess(`${workOrder.work_order_number}: ${action.replace('_', ' ')}`);
        } catch (error) {
          notifyError(describeError(error));
          throw error;
        }
      }}
    />
  );
}

type Mode = 'output' | 'rework_resolution';

/** Record output for a work order. One idempotency key per dialog: retries never double count. */
export function RecordDialog({
  workOrder,
  onClose,
}: {
  workOrder: WorkOrder;
  onClose: () => void;
}) {
  const record = useRecordProduction();
  const [key] = useState(newIdempotencyKey);
  const [mode, setMode] = useState<Mode>('output');
  const [good, setGood] = useState<number | string>('');
  const [scrap, setScrap] = useState<number | string>('');
  const [rework, setRework] = useState<number | string>('');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const canResolve = Number(workOrder.operation_rework_quantity) > 0;
  const total =
    (Number(good) || 0) + (Number(scrap) || 0) + (mode === 'output' ? Number(rework) || 0 : 0);
  const limit = Number(
    mode === 'output' ? workOrder.available_quantity : workOrder.operation_rework_quantity,
  );

  const submit = async () => {
    setErrors({});
    try {
      const result = await record.mutateAsync({
        workOrderId: workOrder.id,
        idempotencyKey: key,
        body: {
          record_type: mode,
          good_quantity: String(Number(good) || 0),
          scrap_quantity: String(Number(scrap) || 0),
          rework_quantity: mode === 'output' ? String(Number(rework) || 0) : '0',
          scrap_reason: reason.trim() || null,
          notes: notes.trim() || null,
        },
      });
      notifySuccess(
        `Recorded on ${workOrder.work_order_number}: ${qty(result.record.good_quantity)} good` +
          (Number(result.record.scrap_quantity)
            ? `, ${qty(result.record.scrap_quantity)} scrap`
            : ''),
      );
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, ['good_quantity', 'scrap_quantity', 'rework_quantity', 'scrap_reason']),
      );
    }
  };

  return (
    <Modal
      opened
      onClose={onClose}
      title={`Record · ${workOrder.work_order_number}`}
      centered
      size="lg"
    >
      <Stack>
        <Text size="sm">
          {workOrder.order_number} · {workOrder.operation_code} {workOrder.operation_name} ·{' '}
          {workOrder.item.code}
        </Text>
        {canResolve && (
          <SegmentedControl
            value={mode}
            onChange={(v) => setMode(v as Mode)}
            data={[
              { value: 'output', label: 'Output' },
              {
                value: 'rework_resolution',
                label: `Resolve rework (${qty(workOrder.operation_rework_quantity)})`,
              },
            ]}
          />
        )}
        <Text size="sm" c="dimmed">
          {mode === 'output'
            ? `Available to process at this operation: ${qty(workOrder.available_quantity)} ${workOrder.uom}.`
            : `Units in rework at this operation: ${qty(workOrder.operation_rework_quantity)} ${workOrder.uom}. Repaired units count as good; the rest as scrap.`}
        </Text>
        <SimpleGrid cols={mode === 'output' ? 3 : 2}>
          <NumberInput
            label="Good"
            min={0}
            value={good}
            onChange={setGood}
            error={errors.good_quantity}
            data-autofocus
          />
          <NumberInput
            label="Scrap"
            min={0}
            value={scrap}
            onChange={setScrap}
            error={errors.scrap_quantity}
          />
          {mode === 'output' && (
            <NumberInput
              label="Rework"
              min={0}
              value={rework}
              onChange={setRework}
              error={errors.rework_quantity}
            />
          )}
        </SimpleGrid>
        {Number(scrap) > 0 && (
          <TextInput
            label="Scrap reason"
            placeholder="e.g. Porosity"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            error={errors.scrap_reason}
          />
        )}
        <Textarea
          label="Notes"
          autosize
          minRows={1}
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
        />
        {total > limit && (
          <Alert color="orange">
            {qty(String(total))} is more than the {qty(String(limit))} available. The server will
            refuse it.
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={record.isPending} disabled={total <= 0} onClick={() => void submit()}>
            Record {qty(String(total))} {workOrder.uom}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Reverse a record: posts an opposite record; the original stays in the ledger. */
export function ReverseDialog({
  record,
  onClose,
}: {
  record: ProductionRecord;
  onClose: () => void;
}) {
  const reverse = useReverseRecord();
  const [reason, setReason] = useState('');
  const submit = async () => {
    try {
      await reverse.mutateAsync({ record, reason });
      notifySuccess('Record reversed');
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Reverse production record" centered>
      <Stack>
        <Text size="sm">
          {record.work_order_number} · {qty(record.good_quantity)} good,{' '}
          {qty(record.scrap_quantity)} scrap, {qty(record.rework_quantity)} rework. A reversal posts
          the opposite quantities; the original record is kept.
        </Text>
        <Textarea
          label="Reason"
          autosize
          minRows={2}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          data-autofocus
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            color="red"
            loading={reverse.isPending}
            disabled={!reason.trim()}
            onClick={() => void submit()}
          >
            Reverse
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Work in progress rows grouped one way (operation, workstation, order, product, plant). */
export function WipTable({
  rows,
  groupBy,
}: {
  rows: WipRow[];
  groupBy: WipGroupBy | 'work_center';
}) {
  if (rows.length === 0) return <Text c="dimmed">Nothing in process.</Text>;
  const stations = groupBy === 'workstation';
  return (
    <Table.ScrollContainer minWidth={760}>
      <Table verticalSpacing="xs">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{groupBy.replace('_', ' ')}</Table.Th>
            <Table.Th ta="right">Waiting</Table.Th>
            <Table.Th ta="right">In rework</Table.Th>
            <Table.Th ta="right">In process</Table.Th>
            <Table.Th ta="right">Not started</Table.Th>
            {stations && <Table.Th ta="right">Assigned open</Table.Th>}
            <Table.Th ta="right">Running WOs</Table.Th>
            <Table.Th ta="right">Orders</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={`${r.key}-${r.context ?? ''}`}>
              <Table.Td>
                <Text size="sm" ff="monospace">
                  {r.code}
                </Text>
                <Text size="xs" c="dimmed">
                  {r.name}
                  {r.context && ` · ${r.context}`}
                </Text>
              </Table.Td>
              <Table.Td ta="right">{qty(r.awaiting_quantity)}</Table.Td>
              <Table.Td ta="right">{qty(r.rework_quantity)}</Table.Td>
              <Table.Td ta="right" fw={600}>
                {qty(r.in_process_quantity)} {r.uom ?? ''}
              </Table.Td>
              <Table.Td ta="right">{qty(r.not_started_quantity)}</Table.Td>
              {stations && <Table.Td ta="right">{qty(r.assigned_open_quantity)}</Table.Td>}
              <Table.Td ta="right">{r.running_work_orders}</Table.Td>
              <Table.Td ta="right">{r.orders}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
