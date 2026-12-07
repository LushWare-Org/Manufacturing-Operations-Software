/** Building blocks shared by the workforce screens: badges, pickers, formatters, stats. */
import { useState, type ReactNode } from 'react';
import {
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  NumberInput,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
  Textarea,
  type SelectProps,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useNavigate } from '@tanstack/react-router';
import type { EmployeeSummary, WorkforceCatalogKind } from '@mom/contracts';
import { describeError } from '../api/client';
import { useSites } from '../api/hooks';
import { useDepartments } from '../api/platform';
import {
  useCatalog,
  useEmployees,
  usePatterns,
  useShifts,
  useWfCommand,
  type WfCommand,
} from '../api/workforce';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { getDisplayLocale } from '../lib/preferences';

// -- labels and colours --------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  active: 'teal',
  onboarding: 'blue',
  inactive: 'gray',
  terminated: 'red',
  archived: 'dark',
  // availability
  available: 'teal',
  assigned: 'violet',
  restricted: 'yellow',
  on_leave: 'orange',
  absent: 'red',
  training: 'cyan',
  unavailable: 'red',
  off_shift: 'gray',
  unknown: 'gray',
  // attendance
  pending: 'blue',
  present: 'teal',
  late: 'orange',
  incomplete: 'red',
  unscheduled: 'grape',
  // certifications / qualification
  valid: 'teal',
  expiring: 'yellow',
  expired: 'red',
  pending_verification: 'blue',
  rejected: 'red',
  revoked: 'red',
  superseded: 'gray',
  not_yet_valid: 'gray',
  qualified: 'teal',
  not_qualified: 'red',
  overridden: 'orange',
  not_required: 'gray',
  lapsed: 'orange',
  // tasks
  planned: 'blue',
  in_progress: 'violet',
  paused: 'yellow',
  completed: 'teal',
  cancelled: 'gray',
  // approvals / records
  requested: 'blue',
  approved: 'teal',
  open: 'blue',
  scheduled: 'blue',
  ended: 'gray',
  // exceptions
  late_arrival: 'orange',
  early_departure: 'orange',
  missing_clock_in: 'red',
  missing_clock_out: 'red',
};

export const label = (value: string) => value.replaceAll('_', ' ');
/** Mantine colour of a workforce status (same as its badge). */
export const statusColor = (value: string) => COLORS[value] ?? 'gray';

