/**
 * Visual editing of workflow designer drafts (docs/DEV_SECTIONS/J §13.4): a form per step type,
 * an approver list editor and a condition builder. The designer keeps each configuration as JSON
 * text (what the server validates); these editors read and write that text, and "JSON" stays
 * available as a fallback for anything the forms do not cover (nested conditions, for example).
 */
import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Autocomplete,
  Button,
  Group,
  JsonInput,
  Modal,
  NumberInput,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import {
  WfConditionOp,
  WfPriority,
  WfSeverity,
  WfStageMode,
  type WfAssignee,
  type WfCondition,
  type WfEscalationPolicy,
  type WfNodeType,
} from '@mom/contracts';
import { useWfExceptionTypes, useWfRoleMappings } from '../api/workflow';
import { opts, usePeopleOptions } from './WorkflowParts';

type Config = Record<string, unknown>;

const parse = (text: string): Config | null => {
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Config) : null;
  } catch {
    return null;
  }
};
const json = (v: unknown) => JSON.stringify(v ?? {}, null, 2);

/** Sets or removes a key (undefined, null and '' remove it, so defaults apply). */
const put = (c: Config, key: string, value: unknown): Config => {
  const next = { ...c };
  if (value === undefined || value === null || value === '') delete next[key];
  else next[key] = value;
  return next;
};

// -- step configuration --------------------------------------------------------------------------
const NO_SETTINGS: Partial<Record<WfNodeType, string>> = {
  start: 'Where every request begins. Connect it to the first step.',
  condition:
    'Chooses a branch: give its outgoing transitions conditions and priorities; the first that matches is taken, a transition without a condition is the fallback.',
  parallel_split: 'Starts every outgoing branch at the same time.',
  parallel_join: 'Waits until every incoming branch has finished.',
};

export function StepConfigEditor({
  type,
  text,
  onChange,
  policies,
  readOnly = false,
}: {
  type: WfNodeType;
  text: string;
  onChange: (text: string) => void;
  policies: WfEscalationPolicy[];
  readOnly?: boolean;
}) {
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const config = parse(text);
  const hasForm = !(type in NO_SETTINGS);
  const showJson = mode === 'json' || config === null;
  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Text size="sm" fw={500}>
          Settings
        </Text>
        {hasForm && (
          <SegmentedControl
            size="xs"
            value={showJson ? 'json' : 'form'}
            onChange={(v) => setMode(v as 'form' | 'json')}
            data={[
              { value: 'form', label: 'Form', disabled: config === null },
              { value: 'json', label: 'JSON' },
            ]}
          />
        )}
      </Group>
      {!hasForm ? (
        <Text size="sm" c="dimmed">
          {NO_SETTINGS[type]}
        </Text>
      ) : showJson ? (
        <>
          {config === null && (
            <Alert color="orange" p="xs">
              The settings are not valid JSON; fix them here to use the form again.
            </Alert>
          )}
          <JsonInput
            autosize
            minRows={4}
            formatOnBlur
            readOnly={readOnly}
            validationError="Not valid JSON"
            value={text}
            onChange={onChange}
          />
        </>
      ) : (
        <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0 }}>
          <StepForm
            type={type}
            config={config!}
            onChange={(c) => onChange(json(c))}
            policies={policies}
          />
        </fieldset>
      )}
    </Stack>
  );
}

