/**
 * Workflow & Approval Management configuration and follow-up screens (docs/DEV_SECTIONS/J §10):
 * workflow definitions with the designer (validate, simulate, publish), operational exceptions,
 * escalations, approval rules (authority limits, separation of duties), delegations and settings
 * (exception types, escalation policies).
 *
 * The designer edits a draft version only; published versions are immutable and running
 * requests keep the version they started on.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Code,
  Group,
  JsonInput,
  Modal,
  NumberInput,
  Paper,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
} from '@mantine/core';
import { useParams, useSearch } from '@tanstack/react-router';
import {
  WfCategory,
  WfExceptionStatus,
  WfNodeType,
  WfPriority,
  WfSeverity,
  WfSodRuleType,
  WfSourceModule,
  WfTransitionOn,
  type WfEscalationPolicy,
  type WfExceptionType,
  type WfGraphBody,
  type WfSimulation,
  type WfSodRule,
  type WfValidationIssue,
  type WfVersion,
} from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSession } from '../api/session';
import {
  simulateVersion,
  useWfAuthorityLimits,
  useWfDefinition,
  useWfDefinitions,
  useWfDelegations,
  useWfDraft,
  useWfEscalations,
  useWfException,
  useWfExceptions,
  useWfExceptionTypes,
  useWfPolicies,
  useWfSodRules,
  useWfTemplates,
  useWfVersion,
  validateGraph,
} from '../api/workflow';
import { PlantPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { RoleMappingCard } from '../components/RoleMappingCard';
import { FlowDiagram } from '../components/WorkflowFlow';
import {
  ConditionEditor,
  StepConfigEditor,
  TransitionConditionCell,
} from '../components/WorkflowStepEditor';
import {
  dateTime,
  Empty,
  Facts,
  FieldsModal,
  label,
  LoadMore,
  money,
  opts,
  PlantName,
  useOpenWf,
  usePeopleOptions,
  usePlantFilter,
  useWfRun,
  WfActionBar,
  WfBadge,
  WfLink,
  who,
  WP,
  type WfActionSpec,
} from '../components/WorkflowParts';
import type { ListSearch } from '../router';
import { EscalationRows } from './WorkflowPages';

// -- definitions ---------------------------------------------------------------------------------
export function DefinitionsPage() {
  const access = useAccess();
  const [category, setCategory] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState<'blank' | 'template' | null>(null);
  const definitions = useWfDefinitions({ category, status, q });
  const open = useOpenWf();
  const rows = definitions.data?.items ?? [];
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Workflow definitions</Title>
        {access.canAny(WP.DEFINITION_MANAGE) && (
          <Group>
            <Button variant="default" onClick={() => setCreating('template')}>
              From template
            </Button>
            <Button onClick={() => setCreating('blank')}>New workflow</Button>
          </Group>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Code or name"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
        <Select
          placeholder="Any category"
          clearable
          data={opts(WfCategory.options)}
          value={category}
          onChange={setCategory}
        />
        <Select
          placeholder="Any status"
          clearable
          data={opts(['active', 'inactive'])}
          value={status}
          onChange={setStatus}
        />
      </Group>
      <QueryState isLoading={definitions.isLoading} error={definitions.error}>
        {rows.length === 0 ? (
          <Empty>
            No workflows yet. Start from a template to get a working approval flow in one step.
          </Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Category</Table.Th>
                <Table.Th>Plant</Table.Th>
                <Table.Th>Version</Table.Th>
                <Table.Th>Running</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((d) => (
                <Table.Tr
                  key={d.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('definition', d.id)}
                >
                  <Table.Td ff="monospace">{d.code}</Table.Td>
                  <Table.Td>{d.name}</Table.Td>
                  <Table.Td>{label(d.category)}</Table.Td>
                  <Table.Td>{d.site_id ? <PlantName siteId={d.site_id} /> : 'All plants'}</Table.Td>
                  <Table.Td>
                    {d.current_version_no ? `v${d.current_version_no}` : '–'}
                    {d.draft_version_id && (
                      <Badge ml={6} size="xs" variant="outline">
                        draft
                      </Badge>
                    )}
                  </Table.Td>
                  <Table.Td>{d.active_instances}</Table.Td>
                  <Table.Td>
                    <WfBadge value={d.status} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating === 'blank' && <NewDefinitionModal onClose={() => setCreating(null)} />}
      {creating === 'template' && <FromTemplateModal onClose={() => setCreating(null)} />}
    </Stack>
  );
}

function NewDefinitionModal({ onClose }: { onClose: () => void }) {
  const { submit } = useWfRun();
  const open = useOpenWf();
  return (
    <FieldsModal
      title="New workflow"
      submitLabel="Create draft"
      fields={[
        {
          name: 'code',
          label: 'Code',
          required: true,
          description: 'Upper case, e.g. CAPEX_APPROVAL',
        },
        { name: 'name', label: 'Name', required: true },
        {
          name: 'category',
          label: 'Category',
          type: 'select',
          options: opts(WfCategory.options),
          required: true,
          initial: 'general',
        },
        {
          name: 'trigger_type',
          label: 'Started by',
          type: 'select',
          options: opts(['manual', 'api', 'event']),
          initial: 'manual',
          required: true,
        },
        {
          name: 'subject_type',
          label: 'Subject type',
          description: 'Optional, e.g. purchase_requisition',
        },
        {
          name: 'site_id',
          label: 'Plant',
          type: 'plant',
          description: 'Leave empty for all plants',
        },
        { name: 'description', label: 'Description', type: 'textarea' },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const created = await submit({ path: '/definitions', body: v }, 'Workflow created');
        if (created.id) open('definition', created.id);
      }}
    />
  );
}

function FromTemplateModal({ onClose }: { onClose: () => void }) {
  const templates = useWfTemplates();
  const { submit } = useWfRun();
  const open = useOpenWf();
  const [template, setTemplate] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [siteId, setSiteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const chosen = templates.data?.find((t) => t.code === template);
  return (
    <Modal opened onClose={onClose} title="Workflow from template" size="xl" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Select
          label="Template"
          data={(templates.data ?? []).map((t) => ({
            value: t.code,
            label: `${t.name} (${label(t.category)})`,
          }))}
          value={template}
          onChange={(v) => {
            setTemplate(v);
            const t = templates.data?.find((x) => x.code === v);
            if (t) {
              setCode(t.code);
              setName(t.name);
            }
          }}
        />
        {chosen && (
          <>
            <Text size="sm" c="dimmed">
              {chosen.description}
            </Text>
            <FlowDiagram
              nodes={chosen.graph.nodes.map((n) => ({ ...n, name: n.name ?? null }))}
              transitions={chosen.graph.transitions}
            />
          </>
        )}
        <SimpleGrid cols={3}>
          <TextInput
            label="Code"
            required
            value={code}
            onChange={(e) => setCode(e.currentTarget.value.toUpperCase())}
          />
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <PlantPicker
            label="Plant"
            placeholder="All plants"
            clearable
            value={siteId}
            onChange={setSiteId}
          />
        </SimpleGrid>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={busy}
            disabled={!template || !code}
            onClick={() => {
              setBusy(true);
              setError(null);
              submit(
                {
                  path: '/definitions/from-template',
                  body: { template_code: template, code, name: name || undefined, site_id: siteId },
                },
                'Workflow created',
              )
                .then((created) => {
                  onClose();
                  if (created.id) open('definition', created.id);
                })
                .catch((e: unknown) => setError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          >
            Create
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

const DEFINITION_ACTIONS: Record<string, WfActionSpec> = {
  activate: { label: 'Activate', permission: WP.DEFINITION_PUBLISH },
  deactivate: {
    label: 'Deactivate',
    permission: WP.DEFINITION_PUBLISH,
    color: 'red',
    confirm: 'New requests will no longer use this workflow. Running requests continue.',
  },
};

export function DefinitionDetailPage() {
  const { definitionId } = useParams({ strict: false }) as { definitionId: string };
  const definition = useWfDefinition(definitionId);
  const draft = useWfDraft(definition.data?.draft_version_id ? definitionId : null);
  const published = useWfVersion(definition.data?.current_version_id ?? null);
  const access = useAccess();
  const { run } = useWfRun();
  const [tab, setTab] = useState<string | null>('design');
  const d = definition.data;
  const canManage = access.can(WP.DEFINITION_MANAGE, d?.site_id ?? null);
  return (
    <QueryState isLoading={definition.isLoading} error={definition.error}>
      {d && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{d.name}</Title>
                <WfBadge value={d.status} size="md" />
                <Code>{d.code}</Code>
              </Group>
              <Text size="sm" c="dimmed">
                {label(d.category)} · started {label(d.trigger_type)} ·{' '}
                {d.site_id ? <PlantName siteId={d.site_id} /> : 'all plants'}
                {d.current_version_no ? ` · live v${d.current_version_no}` : ' · not published yet'}
              </Text>
            </Stack>
            <WfActionBar
              base={`/definitions/${d.id}`}
              actions={DEFINITION_ACTIONS}
              allowed={
                d.current_version_id ? [d.status === 'active' ? 'deactivate' : 'activate'] : []
              }
              siteId={d.site_id}
              version={d.version}
              extra={
                !d.draft_version_id && canManage ? (
                  <Button
                    size="xs"
                    variant="default"
                    onClick={() =>
                      void run({ path: `/definitions/${d.id}/draft` }, 'Draft created')
                    }
                  >
                    Edit as new version
                  </Button>
                ) : null
              }
            />
          </Group>
          {d.description && <Text size="sm">{d.description}</Text>}
          <Tabs value={tab} onChange={setTab}>
            <Tabs.List>
              <Tabs.Tab value="design">
                {d.draft_version_id ? 'Draft designer' : 'Published flow'}
              </Tabs.Tab>
              <Tabs.Tab value="versions">Versions ({d.versions.length})</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="design" pt="md">
              {d.draft_version_id ? (
                <QueryState isLoading={draft.isLoading} error={draft.error}>
                  {draft.data && (
                    <Designer
                      key={`${draft.data.id}-${draft.data.version}`}
                      definitionId={d.id}
                      draft={draft.data}
                      canManage={canManage}
                      canPublish={access.can(WP.DEFINITION_PUBLISH, d.site_id)}
                    />
                  )}
                </QueryState>
              ) : published.data ? (
                <Stack>
                  <FlowDiagram
                    nodes={published.data.nodes}
                    transitions={published.data.transitions}
                  />
                  <SimulationPanel versionId={published.data.id} />
                </Stack>
              ) : (
                <Empty>No version yet.</Empty>
              )}
            </Tabs.Panel>
            <Tabs.Panel value="versions" pt="md">
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Version</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Published</Table.Th>
                    <Table.Th>Change note</Table.Th>
                    <Table.Th>Requests</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {d.versions.map((v) => (
                    <Table.Tr key={v.id}>
                      <Table.Td>v{v.version_no}</Table.Td>
                      <Table.Td>
                        <WfBadge value={v.status} />
                      </Table.Td>
                      <Table.Td>{dateTime(v.published_at)}</Table.Td>
                      <Table.Td>{v.change_note ?? '–'}</Table.Td>
                      <Table.Td>{v.instance_count}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Tabs.Panel>
          </Tabs>
        </Stack>
      )}
    </QueryState>
  );
}

const NODE_TEMPLATES: Record<string, Record<string, unknown>> = {
  approval: {
    mode: 'any',
    assignees: [{ type: 'role', role_code: 'production_manager', scope: 'site' }],
    due_hours: 24,
  },
  review: {
    mode: 'any',
    assignees: [{ type: 'role', role_code: 'quality_manager', scope: 'site' }],
  },
  end: { outcome: 'approved' },
  action: { action: 'require_execution' },
  notification: { recipients: [{ type: 'requester' }], message: 'Your request moved on' },
  wait: { minutes: 60 },
  escalation: { role_code: 'workflow_administrator', message: 'Needs attention' },
  exception: { type_code: 'WORKFLOW_FAILURE', severity: 'medium', title: 'Workflow exception' },
};

const json = (v: unknown) => JSON.stringify(v ?? {}, null, 2);

/**
 * Draft designer: steps edited with a form per step type (JSON as a fallback; the server
 * validates either), transitions with outcomes and a condition builder, version settings,
 * validation and simulation. Click a step in the diagram to edit it (J §13.4).
 */
