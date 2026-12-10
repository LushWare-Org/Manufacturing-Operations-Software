/**
 * Shared parts of the workflow screens (docs/DEV_SECTIONS/J §10): badges, permission codes, the
 * command runner, links between workflow records, people pickers and the task decision panel.
 *
 * The decision panel shows only the actions the server lists in `allowed_actions` and explains
 * the others with the server's `blocked_reasons` (separation of duties, authority limits,
 * assignment). The browser never decides who may approve.
 */
import { useState, type ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Group,
  List,
  Modal,
  Select,
  Stack,
  Text,
  Textarea,
  Timeline,
  type SelectProps,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { WfActivity, WfStage, WfTask, WfUserRef } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useWfCommand, useWfDirectory, type WfCommand } from '../api/workflow';
import { notifyError, notifySuccess } from '../lib/forms';
import { ReasonModal } from './ProcurementParts';
import { dateTime, label } from './WorkforceParts';

export {
  day,
  Empty,
  Facts,
  FieldsModal,
  Kpi,
  label,
  LoadMore,
  money,
  opts,
  PlantName,
  ReasonModal,
  toLocalInput,
  usePlantFilter,
  type FieldSpec,
  type FieldValues,
} from './ProcurementParts';
export { dateTime };

/** Permission codes of the workflow service (plan §9). */
export const WP = {
  DEFINITION_READ: 'workflow.definition.read',
  DEFINITION_MANAGE: 'workflow.definition.manage',
  DEFINITION_PUBLISH: 'workflow.definition.publish',
  REQUEST_READ: 'workflow.request.read',
  REQUEST_CREATE: 'workflow.request.create',
  REQUEST_MANAGE: 'workflow.request.manage',
  TASK_DECIDE: 'workflow.task.decide',
  TASK_REASSIGN: 'workflow.task.reassign',
  SOD_OVERRIDE: 'workflow.sod.override',
  RULE_READ: 'workflow.rule.read',
  RULE_MANAGE: 'workflow.rule.manage',
  DELEGATION_MANAGE: 'workflow.delegation.manage',
  DELEGATION_ADMIN: 'workflow.delegation.admin',
  EXCEPTION_READ: 'workflow.exception.read',
  EXCEPTION_CREATE: 'workflow.exception.create',
  EXCEPTION_MANAGE: 'workflow.exception.manage',
  ESCALATION_READ: 'workflow.escalation.read',
  CHANGE_READ: 'workflow.change.read',
  CHANGE_CREATE: 'workflow.change.create',
  CHANGE_EXECUTE: 'workflow.change.execute',
  CONFIG_MANAGE: 'workflow.config.manage',
  REPORT_READ: 'workflow.report.read',
  AUDIT_READ: 'workflow.audit.read',
} as const;

// -- badges --------------------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  draft: 'gray',
  submitted: 'yellow',
  pending: 'yellow',
  waiting: 'gray',
  in_progress: 'blue',
  running: 'blue',
  approved: 'teal',
  approve: 'teal',
  completed: 'teal',
  executed: 'teal',
  published: 'teal',
  active: 'teal',
  resolved: 'teal',
  closed: 'gray',
  rejected: 'red',
  reject: 'red',
  failed: 'red',
  returned: 'orange',
  return: 'orange',
  escalated: 'orange',
  expired: 'red',
  cancelled: 'gray',
  withdrawn: 'gray',
  retired: 'gray',
  inactive: 'gray',
  revoked: 'gray',
  delegated: 'violet',
  reassigned: 'violet',
  abstain: 'gray',
  detected: 'red',
  open: 'red',
  reopened: 'red',
  acknowledged: 'orange',
  under_investigation: 'blue',
  action_required: 'violet',
  pending_approval: 'yellow',
  under_review: 'yellow',
  execution_requested: 'blue',
  executing: 'blue',
  execution_failed: 'red',
  requested: 'blue',
  not_started: 'gray',
  not_required: 'gray',
  scheduled: 'blue',
  critical: 'red',
  high: 'orange',
  urgent: 'red',
  medium: 'yellow',
  normal: 'gray',
  low: 'teal',
  automatic: 'blue',
  manual: 'gray',
};