function StepForm({
  type,
  config: c,
  onChange,
  policies,
}: {
  type: WfNodeType;
  config: Config;
  onChange: (c: Config) => void;
  policies: WfEscalationPolicy[];
}) {
  const set = (key: string, value: unknown) => onChange(put(c, key, value));
  const str = (key: string) => (typeof c[key] === 'string' ? (c[key] as string) : '');
  const num = (key: string) => (typeof c[key] === 'number' ? (c[key] as number) : '');
  switch (type) {
    case 'approval':
    case 'review': {
      const mode = (c.mode as string | undefined) ?? 'any';
      return (
        <Stack gap="xs">
          <SimpleGrid cols={2}>
            <Select
              label="Who must decide"
              allowDeselect={false}
              data={[
                { value: 'any', label: 'Any one approver' },
                { value: 'all', label: 'All approvers' },
                { value: 'sequential', label: 'All, one after another' },
                { value: 'threshold', label: 'A minimum number' },
              ].filter((o) => (WfStageMode.options as readonly string[]).includes(o.value))}
              value={mode}
              onChange={(v) => {
                const next = put(c, 'mode', v);
                onChange(v === 'threshold' ? next : put(next, 'min_approvals', undefined));
              }}
            />
            {mode === 'threshold' ? (
              <NumberInput
                label="Approvals needed"
                min={1}
                max={20}
                value={num('min_approvals')}
                onChange={(v) => set('min_approvals', typeof v === 'number' ? v : undefined)}
              />
            ) : (
              <NumberInput
                label="Due within (hours)"
                description="Default: the version's due time"
                min={1}
                max={24 * 90}
                value={num('due_hours')}
                onChange={(v) => set('due_hours', typeof v === 'number' ? v : undefined)}
              />
            )}
          </SimpleGrid>
          <AssigneesEditor
            label={type === 'review' ? 'Reviewers' : 'Approvers'}
            value={(c.assignees as WfAssignee[] | undefined) ?? []}
            onChange={(v) => set('assignees', v)}
          />
          {mode === 'threshold' && (
            <NumberInput
              label="Due within (hours)"
              min={1}
              max={24 * 90}
              value={num('due_hours')}
              onChange={(v) => set('due_hours', typeof v === 'number' ? v : undefined)}
            />
          )}
          <SimpleGrid cols={2}>
            <Select
              label="Escalation policy"
              description="Default: the version's policy"
              clearable
              data={policies
                .filter((p) => p.applies_to === 'approval')
                .map((p) => ({ value: p.code, label: p.name }))}
              value={str('escalation_policy') || null}
              onChange={(v) => set('escalation_policy', v)}
            />
            <TextInput
              label="Authority category"
              description="Checks approvers' authority limits"
              placeholder="e.g. procurement"
              value={str('authority_category')}
              onChange={(e) => set('authority_category', e.currentTarget.value.trim())}
            />
          </SimpleGrid>
          <TextInput
            label="Approvers also need permission"
            placeholder="e.g. procurement.order.approve"
            value={str('required_permission')}
            onChange={(e) => set('required_permission', e.currentTarget.value.trim())}
          />
          <Group gap="lg">
            <Switch
              label="May delegate"
              checked={c.allow_delegate !== false}
              onChange={(e) => set('allow_delegate', e.currentTarget.checked ? undefined : false)}
            />
            <Switch
              label="Bulk approval"
              checked={c.allow_bulk === true}
              onChange={(e) => set('allow_bulk', e.currentTarget.checked || undefined)}
            />
            <Switch
              label="May abstain"
              checked={c.allow_abstain === true}
              onChange={(e) => set('allow_abstain', e.currentTarget.checked || undefined)}
            />
          </Group>
          <Textarea
            label="Instructions for the approver"
            autosize
            minRows={2}
            value={str('instructions')}
            onChange={(e) => set('instructions', e.currentTarget.value)}
          />
        </Stack>
      );
    }
    case 'end':
      return (
        <Select
          label="Outcome of the request"
          allowDeselect={false}
          data={opts(['approved', 'rejected', 'cancelled', 'completed'])}
          value={str('outcome') || 'approved'}
          onChange={(v) => set('outcome', v)}
        />
      );
    case 'action': {
      const action = str('action') || 'require_execution';
      return (
        <SimpleGrid cols={2}>
          <Select
            label="Action"
            allowDeselect={false}
            data={[
              { value: 'require_execution', label: 'Require execution confirmation' },
              { value: 'set_priority', label: 'Set the priority' },
              { value: 'emit_signal', label: 'Publish a signal' },
            ]}
            value={action}
            onChange={(v) => v && onChange({ action: v })}
          />
          {action === 'set_priority' && (
            <Select
              label="Priority"
              allowDeselect={false}
              data={opts(WfPriority.options)}
              value={str('priority') || null}
              onChange={(v) => set('priority', v)}
            />
          )}
          {action === 'emit_signal' && (
            <TextInput
              label="Signal"
              placeholder="e.g. budget_reserved"
              value={str('signal')}
              onChange={(e) => set('signal', e.currentTarget.value.toLowerCase())}
            />
          )}
        </SimpleGrid>
      );
    }
    case 'notification':
      return (
        <Stack gap="xs">
          <AssigneesEditor
            label="Recipients"
            value={(c.recipients as WfAssignee[] | undefined) ?? []}
            onChange={(v) => set('recipients', v)}
          />
          <Textarea
            label="Message"
            required
            autosize
            minRows={2}
            value={str('message')}
            onChange={(e) => set('message', e.currentTarget.value)}
          />
        </Stack>
      );
    case 'wait':
      return (
        <NumberInput
          label="Wait (minutes)"
          min={1}
          max={60 * 24 * 30}
          value={num('minutes')}
          onChange={(v) => set('minutes', typeof v === 'number' ? v : undefined)}
        />
      );
    case 'escalation':
      return (
        <Stack gap="xs">
          <RoleCodeInput
            label="Escalate to role"
            value={str('role_code')}
            onChange={(v) => set('role_code', v)}
          />
          <Textarea
            label="Message"
            required
            autosize
            minRows={2}
            value={str('message')}
            onChange={(e) => set('message', e.currentTarget.value)}
          />
        </Stack>
      );
    case 'exception':
      return <ExceptionForm c={c} set={set} />;
    default:
      return null;
  }
}

