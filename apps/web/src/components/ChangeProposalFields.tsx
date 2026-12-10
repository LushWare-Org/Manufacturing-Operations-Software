/**
 * Proposal fields of production change requests that Production executes automatically
 * (docs/DEV_SECTIONS/J §13.2): another BOM or routing revision, and moving work orders to other
 * workstations of their work center.
 */
import { ActionIcon, Button, Group, Select, Stack, Text } from '@mantine/core';
import type { WfWorkstationAssignment } from '@mom/contracts';
import {
  useBoms,
  useOrderWorkOrders,
  useProductionOrder,
  useRoutings,
  useWorkstations,
} from '../api/production';

/** Active (or draft) revisions of the order's item, for a BOM or routing change. */
export function DefinitionRevisionSelect({
  kind,
  orderId,
  value,
  onChange,
}: {
  kind: 'bom' | 'routing';
  orderId: string | null;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const order = useProductionOrder(orderId ?? '');
  const itemId = orderId ? (order.data?.item.id ?? null) : null;
  const boms = useBoms({ itemId }, kind === 'bom' && Boolean(itemId));
  const routings = useRoutings({ itemId }, kind === 'routing' && Boolean(itemId));
  const list =
    kind === 'bom'
      ? (boms.data?.items ?? []).map((b) => ({
          id: b.id,
          text: `${b.bom_number} rev ${b.revision} · ${b.name}`,
          status: b.status,
        }))
      : (routings.data?.items ?? []).map((r) => ({
          id: r.id,
          text: `${r.routing_number} rev ${r.revision} · ${r.name}`,
          status: r.status,
        }));
  const current = kind === 'bom' ? order.data?.bom : order.data?.routing;
  return (
    <Stack gap={4}>
      <Select
        label={kind === 'bom' ? 'New BOM revision' : 'New routing revision'}
        required
        searchable
        disabled={!itemId}
        placeholder={itemId ? undefined : 'Choose the production order first'}
        data={list
          .filter((x) => x.status === 'active' || x.status === 'draft')
          .map((x) => ({
            value: x.id,
            label: x.status === 'active' ? x.text : `${x.text} (draft)`,
            disabled: x.id === current?.id,
          }))}
        value={value}
        onChange={onChange}
      />
      {current && (
        <Text size="xs" c="dimmed">
          Now {current.number} rev {current.revision}. Production applies it only while the order is
          a draft; confirmed orders keep their frozen snapshot.
        </Text>
      )}
    </Stack>
  );
}

/** Work orders of the order, each moved to another workstation of its work center. */
export function MachineAssignmentsInput({
  orderId,
  siteId,
  value,
  onChange,
}: {
  orderId: string | null;
  siteId: string | null;
  value: WfWorkstationAssignment[];
  onChange: (v: WfWorkstationAssignment[]) => void;
}) {
  const workOrders = useOrderWorkOrders(orderId ?? '');
  const stations = useWorkstations({ siteId });
  const open = (workOrders.data ?? []).filter(
    (w) => !['completed', 'closed', 'cancelled'].includes(w.status),
  );
  const set = (i: number, patch: Partial<WfWorkstationAssignment>) =>
    onChange(value.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  if (!orderId) {
    return (
      <Text size="sm" c="dimmed">
        Choose the production order first.
      </Text>
    );
  }
  return (
    <Stack gap="xs">
      <Text size="sm" fw={500}>
        Workstation moves
      </Text>
      {value.map((a, i) => {
        const wo = open.find((w) => w.id === a.work_order_id);
        return (
          <Group key={i} align="flex-end" wrap="nowrap">
            <Select
              label={i === 0 ? 'Work order' : undefined}
              required
              searchable
              flex={1}
              data={open.map((w) => ({
                value: w.id,
                label: `${w.work_order_number} · ${w.operation_code} ${w.operation_name}${w.workstation ? ` @ ${w.workstation.code}` : ''}`,
                disabled: value.some((x, j) => j !== i && x.work_order_id === w.id),
              }))}
              value={a.work_order_id || null}
              onChange={(v) => set(i, { work_order_id: v ?? '', workstation_id: '' })}
            />
            <Select
              label={i === 0 ? 'Move to workstation' : undefined}
              required
              searchable
              flex={1}
              disabled={!wo}
              data={(stations.data ?? [])
                .filter(
                  (s) => wo && s.work_center_id === wo.work_center.id && s.status === 'active',
                )
                .map((s) => ({
                  value: s.id,
                  label: `${s.code} · ${s.name}`,
                  disabled: s.id === wo?.workstation?.id,
                }))}
              value={a.workstation_id || null}
              onChange={(v) => set(i, { workstation_id: v ?? '' })}
            />
            <ActionIcon
              variant="subtle"
              color="red"
              aria-label="Remove"
              onClick={() => onChange(value.filter((_, j) => j !== i))}
            >
              ×
            </ActionIcon>
          </Group>
        );
      })}
      <Group>
        <Button
          size="xs"
          variant="light"
          disabled={value.length >= Math.min(50, open.length)}
          onClick={() => onChange([...value, { work_order_id: '', workstation_id: '' }])}
        >
          Add a work order
        </Button>
      </Group>
      <Text size="xs" c="dimmed">
        Only workstations of the operation's work center are offered; finished work orders cannot
        move.
      </Text>
    </Stack>
  );
}
