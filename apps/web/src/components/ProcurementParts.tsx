/**
 * Shared parts of the procurement screens (docs/DEV_SECTIONS/H §3): status badges, links between
 * documents, a command runner, lifecycle action bars with reason prompts, the approval panel, the
 * document timeline and pickers for procurement master data.
 */
import { useState, type ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
  type SelectProps,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate } from '@tanstack/react-router';
import {
  CommunicationChannel,
  CommunicationDirection,
  type CodeName,
  type ProcurementApproval,
  type RelatedDocument,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import {
  useCategories,
  useCommunications,
  useProcCommand,
  useSuppliers,
  useTimeline,
  type ProcCommand,
} from '../api/procurement';
import { useMembers } from '../api/platform';
import { useSession } from '../api/session';
import { notifyError, notifySuccess } from '../lib/forms';
import { InWorkflowNote } from './InWorkflowNote';
import { DepartmentPicker } from './MachineForms';
import { ItemPicker, PlantPicker } from './Pickers';
import { day, done, Facts, LoadMore, money, q } from './InventoryParts';
import { EmployeePicker, Empty, label, PlantName } from './WorkforceParts';

export { day, done, Empty, Facts, label, LoadMore, money, PlantName, q };

export const opts = (values: readonly string[]) =>
  values.map((v) => ({ value: v, label: label(v) }));

/** Plant filter of list screens, defaulting to the plant chosen in the header. */
export function usePlantFilter() {
  const session = useSession();
  return useState<string | null>(session.siteId || null);
}

// -- badges --------------------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  draft: 'gray',
  prospect: 'gray',
  under_evaluation: 'blue',
  pending_approval: 'yellow',
  partially_approved: 'yellow',
  approved: 'blue',
  active: 'teal',
  on_hold: 'orange',
  suspended: 'red',
  inactive: 'gray',
  returned: 'orange',
  rejected: 'red',
  changes_requested: 'orange',
  cancelled: 'gray',
  closed: 'gray',
  open: 'blue',
  partially_ordered: 'violet',
  fully_ordered: 'teal',
  converted: 'teal',
  dismissed: 'gray',
  sent: 'blue',
  awarded: 'teal',
  received: 'teal',
  under_review: 'blue',
  selected: 'teal',
  not_selected: 'gray',
  withdrawn: 'gray',
  expired: 'red',
  superseded: 'gray',
  issued: 'blue',
  acknowledged: 'cyan',
  partially_confirmed: 'cyan',
  confirmed: 'teal',
  partially_received: 'violet',
  expected: 'gray',
  shipped: 'blue',
  in_transit: 'cyan',
  arrived: 'teal',
  validated: 'blue',
  posting: 'yellow',
  posted: 'teal',
  posting_failed: 'red',
  reversal_pending: 'orange',
  reversed: 'gray',
  resolved: 'teal',
  invited: 'gray',
  responded: 'teal',
  declined: 'gray',
  low: 'teal',
  medium: 'yellow',
  high: 'red',
  normal: 'gray',
  urgent: 'orange',
  critical: 'red',
  pass: 'teal',
  passed: 'teal',
  fail: 'red',
  failed: 'red',
};

