/**
 * Dialogs and inputs shared by the machine screens: date ranges, the status dialog, and the
 * add/edit forms for specifications, capabilities, meters, availability periods and sensors.
 * Every form sends only what the API accepts for that action and shows server violations on
 * the matching field.
 */
import { useMemo, useState } from 'react';
import {
  ActionIcon,
  Button,
  Checkbox,
  Group,
  Modal,
  NumberInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  TagsInput,
  Text,
  TextInput,
  Textarea,
  type SelectProps,
} from '@mantine/core';
import {
  type AvailabilityType,
  HealthStatus,
  LimitKind,
  OPERATIONAL_STATUSES,
  SensorType,
  SpecSource,
  ValueKind,
  type AvailabilityPeriod,
  type CapabilityLimitInput,
  type MachineCapability,
  type MachineSpecification,
  type Meter,
  type MeterType,
  type OperationalStatus,
  type Sensor,
  type StatusMode,
} from '@mom/contracts';
import { describeError } from '../api/client';
import {
  useAddCapability,
  useAddSpecification,
  useCapabilityDefinitions,
  useChangeStatus,
  useCreateAvailabilityPeriod,
  useCreateMeter,
  useIntegrations,
  useReviseCapability,
  useReviseSpecification,
  useSaveSensor,
  useSensors,
  useSpecificationDefinitions,
  useUpdateAvailabilityPeriod,
  useUpdateMeter,
} from '../api/machines';
import { useDepartments } from '../api/platform';
import { fieldErrors, notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime, options } from '../lib/labels';
import {
  AVAILABILITY_LABELS,
  METER_TYPE_LABELS,
  OPERATIONAL_LABELS,
  fromLocalInput,
  toLocalInput,
} from '../lib/machine-labels';
import { DowntimeReasonPicker, OperationalBadge } from './MachineParts';

const blank = (s: string | null | undefined) =>
  s === undefined || s === null || s.trim() === '' ? null : s.trim();

// -- date range --------------------------------------------------------------------------------------
export interface DateRange {
  from: Date;
  to: Date;
}

const PRESETS = {
  '1': 'Last 24 h',
  '7': 'Last 7 days',
  '30': 'Last 30 days',
  '90': 'Last 90 days',
};

/** Preset periods plus a custom from/to. The returned range is stable between renders. */
export function useDateRange(initialDays = '7') {
  const [preset, setPreset] = useState<string>(initialDays);
  const [custom, setCustom] = useState({
    from: toLocalInput(new Date(Date.now() - Number(initialDays) * 86_400_000)),
    to: toLocalInput(new Date()),
  });
  const range = useMemo<DateRange>(() => {
    if (preset === 'custom') {
      const from = new Date(custom.from);
      const to = new Date(custom.to);
      if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to)
        return { from, to };
    }
    const to = new Date();
    return {
      from: new Date(
        to.getTime() - Number(preset === 'custom' ? initialDays : preset) * 86_400_000,
      ),
      to,
    };
  }, [preset, custom.from, custom.to, initialDays]);
  const control = (
    <Group gap="xs" align="flex-end">
      <Select
        aria-label="Period"
        data={[
          ...Object.entries(PRESETS).map(([value, label]) => ({ value, label })),
          { value: 'custom', label: 'Custom…' },
        ]}
        value={preset}
        onChange={(v) => setPreset(v ?? initialDays)}
        w={150}
      />
      {preset === 'custom' && (
        <>
          <TextInput
            type="datetime-local"
            aria-label="From"
            value={custom.from}
            onChange={(e) => setCustom({ ...custom, from: e.currentTarget.value })}
          />
          <TextInput
            type="datetime-local"
            aria-label="To"
            value={custom.to}
            onChange={(e) => setCustom({ ...custom, to: e.currentTarget.value })}
          />
        </>
      )}
    </Group>
  );
  return { range, control };
}