function ExceptionForm({ c, set }: { c: Config; set: (key: string, value: unknown) => void }) {
  const types = useWfExceptionTypes();
  const code = typeof c.type_code === 'string' ? c.type_code : '';
  return (
    <Stack gap="xs">
      <SimpleGrid cols={2}>
        <Select
          label="Exception type"
          searchable
          data={[
            ...(types.data ?? []).map((t) => ({ value: t.code, label: `${t.name} (${t.code})` })),
            ...(code && !(types.data ?? []).some((t) => t.code === code)
              ? [{ value: code, label: code }]
              : []),
          ]}
          value={code || null}
          onChange={(v) => set('type_code', v)}
        />
        <Select
          label="Severity"
          allowDeselect={false}
          data={opts(WfSeverity.options)}
          value={typeof c.severity === 'string' ? c.severity : 'medium'}
          onChange={(v) => set('severity', v)}
        />
      </SimpleGrid>
      <TextInput
        label="Title"
        required
        value={typeof c.title === 'string' ? c.title : ''}
        onChange={(e) => set('title', e.currentTarget.value)}
      />
    </Stack>
  );
}

// -- approvers -----------------------------------------------------------------------------------
/** Role codes people hold plus mapped workflow roles (J §13.3); any other code may be typed. */
function useRoleCodes(): string[] {
  const people = usePeopleOptions();
  const mappings = useWfRoleMappings();
  return [
    ...new Set([
      ...people.roles.map((r) => r.value),
      ...(mappings.data?.items ?? []).map((m) => m.role_code),
    ]),
  ].sort();
}