export function ProcBadge({
  value,
  size = 'sm',
}: {
  value: string | null | undefined;
  size?: 'xs' | 'sm' | 'md';
}) {
  if (!value) return <Text size="sm">–</Text>;
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

/** "0.9512" → "95.1 %". */
export const pct = (rate: string | null | undefined) =>
  rate === null || rate === undefined ? '–' : `${(Number(rate) * 100).toFixed(1)} %`;

export const CodeText = ({ value }: { value: CodeName | null | undefined }) =>
  value ? (
    <Text size="sm" span>
      <Text span ff="monospace" size="sm">
        {value.code}
      </Text>{' '}
      <Text span size="xs" c="dimmed">
        {value.name}
      </Text>
    </Text>
  ) : (
    <Text size="sm" span>
      –
    </Text>
  );

// -- links ---------------------------------------------------------------------------------------
export type DocType =
  'supplier' | 'requisition' | 'rfq' | 'purchase_order' | 'delivery' | 'goods_receipt';

export function useOpenDoc() {
  const navigate = useNavigate();
  return (type: DocType, id: string) => {
    switch (type) {
      case 'supplier':
        return void navigate({
          to: '/procurement/suppliers/$supplierId',
          params: { supplierId: id },
        });
      case 'requisition':
        return void navigate({
          to: '/procurement/requisitions/$requisitionId',
          params: { requisitionId: id },
        });
      case 'rfq':
        return void navigate({ to: '/procurement/rfqs/$rfqId', params: { rfqId: id } });
      case 'purchase_order':
        return void navigate({ to: '/procurement/orders/$orderId', params: { orderId: id } });
      case 'delivery':
        return void navigate({
          to: '/procurement/deliveries/$deliveryId',
          params: { deliveryId: id },
        });
      case 'goods_receipt':
        return void navigate({
          to: '/procurement/receipts/$receiptId',
          params: { receiptId: id },
        });
    }
  };
}

/** A document number that opens the document. */
export function DocLink({
  type,
  id,
  children,
}: {
  type: DocType;
  id: string;
  children: ReactNode;
}) {
  const open = useOpenDoc();
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        open(type, id);
      }}
    >
      {children}
    </Anchor>
  );
}

/** Approval subjects whose subject_id is a document id (amendments, cancellations and awards are not). */
const SUBJECT_DOC: Record<string, DocType> = {
  requisition: 'requisition',
  purchase_order: 'purchase_order',
  supplier: 'supplier',
};