export function WfBadge({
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

export const who = (u: WfUserRef | null | undefined) => u?.name ?? '–';

/** "36.5" hours → "1 d 12.5 h". */
export function hoursText(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '–';
  const h = Number(value);
  if (h < 24) return `${h.toFixed(1)} h`;
  return `${Math.floor(h / 24)} d ${(h % 24).toFixed(1)} h`;
}

// -- commands ------------------------------------------------------------------------------------
export function useWfRun() {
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
  /** For modals: the caller shows the error inline. */
  const submit = async (c: WfCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

export interface WfActionSpec {
  label: string;
  permission: string | null;
  reason?: 'required' | 'optional';
  color?: string;
  confirm?: string;
}

/** Buttons for the lifecycle actions the server allows now (it re-checks every one). */
export function WfActionBar({
  base,
  actions,
  allowed,
  siteId,
  version,
  extra,
}: {
  base: string;
  actions: Record<string, WfActionSpec>;
  allowed: readonly string[];
  siteId: string | null;
  version: number;
  extra?: ReactNode;
}) {
  const access = useAccess();
  const { run, submit, isPending } = useWfRun();
  const [pending, setPending] = useState<string | null>(null);
  const visible = allowed.filter(
    (a) =>
      actions[a] && (actions[a].permission === null || access.can(actions[a].permission, siteId)),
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
              else void run({ path: `${base}/${a}`, version }, `${s.label} done`);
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
              { path: `${base}/${pending}`, version, body: { reason: reason || null } },
              `${spec.label} done`,
            )
          }
        />
      )}
    </Group>
  );
}

// -- links ---------------------------------------------------------------------------------------
export type WfDoc = 'request' | 'exception' | 'change' | 'definition';

export function useOpenWf() {
  const navigate = useNavigate();
  return (type: WfDoc, id: string) => {
    switch (type) {
      case 'request':
        return void navigate({ to: '/workflow/requests/$requestId', params: { requestId: id } });
      case 'exception':
        return void navigate({
          to: '/workflow/exceptions/$exceptionId',
          params: { exceptionId: id },
        });
      case 'change':
        return void navigate({ to: '/workflow/changes/$changeId', params: { changeId: id } });
      case 'definition':
        return void navigate({
          to: '/workflow/definitions/$definitionId',
          params: { definitionId: id },
        });
    }
  };
}