function RoleCodeInput({
  label: title,
  value,
  onChange,
}: {
  label?: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const codes = useRoleCodes();
  const unknown = value !== '' && !codes.includes(value);
  return (
    <Autocomplete
      label={title}
      placeholder="role code, e.g. production_manager"
      data={codes}
      value={value}
      onChange={(v) => onChange(v.trim().toLowerCase())}
      error={unknown ? 'Nobody holds this role and it is not mapped' : undefined}
      styles={unknown ? { error: { color: 'var(--mantine-color-orange-7)' } } : undefined}
    />
  );
}

export function AssigneesEditor({
  label: title,
  value,
  onChange,
}: {
  label: string;
  value: WfAssignee[];
  onChange: (v: WfAssignee[]) => void;
}) {
  const people = usePeopleOptions();
  const set = (i: number, a: WfAssignee) => onChange(value.map((x, j) => (j === i ? a : x)));
  const blank = (type: WfAssignee['type']): WfAssignee =>
    type === 'role'
      ? { type: 'role', role_code: '', scope: 'site' }
      : type === 'user'
        ? { type: 'user', user_id: '' }
        : type === 'context_user'
          ? { type: 'context_user', field: 'context.' }
          : { type: 'requester' };
  return (
    <Stack gap={6}>
      <Text size="sm" fw={500}>
        {title}
      </Text>
      {value.length === 0 && (
        <Text size="xs" c="red">
          Add at least one.
        </Text>
      )}
      {value.map((a, i) => (
        <Group key={i} align="flex-start" wrap="nowrap" gap="xs">
          <Select
            w={150}
            allowDeselect={false}
            data={[
              { value: 'role', label: 'Role' },
              { value: 'user', label: 'Person' },
              { value: 'context_user', label: 'Person in request' },
              { value: 'requester', label: 'Requester' },
            ]}
            value={a.type}
            onChange={(v) => v && v !== a.type && set(i, blank(v as WfAssignee['type']))}
          />
          {a.type === 'role' && (
            <>
              <div style={{ flex: 1 }}>
                <RoleCodeInput
                  value={a.role_code}
                  onChange={(v) => set(i, { ...a, role_code: v })}
                />
              </div>
              <Select
                w={150}
                allowDeselect={false}
                data={[
                  { value: 'site', label: 'In the plant' },
                  { value: 'organization', label: 'Anywhere' },
                ]}
                value={a.scope ?? 'site'}
                onChange={(v) => set(i, { ...a, scope: (v ?? 'site') as 'site' | 'organization' })}
              />
            </>
          )}
          {a.type === 'user' && (
            <Select
              flex={1}
              searchable
              placeholder="Choose a person"
              data={people.users}
              value={a.user_id || null}
              onChange={(v) => set(i, { ...a, user_id: v ?? '' })}
            />
          )}
          {a.type === 'context_user' && (
            <TextInput
              flex={1}
              placeholder="context.owner_user_id"
              value={a.field}
              onChange={(e) => set(i, { ...a, field: e.currentTarget.value.trim() })}
            />
          )}
          {a.type === 'requester' && (
            <Text size="sm" c="dimmed" flex={1} pt={6}>
              Whoever submitted the request
            </Text>
          )}
          <ActionIcon
            mt={4}
            variant="subtle"
            color="red"
            aria-label="Remove"
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          >
            ×
          </ActionIcon>
        </Group>
      ))}
      {value.length < 20 && (
        <Group>
          <Button
            size="compact-xs"
            variant="light"
            onClick={() => onChange([...value, blank('role')])}
          >
            Add
          </Button>
        </Group>
      )}
    </Stack>
  );
}

// -- conditions ----------------------------------------------------------------------------------
type Rule = Extract<WfCondition, { field: string }>;
interface Flat {
  match: 'all' | 'any';
  rules: Rule[];
}

const FIELDS = [
  'amount',
  'currency',
  'priority',
  'category',
  'request_type',
  'emergency',
  'site_id',
  'source_module',
  'source_type',
  'department_id',
  'requester_kind',
  'context.',
];
const OP_LABEL: Record<string, string> = {
  eq: 'is',
  neq: 'is not',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  in: 'is one of',
  not_in: 'is none of',
  exists: 'is set',
  contains: 'contains',
};
const isRule = (c: unknown): c is Rule =>
  Boolean(c) && typeof c === 'object' && 'field' in (c as object) && 'op' in (c as object);

/** A condition the builder can show: none, one rule, or one all/any group of rules. */
function flatten(c: WfCondition | null): Flat | null {
  if (c === null) return { match: 'all', rules: [] };
  if (isRule(c)) return { match: 'all', rules: [c] };
  if ('all' in c && c.all.every(isRule)) return { match: 'all', rules: c.all as Rule[] };
  if ('any' in c && c.any.every(isRule)) return { match: 'any', rules: c.any as Rule[] };
  return null;
}
function unflatten(f: Flat): WfCondition | null {
  if (f.rules.length === 0) return null;
  if (f.rules.length === 1) return f.rules[0]!;
  return f.match === 'all' ? { all: f.rules } : { any: f.rules };
}
const scalar = (s: string): string | number | boolean => {
  const t = s.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  return t !== '' && !Number.isNaN(Number(t)) ? Number(t) : t;
};
const valueText = (v: Rule['value']) =>
  v === undefined || v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v);