// -- commands ------------------------------------------------------------------------------------
/** Runs a procurement command with uniform success / error notifications. */
export function useProcRun() {
  const command = useProcCommand();
  const run = async (c: ProcCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  /** For modals: the caller shows the error inline. */
  const submit = async (c: ProcCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

export interface ActionSpec {
  label: string;
  permission: string;
  /** API path segment after the document path (default: the action name). */
  path?: string;
  reason?: 'required' | 'optional';
  color?: string;
  confirm?: string;
}

/**
 * Buttons for the lifecycle actions the server says are allowed now and the user may perform
 * in the document's plant. Actions with a reason open a prompt; destructive ones confirm.
 */
export function ActionBar({
  base,
  actions,
  allowed,
  siteId,
  version,
  extra,
}: {
  base: string;
  actions: Record<string, ActionSpec>;
  allowed: readonly string[];
  siteId: string | null;
  version: number;
  extra?: ReactNode;
}) {
  const access = useAccess();
  const { run, submit, isPending } = useProcRun();
  const [pending, setPending] = useState<string | null>(null);
  const visible = allowed.filter(
    (a) => actions[a] && access.can(actions[a].permission, siteId ?? undefined),
  );
  if (visible.length === 0 && !extra) return null;
  const spec = pending ? actions[pending] : null;
  return (
    <Group gap="xs">
      {visible.map((a) => {
        const s = actions[a]!;
        return (
          <Button
            key={a}
            size="xs"
            variant={s.color === 'red' ? 'light' : 'filled'}
            color={s.color}
            loading={isPending && pending === a}
            onClick={() => {
              if (s.reason || s.confirm) setPending(a);
              else void run({ path: `${base}/${s.path ?? a}`, version }, `${s.label} done`);
            }}
          >
            {s.label}
          </Button>
        );
      })}
      {extra}
      {spec && pending && (
        <ReasonModal
          title={spec.label}
          message={spec.confirm}
          reason={spec.reason}
          onClose={() => setPending(null)}
          onSubmit={(reason) =>
            submit(
              {
                path: `${base}/${spec.path ?? pending}`,
                version,
                body: spec.reason ? { reason: reason || null } : {},
              },
              `${spec.label} done`,
            )
          }
        />
      )}
    </Group>
  );
}

/** Asks for a reason (required or optional) and / or a confirmation, then runs `onSubmit`. */
export function ReasonModal({
  title,
  message,
  details,
  reason,
  fieldLabel = 'Reason',
  onClose,
  onSubmit,
}: {
  title: string;
  message?: string;
  /** Extra content shown above the reason field. */
  details?: ReactNode;
  reason?: 'required' | 'optional';
  fieldLabel?: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<unknown>;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text.trim());
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={title} size={details ? 'lg' : 'md'} centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        {message && <Text size="sm">{message}</Text>}
        {details}
        {reason && (
          <Textarea
            label={fieldLabel}
            required={reason === 'required'}
            autosize
            minRows={2}
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
          />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button
            loading={busy}
            disabled={reason === 'required' && !text.trim()}
            onClick={() => void go()}
          >
            {title}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- approvals -----------------------------------------------------------------------------------
/** Approval state of a document, with decide buttons when the user may decide the next level. */
export function ApprovalPanel({ approval }: { approval: ProcurementApproval | null | undefined }) {
  if (!approval) return null;
  return (
    <Card withBorder>
      <Stack gap="xs">
        <Group justify="space-between">
          <Group gap="xs">
            <Text fw={600}>Approval {approval.request_number}</Text>
            <ProcBadge value={approval.display_status} />
            {approval.is_overdue && <Badge color="red">Overdue</Badge>}
          </Group>
          <ApprovalDecisionButtons approval={approval} />
        </Group>
        <ApprovalSummary approval={approval} />
        {approval.engine === 'workflow' && approval.status === 'pending' && <InWorkflowNote />}
        {approval.blocked_reason &&
          approval.status === 'pending' &&
          approval.engine !== 'workflow' && (
            <Text size="xs" c="dimmed">
              You cannot decide: {label(approval.blocked_reason.toLowerCase())}
            </Text>
          )}
      </Stack>
    </Card>
  );
}

/** Levels, rule, amount, due date and the decisions so far of an approval request. */
export function ApprovalSummary({ approval }: { approval: ProcurementApproval }) {
  const members = useMembers();
  const who = (id: string) => {
    const m = members.data?.find((x) => x.user_id === id);
    return m ? m.full_name || m.email : id.slice(0, 8);
  };
  const sameCurrency = Number(approval.amount) === Number(approval.amount_base);
  return (
    <Stack gap="xs">
      <Text size="sm" c="dimmed">
        Level {Math.min(approval.current_level, approval.required_levels)} of{' '}
        {approval.required_levels}
        {approval.rule
          ? ` · rule ${approval.rule.code} (${approval.rule.name})`
          : ' · policy default levels'}{' '}
        · {money(approval.amount, approval.currency_code)}
        {!sameCurrency && ` (${q(approval.amount_base)} in base currency)`}
        {approval.due_at ? ` · due ${day(approval.due_at)}` : ''}
        {approval.escalation_count > 0 ? ` · escalated ${approval.escalation_count}×` : ''}
      </Text>
      <Text size="xs" c="dimmed">
        Requested by {who(approval.requested_by)} on {day(approval.requested_at)}
      </Text>
      {approval.decisions.length > 0 && (
        <Table fz="sm">
          <Table.Tbody>
            {approval.decisions.map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>Level {d.level}</Table.Td>
                <Table.Td>
                  <ProcBadge value={d.decision} />
                </Table.Td>
                <Table.Td>
                  {who(d.decided_by)}
                  {d.on_behalf_of && (
                    <Text size="xs" c="dimmed">
                      on behalf of {who(d.on_behalf_of)}
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>{d.comments ?? ''}</Table.Td>
                <Table.Td>{new Date(d.decided_at).toLocaleString()}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}

export function ApprovalDecisionButtons({ approval }: { approval: ProcurementApproval }) {
  const [deciding, setDeciding] = useState<'approve' | 'reject' | 'request-changes' | null>(null);
  const { submit } = useProcRun();
  if (!approval.can_decide || approval.status !== 'pending') return null;
  return (
    <Group gap="xs">
      <Button size="xs" color="teal" onClick={() => setDeciding('approve')}>
        Approve
      </Button>
      <Button
        size="xs"
        variant="light"
        color="orange"
        onClick={() => setDeciding('request-changes')}
      >
        Request changes
      </Button>
      <Button size="xs" variant="light" color="red" onClick={() => setDeciding('reject')}>
        Reject
      </Button>
      {deciding && (
        <ReasonModal
          title={label(deciding.replace('-', '_'))}
          message={`${label(approval.subject_type)} ${approval.subject_number}: ${approval.summary}`}
          details={<ApprovalSummary approval={approval} />}
          reason={deciding === 'approve' ? 'optional' : 'required'}
          fieldLabel="Comments"
          onClose={() => setDeciding(null)}
          onSubmit={(comments) =>
            submit(
              {
                path: `/approvals/${approval.id}/${deciding}`,
                version: approval.version,
                body: { comments: comments || null },
              },
              'Decision recorded',
            )
          }
        />
      )}
    </Group>
  );
}

export const approvalSubjectDoc = (subjectType: string): DocType | null =>
  SUBJECT_DOC[subjectType] ?? null;

// -- timeline ------------------------------------------------------------------------------------
/** Status history of a document and every linked document (plan §4.9). */
export function DocumentTimeline({ type, id }: { type: string; id: string }) {
  const timeline = useTimeline(type, id);
  if (timeline.isLoading) return <Text size="sm">Loading…</Text>;
  if (timeline.error) return <Alert color="red">{describeError(timeline.error)}</Alert>;
  const t = timeline.data;
  if (!t) return null;
  return (
    <Stack gap="sm">
      <Group gap="xs">
        {t.documents.map((d) => (
          <Badge key={d.id} variant="outline" radius="sm">
            {label(d.type)} {d.number} · {label(d.status)}
          </Badge>
        ))}
        {t.inventory_movements.map((m) => (
          <Badge key={m.movement_number} variant="outline" color="teal" radius="sm">
            {m.kind === 'reversal' ? 'Reversal' : 'Stock receipt'} {m.movement_number}
          </Badge>
        ))}
      </Group>
      {t.entries.length === 0 ? (
        <Empty>No history yet.</Empty>
      ) : (
        <Table fz="sm" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              <Table.Th>Document</Table.Th>
              <Table.Th>Action</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Reason</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {t.entries.map((e, i) => (
              <Table.Tr key={`${e.document_id}-${e.at}-${i}`}>
                <Table.Td>{new Date(e.at).toLocaleString()}</Table.Td>
                <Table.Td ff="monospace">{e.document_number}</Table.Td>
                <Table.Td>{label(e.action)}</Table.Td>
                <Table.Td>
                  {e.from_state ? `${label(e.from_state)} → ` : ''}
                  {label(e.to_state)}
                </Table.Td>
                <Table.Td>{e.reason ?? ''}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}

// -- KPI tiles -----------------------------------------------------------------------------------
export function Kpi({
  label: title,
  value,
  hint,
  color,
  onClick,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  color?: string;
  onClick?: () => void;
}) {
  return (
    <Card
      withBorder
      padding="sm"
      style={onClick ? { cursor: 'pointer' } : undefined}
      onClick={onClick}
    >
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {title}
      </Text>
      <Text size="xl" fw={700} c={color}>
        {value}
      </Text>
      {hint && (
        <Text size="xs" c="dimmed">
          {hint}
        </Text>
      )}
    </Card>
  );
}

// -- pickers -------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Suppliers searched on the server; `orderable` limits to approved / active suppliers. */
export function SupplierPicker({ orderable, ...props }: PickerProps & { orderable?: boolean }) {
  const [search, setSearch] = useState('');
  const [term] = useDebouncedValue(search, 250);
  const suppliers = useSuppliers({ q: term, orderable });
  const rows = suppliers.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Select
      searchable
      clearable
      placeholder="Search code or name"
      nothingFoundMessage={suppliers.isLoading ? 'Loading…' : 'No supplier matches'}
      {...props}
      data={rows.map((s) => ({ value: s.id, label: `${s.code} · ${s.legal_name}` }))}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ options }) => options}
    />
  );
}

export function CategoryPicker(props: PickerProps) {
  const categories = useCategories('active');
  return (
    <Select
      searchable
      clearable
      {...props}
      data={(categories.data ?? []).map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

// -- generic form modal --------------------------------------------------------------------------
export interface FieldSpec {
  name: string;
  label: string;
  /** decimal: sent as a string; int: sent as a number. */
  type?:
    | 'text'
    | 'textarea'
    | 'decimal'
    | 'int'
    | 'date'
    | 'datetime'
    | 'select'
    | 'checkbox'
    | 'supplier'
    | 'category'
    | 'item'
    | 'plant'
    | 'department'
    | 'employee';
  options?: { value: string; label: string }[];
  required?: boolean;
  initial?: string | boolean | null;
  description?: string;
  /** Full row width. */
  wide?: boolean;
}

/**
 * Values of a FieldsModal: blanks are left out, except that a prefilled field the user emptied is
 * sent as null (so edit forms can clear a value); datetimes become ISO-8601.
 */
export type FieldValues = Record<string, string | number | boolean | null>;

/** ISO timestamp → the local "YYYY-MM-DDTHH:mm" a datetime-local input expects. */
export function toLocalInput(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * A small create / record dialog built from field specs. Server violations are shown under the
 * fields they name; anything else above the form.
 */
export function FieldsModal({
  title,
  fields,
  submitLabel = 'Save',
  intro,
  size = 'lg',
  siteId = null,
  onClose,
  onSubmit,
}: {
  title: string;
  fields: FieldSpec[];
  /** Plant that scopes department and employee pickers. */
  siteId?: string | null;
  submitLabel?: string;
  intro?: ReactNode;
  size?: string;
  onClose: () => void;
  onSubmit: (values: FieldValues) => Promise<unknown>;
}) {
  const [values, setValues] = useState<Record<string, string | boolean | null>>(() =>
    Object.fromEntries(
      fields.map((f) => [f.name, f.initial ?? (f.type === 'checkbox' ? false : null)]),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (name: string, v: string | boolean | null) => setValues((x) => ({ ...x, [name]: v }));
  const missing = fields.some(
    (f) => f.required && f.type !== 'checkbox' && !String(values[f.name] ?? '').trim(),
  );
  const go = async () => {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    const out: FieldValues = {};
    for (const f of fields) {
      const v = values[f.name];
      if (f.type === 'checkbox') out[f.name] = Boolean(v);
      else if (v !== null && v !== undefined && String(v).trim() !== '') {
        const text = String(v).trim();
        out[f.name] =
          f.type === 'int'
            ? Number(text)
            : f.type === 'datetime'
              ? new Date(text).toISOString()
              : text;
      } else if (f.initial !== null && f.initial !== undefined && f.initial !== '') {
        out[f.name] = null;
      }
    }
    try {
      await onSubmit(out);
      onClose();
    } catch (e) {
      const violations =
        (e as { violations?: { field: string; message: string }[] }).violations ?? [];
      const byField: Record<string, string> = {};
      for (const v of violations) {
        const key = fields.find((f) => v.field === f.name || v.field.endsWith(`.${f.name}`))?.name;
        if (key) byField[key] = v.message;
      }
      setFieldErrors(byField);
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const input = (f: FieldSpec) => {
    const common = {
      label: f.label,
      required: f.required,
      description: f.description,
      error: fieldErrors[f.name],
    };
    const v = values[f.name];
    const text = typeof v === 'string' ? v : '';
    switch (f.type) {
      case 'textarea':
        return (
          <Textarea
            {...common}
            autosize
            minRows={2}
            value={text}
            onChange={(e) => set(f.name, e.currentTarget.value)}
          />
        );
      case 'decimal':
      case 'int':
        return (
          <NumberInput
            {...common}
            allowDecimal={f.type === 'decimal'}
            value={text}
            onChange={(n) => set(f.name, n === '' ? null : String(n))}
          />
        );
      case 'date':
        return (
          <TextInput
            {...common}
            type="date"
            value={text}
            onChange={(e) => set(f.name, e.currentTarget.value)}
          />
        );
      case 'datetime':
        return (
          <TextInput
            {...common}
            type="datetime-local"
            value={text}
            onChange={(e) => set(f.name, e.currentTarget.value)}
          />
        );
      case 'select':
        return (
          <Select
            {...common}
            clearable={!f.required}
            data={f.options ?? []}
            value={text || null}
            onChange={(x) => set(f.name, x)}
          />
        );
      case 'checkbox':
        return (
          <Checkbox
            mt="lg"
            label={f.label}
            description={f.description}
            checked={Boolean(v)}
            onChange={(e) => set(f.name, e.currentTarget.checked)}
          />
        );
      case 'supplier':
        return <SupplierPicker {...common} value={text || null} onChange={(x) => set(f.name, x)} />;
      case 'category':
        return <CategoryPicker {...common} value={text || null} onChange={(x) => set(f.name, x)} />;
      case 'item':
        return <ItemPicker {...common} value={text || null} onChange={(x) => set(f.name, x)} />;
      case 'department':
        return (
          <DepartmentPicker
            {...common}
            siteId={siteId}
            value={text || null}
            onChange={(x) => set(f.name, x)}
          />
        );
      case 'employee':
        return (
          <EmployeePicker
            {...common}
            siteId={siteId}
            value={text || null}
            onChange={(x) => set(f.name, x)}
          />
        );
      case 'plant':
        return <PlantPicker {...common} value={text || null} onChange={(x) => set(f.name, x)} />;
      default:
        return (
          <TextInput
            {...common}
            value={text}
            onChange={(e) => set(f.name, e.currentTarget.value)}
          />
        );
    }
  };
  return (
    <Modal opened onClose={onClose} title={title} size={size} centered>
      <Stack>
        {intro}
        {error && <Alert color="red">{error}</Alert>}
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          {fields.map((f) => (
            <div
              key={f.name}
              style={f.wide || f.type === 'textarea' ? { gridColumn: '1 / -1' } : undefined}
            >
              {input(f)}
            </div>
          ))}
        </SimpleGrid>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} disabled={missing} onClick={() => void go()}>
            {submitLabel}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- supplier communication log -----------------------------------------------------------------
/**
 * Calls, e-mails and meetings with the supplier about one document (delivery, PO, RFQ …),
 * with a button to log a new one. The server checks who may log against the document's plant.
 */
export function CommunicationLog({
  supplierId,
  relatedType,
  relatedId,
  canLog,
}: {
  supplierId: string;
  relatedType: RelatedDocument;
  relatedId: string;
  canLog: boolean;
}) {
  const comms = useCommunications({ relatedId });
  const { submit } = useProcRun();
  const [logging, setLogging] = useState(false);
  const rows = comms.data ?? [];
  return (
    <Stack>
      <Group justify="flex-end">
        {canLog && (
          <Button size="xs" variant="light" onClick={() => setLogging(true)}>
            Log communication
          </Button>
        )}
      </Group>
      {rows.length === 0 ? (
        <Empty>No communication logged.</Empty>
      ) : (
        <Table fz="sm">
          <Table.Tbody>
            {rows.map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td>{new Date(c.occurred_at).toLocaleString()}</Table.Td>
                <Table.Td>
                  {label(c.direction)} {label(c.channel)}
                </Table.Td>
                <Table.Td>
                  <Text size="sm" fw={500}>
                    {c.subject}
                  </Text>
                  {c.body && (
                    <Text size="xs" c="dimmed">
                      {c.body}
                    </Text>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {logging && (
        <FieldsModal
          title="Log communication"
          fields={[
            {
              name: 'channel',
              label: 'Channel',
              type: 'select',
              options: opts(CommunicationChannel.options),
              required: true,
              initial: 'phone',
            },
            {
              name: 'direction',
              label: 'Direction',
              type: 'select',
              options: opts(CommunicationDirection.options),
              required: true,
              initial: 'outbound',
            },
            { name: 'subject', label: 'Subject', required: true, wide: true },
            { name: 'body', label: 'Notes', type: 'textarea' },
            { name: 'occurred_at', label: 'When (empty: now)', type: 'datetime' },
          ]}
          onClose={() => setLogging(false)}
          onSubmit={(v) =>
            submit(
              {
                path: `/suppliers/${supplierId}/communications`,
                body: { ...v, related_type: relatedType, related_id: relatedId },
              },
              'Communication logged',
            )
          }
        />
      )}
    </Stack>
  );
}