export function WfLink({ type, id, children }: { type: WfDoc; id: string; children: ReactNode }) {
  const open = useOpenWf();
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

// -- people --------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

/** Members of the organization (workflow's member directory). */
export function UserPicker({
  roleCode,
  siteId,
  ...props
}: PickerProps & { roleCode?: string | null; siteId?: string | null }) {
  const people = useWfDirectory({ roleCode, siteId });
  return (
    <Select
      searchable
      clearable
      placeholder="Choose a person"
      nothingFoundMessage={people.isLoading ? 'Loading…' : 'Nobody matches'}
      {...props}
      data={(people.data ?? [])
        .filter((p) => p.status === 'active')
        .map((p) => ({ value: p.user_id, label: p.email ? `${p.name} · ${p.email}` : p.name }))}
    />
  );
}

/** Options for FieldsModal selects: active people, and the roles they hold. */
export function usePeopleOptions() {
  const people = useWfDirectory();
  const list = (people.data ?? []).filter((p) => p.status === 'active');
  const roles = new Map<string, string>();
  for (const p of list) for (const r of p.roles) roles.set(r.role_code, r.role_name);
  return {
    users: list.map((p) => ({ value: p.user_id, label: p.name })),
    roles: [...roles].map(([value, name]) => ({ value, label: `${name} (${value})` })),
    isLoading: people.isLoading,
  };
}

// -- tasks ---------------------------------------------------------------------------------------
const DECISION_LABEL: Record<string, string> = {
  approve: 'Approve',
  reject: 'Reject',
  return: 'Return for changes',
  abstain: 'Abstain',
};

/**
 * Decide a task: the actions the server allows, with a comment; reject and return need a reason.
 * A blocked overridable separation-of-duties rule can be overridden with a reason when the user
 * holds workflow.sod.override; the server checks both again.
 */
export function TaskDecisionPanel({ task, compact }: { task: WfTask; compact?: boolean }) {
  const access = useAccess();
  const { submit } = useWfRun();
  const [decision, setDecision] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [override, setOverride] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState<
    'delegate' | 'reassign' | 'request-information' | 'recommend' | null
  >(null);
  const decisions = task.allowed_actions.filter((a) => a in DECISION_LABEL);
  const sodBlocked = task.blocked_reasons.some((r) => r.startsWith('Separation of duties'));
  const canOverride = sodBlocked && access.can(WP.SOD_OVERRIDE, task.site_id);
  const offered = canOverride && decisions.length === 0 ? ['approve', 'reject'] : decisions;
  const needsReason = decision === 'reject' || decision === 'return';

  const go = async () => {
    if (!decision) return;
    setBusy(true);
    setError(null);
    try {
      await submit(
        {
          path: `/tasks/${task.id}/${decision}`,
          version: task.version,
          body: {
            comment: comment.trim() || null,
            reason: needsReason ? comment.trim() : null,
            sod_override_reason: override.trim() || null,
          },
        },
        `${DECISION_LABEL[decision]} recorded`,
      );
      setDecision(null);
      setComment('');
      setOverride('');
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap="xs">
      {task.blocked_reasons.length > 0 && task.status === 'pending' && (
        <Alert color="orange" p="xs" title={compact ? undefined : 'You cannot decide this task'}>
          <List size="sm">
            {task.blocked_reasons.map((r) => (
              <List.Item key={r}>{reasonText(r)}</List.Item>
            ))}
          </List>
        </Alert>
      )}
      <Group gap="xs">
        {offered.map((d) => (
          <Button
            key={d}
            size="xs"
            color={
              d === 'approve' ? 'teal' : d === 'reject' ? 'red' : d === 'return' ? 'orange' : 'gray'
            }
            variant={d === 'approve' ? 'filled' : 'light'}
            onClick={() => setDecision(d)}
          >
            {DECISION_LABEL[d]}
          </Button>
        ))}
        {task.allowed_actions.includes('request-information') && (
          <Button size="xs" variant="default" onClick={() => setOther('request-information')}>
            Ask for information
          </Button>
        )}
        {task.allowed_actions.includes('delegate') && (
          <Button size="xs" variant="default" onClick={() => setOther('delegate')}>
            Delegate
          </Button>
        )}
        {task.allowed_actions.includes('reassign') && (
          <Button size="xs" variant="default" onClick={() => setOther('reassign')}>
            Reassign
          </Button>
        )}
        {task.allowed_actions.includes('recommend') && (
          <Button size="xs" variant="subtle" onClick={() => setOther('recommend')}>
            Recommend
          </Button>
        )}
      </Group>
      {decision && (
        <Modal
          opened
          onClose={() => setDecision(null)}
          title={`${DECISION_LABEL[decision]} · ${task.request_number}`}
          centered
        >
          <Stack>
            {error && <Alert color="red">{error}</Alert>}
            <Text size="sm">
              {task.request_title} — {task.stage_name}
            </Text>
            <Textarea
              label={needsReason ? 'Reason' : 'Comment'}
              required={needsReason}
              autosize
              minRows={2}
              value={comment}
              onChange={(e) => setComment(e.currentTarget.value)}
            />
            {canOverride && (
              <Textarea
                label="Separation-of-duties override reason"
                description="Recorded in the audit trail; only overridable rules can be overridden."
                autosize
                minRows={2}
                value={override}
                onChange={(e) => setOverride(e.currentTarget.value)}
              />
            )}
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setDecision(null)}>
                Back
              </Button>
              <Button
                loading={busy}
                disabled={needsReason && !comment.trim()}
                color={decision === 'approve' ? 'teal' : decision === 'reject' ? 'red' : undefined}
                onClick={() => void go()}
              >
                {DECISION_LABEL[decision]}
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {other && <TaskOtherAction task={task} action={other} onClose={() => setOther(null)} />}
    </Stack>
  );
}

function TaskOtherAction({
  task,
  action,
  onClose,
}: {
  task: WfTask;
  action: 'delegate' | 'reassign' | 'request-information' | 'recommend';
  onClose: () => void;
}) {
  const { submit } = useWfRun();
  const people = usePeopleOptions();
  const [user, setUser] = useState<string | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [choice, setChoice] = useState<string | null>('approve');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const titles = {
    delegate: 'Delegate task',
    reassign: 'Reassign task',
    'request-information': 'Ask for information',
    recommend: 'Recommend a decision',
  };
  const body = () => {
    switch (action) {
      case 'delegate':
        return { to_user_id: user, comment: text.trim() || null };
      case 'reassign':
        return { to_user_id: user, to_role_code: user ? null : role, reason: text.trim() };
      case 'request-information':
        return { question: text.trim() };
      case 'recommend':
        return { recommendation: choice, rationale: text.trim() };
    }
  };
  const ready =
    action === 'delegate'
      ? Boolean(user)
      : action === 'reassign'
        ? Boolean(user || role) && Boolean(text.trim())
        : Boolean(text.trim());
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await submit(
        {
          path: `/tasks/${task.id}/${action}`,
          version: action === 'delegate' || action === 'reassign' ? task.version : undefined,
          body: body(),
        },
        `${titles[action]} done`,
      );
      onClose();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={titles[action]} centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        {(action === 'delegate' || action === 'reassign') && (
          <Select
            label="To person"
            searchable
            clearable
            data={people.users}
            value={user}
            onChange={setUser}
          />
        )}
        {action === 'reassign' && !user && (
          <Select
            label="Or to role"
            searchable
            clearable
            data={people.roles}
            value={role}
            onChange={setRole}
          />
        )}
        {action === 'recommend' && (
          <Select
            label="Recommendation"
            data={[
              { value: 'approve', label: 'Approve' },
              { value: 'reject', label: 'Reject' },
              { value: 'return', label: 'Return' },
            ]}
            value={choice}
            onChange={setChoice}
          />
        )}
        <Textarea
          label={
            action === 'request-information'
              ? 'Question to the requester'
              : action === 'recommend'
                ? 'Rationale'
                : action === 'reassign'
                  ? 'Reason'
                  : 'Comment'
          }
          required={action !== 'delegate'}
          autosize
          minRows={2}
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button loading={busy} disabled={!ready} onClick={() => void go()}>
            {titles[action]}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Server reasons are sentences already ("Separation of duties: …"). */
export const reasonText = (reason: string) => reason;

// -- timelines -----------------------------------------------------------------------------------
export function StageTimeline({ stages }: { stages: WfStage[] }) {
  const ordered = [...stages].sort((a, b) => a.entered_at.localeCompare(b.entered_at));
  const active = ordered.findIndex((s) => s.status === 'active');
  return (
    <Timeline active={active === -1 ? ordered.length - 1 : active} bulletSize={18} lineWidth={2}>
      {ordered.map((s) => (
        <Timeline.Item
          key={s.id}
          title={
            <Group gap="xs">
              <Text size="sm" fw={600}>
                {s.name ?? s.node_key}
              </Text>
              <WfBadge value={s.outcome ?? s.status} size="xs" />
              {s.round > 1 && (
                <Badge size="xs" variant="outline">
                  round {s.round}
                </Badge>
              )}
            </Group>
          }
        >
          <Text size="xs" c="dimmed">
            {label(s.node_type)}
            {s.mode ? ` · ${label(s.mode)}` : ''}
            {s.min_approvals ? ` · needs ${s.min_approvals}` : ''}
            {s.mode ? ` · ${s.approvals} approved, ${s.rejections} rejected` : ''}
          </Text>
          <Text size="xs" c="dimmed">
            {dateTime(s.entered_at)}
            {s.completed_at
              ? ` → ${dateTime(s.completed_at)}`
              : s.due_at
                ? ` · due ${dateTime(s.due_at)}`
                : ''}
          </Text>
        </Timeline.Item>
      ))}
    </Timeline>
  );
}

export function ActivityList({ items }: { items: WfActivity[] }) {
  if (items.length === 0)
    return (
      <Text size="sm" c="dimmed">
        No activity yet.
      </Text>
    );
  return (
    <Timeline bulletSize={10} lineWidth={1}>
      {items.map((a) => (
        <Timeline.Item key={a.id} title={<Text size="sm">{a.summary}</Text>}>
          <Text size="xs" c="dimmed">
            {dateTime(a.occurred_at)} · {a.actor?.name ?? 'System'}
            {a.actor_kind !== 'user' && a.actor_kind !== 'system' ? ` (${a.actor_kind})` : ''}
            {a.on_behalf_of ? ` on behalf of ${a.on_behalf_of.name}` : ''}
          </Text>
        </Timeline.Item>
      ))}
    </Timeline>
  );
}