const parseValue = (op: string, text: string): Rule['value'] =>
  op === 'exists'
    ? undefined
    : op === 'in' || op === 'not_in'
      ? text
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
          .map((x) => {
            const v = scalar(x);
            return typeof v === 'boolean' ? String(v) : v;
          })
      : scalar(text);

/** Plain-language summary of a condition (JSON text), for tables. */
export function conditionSummary(text: string): string {
  if (!text.trim()) return 'always';
  let c: WfCondition;
  try {
    c = JSON.parse(text) as WfCondition;
  } catch {
    return 'invalid JSON';
  }
  const describe = (x: WfCondition): string => {
    if (isRule(x)) {
      const v = x.op === 'exists' ? '' : ` ${valueText(x.value)}`;
      return `${x.field} ${OP_LABEL[x.op] ?? x.op}${v}`;
    }
    if ('all' in x) return x.all.map(describe).join(' and ');
    if ('any' in x) return `(${x.any.map(describe).join(' or ')})`;
    if ('not' in x) return `not (${describe(x.not)})`;
    return '?';
  };
  return describe(c);
}

/** Builder for structured conditions, with JSON for what it cannot show. */
export function ConditionEditor({
  text,
  onChange,
  readOnly = false,
  emptyLabel = 'No condition',
}: {
  text: string;
  onChange: (text: string) => void;
  readOnly?: boolean;
  emptyLabel?: string;
}) {
  const [mode, setMode] = useState<'builder' | 'json'>('builder');
  let parsed: WfCondition | null | undefined;
  try {
    parsed = text.trim() ? (JSON.parse(text) as WfCondition) : null;
  } catch {
    parsed = undefined;
  }
  const flat = parsed === undefined ? null : flatten(parsed);
  const showJson = mode === 'json' || flat === null;
  const write = (f: Flat) => {
    const c = unflatten(f);
    onChange(c === null ? '' : json(c));
  };
  return (
    <Stack gap="xs">
      <Group justify="flex-end">
        <SegmentedControl
          size="xs"
          value={showJson ? 'json' : 'builder'}
          onChange={(v) => setMode(v as 'builder' | 'json')}
          data={[
            { value: 'builder', label: 'Builder', disabled: flat === null },
            { value: 'json', label: 'JSON' },
          ]}
        />
      </Group>
      {showJson ? (
        <>
          {flat === null && parsed !== undefined && (
            <Text size="xs" c="dimmed">
              Nested conditions are edited as JSON.
            </Text>
          )}
          <JsonInput
            autosize
            minRows={3}
            formatOnBlur
            readOnly={readOnly}
            validationError="Not valid JSON"
            placeholder='{"field":"amount","op":"gte","value":10000}'
            value={text}
            onChange={onChange}
          />
        </>
      ) : (
        <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0 }}>
          <RulesBuilder flat={flat!} onChange={write} emptyLabel={emptyLabel} />
        </fieldset>
      )}
    </Stack>
  );
}

function RulesBuilder({
  flat,
  onChange,
  emptyLabel,
}: {
  flat: Flat;
  onChange: (f: Flat) => void;
  emptyLabel: string;
}) {
  const setRule = (i: number, r: Rule) =>
    onChange({ ...flat, rules: flat.rules.map((x, j) => (j === i ? r : x)) });
  return (
    <Stack gap={6}>
      {flat.rules.length === 0 && (
        <Text size="sm" c="dimmed">
          {emptyLabel}
        </Text>
      )}
      {flat.rules.length > 1 && (
        <Select
          w={260}
          allowDeselect={false}
          data={[
            { value: 'all', label: 'All of these are true' },
            { value: 'any', label: 'Any of these is true' },
          ]}
          value={flat.match}
          onChange={(v) => v && onChange({ ...flat, match: v as 'all' | 'any' })}
        />
      )}
      {flat.rules.map((r, i) => (
        <RuleRow
          key={i}
          rule={r}
          onChange={(x) => setRule(i, x)}
          onRemove={() => onChange({ ...flat, rules: flat.rules.filter((_, j) => j !== i) })}
        />
      ))}
      {flat.rules.length < 20 && (
        <Group>
          <Button
            size="compact-xs"
            variant="light"
            onClick={() =>
              onChange({
                ...flat,
                rules: [...flat.rules, { field: 'amount', op: 'gte', value: 0 }],
              })
            }
          >
            Add rule
          </Button>
        </Group>
      )}
    </Stack>
  );
}