export function WfBadge({
  value,
  size = 'sm',
}: {
  value: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
}) {
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

// -- formatting ----------------------------------------------------------------------------------
/** 498 → "8:18". */
export const hm = (minutes: number | null | undefined) => {
  if (minutes === null || minutes === undefined) return '–';
  const sign = minutes < 0 ? '−' : '';
  const m = Math.abs(minutes);
  return `${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};
export const dateTime = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString(getDisplayLocale(), { dateStyle: 'short', timeStyle: 'short' })
    : '–';
export const time = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleTimeString(getDisplayLocale(), { hour: '2-digit', minute: '2-digit' })
    : '–';

/** Local calendar date (yyyy-mm-dd) of the browser, offset by `days`. */
export function isoDay(days = 0, from = new Date()): string {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function mondayOf(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  const shift = (d.getDay() + 6) % 7;
  return isoDay(-shift, d);
}

// -- small parts ---------------------------------------------------------------------------------
export function Stat({
  label: title,
  value,
  color,
  hint,
}: {
  label: string;
  value: ReactNode;
  color?: string;
  hint?: string;
}) {
  return (
    <Card withBorder padding="md">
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

export function EmployeeLink({ employee }: { employee: EmployeeSummary }) {
  const navigate = useNavigate();
  return (
    <Anchor
      size="sm"
      onClick={(e) => {
        e.stopPropagation();
        void navigate({
          to: '/workforce/employees/$employeeId',
          params: { employeeId: employee.id },
        });
      }}
    >
      {employee.display_name}{' '}
      <Text span size="xs" c="dimmed" ff="monospace">
        {employee.employee_number}
      </Text>
    </Anchor>
  );
}

/** Runs a workforce command with uniform success / error notifications. */
export function useRun() {
  const command = useWfCommand();
  const run = async (c: WfCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  /** For FormModal: errors are left to the form (field violations / notification). */
  const submit = async (c: WfCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

// -- datetime-local inputs -----------------------------------------------------------------------
/** ISO instant → value of an <input type="datetime-local"> (browser time zone). */
export function toLocalInput(iso: string | Date = new Date()): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const fromLocalInput = (value: unknown) =>
  typeof value === 'string' && value ? new Date(value).toISOString() : null;

// -- generic form modal --------------------------------------------------------------------------
export type FieldValues = Record<string, unknown>;
export type FieldSpec =
  | {
      name: string;
      label: string;
      kind: 'text' | 'textarea' | 'date' | 'datetime' | 'time' | 'number';
      required?: boolean;
      description?: string;
      min?: number;
      max?: number;
    }
  | { name: string; label: string; kind: 'switch'; description?: string }
  | {
      name: string;
      label: string;
      kind: 'select';
      data: readonly (string | { value: string; label: string })[];
      required?: boolean;
      clearable?: boolean;
      description?: string;
    }
  | {
      name: string;
      label: string;
      kind: 'custom';
      /** Checked before submit; the control shows its own asterisk. */
      required?: boolean;
      /** `values`: the whole form, for fields that depend on another (e.g. the plant). */
      render: (
        value: unknown,
        set: (v: unknown) => void,
        error: string | undefined,
        values: Record<string, unknown>,
      ) => ReactNode;
    };

/**
 * A dialog built from a field list. `onSubmit` gets the values (blank strings → null,
 * datetime fields → ISO instants); server violations land on matching fields.
 */
export function FormModal({
  title,
  fields,
  initial = {},
  submitLabel = 'Save',
  color,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  fields: FieldSpec[];
  initial?: FieldValues;
  submitLabel?: string;
  color?: string;
  onSubmit: (values: FieldValues) => Promise<unknown>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [values, setValues] = useState<FieldValues>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = (name: string) => (v: unknown) => setValues((s) => ({ ...s, [name]: v }));
  const submit = async () => {
    const out: FieldValues = {};
    for (const [k, v] of Object.entries(values)) {
      const spec = fields.find((f) => f.name === k);
      if (spec?.kind === 'datetime') out[k] = fromLocalInput(v);
      else out[k] = typeof v === 'string' && v.trim() === '' ? null : v;
    }
    const missing = fields.filter(
      (f) => 'required' in f && f.required && (out[f.name] === null || out[f.name] === undefined),
    );
    if (missing.length) {
      setErrors(Object.fromEntries(missing.map((f) => [f.name, `${f.label} is required`])));
      return;
    }
    setBusy(true);
    try {
      await onSubmit(out);
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(
          error,
          fields.map((f) => f.name),
        ),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={title} centered size="lg">
      <Stack>
        {children}
        {fields.map((f) => {
          const value = values[f.name];
          const error = errors[f.name];
          switch (f.kind) {
            case 'custom':
              return <div key={f.name}>{f.render(value, set(f.name), error, values)}</div>;
            case 'switch':
              return (
                <Switch
                  key={f.name}
                  label={f.label}
                  description={f.description}
                  checked={Boolean(value)}
                  onChange={(e) => set(f.name)(e.currentTarget.checked)}
                />
              );
            case 'select':
              return (
                <Select
                  key={f.name}
                  label={f.label}
                  description={f.description}
                  withAsterisk={f.required}
                  clearable={f.clearable}
                  searchable
                  data={f.data.map((d) =>
                    typeof d === 'string' ? { value: d, label: label(d) } : d,
                  )}
                  value={(value as string | null | undefined) ?? null}
                  onChange={set(f.name)}
                  error={error}
                />
              );
            case 'number':
              return (
                <NumberInput
                  key={f.name}
                  label={f.label}
                  description={f.description}
                  withAsterisk={f.required}
                  min={f.min}
                  max={f.max}
                  value={(value as number | string | undefined) ?? ''}
                  onChange={(v) => set(f.name)(typeof v === 'number' ? v : null)}
                  error={error}
                />
              );
            case 'textarea':
              return (
                <Textarea
                  key={f.name}
                  label={f.label}
                  description={f.description}
                  withAsterisk={f.required}
                  autosize
                  minRows={2}
                  value={(value as string | null | undefined) ?? ''}
                  onChange={(e) => set(f.name)(e.currentTarget.value)}
                  error={error}
                />
              );
            default:
              return (
                <TextInput
                  key={f.name}
                  label={f.label}
                  description={f.description}
                  withAsterisk={f.required}
                  type={
                    f.kind === 'datetime' ? 'datetime-local' : f.kind === 'text' ? 'text' : f.kind
                  }
                  value={(value as string | null | undefined) ?? ''}
                  onChange={(e) => set(f.name)(e.currentTarget.value)}
                  error={error}
                />
              );
          }
        })}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color={color} loading={busy} onClick={() => void submit()}>
            {submitLabel}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Lifecycle buttons from a record's `allowed_actions`; risky ones ask for a reason first. */
const RISKY = new Set([
  'terminate',
  'archive',
  'deactivate',
  'revoke',
  'reject',
  'cancel',
  'retire',
  'end',
  'reverse',
]);
/** Action name as a button caption ("reverse" → "Reverse"). */
const actionCaption = (action: string) => {
  const text = label(action);
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export function ActionBar({
  actions,
  onAction,
  size = 'xs',
  skip = [],
  reasonRequired = [],
  confirm = {},
}: {
  actions: readonly string[];
  onAction: (action: string, reason: string | null) => Promise<unknown>;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  skip?: readonly string[];
  /** Actions whose reason prompt must not be left blank (the server requires one). */
  reasonRequired?: readonly string[];
  /** Actions that ask "are you sure?" first, with the message to show (e.g. posting stock). */
  confirm?: Partial<Record<string, string>>;
}) {
  const [asking, setAsking] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const visible = actions.filter((a) => !skip.includes(a));
  if (visible.length === 0) return null;
  return (
    <Group gap="xs">
      {visible.map((a) => (
        <Button
          key={a}
          size={size}
          variant={RISKY.has(a) ? 'light' : 'filled'}
          color={RISKY.has(a) ? 'red' : undefined}
          loading={busy === a}
          onClick={(e) => {
            e.stopPropagation();
            if (RISKY.has(a)) {
              setAsking(a);
              return;
            }
            if (confirm[a]) {
              setConfirming(a);
              return;
            }
            setBusy(a);
            void onAction(a, null)
              .catch((error: unknown) => notifyError(describeError(error)))
              .finally(() => setBusy(null));
          }}
        >
          {actionCaption(a)}
        </Button>
      ))}
      {asking && (
        <FormModal
          title={actionCaption(asking)}
          submitLabel={actionCaption(asking)}
          color="red"
          fields={[
            {
              name: 'reason',
              label: 'Reason',
              kind: 'textarea',
              required: reasonRequired.includes(asking),
            },
          ]}
          onSubmit={(v) => onAction(asking, (v.reason as string | null) ?? null)}
          onClose={() => setAsking(null)}
        />
      )}
      {confirming && (
        <FormModal
          title={`${actionCaption(confirming)}?`}
          submitLabel={actionCaption(confirming)}
          fields={[]}
          onSubmit={() => onAction(confirming, null)}
          onClose={() => setConfirming(null)}
        >
          <Text size="sm">{confirm[confirming]}</Text>
        </FormModal>
      )}
    </Group>
  );
}

/** Small "nothing here" line used inside tables and panels. */
export function Empty({ children }: { children: ReactNode }) {
  return (
    <Text size="sm" c="dimmed" py="sm">
      {children}
    </Text>
  );
}

export function PlantName({ siteId }: { siteId: string | null }) {
  const sites = useSites();
  const site = sites.data?.find((s) => s.id === siteId);
  return <>{site ? site.code : '–'}</>;
}

// -- pickers -------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Active employees, searched on the server by number, name or e-mail. */
export function EmployeePicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const [search, setSearch] = useState('');
  const [q] = useDebouncedValue(search, 250);
  const employees = useEmployees({ q, siteId, status: 'active' });
  const rows = employees.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Select
      searchable
      clearable
      placeholder="Search name or number"
      nothingFoundMessage={employees.isLoading ? 'Loading…' : 'No active employee matches'}
      {...props}
      data={rows.map((e) => ({ value: e.id, label: `${e.display_name} · ${e.employee_number}` }))}
      value={props.value}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ options }) => options}
      onChange={props.onChange}
    />
  );
}

export function CatalogPicker({ kind, ...props }: PickerProps & { kind: WorkforceCatalogKind }) {
  const entries = useCatalog(kind, true);
  return (
    <Select
      searchable
      clearable
      {...props}
      data={(entries.data?.items ?? []).map((c) => ({
        value: c.id,
        label: `${c.code} · ${c.name}`,
      }))}
    />
  );
}

export function ShiftPicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const shifts = useShifts(siteId);
  return (
    <Select
      searchable
      clearable
      placeholder="Choose shift"
      {...props}
      data={(shifts.data ?? [])
        .filter((s) => s.status === 'active')
        .map((s) => ({
          value: s.id,
          label: `${s.code} · ${s.name} (${s.start_time}–${s.end_time})`,
        }))}
    />
  );
}

export function PatternPicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const patterns = usePatterns(siteId);
  return (
    <Select
      searchable
      clearable
      placeholder="Choose pattern"
      {...props}
      data={(patterns.data ?? [])
        .filter((p) => p.status === 'active')
        .map((p) => ({
          value: p.id,
          label: `${p.code} · ${p.name} (${p.cycle_length_days} days)`,
        }))}
    />
  );
}

export function DepartmentSelect({
  value,
  onChange,
  label: title = 'Department',
  placeholder = 'All departments',
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  label?: string;
  placeholder?: string;
}) {
  const departments = useDepartments();
  return (
    <Select
      label={title}
      placeholder={placeholder}
      clearable
      searchable
      data={(departments.data ?? [])
        .filter((d) => d.status === 'active')
        .map((d) => ({ value: d.id, label: `${d.code} · ${d.name}` }))}
      value={value}
      onChange={onChange}
    />
  );
}