function Designer({
  definitionId,
  draft,
  canManage,
  canPublish,
}: {
  definitionId: string;
  draft: WfVersion;
  canManage: boolean;
  canPublish: boolean;
}) {
  const { submit, run } = useWfRun();
  const [nodes, setNodes] = useState(() =>
    draft.nodes.map((n) => ({ ...n, configText: json(n.config) })),
  );
  const [transitions, setTransitions] = useState(() =>
    draft.transitions.map((t) => ({ ...t, conditionText: t.condition ? json(t.condition) : '' })),
  );
  const [settings, setSettings] = useState(draft.settings);
  const [trigger, setTrigger] = useState(
    draft.trigger_conditions ? json(draft.trigger_conditions) : '',
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [issues, setIssues] = useState<WfValidationIssue[]>(draft.validation);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [newType, setNewType] = useState<string | null>('approval');
  const [newKey, setNewKey] = useState('');
  const [publishing, setPublishing] = useState(false);
  const policies = useWfPolicies();
  const node = nodes.find((n) => n.key === selected);
  useEffect(() => setDirty(true), [nodes, transitions, settings, trigger]);
  useEffect(() => setDirty(false), []);

  const graph = (): WfGraphBody => ({
    nodes: nodes.map((n) => ({
      key: n.key,
      type: n.type,
      name: n.name ?? undefined,
      config: JSON.parse(n.configText || '{}') as Record<string, unknown>,
      position: n.position ?? undefined,
    })),
    transitions: transitions.map((t) => ({
      from: t.from,
      to: t.to,
      on: t.on ?? undefined,
      condition: t.conditionText.trim() ? (JSON.parse(t.conditionText) as never) : undefined,
      priority: t.priority,
    })),
    settings,
    trigger_conditions: trigger.trim() ? (JSON.parse(trigger) as never) : null,
  });
  const withGraph = async (fn: (g: WfGraphBody) => Promise<unknown>) => {
    setError(null);
    let g: WfGraphBody;
    try {
      g = graph();
    } catch {
      setError('A configuration or condition is not valid JSON.');
      return;
    }
    try {
      await fn(g);
    } catch (e) {
      setError(describeError(e));
    }
  };
  const keys = nodes.map((n) => ({ value: n.key, label: n.name ? `${n.name} (${n.key})` : n.key }));
  const errors = issues.filter((i) => i.severity === 'error');

  return (
    <Stack>
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          Draft v{draft.version_no}. Requests already running keep their version; publishing affects
          new requests only.
        </Text>
        <Group gap="xs">
          <Button
            size="xs"
            variant="default"
            onClick={() => void withGraph(async (g) => setIssues((await validateGraph(g)).issues))}
          >
            Validate
          </Button>
          {canManage && (
            <Button
              size="xs"
              onClick={() =>
                void withGraph(async (g) => {
                  await submit(
                    {
                      path: `/definitions/${definitionId}/draft`,
                      method: 'PUT',
                      version: draft.version,
                      body: g,
                    },
                    'Draft saved',
                  );
                  setDirty(false);
                })
              }
            >
              Save draft
            </Button>
          )}
          {canPublish && (
            <Button
              size="xs"
              color="teal"
              disabled={dirty}
              title={dirty ? 'Save the draft first' : undefined}
              onClick={() => setPublishing(true)}
            >
              Publish
            </Button>
          )}
          {canManage && (
            <Button
              size="xs"
              variant="light"
              color="red"
              onClick={() =>
                void run(
                  { path: `/definitions/${definitionId}/draft`, method: 'DELETE' },
                  'Draft discarded',
                )
              }
            >
              Discard draft
            </Button>
          )}
        </Group>
      </Group>
      {issues.length > 0 && (
        <Alert
          color={errors.length ? 'red' : 'yellow'}
          title={errors.length ? `${errors.length} problem(s) block publishing` : 'Warnings'}
        >
          <Stack gap={2}>
            {issues.map((i, n) => (
              <Text key={n} size="sm">
                {i.severity === 'error' ? '✕' : '!'} {i.node_key ? <Code>{i.node_key}</Code> : null}{' '}
                {i.message}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}
      <Card withBorder>
        <FlowDiagram
          nodes={nodes}
          transitions={transitions}
          selected={selected}
          onSelect={setSelected}
        />
      </Card>
      <SimpleGrid cols={{ base: 1, lg: 2 }}>
        <Card withBorder>
          <Text fw={600} mb="xs">
            Steps
          </Text>
          <Stack gap="xs">
            <Select
              placeholder="Choose a step to edit"
              data={keys}
              value={selected}
              onChange={setSelected}
            />
            {node && (
              <Paper withBorder p="sm">
                <Stack gap="xs">
                  <Group justify="space-between">
                    <Text size="sm">
                      <Code>{node.key}</Code> · {label(node.type)}
                    </Text>
                    {canManage && (
                      <Button
                        size="compact-xs"
                        color="red"
                        variant="light"
                        onClick={() => {
                          setNodes((ns) => ns.filter((n) => n.key !== node.key));
                          setTransitions((ts) =>
                            ts.filter((t) => t.from !== node.key && t.to !== node.key),
                          );
                          setSelected(null);
                        }}
                      >
                        Remove step
                      </Button>
                    )}
                  </Group>
                  <TextInput
                    label="Name"
                    value={node.name ?? ''}
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      setNodes((ns) => ns.map((n) => (n.key === node.key ? { ...n, name: v } : n)));
                    }}
                  />
                  <StepConfigEditor
                    key={node.key}
                    type={node.type}
                    text={node.configText}
                    policies={policies.data ?? []}
                    readOnly={!canManage}
                    onChange={(v) =>
                      setNodes((ns) =>
                        ns.map((n) => (n.key === node.key ? { ...n, configText: v } : n)),
                      )
                    }
                  />
                </Stack>
              </Paper>
            )}
            {canManage && (
              <Group align="flex-end">
                <Select
                  label="Add step"
                  data={opts(WfNodeType.options)}
                  value={newType}
                  onChange={setNewType}
                  w={170}
                />
                <TextInput
                  label="Key"
                  placeholder="e.g. finance_approval"
                  value={newKey}
                  onChange={(e) => setNewKey(e.currentTarget.value.toLowerCase())}
                />
                <Button
                  disabled={
                    !newType ||
                    !/^[a-z][a-z0-9_]{1,59}$/.test(newKey) ||
                    nodes.some((n) => n.key === newKey)
                  }
                  onClick={() => {
                    setNodes((ns) => [
                      ...ns,
                      {
                        key: newKey,
                        type: newType as never,
                        name: label(newKey),
                        config: {},
                        position: null,
                        configText: json(NODE_TEMPLATES[newType!] ?? {}),
                      },
                    ]);
                    setSelected(newKey);
                    setNewKey('');
                  }}
                >
                  Add
                </Button>
              </Group>
            )}
          </Stack>
        </Card>
        <Card withBorder>
          <Text fw={600} mb="xs">
            Version settings
          </Text>
          <SimpleGrid cols={2}>
            <NumberInput
              label="Default due (hours)"
              min={1}
              value={settings.default_due_hours}
              onChange={(v) => setSettings((s) => ({ ...s, default_due_hours: Number(v) || 48 }))}
            />
            <Select
              label="Escalation policy"
              clearable
              data={(policies.data ?? [])
                .filter((p) => p.applies_to === 'approval')
                .map((p) => ({ value: p.code, label: p.name }))}
              value={settings.escalation_policy ?? null}
              onChange={(v) => setSettings((s) => ({ ...s, escalation_policy: v ?? undefined }))}
            />
            <Switch
              label="Execution must be confirmed"
              checked={settings.require_execution}
              onChange={(e) => {
                const checked = e.currentTarget.checked;
                setSettings((s) => ({ ...s, require_execution: checked }));
              }}
            />
            <Switch
              label="Requester may withdraw"
              checked={settings.allow_withdraw}
              onChange={(e) => {
                const checked = e.currentTarget.checked;
                setSettings((s) => ({ ...s, allow_withdraw: checked }));
              }}
            />
          </SimpleGrid>
          <Text size="sm" fw={500} mt="sm">
            Use this workflow only when
          </Text>
          <ConditionEditor
            text={trigger}
            onChange={setTrigger}
            readOnly={!canManage}
            emptyLabel="Always (for its category and request type)."
          />
        </Card>
      </SimpleGrid>
      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Transitions</Text>
          {canManage && nodes.length > 1 && (
            <Button
              size="compact-xs"
              variant="light"
              onClick={() =>
                setTransitions((ts) => [
                  ...ts,
                  {
                    from: nodes[0]!.key,
                    to: nodes[1]!.key,
                    on: null,
                    condition: null,
                    priority: 100,
                    conditionText: '',
                  },
                ])
              }
            >
              Add transition
            </Button>
          )}
        </Group>
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>From</Table.Th>
              <Table.Th>To</Table.Th>
              <Table.Th>On outcome</Table.Th>
              <Table.Th>Condition</Table.Th>
              <Table.Th w={90}>Priority</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {transitions.map((t, i) => {
              const set = (patch: Partial<typeof t>) =>
                setTransitions((ts) => ts.map((x, j) => (j === i ? { ...x, ...patch } : x)));
              return (
                <Table.Tr key={i}>
                  <Table.Td>
                    <Select
                      size="xs"
                      data={keys}
                      value={t.from}
                      onChange={(v) => v && set({ from: v })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <Select
                      size="xs"
                      data={keys}
                      value={t.to}
                      onChange={(v) => v && set({ to: v })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <Select
                      size="xs"
                      clearable
                      placeholder="always"
                      data={opts(WfTransitionOn.options)}
                      value={t.on}
                      onChange={(v) => set({ on: v as never })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TransitionConditionCell
                      text={t.conditionText}
                      readOnly={!canManage}
                      onChange={(v) => set({ conditionText: v })}
                    />
                  </Table.Td>
                  <Table.Td>
                    <NumberInput
                      size="xs"
                      value={t.priority}
                      onChange={(v) => set({ priority: Number(v) || 0 })}
                    />
                  </Table.Td>
                  <Table.Td>
                    {canManage && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() => setTransitions((ts) => ts.filter((_, j) => j !== i))}
                      >
                        Remove
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </Card>
      <SimulationPanel
        versionId={draft.id}
        note={dirty ? 'Simulation uses the last saved draft.' : undefined}
      />
      {publishing && (
        <PublishModal
          onClose={() => setPublishing(false)}
          onSubmit={(note) =>
            submit(
              {
                path: `/definitions/${definitionId}/publish`,
                version: draft.version,
                body: { change_note: note || null },
              },
              'Published',
            )
          }
        />
      )}
    </Stack>
  );
}

function PublishModal({
  onClose,
  onSubmit,
}: {
  onClose: () => void;
  onSubmit: (note: string) => Promise<unknown>;
}) {
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal opened onClose={onClose} title="Publish workflow version" centered>
      <Stack>
        {error && <Alert color="red">{error}</Alert>}
        <Text size="sm">
          The draft is validated again. New requests use the new version; requests already running
          finish on the version they started with.
        </Text>
        <Textarea
          label="Change note"
          autosize
          minRows={2}
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Back
          </Button>
          <Button
            color="teal"
            loading={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              onSubmit(note.trim())
                .then(onClose)
                .catch((e: unknown) => setError(describeError(e)))
                .finally(() => setBusy(false));
            }}
          >
            Publish
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function SimulationPanel({ versionId, note }: { versionId: string; note?: string }) {
  const [amount, setAmount] = useState<string | number>('');
  const [priority, setPriority] = useState<string | null>('normal');
  const [emergency, setEmergency] = useState(false);
  const [decisions, setDecisions] = useState('');
  const [result, setResult] = useState<WfSimulation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const facts: Record<string, unknown> = { priority, emergency };
      if (amount !== '') facts.amount = String(amount);
      if (decisions.trim()) facts.decisions = JSON.parse(decisions) as Record<string, string>;
      setResult(await simulateVersion(versionId, { facts } as never));
    } catch (e) {
      setError(
        e instanceof SyntaxError
          ? 'Decisions must be JSON, e.g. {"manager":"rejected"}'
          : describeError(e),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card withBorder>
      <Text fw={600}>Simulate</Text>
      <Text size="xs" c="dimmed" mb="xs">
        Walks the flow with sample facts and shows who would be asked. Nothing is stored and nobody
        is notified.
        {note ? ` ${note}` : ''}
      </Text>
      <Group align="flex-end">
        <NumberInput label="Amount" value={amount} onChange={setAmount} w={140} />
        <Select
          label="Priority"
          data={opts(WfPriority.options)}
          value={priority}
          onChange={setPriority}
          w={130}
        />
        <Checkbox
          label="Emergency"
          checked={emergency}
          onChange={(e) => setEmergency(e.currentTarget.checked)}
          mb={8}
        />
        <TextInput
          label="Assumed decisions"
          placeholder='{"manager":"rejected"}'
          value={decisions}
          onChange={(e) => setDecisions(e.currentTarget.value)}
        />
        <Button loading={busy} onClick={() => void go()}>
          Run
        </Button>
      </Group>
      {error && (
        <Alert mt="sm" color="red">
          {error}
        </Alert>
      )}
      {result && (
        <Stack mt="sm" gap="xs">
          <Text size="sm">
            Outcome: <WfBadge value={result.outcome} />
          </Text>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Step</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Result</Table.Th>
                <Table.Th>Detail</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {result.steps.map((s, i) => (
                <Table.Tr key={i}>
                  <Table.Td>{s.name ?? s.node_key}</Table.Td>
                  <Table.Td>{label(s.node_type)}</Table.Td>
                  <Table.Td>{s.outcome ? <WfBadge value={s.outcome} /> : '–'}</Table.Td>
                  <Table.Td>{s.detail}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {result.approvers.map((a) => (
            <Text key={a.node_key} size="sm">
              <b>{a.name ?? a.node_key}:</b>{' '}
              {a.candidates.map((c) => c.name).join(', ') ||
                'nobody holds the role — the task would go to the workflow administrators'}
            </Text>
          ))}
        </Stack>
      )}
    </Card>
  );
}

// -- exceptions ----------------------------------------------------------------------------------
const OPEN_EXCEPTIONS =
  'detected,open,acknowledged,under_investigation,action_required,pending_approval,escalated,reopened';

export function ExceptionsPage() {
  const search = useSearch({ strict: false }) as ListSearch;
  const access = useAccess();
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>(search.status ?? OPEN_EXCEPTIONS);
  const [severity, setSeverity] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [overdue, setOverdue] = useState(false);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const exceptions = useWfExceptions({ siteId, status, severity, category, mine, overdue, q });
  const rows = exceptions.data?.pages.flatMap((p) => p.items) ?? [];
  const open = useOpenWf();
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Operational exceptions</Title>
        {access.canAny(WP.EXCEPTION_CREATE) && (
          <Button onClick={() => setCreating(true)}>Report exception</Button>
        )}
      </Group>
      <Group>
        <TextInput
          placeholder="Number or title"
          value={q}
          onChange={(e) => setQ(e.currentTarget.value)}
        />
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={[
            { value: OPEN_EXCEPTIONS, label: 'Unresolved' },
            ...opts(WfExceptionStatus.options),
          ]}
          value={status}
          onChange={setStatus}
        />
        <Select
          placeholder="Any severity"
          clearable
          data={opts(WfSeverity.options)}
          value={severity}
          onChange={setSeverity}
        />
        <Select
          placeholder="Any module"
          clearable
          data={opts(WfSourceModule.options)}
          value={category}
          onChange={setCategory}
        />
        <Checkbox label="Mine" checked={mine} onChange={(e) => setMine(e.currentTarget.checked)} />
        <Checkbox
          label="Overdue"
          checked={overdue}
          onChange={(e) => setOverdue(e.currentTarget.checked)}
        />
      </Group>
      <QueryState isLoading={exceptions.isLoading} error={exceptions.error}>
        {rows.length === 0 ? (
          <Empty>No exceptions match.</Empty>
        ) : (
          <Table striped highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Number</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Type</Table.Th>
                <Table.Th>Title</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Owner</Table.Th>
                <Table.Th>Due</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((e) => (
                <Table.Tr
                  key={e.id}
                  style={{ cursor: 'pointer' }}
                  onClick={() => open('exception', e.id)}
                >
                  <Table.Td ff="monospace">{e.exception_number}</Table.Td>
                  <Table.Td>
                    <WfBadge value={e.severity} />
                  </Table.Td>
                  <Table.Td>{e.type_name}</Table.Td>
                  <Table.Td>{e.title}</Table.Td>
                  <Table.Td>
                    {label(e.source.module)}
                    {e.source.reference ? ` · ${e.source.reference}` : ''}
                  </Table.Td>
                  <Table.Td>{e.owner ? who(e.owner) : (e.owner_role_code ?? '–')}</Table.Td>
                  <Table.Td c={e.overdue ? 'red' : undefined}>{dateTime(e.due_at)}</Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      <WfBadge value={e.status} />
                      {e.escalation_level > 0 && (
                        <Badge size="xs" color="orange">
                          L{e.escalation_level}
                        </Badge>
                      )}
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <LoadMore query={exceptions} />
      </QueryState>
      {creating && <NewExceptionModal onClose={() => setCreating(false)} />}
    </Stack>
  );
}

function NewExceptionModal({ onClose }: { onClose: () => void }) {
  const { submit } = useWfRun();
  const session = useSession();
  const types = useWfExceptionTypes();
  const open = useOpenWf();
  return (
    <FieldsModal
      title="Report an operational exception"
      submitLabel="Report"
      fields={[
        {
          name: 'site_id',
          label: 'Plant',
          type: 'plant',
          required: true,
          initial: session.siteId || null,
        },
        {
          name: 'type_code',
          label: 'Type',
          type: 'select',
          required: true,
          options: (types.data ?? [])
            .filter((t) => t.active)
            .map((t) => ({ value: t.code, label: `${t.name} (${label(t.category)})` })),
        },
        { name: 'title', label: 'Title', required: true, wide: true },
        { name: 'description', label: 'What happened', type: 'textarea' },
        {
          name: 'severity',
          label: 'Severity',
          type: 'select',
          options: opts(WfSeverity.options),
          description: 'Defaults from the type',
        },
        { name: 'priority', label: 'Priority', type: 'select', options: opts(WfPriority.options) },
        {
          name: 'source_reference',
          label: 'Reference',
          description: 'e.g. order, machine or batch number',
        },
        { name: 'due_at', label: 'Resolve by', type: 'datetime' },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const created = await submit({ path: '/exceptions', body: v }, 'Exception reported');
        if (created.id) open('exception', created.id);
      }}
    />
  );
}

const EXCEPTION_ACTIONS: Record<string, WfActionSpec> = {
  acknowledge: { label: 'Acknowledge', permission: WP.EXCEPTION_MANAGE },
  investigate: { label: 'Start investigation', permission: WP.EXCEPTION_MANAGE },
  'require-action': { label: 'Action required', permission: WP.EXCEPTION_MANAGE },
  close: { label: 'Close', permission: WP.EXCEPTION_MANAGE, reason: 'optional' },
  reopen: { label: 'Reopen', permission: WP.EXCEPTION_MANAGE, reason: 'required', color: 'orange' },
  cancel: { label: 'Cancel', permission: WP.EXCEPTION_MANAGE, reason: 'required', color: 'red' },
};

export function ExceptionDetailPage() {
  const { exceptionId } = useParams({ strict: false }) as { exceptionId: string };
  const exception = useWfException(exceptionId);
  const access = useAccess();
  const people = usePeopleOptions();
  const { submit, run } = useWfRun();
  const [dialog, setDialog] = useState<
    'assign' | 'resolve' | 'note' | 'action' | 'approval' | 'link' | null
  >(null);
  const e = exception.data;
  const canManage = access.can(WP.EXCEPTION_MANAGE, e?.site_id ?? null);
  return (
    <QueryState isLoading={exception.isLoading} error={exception.error}>
      {e && (
        <Stack>
          <Group justify="space-between" align="flex-start">
            <Stack gap={2}>
              <Group gap="xs">
                <Title order={2}>{e.exception_number}</Title>
                <WfBadge value={e.severity} size="md" />
                <WfBadge value={e.status} size="md" />
                {e.escalation_level > 0 && (
                  <Badge color="orange">escalation L{e.escalation_level}</Badge>
                )}
              </Group>
              <Text>{e.title}</Text>
            </Stack>
            <WfActionBar
              base={`/exceptions/${e.id}`}
              actions={EXCEPTION_ACTIONS}
              allowed={e.allowed_actions}
              siteId={e.site_id}
              version={e.version}
              extra={
                canManage ? (
                  <>
                    {e.allowed_actions.includes('resolve') && (
                      <Button size="xs" color="teal" onClick={() => setDialog('resolve')}>
                        Resolve
                      </Button>
                    )}
                    {!['closed', 'cancelled'].includes(e.status) && (
                      <>
                        <Button size="xs" variant="default" onClick={() => setDialog('assign')}>
                          Assign
                        </Button>
                        <Button size="xs" variant="default" onClick={() => setDialog('approval')}>
                          Request approval
                        </Button>
                      </>
                    )}
                  </>
                ) : null
              }
            />
          </Group>
          <SimpleGrid cols={{ base: 1, md: 2 }}>
            <Card withBorder>
              <Facts
                rows={[
                  ['Plant', <PlantName key="p" siteId={e.site_id} />],
                  ['Type', `${e.type_name} (${label(e.category)})`],
                  ['Priority', <WfBadge key="pr" value={e.priority} />],
                  [
                    'Source',
                    `${label(e.source.module)}${e.source.type ? ` · ${label(e.source.type)}` : ''}${e.source.reference ? ` · ${e.source.reference}` : ''}`,
                  ],
                  [
                    'Owner',
                    e.owner ? who(e.owner) : e.owner_role_code ? `Role ${e.owner_role_code}` : '–',
                  ],
                  ['Detected', dateTime(e.detected_at)],
                ]}
              />
            </Card>
            <Card withBorder>
              <Facts
                rows={[
                  ['Acknowledged', dateTime(e.acknowledged_at)],
                  [
                    'Due',
                    <Text key="d" size="sm" c={e.overdue ? 'red' : undefined}>
                      {dateTime(e.due_at)}
                    </Text>,
                  ],
                  ['Resolved', dateTime(e.resolved_at)],
                  [
                    'Root cause',
                    e.root_cause_category
                      ? `${label(e.root_cause_category)}${e.root_cause ? ` — ${e.root_cause}` : ''}`
                      : '–',
                  ],
                  ['Resolution', e.resolution ?? '–'],
                  ['Reopened', String(e.reopen_count)],
                ]}
              />
            </Card>
          </SimpleGrid>
          {e.description && (
            <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
              {e.description}
            </Text>
          )}
          <Tabs defaultValue="actions">
            <Tabs.List>
              <Tabs.Tab value="actions">Corrective actions ({e.actions.length})</Tabs.Tab>
              <Tabs.Tab value="notes">Investigation ({e.notes.length})</Tabs.Tab>
              <Tabs.Tab value="links">Links ({e.links.length})</Tabs.Tab>
              <Tabs.Tab value="escalations">Escalations ({e.escalations.length})</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="actions" pt="md">
              <Stack>
                {canManage && !['closed', 'cancelled'].includes(e.status) && (
                  <Group justify="flex-end">
                    <Button size="xs" onClick={() => setDialog('action')}>
                      Add corrective action
                    </Button>
                  </Group>
                )}
                {e.actions.length === 0 ? (
                  <Empty>
                    No corrective actions. An exception cannot be closed while actions are open.
                  </Empty>
                ) : (
                  <Table>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Action</Table.Th>
                        <Table.Th>Assignee</Table.Th>
                        <Table.Th>Due</Table.Th>
                        <Table.Th>Status</Table.Th>
                        <Table.Th>Result</Table.Th>
                        <Table.Th />
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {e.actions.map((a) => (
                        <Table.Tr key={a.id}>
                          <Table.Td>{a.title}</Table.Td>
                          <Table.Td>{who(a.assignee)}</Table.Td>
                          <Table.Td>{dateTime(a.due_at)}</Table.Td>
                          <Table.Td>
                            <WfBadge value={a.status} />
                          </Table.Td>
                          <Table.Td>{a.result ?? '–'}</Table.Td>
                          <Table.Td>
                            {canManage && ['open', 'in_progress'].includes(a.status) && (
                              <Group gap={4}>
                                {a.status === 'open' && (
                                  <Button
                                    size="compact-xs"
                                    variant="light"
                                    onClick={() =>
                                      void run(
                                        {
                                          path: `/corrective-actions/${a.id}`,
                                          method: 'PATCH',
                                          version: a.version,
                                          body: { status: 'in_progress' },
                                        },
                                        'Started',
                                      )
                                    }
                                  >
                                    Start
                                  </Button>
                                )}
                                <Button
                                  size="compact-xs"
                                  color="teal"
                                  variant="light"
                                  onClick={() =>
                                    void run(
                                      {
                                        path: `/corrective-actions/${a.id}`,
                                        method: 'PATCH',
                                        version: a.version,
                                        body: { status: 'done' },
                                      },
                                      'Done',
                                    )
                                  }
                                >
                                  Done
                                </Button>
                              </Group>
                            )}
                            {canManage && a.status === 'done' && (
                              <Button
                                size="compact-xs"
                                variant="light"
                                onClick={() =>
                                  void run(
                                    {
                                      path: `/corrective-actions/${a.id}`,
                                      method: 'PATCH',
                                      version: a.version,
                                      body: { status: 'verified' },
                                    },
                                    'Verified',
                                  )
                                }
                              >
                                Verify
                              </Button>
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="notes" pt="md">
              <Stack>
                {e.notes.map((n) => (
                  <Paper key={n.id} withBorder p="sm">
                    <Group gap="xs">
                      <Text size="sm" fw={600}>
                        {who(n.author)}
                      </Text>
                      <WfBadge value={n.kind} size="xs" />
                      <Text size="xs" c="dimmed">
                        {dateTime(n.created_at)}
                      </Text>
                    </Group>
                    <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                      {n.body}
                    </Text>
                  </Paper>
                ))}
                {canManage && (
                  <Group justify="flex-end">
                    <Button size="xs" variant="default" onClick={() => setDialog('note')}>
                      Add note
                    </Button>
                  </Group>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="links" pt="md">
              <Stack>
                {e.links.length === 0 ? (
                  <Empty>No linked records.</Empty>
                ) : (
                  <Table>
                    <Table.Tbody>
                      {e.links.map((l) => (
                        <Table.Tr key={l.id}>
                          <Table.Td>{label(l.link_type)}</Table.Td>
                          <Table.Td>
                            {l.link_type === 'approval_request' ? (
                              <WfLink type="request" id={l.target_id}>
                                {l.target_reference ?? l.target_id}
                              </WfLink>
                            ) : l.link_type === 'change_request' ? (
                              <WfLink type="change" id={l.target_id}>
                                {l.target_reference ?? l.target_id}
                              </WfLink>
                            ) : l.link_type === 'exception' ? (
                              <WfLink type="exception" id={l.target_id}>
                                {l.target_reference ?? l.target_id}
                              </WfLink>
                            ) : (
                              `${l.target_module ? `${label(l.target_module)} · ` : ''}${l.target_reference ?? l.target_id}`
                            )}
                          </Table.Td>
                          <Table.Td>{dateTime(l.created_at)}</Table.Td>
                          <Table.Td>
                            {canManage && (
                              <Button
                                size="compact-xs"
                                variant="subtle"
                                color="red"
                                onClick={() =>
                                  void run(
                                    { path: `/exceptions/${e.id}/links/${l.id}`, method: 'DELETE' },
                                    'Link removed',
                                  )
                                }
                              >
                                Remove
                              </Button>
                            )}
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                )}
                {canManage && (
                  <Group justify="flex-end">
                    <Button size="xs" variant="default" onClick={() => setDialog('link')}>
                      Link a record
                    </Button>
                  </Group>
                )}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="escalations" pt="md">
              <EscalationRows items={e.escalations} />
            </Tabs.Panel>
          </Tabs>
          {dialog === 'assign' && (
            <FieldsModal
              title="Assign exception"
              fields={[
                {
                  name: 'owner_user_id',
                  label: 'Owner',
                  type: 'select',
                  options: people.users,
                  initial: e.owner?.id ?? null,
                },
                {
                  name: 'owner_role_code',
                  label: 'Or owner role',
                  type: 'select',
                  options: people.roles,
                  initial: e.owner_role_code,
                },
                { name: 'due_at', label: 'Resolve by', type: 'datetime' },
                {
                  name: 'severity',
                  label: 'Severity',
                  type: 'select',
                  options: opts(WfSeverity.options),
                  initial: e.severity,
                },
                {
                  name: 'priority',
                  label: 'Priority',
                  type: 'select',
                  options: opts(WfPriority.options),
                  initial: e.priority,
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/exceptions/${e.id}/assign`, version: e.version, body: v },
                  'Assigned',
                )
              }
            />
          )}
          {dialog === 'resolve' && (
            <FieldsModal
              title="Resolve exception"
              fields={[
                {
                  name: 'root_cause_category',
                  label: 'Root cause category',
                  type: 'select',
                  options: opts([
                    'equipment',
                    'material',
                    'method',
                    'people',
                    'measurement',
                    'environment',
                    'supplier',
                    'planning',
                    'system',
                    'other',
                  ]),
                },
                { name: 'root_cause', label: 'Root cause', type: 'textarea' },
                { name: 'resolution', label: 'Resolution', type: 'textarea', required: true },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/exceptions/${e.id}/resolve`, version: e.version, body: v },
                  'Resolved',
                )
              }
            />
          )}
          {dialog === 'note' && (
            <FieldsModal
              title="Add note"
              fields={[
                {
                  name: 'kind',
                  label: 'Kind',
                  type: 'select',
                  options: opts(['comment', 'investigation', 'root_cause']),
                  initial: 'investigation',
                  required: true,
                },
                { name: 'body', label: 'Note', type: 'textarea', required: true },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) => submit({ path: `/exceptions/${e.id}/notes`, body: v }, 'Note added')}
            />
          )}
          {dialog === 'action' && (
            <FieldsModal
              title="Add corrective action"
              fields={[
                { name: 'title', label: 'Action', required: true, wide: true },
                { name: 'description', label: 'Details', type: 'textarea' },
                {
                  name: 'assignee_user_id',
                  label: 'Assignee',
                  type: 'select',
                  options: people.users,
                },
                { name: 'due_at', label: 'Due', type: 'datetime' },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/exceptions/${e.id}/corrective-actions`, body: v },
                  'Corrective action added',
                )
              }
            />
          )}
          {dialog === 'approval' && (
            <FieldsModal
              title="Request approval of the response"
              intro={
                <Text size="sm" c="dimmed">
                  Starts an approval request (e.g. to scrap, rework or deviate). The exception waits
                  for its outcome.
                </Text>
              }
              fields={[
                {
                  name: 'title',
                  label: 'Title',
                  initial: `Approve response to ${e.exception_number}`,
                  wide: true,
                },
                { name: 'amount', label: 'Amount', type: 'decimal' },
                { name: 'currency', label: 'Currency' },
                {
                  name: 'definition_code',
                  label: 'Workflow code',
                  description: 'Optional; otherwise the exception workflow',
                },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) =>
                submit(
                  { path: `/exceptions/${e.id}/request-approval`, version: e.version, body: v },
                  'Approval requested',
                )
              }
            />
          )}
          {dialog === 'link' && (
            <FieldsModal
              title="Link a record"
              fields={[
                {
                  name: 'link_type',
                  label: 'Kind',
                  type: 'select',
                  options: opts(['approval_request', 'change_request', 'exception', 'record']),
                  required: true,
                  initial: 'record',
                },
                { name: 'target_id', label: 'Record id', required: true },
                {
                  name: 'target_module',
                  label: 'Module',
                  type: 'select',
                  options: opts(WfSourceModule.options),
                },
                { name: 'target_type', label: 'Record type' },
                { name: 'target_reference', label: 'Reference / number' },
              ]}
              onClose={() => setDialog(null)}
              onSubmit={(v) => submit({ path: `/exceptions/${e.id}/links`, body: v }, 'Linked')}
            />
          )}
        </Stack>
      )}
    </QueryState>
  );
}

// -- escalations ---------------------------------------------------------------------------------
export function EscalationsPage() {
  const [siteId, setSiteId] = usePlantFilter();
  const [status, setStatus] = useState<string | null>('active');
  const [kind, setKind] = useState<string | null>(null);
  const escalations = useWfEscalations({ siteId, status, targetKind: kind });
  const rows = escalations.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Title order={2}>Escalations</Title>
      <Text size="sm" c="dimmed">
        Escalation notifies, adds an approver or reassigns. It never approves on anyone’s behalf.
      </Text>
      <Group>
        <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
        <Select
          placeholder="Any status"
          clearable
          data={opts(['active', 'acknowledged', 'resolved', 'cancelled'])}
          value={status}
          onChange={setStatus}
        />
        <Select
          placeholder="Approvals and exceptions"
          clearable
          data={opts(['approval_task', 'exception'])}
          value={kind}
          onChange={setKind}
        />
      </Group>
      <QueryState isLoading={escalations.isLoading} error={escalations.error}>
        {rows.length === 0 ? (
          <Empty>No escalations match.</Empty>
        ) : (
          <EscalationRows items={rows} showTarget />
        )}
        <LoadMore query={escalations} />
      </QueryState>
    </Stack>
  );
}

// -- rules ---------------------------------------------------------------------------------------
export function RulesPage() {
  const access = useAccess();
  const limits = useWfAuthorityLimits();
  const sod = useWfSodRules();
  const people = usePeopleOptions();
  const { submit, run } = useWfRun();
  const [creating, setCreating] = useState(false);
  const canManage = access.canAny(WP.RULE_MANAGE);
  return (
    <Stack>
      <Title order={2}>Approval rules</Title>
      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Stack gap={0}>
            <Text fw={600}>Authority limits</Text>
            <Text size="xs" c="dimmed">
              The largest amount a role or person may approve per category. Approval steps with an
              authority category refuse approvers without a sufficient limit.
            </Text>
          </Stack>
          {canManage && (
            <Button size="xs" onClick={() => setCreating(true)}>
              Add limit
            </Button>
          )}
        </Group>
        <QueryState isLoading={limits.isLoading} error={limits.error}>
          {(limits.data ?? []).length === 0 ? (
            <Empty>No authority limits.</Empty>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Holder</Table.Th>
                  <Table.Th>Category</Table.Th>
                  <Table.Th>Plant</Table.Th>
                  <Table.Th>Up to</Table.Th>
                  <Table.Th>Valid</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {limits.data!.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.user ? who(l.user) : `Role ${l.role_code}`}</Table.Td>
                    <Table.Td>{label(l.category)}</Table.Td>
                    <Table.Td>{l.site_id ? <PlantName siteId={l.site_id} /> : 'All'}</Table.Td>
                    <Table.Td>{money(l.max_amount, l.currency)}</Table.Td>
                    <Table.Td>
                      {l.valid_from ? dateTime(l.valid_from) : '–'} →{' '}
                      {l.valid_to ? dateTime(l.valid_to) : 'open'}
                    </Table.Td>
                    <Table.Td>
                      <WfBadge value={l.status} />
                    </Table.Td>
                    <Table.Td>
                      {canManage && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          onClick={() =>
                            void run(
                              {
                                path: `/authority-limits/${l.id}`,
                                method: 'PATCH',
                                version: l.version,
                                body: { status: l.status === 'active' ? 'inactive' : 'active' },
                              },
                              'Limit updated',
                            )
                          }
                        >
                          {l.status === 'active' ? 'Deactivate' : 'Activate'}
                        </Button>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
      </Card>
      <QueryState isLoading={sod.isLoading} error={sod.error}>
        {sod.data && <SodRulesCard rules={sod.data} canManage={canManage} />}
      </QueryState>
      {creating && (
        <FieldsModal
          title="Add authority limit"
          fields={[
            { name: 'role_code', label: 'Role', type: 'select', options: people.roles },
            { name: 'user_id', label: 'Or person', type: 'select', options: people.users },
            {
              name: 'category',
              label: 'Category',
              required: true,
              initial: 'general',
              description: 'e.g. procurement, production_change, capex',
            },
            { name: 'site_id', label: 'Plant', type: 'plant', description: 'Empty: all plants' },
            { name: 'max_amount', label: 'Up to amount', type: 'decimal', required: true },
            { name: 'currency', label: 'Currency', required: true, initial: 'USD' },
            { name: 'valid_from', label: 'Valid from', type: 'datetime' },
            { name: 'valid_to', label: 'Valid to', type: 'datetime' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/authority-limits', body: v }, 'Authority limit added')}
        />
      )}
    </Stack>
  );
}

const SOD_TEXT: Record<string, string> = {
  requester_cannot_approve: 'The requester cannot approve their own request',
  creator_cannot_approve: 'Whoever created the request cannot approve it',
  approver_once_per_request: 'A person approves at most one step of a request',
  delegate_cannot_approve_own:
    'A delegate cannot approve their own request on someone else’s behalf',
};

function SodRulesCard({ rules, canManage }: { rules: WfSodRule[]; canManage: boolean }) {
  const { run } = useWfRun();
  const [draft, setDraft] = useState(() =>
    WfSodRuleType.options.map((t) => {
      const r = rules.find((x) => x.rule_type === t && !x.category);
      return {
        rule_type: t,
        category: null as string | null,
        active: r?.active ?? false,
        overridable: r?.overridable ?? false,
      };
    }),
  );
  return (
    <Card withBorder>
      <Text fw={600}>Separation of duties</Text>
      <Text size="xs" c="dimmed" mb="xs">
        Checked on the server for every approve and reject. An overridable rule can be overridden by
        someone with workflow.sod.override, with a reason recorded in the audit trail.
      </Text>
      <Table>
        <Table.Tbody>
          {draft.map((r, i) => (
            <Table.Tr key={r.rule_type}>
              <Table.Td>{SOD_TEXT[r.rule_type]}</Table.Td>
              <Table.Td>
                <Switch
                  label="Active"
                  disabled={!canManage}
                  checked={r.active}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setDraft((d) => d.map((x, j) => (j === i ? { ...x, active: checked } : x)));
                  }}
                />
              </Table.Td>
              <Table.Td>
                <Switch
                  label="Overridable"
                  disabled={!canManage}
                  checked={r.overridable}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setDraft((d) =>
                      d.map((x, j) => (j === i ? { ...x, overridable: checked } : x)),
                    );
                  }}
                />
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {canManage && (
        <Group justify="flex-end" mt="xs">
          <Button
            size="xs"
            onClick={() =>
              void run(
                {
                  path: '/sod-rules',
                  method: 'PUT',
                  body: {
                    rules: [
                      ...draft,
                      ...rules
                        .filter((r) => r.category)
                        .map(({ rule_type, category, active, overridable }) => ({
                          rule_type,
                          category,
                          active,
                          overridable,
                        })),
                    ],
                  },
                },
                'Rules saved',
              )
            }
          >
            Save rules
          </Button>
        </Group>
      )}
    </Card>
  );
}

// -- delegations ---------------------------------------------------------------------------------
export function DelegationsPage() {
  const access = useAccess();
  const isAdmin = access.canAny(WP.DELEGATION_ADMIN);
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const delegations = useWfDelegations(scope);
  const people = usePeopleOptions();
  const { submit, run } = useWfRun();
  const [creating, setCreating] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <Title order={2}>Delegations</Title>
        {(access.canAny(WP.DELEGATION_MANAGE) || isAdmin) && (
          <Button onClick={() => setCreating(true)}>Delegate my approvals</Button>
        )}
      </Group>
      <Text size="sm" c="dimmed">
        A delegate decides on your behalf for a limited time (and optionally category, plant and
        amount). Every decision records both people. Delegates cannot approve their own requests.
      </Text>
      {isAdmin && (
        <Select
          w={220}
          data={[
            { value: 'mine', label: 'Mine (given and received)' },
            { value: 'all', label: 'Everyone' },
          ]}
          value={scope}
          onChange={(v) => setScope((v as 'mine' | 'all') ?? 'mine')}
        />
      )}
      <QueryState isLoading={delegations.isLoading} error={delegations.error}>
        {(delegations.data ?? []).length === 0 ? (
          <Empty>No delegations.</Empty>
        ) : (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>From</Table.Th>
                <Table.Th>To</Table.Th>
                <Table.Th>Scope</Table.Th>
                <Table.Th>Period</Table.Th>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {delegations.data!.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>{who(d.delegator)}</Table.Td>
                  <Table.Td>{who(d.delegate)}</Table.Td>
                  <Table.Td>
                    {d.category ? label(d.category) : 'All categories'}
                    {d.site_id ? (
                      <>
                        {' '}
                        · <PlantName siteId={d.site_id} />
                      </>
                    ) : (
                      ''
                    )}
                    {d.max_amount ? ` · up to ${d.max_amount}` : ''}
                  </Table.Td>
                  <Table.Td>
                    {dateTime(d.starts_at)} → {dateTime(d.ends_at)}
                  </Table.Td>
                  <Table.Td>{d.reason ?? '–'}</Table.Td>
                  <Table.Td>
                    <WfBadge value={d.effective} />
                  </Table.Td>
                  <Table.Td>
                    {d.status === 'active' && d.effective !== 'expired' && (
                      <Button
                        size="compact-xs"
                        variant="light"
                        color="red"
                        onClick={() =>
                          void run(
                            { path: `/delegations/${d.id}/revoke`, version: d.version },
                            'Delegation revoked',
                          )
                        }
                      >
                        Revoke
                      </Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </QueryState>
      {creating && (
        <FieldsModal
          title="Delegate approvals"
          fields={[
            ...(isAdmin
              ? [
                  {
                    name: 'delegator_id',
                    label: 'On behalf of',
                    type: 'select' as const,
                    options: people.users,
                    description: 'Empty: yourself',
                  },
                ]
              : []),
            {
              name: 'delegate_id',
              label: 'Delegate',
              type: 'select',
              options: people.users,
              required: true,
            },
            { name: 'starts_at', label: 'From', type: 'datetime', required: true },
            { name: 'ends_at', label: 'Until', type: 'datetime', required: true },
            { name: 'category', label: 'Only category', description: 'Optional, e.g. procurement' },
            { name: 'site_id', label: 'Only plant', type: 'plant' },
            { name: 'max_amount', label: 'Up to amount', type: 'decimal' },
            { name: 'reason', label: 'Reason', type: 'textarea' },
          ]}
          onClose={() => setCreating(false)}
          onSubmit={(v) => submit({ path: '/delegations', body: v }, 'Delegation created')}
        />
      )}
    </Stack>
  );
}

// -- settings ------------------------------------------------------------------------------------
export function WorkflowSettingsPage() {
  const access = useAccess();
  const types = useWfExceptionTypes();
  const policies = useWfPolicies();
  const canManage = access.canAny(WP.CONFIG_MANAGE);
  const [type, setType] = useState<WfExceptionType | 'new' | null>(null);
  const [policy, setPolicy] = useState<WfEscalationPolicy | 'new' | null>(null);
  return (
    <Stack>
      <Title order={2}>Workflow settings</Title>
      <RoleMappingCard canManage={access.canAny(WP.DEFINITION_MANAGE)} />
      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Escalation policies</Text>
          {canManage && (
            <Button size="xs" onClick={() => setPolicy('new')}>
              Add policy
            </Button>
          )}
        </Group>
        <QueryState isLoading={policies.isLoading} error={policies.error}>
          <Table highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>For</Table.Th>
                <Table.Th>Respond within</Table.Th>
                <Table.Th>Escalate every</Table.Th>
                <Table.Th>Levels</Table.Th>
                <Table.Th>Business hours</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(policies.data ?? []).map((p) => (
                <Table.Tr
                  key={p.id}
                  style={{ cursor: canManage ? 'pointer' : undefined }}
                  onClick={() => canManage && setPolicy(p)}
                >
                  <Table.Td ff="monospace">{p.code}</Table.Td>
                  <Table.Td>{p.name}</Table.Td>
                  <Table.Td>{label(p.applies_to)}</Table.Td>
                  <Table.Td>{p.response_minutes} min</Table.Td>
                  <Table.Td>{p.escalation_minutes} min</Table.Td>
                  <Table.Td>
                    {p.levels
                      .map((l) => `L${l.level} ${label(l.action)} ${l.role_code ?? 'user'}`)
                      .join(' · ')}
                    {p.expire_on_final ? ' · expires after last' : ''}
                  </Table.Td>
                  <Table.Td>
                    {p.use_business_hours ? `${p.calendar.start}–${p.calendar.end}` : '24/7'}
                  </Table.Td>
                  <Table.Td>
                    <WfBadge value={p.active ? 'active' : 'inactive'} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
      </Card>
      <Card withBorder>
        <Group justify="space-between" mb="xs">
          <Text fw={600}>Exception types</Text>
          {canManage && (
            <Button size="xs" onClick={() => setType('new')}>
              Add type
            </Button>
          )}
        </Group>
        <QueryState isLoading={types.isLoading} error={types.error}>
          <Table highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Code</Table.Th>
                <Table.Th>Name</Table.Th>
                <Table.Th>Module</Table.Th>
                <Table.Th>Severity</Table.Th>
                <Table.Th>Owner role</Table.Th>
                <Table.Th>Resolve within</Table.Th>
                <Table.Th>Status</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {(types.data ?? []).map((t) => (
                <Table.Tr
                  key={t.code}
                  style={{ cursor: canManage ? 'pointer' : undefined }}
                  onClick={() => canManage && setType(t)}
                >
                  <Table.Td ff="monospace">{t.code}</Table.Td>
                  <Table.Td>{t.name}</Table.Td>
                  <Table.Td>{label(t.category)}</Table.Td>
                  <Table.Td>
                    <WfBadge value={t.default_severity} />
                  </Table.Td>
                  <Table.Td>{t.default_owner_role ?? '–'}</Table.Td>
                  <Table.Td>{t.resolution_hours ? `${t.resolution_hours} h` : '–'}</Table.Td>
                  <Table.Td>
                    <WfBadge value={t.active ? 'active' : 'inactive'} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </QueryState>
      </Card>
      {type && (
        <ExceptionTypeModal
          type={type === 'new' ? null : type}
          policies={policies.data ?? []}
          onClose={() => setType(null)}
        />
      )}
      {policy && (
        <PolicyModal policy={policy === 'new' ? null : policy} onClose={() => setPolicy(null)} />
      )}
    </Stack>
  );
}

function ExceptionTypeModal({
  type,
  policies,
  onClose,
}: {
  type: WfExceptionType | null;
  policies: WfEscalationPolicy[];
  onClose: () => void;
}) {
  const { submit } = useWfRun();
  const people = usePeopleOptions();
  return (
    <FieldsModal
      title={type ? `Exception type ${type.code}` : 'New exception type'}
      fields={[
        {
          name: 'code',
          label: 'Code',
          required: true,
          initial: type?.code ?? null,
          description: 'Upper case, e.g. LINE_STOP',
        },
        { name: 'name', label: 'Name', required: true, initial: type?.name ?? null },
        {
          name: 'category',
          label: 'Module',
          type: 'select',
          options: opts(WfSourceModule.options),
          required: true,
          initial: type?.category ?? 'manual',
        },
        {
          name: 'default_severity',
          label: 'Default severity',
          type: 'select',
          options: opts(WfSeverity.options),
          required: true,
          initial: type?.default_severity ?? 'medium',
        },
        {
          name: 'default_priority',
          label: 'Default priority',
          type: 'select',
          options: opts(WfPriority.options),
          required: true,
          initial: type?.default_priority ?? 'normal',
        },
        {
          name: 'default_owner_role',
          label: 'Owner role',
          type: 'select',
          options: people.roles,
          initial: type?.default_owner_role ?? null,
        },
        {
          name: 'escalation_policy_code',
          label: 'Escalation policy',
          type: 'select',
          options: policies
            .filter((p) => p.applies_to === 'exception')
            .map((p) => ({ value: p.code, label: p.name })),
          initial: type?.escalation_policy_code ?? null,
        },
        {
          name: 'resolution_hours',
          label: 'Resolve within (hours)',
          type: 'int',
          initial: type?.resolution_hours ? String(type.resolution_hours) : null,
        },
        { name: 'active', label: 'Active', type: 'checkbox', initial: type?.active ?? true },
      ]}
      onClose={onClose}
      onSubmit={(v) =>
        submit(
          {
            path: `/exception-types/${String(v.code)}`,
            method: 'PUT',
            version: type?.version,
            body: v,
          },
          'Exception type saved',
        )
      }
    />
  );
}

function PolicyModal({
  policy,
  onClose,
}: {
  policy: WfEscalationPolicy | null;
  onClose: () => void;
}) {
  const { submit } = useWfRun();
  const [levels, setLevels] = useState(() =>
    json(
      policy?.levels ?? [
        { level: 1, recipient_type: 'role', role_code: 'workflow_administrator', action: 'notify' },
      ],
    ),
  );
  const [calendar, setCalendar] = useState(() =>
    json(policy?.calendar ?? { days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', holidays: [] }),
  );
  const levelError = useMemo(() => {
    try {
      JSON.parse(levels);
      JSON.parse(calendar);
      return null;
    } catch {
      return 'Levels and calendar must be valid JSON';
    }
  }, [levels, calendar]);
  return (
    <FieldsModal
      title={policy ? `Escalation policy ${policy.code}` : 'New escalation policy'}
      size="xl"
      intro={
        <SimpleGrid cols={2}>
          <JsonInput
            label="Levels"
            description="level, recipient_type (role | user), role_code / user_id, action (notify | add_approver | reassign)"
            autosize
            minRows={6}
            formatOnBlur
            value={levels}
            onChange={setLevels}
          />
          <JsonInput
            label="Business calendar"
            description="ISO weekdays (1 = Monday), hours, holidays (YYYY-MM-DD)"
            autosize
            minRows={6}
            formatOnBlur
            value={calendar}
            onChange={setCalendar}
            error={levelError}
          />
        </SimpleGrid>
      }
      fields={[
        { name: 'code', label: 'Code', required: true, initial: policy?.code ?? null },
        { name: 'name', label: 'Name', required: true, initial: policy?.name ?? null },
        {
          name: 'applies_to',
          label: 'For',
          type: 'select',
          options: opts(['approval', 'exception']),
          required: true,
          initial: policy?.applies_to ?? 'approval',
        },
        {
          name: 'response_minutes',
          label: 'Respond within (minutes)',
          type: 'int',
          required: true,
          initial: String(policy?.response_minutes ?? 1440),
        },
        {
          name: 'reminder_minutes',
          label: 'Remind before due (minutes)',
          type: 'int',
          initial: policy?.reminder_minutes ? String(policy.reminder_minutes) : null,
        },
        {
          name: 'escalation_minutes',
          label: 'Escalate every (minutes)',
          type: 'int',
          required: true,
          initial: String(policy?.escalation_minutes ?? 240),
        },
        {
          name: 'max_levels',
          label: 'Levels',
          type: 'int',
          required: true,
          initial: String(policy?.max_levels ?? 3),
        },
        {
          name: 'use_business_hours',
          label: 'Count business hours only',
          type: 'checkbox',
          initial: policy?.use_business_hours ?? false,
        },
        {
          name: 'expire_on_final',
          label: 'Expire the task after the last level',
          type: 'checkbox',
          initial: policy?.expire_on_final ?? false,
        },
        { name: 'active', label: 'Active', type: 'checkbox', initial: policy?.active ?? true },
      ]}
      onClose={onClose}
      onSubmit={(v) => {
        if (levelError) return Promise.reject(new Error(levelError));
        return submit(
          {
            path: `/escalation-policies/${String(v.code)}`,
            method: 'PUT',
            version: policy?.version,
            body: {
              ...v,
              levels: JSON.parse(levels) as unknown,
              calendar: JSON.parse(calendar) as unknown,
            },
          },
          'Policy saved',
        );
      }}
    />
  );
}