function RuleRow({
  rule,
  onChange,
  onRemove,
}: {
  rule: Rule;
  onChange: (r: Rule) => void;
  onRemove: () => void;
}) {
  // Text is kept while typing ("1," or "-" are not values yet) and parsed on every change.
  const [text, setText] = useState(valueText(rule.value));
  const setOp = (op: string) => {
    const next: Rule = { field: rule.field, op: op as Rule['op'] };
    if (op !== 'exists') next.value = parseValue(op, text);
    onChange(next);
  };
  return (
    <Group gap="xs" wrap="nowrap" align="flex-start">
      <Autocomplete
        w={190}
        data={FIELDS}
        value={rule.field}
        onChange={(v) => onChange({ ...rule, field: v.trim() })}
        placeholder="field or context.name"
      />
      <Select
        w={120}
        allowDeselect={false}
        data={WfConditionOp.options.map((o) => ({ value: o, label: OP_LABEL[o] ?? o }))}
        value={rule.op}
        onChange={(v) => v && setOp(v)}
      />
      {rule.op !== 'exists' && (
        <TextInput
          flex={1}
          placeholder={rule.op === 'in' || rule.op === 'not_in' ? 'a, b, c' : 'value'}
          value={text}
          onChange={(e) => {
            const t = e.currentTarget.value;
            setText(t);
            onChange({ ...rule, value: parseValue(rule.op, t) });
          }}
        />
      )}
      <ActionIcon mt={4} variant="subtle" color="red" aria-label="Remove" onClick={onRemove}>
        ×
      </ActionIcon>
    </Group>
  );
}

/** A transition's condition: summary plus a dialog with the builder. */
export function TransitionConditionCell({
  text,
  onChange,
  readOnly,
}: {
  text: string;
  onChange: (text: string) => void;
  readOnly: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(text);
  const summary = conditionSummary(text);
  return (
    <>
      <Group gap={6} wrap="nowrap">
        <Text size="xs" c={text.trim() ? undefined : 'dimmed'} lineClamp={2} title={summary}>
          {summary}
        </Text>
        <Button
          size="compact-xs"
          variant="subtle"
          onClick={() => {
            setDraft(text);
            setOpen(true);
          }}
        >
          {readOnly ? 'View' : 'Edit'}
        </Button>
      </Group>
      <Modal opened={open} onClose={() => setOpen(false)} title="Transition condition" size="lg">
        <Stack>
          <Text size="xs" c="dimmed">
            The transition is taken only when the condition holds. Among several matching
            transitions the lowest priority number wins; one without a condition is the fallback.
          </Text>
          <ConditionEditor
            text={draft}
            onChange={setDraft}
            readOnly={readOnly}
            emptyLabel="No condition: always taken (as the fallback)."
          />
          <FooterButtons
            onCancel={() => setOpen(false)}
            onSave={
              readOnly
                ? undefined
                : () => {
                    onChange(draft);
                    setOpen(false);
                  }
            }
          />
        </Stack>
      </Modal>
    </>
  );
}

function FooterButtons({ onCancel, onSave }: { onCancel: () => void; onSave?: () => void }) {
  return (
    <Group justify="flex-end">
      <Button variant="default" onClick={onCancel}>
        {onSave ? 'Cancel' : 'Close'}
      </Button>
      {onSave && <Button onClick={onSave}>Apply</Button>}
    </Group>
  );
}