// -- pickers -----------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Departments of a plant plus organization-wide ones. */
export function DepartmentPicker({ siteId, ...props }: PickerProps & { siteId: string | null }) {
  const departments = useDepartments();
  return (
    <Select
      placeholder="No department"
      searchable
      clearable
      {...props}
      data={(departments.data ?? [])
        .filter((d) => d.status === 'active' && (d.site_id === null || d.site_id === siteId))
        .map((d) => ({ value: d.id, label: `${d.code} · ${d.name}` }))}
    />
  );
}

export function SensorPicker({ machineId, ...props }: PickerProps & { machineId: string }) {
  const sensors = useSensors({ machineId });
  return (
    <Select
      placeholder="No sensor"
      clearable
      {...props}
      data={(sensors.data ?? [])
        .filter((s) => s.status === 'active')
        .map((s) => ({ value: s.id, label: `${s.sensor_code} · ${s.name}` }))}
    />
  );
}

// -- status ------------------------------------------------------------------------------------------
export interface StatusTarget {
  id: string;
  code: string;
  status: OperationalStatus;
  since: string;
  mode: StatusMode;
}

const STOPS: OperationalStatus[] = [
  'unplanned_downtime',
  'faulted',
  'planned_downtime',
  'under_maintenance',
];

export function StatusDialog({
  machine,
  initial = null,
  onClose,
}: {
  machine: StatusTarget;
  initial?: OperationalStatus | null;
  onClose: () => void;
}) {
  const change = useChangeStatus();
  const [status, setStatus] = useState<OperationalStatus | null>(initial);
  const [reasonCodeId, setReasonCodeId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [at, setAt] = useState('');
  const submit = async () => {
    if (!status) return;
    try {
      const result = await change.mutateAsync({
        machineId: machine.id,
        body: {
          status,
          reason_code_id: reasonCodeId,
          reason: blank(reason),
          occurred_at: fromLocalInput(at),
        },
      });
      notifySuccess(
        result.outcome === 'changed'
          ? `${machine.code} is now ${OPERATIONAL_LABELS[status].toLowerCase()}`
          : `No change (${result.outcome})`,
      );
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Set status of ${machine.code}`} centered>
      <Stack>
        <Text size="sm">
          Now: <OperationalBadge status={machine.status} /> since {formatDateTime(machine.since)}
        </Text>
        {machine.mode !== 'manual' && (
          <Text size="xs" c="dimmed">
            This machine follows {machine.mode === 'automatic' ? 'its sensors' : 'work orders'}; a
            manual change holds until the next automatic signal.
          </Text>
        )}
        <Select
          label="New status"
          data={OPERATIONAL_STATUSES.filter((s) => s !== 'unknown').map((s) => ({
            value: s,
            label: OPERATIONAL_LABELS[s],
          }))}
          value={status}
          onChange={(v) => setStatus(v as OperationalStatus | null)}
          data-autofocus
        />
        {status && STOPS.includes(status) && (
          <DowntimeReasonPicker
            label="Reason code"
            value={reasonCodeId}
            onChange={setReasonCodeId}
          />
        )}
        <Textarea
          label="Note"
          description="Required when leaving Faulted or Under maintenance"
          autosize
          minRows={2}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <TextInput
          type="datetime-local"
          label="Happened at"
          description="Leave empty for now"
          value={at}
          onChange={(e) => setAt(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!status} loading={change.isPending} onClick={() => void submit()}>
            Set status
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- specifications ------------------------------------------------------------------------------------
/** Add a specification (from a definition or ad hoc), or revise one: a revision becomes a new version. */
export function SpecificationModal({
  machineId,
  spec,
  onClose,
}: {
  machineId: string;
  spec: MachineSpecification | null;
  onClose: () => void;
}) {
  const definitions = useSpecificationDefinitions('active');
  const add = useAddSpecification();
  const revise = useReviseSpecification();
  const [definitionId, setDefinitionId] = useState<string | null>(null);
  const [code, setCode] = useState(spec?.code ?? '');
  const [name, setName] = useState(spec?.name ?? '');
  const [kind, setKind] = useState<ValueKind>(spec?.value_kind ?? 'numeric');
  const [numeric, setNumeric] = useState(spec?.numeric_value ?? '');
  const [text, setText] = useState(spec?.text_value ?? '');
  const [bool, setBool] = useState(spec?.boolean_value ?? false);
  const [unit, setUnit] = useState(spec?.unit ?? '');
  const [min, setMin] = useState(spec?.minimum_value ?? '');
  const [max, setMax] = useState(spec?.maximum_value ?? '');
  const [source, setSource] = useState<SpecSource>(spec?.source ?? 'manufacturer_rated');
  const [critical, setCritical] = useState(spec?.is_critical ?? false);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const definition = definitions.data?.find((d) => d.id === definitionId);
  const effectiveKind = definition?.value_kind ?? kind;
  const values = {
    numeric_value: effectiveKind === 'numeric' ? blank(numeric) : null,
    text_value: effectiveKind === 'text' ? blank(text) : null,
    boolean_value: effectiveKind === 'boolean' ? bool : null,
    unit: blank(unit),
    minimum_value: effectiveKind === 'numeric' ? blank(min) : null,
    maximum_value: effectiveKind === 'numeric' ? blank(max) : null,
    is_critical: critical,
    change_reason: blank(reason),
  };
  const submit = async () => {
    try {
      if (spec) {
        await revise.mutateAsync({ machineId, specId: spec.id, body: values });
        notifySuccess(`${spec.code} revised (the previous value is kept in history)`);
      } else {
        await add.mutateAsync({
          machineId,
          body: definition
            ? { ...values, definition_id: definition.id, source }
            : { ...values, code, name, value_kind: kind, source },
        });
        notifySuccess('Specification added');
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'definition_id',
          'code',
          'name',
          'numeric_value',
          'text_value',
          'unit',
          'minimum_value',
          'maximum_value',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={spec ? `Revise ${spec.code}` : 'Add specification'}
      centered
      size="lg"
    >
      <Stack>
        {!spec && (
          <Select
            label="From definition"
            description="Or leave empty and enter a code and name"
            clearable
            searchable
            data={(definitions.data ?? []).map((d) => ({
              value: d.id,
              label: `${d.code} · ${d.name}${d.unit ? ` (${d.unit})` : ''}`,
            }))}
            value={definitionId}
            onChange={(v) => {
              setDefinitionId(v);
              const d = definitions.data?.find((x) => x.id === v);
              if (d?.unit) setUnit(d.unit);
            }}
            error={errors.definition_id}
          />
        )}
        {!spec && !definition && (
          <SimpleGrid cols={3}>
            <TextInput
              label="Code"
              value={code}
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
              label="Value kind"
              data={ValueKind.options}
              value={kind}
              onChange={(v) => setKind((v as ValueKind) ?? 'numeric')}
            />
          </SimpleGrid>
        )}
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          {effectiveKind === 'numeric' && (
            <TextInput
              label="Value"
              value={numeric}
              onChange={(e) => setNumeric(e.currentTarget.value)}
              error={errors.numeric_value}
            />
          )}
          {effectiveKind === 'text' && (
            <TextInput
              label="Value"
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
              error={errors.text_value}
            />
          )}
          {effectiveKind === 'boolean' && (
            <Checkbox
              mt="lg"
              label="Yes"
              checked={bool}
              onChange={(e) => setBool(e.currentTarget.checked)}
            />
          )}
          <TextInput
            label="Unit"
            value={unit}
            onChange={(e) => setUnit(e.currentTarget.value)}
            error={errors.unit}
          />
          {effectiveKind === 'numeric' && (
            <>
              <TextInput
                label="Minimum"
                value={min}
                onChange={(e) => setMin(e.currentTarget.value)}
                error={errors.minimum_value}
              />
              <TextInput
                label="Maximum"
                value={max}
                onChange={(e) => setMax(e.currentTarget.value)}
                error={errors.maximum_value}
              />
            </>
          )}
          {!spec && (
            <Select
              label="Source"
              data={SpecSource.options.map((s) => ({ value: s, label: s.replace(/_/g, ' ') }))}
              value={source}
              onChange={(v) => setSource((v as SpecSource) ?? 'manufacturer_rated')}
            />
          )}
          <Checkbox
            mt="lg"
            label="Critical for production"
            checked={critical}
            onChange={(e) => setCritical(e.currentTarget.checked)}
          />
        </SimpleGrid>
        <TextInput
          label="Reason for change"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={add.isPending || revise.isPending} onClick={() => void submit()}>
            {spec ? 'Save revision' : 'Add'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- capabilities -----------------------------------------------------------------------------------------
interface LimitDraft {
  parameter_code: string;
  limit_kind: LimitKind;
  minimum_value: string;
  maximum_value: string;
  unit: string;
  allowed_values: string[];
}

const emptyLimit = (): LimitDraft => ({
  parameter_code: '',
  limit_kind: 'range',
  minimum_value: '',
  maximum_value: '',
  unit: '',
  allowed_values: [],
});

export function CapabilityModal({
  machineId,
  capability,
  onClose,
}: {
  machineId: string;
  capability: MachineCapability | null;
  onClose: () => void;
}) {
  const definitions = useCapabilityDefinitions('active');
  const add = useAddCapability();
  const revise = useReviseCapability();
  const [definitionId, setDefinitionId] = useState<string | null>(
    capability?.capability_definition_id ?? null,
  );
  const [notes, setNotes] = useState(capability?.notes ?? '');
  const [reason, setReason] = useState('');
  const [limits, setLimits] = useState<LimitDraft[]>(
    capability?.limits.map((l) => ({
      parameter_code: l.parameter_code,
      limit_kind: l.limit_kind,
      minimum_value: l.minimum_value ?? '',
      maximum_value: l.maximum_value ?? '',
      unit: l.unit ?? '',
      allowed_values: l.allowed_values ?? [],
    })) ?? [],
  );
  const setLimit = (k: number, patch: Partial<LimitDraft>) =>
    setLimits(limits.map((l, i) => (i === k ? { ...l, ...patch } : l)));
  const submit = async () => {
    const body = {
      notes: blank(notes),
      change_reason: blank(reason),
      limits: limits
        .filter((l) => l.parameter_code.trim())
        .map((l): CapabilityLimitInput =>
          l.limit_kind === 'set'
            ? {
                parameter_code: l.parameter_code,
                limit_kind: 'set',
                allowed_values: l.allowed_values,
              }
            : {
                parameter_code: l.parameter_code,
                limit_kind: 'range',
                minimum_value: blank(l.minimum_value),
                maximum_value: blank(l.maximum_value),
                unit: blank(l.unit),
              },
        ),
    };
    try {
      if (capability) {
        await revise.mutateAsync({ machineId, capabilityId: capability.id, body });
        notifySuccess(`${capability.capability_code} revised`);
      } else {
        await add.mutateAsync({
          machineId,
          body: { ...body, capability_definition_id: definitionId ?? '' },
        });
        notifySuccess('Capability added');
      }
      onClose();
    } catch (error) {
      fieldErrors(error, []);
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={capability ? `Revise ${capability.capability_code}` : 'Add capability'}
      centered
      size="xl"
    >
      <Stack>
        {!capability && (
          <Select
            label="Capability"
            searchable
            data={(definitions.data ?? []).map((d) => ({
              value: d.id,
              label: `${d.code} · ${d.name}`,
            }))}
            value={definitionId}
            onChange={setDefinitionId}
          />
        )}
        <Text size="sm" fw={600}>
          Limits
        </Text>
        <Text size="xs" c="dimmed">
          A range limit is what the machine can handle (e.g. thickness 0.5–20 mm); a set limit lists
          accepted values (e.g. materials). Suitability search compares job requirements against
          these.
        </Text>
        {limits.map((l, k) => (
          <Group key={k} align="flex-end" wrap="nowrap">
            <TextInput
              label={k === 0 ? 'Parameter' : undefined}
              placeholder="thickness"
              value={l.parameter_code}
              onChange={(e) => setLimit(k, { parameter_code: e.currentTarget.value })}
              w={150}
            />
            <SegmentedControl
              data={LimitKind.options}
              value={l.limit_kind}
              onChange={(v) => setLimit(k, { limit_kind: v as LimitKind })}
            />
            {l.limit_kind === 'range' ? (
              <>
                <TextInput
                  label={k === 0 ? 'Min' : undefined}
                  value={l.minimum_value}
                  onChange={(e) => setLimit(k, { minimum_value: e.currentTarget.value })}
                  w={90}
                />
                <TextInput
                  label={k === 0 ? 'Max' : undefined}
                  value={l.maximum_value}
                  onChange={(e) => setLimit(k, { maximum_value: e.currentTarget.value })}
                  w={90}
                />
                <TextInput
                  label={k === 0 ? 'Unit' : undefined}
                  value={l.unit}
                  onChange={(e) => setLimit(k, { unit: e.currentTarget.value })}
                  w={80}
                />
              </>
            ) : (
              <TagsInput
                label={k === 0 ? 'Values' : undefined}
                placeholder="Type and press Enter"
                value={l.allowed_values}
                onChange={(v) => setLimit(k, { allowed_values: v })}
                style={{ flex: 1 }}
              />
            )}
            <ActionIcon
              variant="subtle"
              color="red"
              aria-label="Remove limit"
              onClick={() => setLimits(limits.filter((_, i) => i !== k))}
            >
              ✕
            </ActionIcon>
          </Group>
        ))}
        <Group>
          <Button size="xs" variant="default" onClick={() => setLimits([...limits, emptyLimit()])}>
            Add limit
          </Button>
        </Group>
        <Textarea
          label="Notes"
          autosize
          value={notes}
          onChange={(e) => setNotes(e.currentTarget.value)}
        />
        <TextInput
          label="Reason for change"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!capability && !definitionId}
            loading={add.isPending || revise.isPending}
            onClick={() => void submit()}
          >
            {capability ? 'Save revision' : 'Add'}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- meters -------------------------------------------------------------------------------------------------
export function MeterModal({
  machineId,
  meter,
  onClose,
}: {
  machineId: string;
  meter: Meter | null;
  onClose: () => void;
}) {
  const create = useCreateMeter();
  const update = useUpdateMeter();
  const [code, setCode] = useState(meter?.code ?? '');
  const [name, setName] = useState(meter?.name ?? '');
  const [type, setType] = useState<MeterType>(meter?.meter_type ?? 'running_hours');
  const [unit, setUnit] = useState(meter?.unit ?? 'h');
  const [initial, setInitial] = useState('');
  const [sensorId, setSensorId] = useState<string | null>(meter?.sensor_id ?? null);
  const [maxRate, setMaxRate] = useState(meter?.max_rate_per_hour ?? '');
  const [active, setActive] = useState(meter ? meter.status === 'active' : true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (meter) {
        await update.mutateAsync({
          meter,
          changes: {
            name,
            sensor_id: sensorId,
            max_rate_per_hour: blank(maxRate),
            status: active ? 'active' : 'inactive',
          },
        });
        notifySuccess(`Meter ${meter.code} saved`);
      } else {
        await create.mutateAsync({
          machineId,
          body: {
            code,
            name,
            meter_type: type,
            unit,
            source: sensorId ? 'sensor' : 'manual',
            sensor_id: sensorId,
            max_rate_per_hour: blank(maxRate),
            initial_value: blank(initial),
          },
        });
        notifySuccess('Meter added');
      }
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'code',
          'name',
          'unit',
          'sensor_id',
          'max_rate_per_hour',
          'initial_value',
        ]),
      );
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={meter ? `Edit meter ${meter.code}` : 'Add meter'}
      centered
    >
      <Stack>
        <SimpleGrid cols={2}>
          <TextInput
            label="Code"
            value={code}
            disabled={Boolean(meter)}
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
            data={options(METER_TYPE_LABELS)}
            value={type}
            disabled={Boolean(meter)}
            onChange={(v) => v && setType(v as MeterType)}
          />
          <TextInput
            label="Unit"
            value={unit}
            disabled={Boolean(meter)}
            onChange={(e) => setUnit(e.currentTarget.value)}
            error={errors.unit}
          />
          {!meter && (
            <TextInput
              label="Initial value"
              value={initial}
              onChange={(e) => setInitial(e.currentTarget.value)}
              error={errors.initial_value}
            />
          )}
          <TextInput
            label="Max rate per hour"
            description="Readings faster than this are refused (hour meters) or flagged"
            value={maxRate}
            onChange={(e) => setMaxRate(e.currentTarget.value)}
            error={errors.max_rate_per_hour}
          />
        </SimpleGrid>
        <SensorPicker
          label="Fed by sensor"
          description="Leave empty for manual readings"
          machineId={machineId}
          value={sensorId}
          onChange={setSensorId}
          error={errors.sensor_id}
        />
        {meter && (
          <Checkbox
            label="Active"
            checked={active}
            onChange={(e) => setActive(e.currentTarget.checked)}
          />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending || update.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- availability periods -----------------------------------------------------------------------------------
export function PeriodModal({
  machineId,
  period,
  onClose,
}: {
  machineId: string;
  period: AvailabilityPeriod | null;
  onClose: () => void;
}) {
  const create = useCreateAvailabilityPeriod();
  const update = useUpdateAvailabilityPeriod();
  const [type, setType] = useState<AvailabilityType>(period?.availability_type ?? 'reserved');
  const [start, setStart] = useState(toLocalInput(period ? new Date(period.start_at) : new Date()));
  const [end, setEnd] = useState(
    toLocalInput(period ? new Date(period.end_at) : new Date(Date.now() + 2 * 3600_000)),
  );
  const [reason, setReason] = useState(period?.reason ?? '');
  const [reference, setReference] = useState(period?.source_reference ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      if (period) {
        await update.mutateAsync({
          period,
          changes: {
            start_at: fromLocalInput(start) ?? undefined,
            end_at: fromLocalInput(end) ?? undefined,
            reason: blank(reason),
          },
        });
        notifySuccess('Period updated');
      } else {
        await create.mutateAsync({
          machineId,
          body: {
            availability_type: type,
            start_at: fromLocalInput(start) ?? '',
            end_at: fromLocalInput(end) ?? '',
            reason: blank(reason),
            source_reference: blank(reference),
          },
        });
        notifySuccess('Period added');
      }
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, ['start_at', 'end_at', 'reason']));
    }
  };
  return (
    <Modal
      opened
      onClose={onClose}
      title={period ? 'Edit period' : 'Add availability period'}
      centered
    >
      <Stack>
        <Select
          label="Type"
          data={options(AVAILABILITY_LABELS)}
          value={type}
          disabled={Boolean(period)}
          onChange={(v) => setType((v as AvailabilityType) ?? 'reserved')}
        />
        <SimpleGrid cols={2}>
          <TextInput
            type="datetime-local"
            label="From"
            value={start}
            onChange={(e) => setStart(e.currentTarget.value)}
            error={errors.start_at}
          />
          <TextInput
            type="datetime-local"
            label="To"
            value={end}
            onChange={(e) => setEnd(e.currentTarget.value)}
            error={errors.end_at}
          />
        </SimpleGrid>
        <TextInput
          label="Reason"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          error={errors.reason}
        />
        {!period && (
          <TextInput
            label="Reference"
            description="e.g. production order or maintenance work order"
            value={reference}
            onChange={(e) => setReference(e.currentTarget.value)}
          />
        )}
        <Text size="xs" c="dimmed">
          Reserved, planned maintenance and unavailable periods may not overlap; restricted periods
          may.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending || update.isPending} onClick={() => void submit()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

// -- sensors --------------------------------------------------------------------------------------------------
export function SensorEditModal({ sensor, onClose }: { sensor: Sensor; onClose: () => void }) {
  const save = useSaveSensor();
  const integrations = useIntegrations(sensor.site_id);
  const [v, setV] = useState({
    name: sensor.name,
    sensor_type: sensor.sensor_type,
    integration_id: sensor.integration_id,
    external_id: sensor.external_id ?? '',
    model: sensor.model ?? '',
    serial_number: sensor.serial_number ?? '',
    installation_date: sensor.installation_date ?? '',
    sampling_interval_seconds: (sensor.sampling_interval_seconds ?? '') as number | string,
    stale_after_seconds: sensor.stale_after_seconds as number | string,
    health_status: sensor.health_status,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async () => {
    try {
      await save.mutateAsync({
        sensor,
        changes: {
          name: v.name,
          sensor_type: v.sensor_type,
          integration_id: v.integration_id,
          external_id: blank(v.external_id),
          model: blank(v.model),
          serial_number: blank(v.serial_number),
          installation_date: blank(v.installation_date),
          sampling_interval_seconds:
            v.sampling_interval_seconds === '' ? null : Number(v.sampling_interval_seconds),
          stale_after_seconds: Number(v.stale_after_seconds) || sensor.stale_after_seconds,
          health_status: v.health_status,
        },
      });
      notifySuccess(`${sensor.sensor_code} saved`);
      onClose();
    } catch (error) {
      setErrors(
        fieldErrors(error, [
          'name',
          'external_id',
          'integration_id',
          'stale_after_seconds',
          'sampling_interval_seconds',
        ]),
      );
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Edit ${sensor.sensor_code}`} size="lg" centered>
      <Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }}>
          <TextInput
            label="Name"
            value={v.name}
            onChange={(e) => setV({ ...v, name: e.currentTarget.value })}
            error={errors.name}
          />
          <Select
            label="Sensor type"
            data={SensorType.options}
            value={v.sensor_type}
            onChange={(x) => x && setV({ ...v, sensor_type: x as SensorType })}
          />
          <Select
            label="Integration"
            clearable
            data={(integrations.data ?? [])
              .filter((i) => i.status === 'active' || i.id === v.integration_id)
              .map((i) => ({ value: i.id, label: `${i.code} · ${i.name}` }))}
            value={v.integration_id}
            onChange={(x) => setV({ ...v, integration_id: x })}
            error={errors.integration_id}
          />
          <TextInput
            label="External id"
            value={v.external_id}
            onChange={(e) => setV({ ...v, external_id: e.currentTarget.value })}
            error={errors.external_id}
          />
          <TextInput
            label="Model"
            value={v.model}
            onChange={(e) => setV({ ...v, model: e.currentTarget.value })}
          />
          <TextInput
            label="Serial number"
            value={v.serial_number}
            onChange={(e) => setV({ ...v, serial_number: e.currentTarget.value })}
          />
          <TextInput
            type="date"
            label="Installation date"
            value={v.installation_date}
            onChange={(e) => setV({ ...v, installation_date: e.currentTarget.value })}
          />
          <NumberInput
            label="Sampling interval (s)"
            min={1}
            value={v.sampling_interval_seconds}
            onChange={(x) => setV({ ...v, sampling_interval_seconds: x })}
            error={errors.sampling_interval_seconds}
          />
          <NumberInput
            label="Stale after (s)"
            min={10}
            value={v.stale_after_seconds}
            onChange={(x) => setV({ ...v, stale_after_seconds: x })}
            error={errors.stale_after_seconds}
          />
          <Select
            label="Health"
            data={HealthStatus.options}
            value={v.health_status}
            onChange={(x) => x && setV({ ...v, health_status: x as HealthStatus })}
          />
        </SimpleGrid>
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
