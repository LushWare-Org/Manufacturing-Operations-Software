/**
 * Cost & Performance Management — insights (docs/DEV_SECTIONS/K §12.4): what deserves a look, and
 * why. Detector findings (statistical tests over calculated results) and observations submitted by
 * agents or people, each with its rationale, the numbers behind it and where to look next. People
 * acknowledge, dismiss (with a reason) or resolve them; insights never change a cost.
 */
import { useState } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  CloseButton,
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
  Title,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { CostInsight, CreateInsightBody, InsightSubject } from '@mom/contracts';
import { useAccess } from '../api/access';
import { useCpCommand, useInsights } from '../api/costPerformance';
import { useSession } from '../api/session';
import {
  CP,
  CpBadge,
  dateTime,
  day,
  Empty,
  label,
  LoadMore,
  num,
  PlantName,
  ReasonModal,
  ratioPct,
  useCpRun,
} from '../components/CostParts';
import { MachinePicker } from '../components/MachineParts';
import { ItemPicker, PlantPicker, ProductionOrderPicker } from '../components/Pickers';
import { QueryState } from '../components/QueryState';
import { fieldErrors, notifySuccess } from '../lib/forms';

const KIND_LABEL: Record<CostInsight['kind'], string> = {
  unit_cost_outlier: 'Unusual cost per unit',
  cost_variance: 'Variance vs standard',
  oee_drop: 'OEE drop',
  downtime_spike: 'Downtime spike',
  material_price_jump: 'Material price change',
  agent_observation: 'Observation',
};
const SOURCE_LABEL: Record<CostInsight['source'], string> = {
  detector: 'Detector',
  agent: 'Agent',
  user: 'Person',
};
const STATUS_FILTERS = [
  { value: 'open,acknowledged', label: 'Needs attention' },
  { value: 'open', label: 'Open' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'dismissed', label: 'Dismissed' },
  { value: 'resolved', label: 'Resolved' },
];

/** The observed and expected values in the metric's own unit. */
function figure(i: CostInsight, v: string | null): string {
  if (v === null) return '–';
  switch (i.metric) {
    case 'oee':
      return ratioPct(v);
    case 'unplanned_stop_s':
      return `${num(String(Number(v) / 3600), 1)} h`;
    case 'cost_per_unit':
    case 'unit_cost':
      return num(v, 4);
    default:
      return num(v, 2);
  }
}

function InsightCard({
  i,
  onDecide,
}: {
  i: CostInsight;
  onDecide: (i: CostInsight, action: 'dismiss' | 'resolve') => void;
}) {
  const access = useAccess();
  const navigate = useNavigate();
  const { run, busy } = useCpRun();
  const canDecide = access.can(CP.CALCULATION_RUN, i.site_id);
  const deviation = i.deviation_pct === null ? null : Number(i.deviation_pct);
  return (
    <Card withBorder data-testid="insight">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Stack gap={4} style={{ minWidth: 0 }}>
          <Group gap="xs">
            <CpBadge status={i.severity} />
            <Badge variant="outline" color="gray" size="sm">
              {KIND_LABEL[i.kind]}
            </Badge>
            <CpBadge status={i.status} />
            <Text size="xs" c="dimmed">
              {i.number} · {SOURCE_LABEL[i.source]} · {day(i.detected_on)} ·{' '}
              <PlantName siteId={i.site_id} />
            </Text>
          </Group>
          <Title order={4}>{i.title}</Title>
          <Text size="sm">{i.rationale}</Text>
        </Stack>
        <Group gap={4} wrap="nowrap">
          {i.suggested_action?.href && (
            <Button
              size="xs"
              variant="light"
              onClick={() => void navigate({ to: i.suggested_action!.href! })}
            >
              {i.suggested_action.label}
            </Button>
          )}
        </Group>
      </Group>
      {(i.observed !== null || i.expected !== null) && (
        <SimpleGrid cols={{ base: 2, md: 4 }} mt="sm" spacing="xs">
          <Fact label="Observed" value={figure(i, i.observed)} />
          <Fact
            label={i.kind === 'cost_variance' ? 'Standard' : 'Baseline (median)'}
            value={figure(i, i.expected)}
          />
          <Fact
            label="Deviation"
            value={
              deviation === null ? '–' : `${deviation > 0 ? '+' : ''}${num(i.deviation_pct, 1)} %`
            }
          />
          {(i.score !== null || i.confidence !== null) && (
            <Fact
              label={i.score !== null ? 'Robust z-score' : 'Confidence'}
              value={
                i.score !== null
                  ? num(i.score, 1)
                  : i.confidence !== null
                    ? `${num(String(Number(i.confidence) * 100), 0)} %`
                    : '–'
              }
            />
          )}
        </SimpleGrid>
      )}
      {i.evidence.length > 0 && (
        <Table fz="xs" mt="sm" withRowBorders={false} aria-label={`Evidence of ${i.number}`}>
          <Table.Tbody>
            {i.evidence.map((e) => (
              <Table.Tr key={`${e.label}-${e.value}`}>
                <Table.Td c="dimmed" w={220}>
                  {e.label}
                </Table.Td>
                <Table.Td>{e.value}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Group justify="space-between" mt="sm">
        <Text size="xs" c="dimmed">
          {i.decided_at
            ? `${label(i.status)} ${dateTime(i.decided_at)}${i.decision_reason ? ` — ${i.decision_reason}` : ''}`
            : i.detector_version
              ? `Detector ${i.detector_version}, updated ${dateTime(i.updated_at)}`
              : `Submitted ${dateTime(i.created_at)}`}
        </Text>
        {canDecide && i.allowed_actions.length > 0 && (
          <Group gap={4}>
            {i.allowed_actions.includes('acknowledge') && (
              <Button
                size="compact-sm"
                variant="subtle"
                loading={busy}
                onClick={() =>
                  void run(
                    { path: `/insights/${i.id}/acknowledge`, version: i.version },
                    'Insight acknowledged',
                  )
                }
              >
                Acknowledge
              </Button>
            )}
            {i.allowed_actions.includes('resolve') && (
              <Button size="compact-sm" variant="subtle" onClick={() => onDecide(i, 'resolve')}>
                Resolve
              </Button>
            )}
            {i.allowed_actions.includes('dismiss') && (
              <Button
                size="compact-sm"
                variant="subtle"
                color="red"
                onClick={() => onDecide(i, 'dismiss')}
              >
                Dismiss
              </Button>
            )}
          </Group>
        )}
      </Group>
    </Card>
  );
}

function Fact({ label: name, value }: { label: string; value: string }) {
  return (
    <Stack gap={0}>
      <Text size="xs" c="dimmed">
        {name}
      </Text>
      <Text size="sm" fw={600} ff="monospace">
        {value}
      </Text>
    </Stack>
  );
}

export function CostInsightsPage() {
  const session = useSession();
  const access = useAccess();
  const [siteId, setSiteId] = useState<string | null>(session.siteId || null);
  const [status, setStatus] = useState<string | null>('open,acknowledged');
  const [kind, setKind] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const list = useInsights({ site_id: siteId, status, kind });
  const { run, busy } = useCpRun();
  const [deciding, setDeciding] = useState<{
    i: CostInsight;
    action: 'dismiss' | 'resolve';
  } | null>(null);
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <Group justify="space-between" align="flex-end">
        <Title order={2}>Insights</Title>
        <Group gap="xs">
          <PlantPicker placeholder="All plants" clearable value={siteId} onChange={setSiteId} />
          <Select
            aria-label="Status"
            data={STATUS_FILTERS}
            value={status}
            onChange={setStatus}
            placeholder="Any status"
            clearable
          />
          <Select
            aria-label="Kind"
            placeholder="Any kind"
            clearable
            data={Object.entries(KIND_LABEL).map(([value, l]) => ({ value, label: l }))}
            value={kind}
            onChange={setKind}
          />
          {access.can(CP.CALCULATION_RUN) && (
            <Button
              variant="default"
              loading={busy}
              onClick={async () => {
                const r = (await run({
                  path: '/insights/detect',
                  body: siteId ? { site_id: siteId } : {},
                })) as { detected?: number; updated?: number };
                notifySuccess(`Detectors ran: ${r.detected ?? 0} new, ${r.updated ?? 0} updated`);
              }}
            >
              Run detectors
            </Button>
          )}
          {access.canAny(CP.CALCULATION_RUN) && (
            <Button onClick={() => setRecording(true)}>Record an observation</Button>
          )}
        </Group>
      </Group>
      <Text size="sm" c="dimmed">
        Unusual costs and performance, each compared with its own history (median and robust
        z-score) and shown with the numbers behind it, plus observations submitted by agents or
        people. The detectors run each night for the previous day. Insights never change a cost:
        decide what to do from the linked screen.
      </Text>
      <QueryState isLoading={list.isLoading} error={list.error}>
        {rows.length === 0 ? (
          <Empty>Nothing needs attention.</Empty>
        ) : (
          <Stack gap="sm">
            {rows.map((i) => (
              <InsightCard
                key={i.id}
                i={i}
                onDecide={(x, action) => setDeciding({ i: x, action })}
              />
            ))}
          </Stack>
        )}
        <LoadMore query={list} />
      </QueryState>
      {recording && <RecordInsightModal siteId={siteId} onClose={() => setRecording(false)} />}
      {deciding && (
        <ReasonModal
          title={`${deciding.action === 'dismiss' ? 'Dismiss' : 'Resolve'} ${deciding.i.number}`}
          message={deciding.i.title}
          reason={deciding.action === 'dismiss' ? 'required' : 'optional'}
          fieldLabel={deciding.action === 'dismiss' ? 'Why it needs no action' : 'What was done'}
          onClose={() => setDeciding(null)}
          onSubmit={(reason) =>
            run(
              {
                path: `/insights/${deciding.i.id}/${deciding.action}`,
                version: deciding.i.version,
                body: reason ? { reason } : {},
              },
              deciding.action === 'dismiss' ? 'Insight dismissed' : 'Insight resolved',
            ).then(() => setDeciding(null))
          }
        />
      )}
    </Stack>
  );
}

/** The open insights of the overview (up to five), linking to the insights screen. */
export function OpenInsights({ siteId }: { siteId?: string | null }) {
  const access = useAccess();
  const navigate = useNavigate();
  const allowed = access.can(CP.COST_READ) || access.can(CP.PERFORMANCE_READ);
  const list = useInsights({ site_id: siteId, status: 'open', limit: 5 }, allowed);
  const rows = list.data?.pages[0]?.items ?? [];
  if (!allowed || rows.length === 0) return null;
  return (
    <Card withBorder>
      <Group justify="space-between" mb="xs">
        <Title order={4}>Needs attention</Title>
        <Anchor size="sm" onClick={() => void navigate({ to: '/cost-performance/insights' })}>
          All insights
        </Anchor>
      </Group>
      <Stack gap={6}>
        {rows.map((i) => (
          <Group key={i.id} gap="xs" wrap="nowrap">
            <CpBadge status={i.severity} />
            <Text size="sm" lineClamp={1}>
              {i.title}
            </Text>
          </Group>
        ))}
      </Stack>
    </Card>
  );
}

// -- recording an observation -----------------------------------------------------------------------
const SUBJECT_LABEL: Record<InsightSubject, string> = {
  site: 'The plant as a whole',
  production_order: 'Production order',
  machine: 'Machine',
  item: 'Item',
};
/** Orders whose cost can be observed: started, finished or closed (not drafts or cancellations). */
const OBSERVED_ORDER_STATUSES = ['released', 'in_progress', 'on_hold', 'completed', 'closed'];
const FORM_FIELDS = [
  'site_id',
  'subject_id',
  'title',
  'rationale',
  'confidence',
  'evidence',
  'suggested_action.label',
  'suggested_action.href',
] as const;

interface EvidenceRow {
  key: number;
  label: string;
  value: string;
}

/**
 * A person records what they noticed about costs or performance, with the facts behind it, as an
 * insight others can acknowledge, act on or dismiss. With a subject (the order or machine being
 * looked at) the plant and subject are fixed; otherwise they are chosen here.
 */
export function RecordInsightModal({
  siteId: fixedSite = null,
  subject = null,
  onClose,
}: {
  siteId?: string | null;
  subject?: { type: InsightSubject; id: string; label: string } | null;
  onClose: () => void;
}) {
  const command = useCpCommand();
  const [siteId, setSiteId] = useState<string | null>(fixedSite);
  const [subjectType, setSubjectType] = useState<InsightSubject>(subject?.type ?? 'site');
  const [subjectId, setSubjectId] = useState<string | null>(subject?.id ?? null);
  const [severity, setSeverity] = useState<string>('info');
  const [title, setTitle] = useState('');
  const [rationale, setRationale] = useState('');
  const [confidence, setConfidence] = useState<string | number>('');
  const [evidence, setEvidence] = useState<EvidenceRow[]>([{ key: 0, label: '', value: '' }]);
  const [actionLabel, setActionLabel] = useState('');
  const [actionHref, setActionHref] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const filled = evidence.filter((e) => e.label.trim() || e.value.trim());
  const evidenceError = filled.some((e) => !e.label.trim()) ? 'Each fact needs a label' : undefined;
  const ready =
    Boolean(siteId) &&
    (subjectType === 'site' || Boolean(subjectId)) &&
    title.trim() !== '' &&
    rationale.trim() !== '' &&
    !evidenceError &&
    (actionHref.trim() === '' || actionLabel.trim() !== '');
  const setRow = (key: number, patch: Partial<EvidenceRow>) =>
    setEvidence((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const submit = async () => {
    const body: CreateInsightBody = {
      site_id: siteId!,
      subject_type: subjectType,
      subject_id: subjectType === 'site' ? null : subjectId,
      severity: severity as CreateInsightBody['severity'],
      title: title.trim(),
      rationale: rationale.trim(),
      evidence: filled.map((e) => ({ label: e.label.trim(), value: e.value.trim() })),
      // Entered as a percentage, sent as a ratio (0..1) without floating-point arithmetic.
      confidence: confidence === '' ? null : percentToRatio(String(confidence)),
      suggested_action: actionLabel.trim()
        ? { label: actionLabel.trim(), href: actionHref.trim() || null }
        : null,
    };
    try {
      await command.mutateAsync({ path: '/insights', body });
      notifySuccess('Observation recorded');
      onClose();
    } catch (error) {
      setErrors(fieldErrors(error, FORM_FIELDS));
    }
  };
  return (
    <Modal opened onClose={onClose} title="Record an observation" size="lg">
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          Write down what you noticed and the facts behind it. It is listed with the other insights
          for someone to acknowledge, act on or dismiss; it never changes a cost.
        </Text>
        {subject ? (
          <Alert color="gray" p="xs">
            <Text size="sm">
              {SUBJECT_LABEL[subject.type]}: <b>{subject.label}</b>
              {fixedSite && (
                <>
                  {' · '}
                  <PlantName siteId={fixedSite} />
                </>
              )}
            </Text>
          </Alert>
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <PlantPicker
              label="Plant"
              required
              value={siteId}
              onChange={(v) => {
                setSiteId(v);
                setSubjectId(null);
              }}
              error={errors.site_id}
            />
            <Select
              label="About"
              data={Object.entries(SUBJECT_LABEL).map(([value, l]) => ({ value, label: l }))}
              value={subjectType}
              allowDeselect={false}
              onChange={(v) => {
                setSubjectType((v as InsightSubject) ?? 'site');
                setSubjectId(null);
              }}
            />
            {subjectType === 'production_order' && (
              <ProductionOrderPicker
                label="Order"
                required
                siteId={siteId}
                statuses={OBSERVED_ORDER_STATUSES}
                value={subjectId}
                onChange={setSubjectId}
                disabled={!siteId}
                error={errors.subject_id}
              />
            )}
            {subjectType === 'machine' && (
              <MachinePicker
                label="Machine"
                required
                siteId={siteId}
                value={subjectId}
                onChange={setSubjectId}
                disabled={!siteId}
                error={errors.subject_id}
              />
            )}
            {subjectType === 'item' && (
              <ItemPicker
                label="Item"
                required
                value={subjectId}
                onChange={setSubjectId}
                error={errors.subject_id}
              />
            )}
          </SimpleGrid>
        )}
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          <TextInput
            label="Title"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            error={errors.title}
            style={{ gridColumn: 'span 2' }}
          />
          <Select
            label="Severity"
            data={[
              { value: 'info', label: 'Info' },
              { value: 'warning', label: 'Warning' },
              { value: 'error', label: 'Error' },
            ]}
            value={severity}
            allowDeselect={false}
            onChange={(v) => setSeverity(v ?? 'info')}
          />
        </SimpleGrid>
        <Textarea
          label="What you noticed and why it matters"
          required
          autosize
          minRows={3}
          maxLength={4000}
          value={rationale}
          onChange={(e) => setRationale(e.currentTarget.value)}
          error={errors.rationale}
        />
        <Stack gap={4}>
          <Text size="sm" fw={500}>
            Facts behind it
          </Text>
          {evidence.map((e, n) => (
            <Group key={e.key} gap="xs" wrap="nowrap" align="flex-start">
              <TextInput
                aria-label={`Fact ${n + 1} label`}
                placeholder="e.g. Scrap this week"
                maxLength={120}
                value={e.label}
                onChange={(ev) => setRow(e.key, { label: ev.currentTarget.value })}
                w="40%"
              />
              <TextInput
                aria-label={`Fact ${n + 1} value`}
                placeholder="e.g. 42 units, twice the usual"
                maxLength={500}
                value={e.value}
                onChange={(ev) => setRow(e.key, { value: ev.currentTarget.value })}
                style={{ flex: 1 }}
              />
              <CloseButton
                aria-label={`Remove fact ${n + 1}`}
                mt={6}
                disabled={evidence.length === 1}
                onClick={() => setEvidence((rows) => rows.filter((r) => r.key !== e.key))}
              />
            </Group>
          ))}
          {(evidenceError || errors.evidence) && (
            <Text size="xs" c="red">
              {evidenceError ?? errors.evidence}
            </Text>
          )}
          <Group>
            <Button
              size="compact-sm"
              variant="subtle"
              disabled={evidence.length >= 20}
              onClick={() =>
                setEvidence((rows) => [
                  ...rows,
                  { key: Math.max(...rows.map((r) => r.key)) + 1, label: '', value: '' },
                ])
              }
            >
              Add a fact
            </Button>
          </Group>
        </Stack>
        <SimpleGrid cols={{ base: 1, sm: 3 }}>
          <NumberInput
            label="Confidence (%)"
            description="Optional"
            min={0}
            max={100}
            decimalScale={1}
            value={confidence}
            onChange={setConfidence}
            error={errors.confidence}
          />
          <TextInput
            label="Suggested next step"
            description="Optional"
            maxLength={200}
            value={actionLabel}
            onChange={(e) => setActionLabel(e.currentTarget.value)}
            error={errors['suggested_action.label']}
          />
          <TextInput
            label="Screen to open"
            description="Optional app path, e.g. /cost-performance/oee"
            maxLength={300}
            value={actionHref}
            onChange={(e) => setActionHref(e.currentTarget.value)}
            error={
              errors['suggested_action.href'] ??
              (actionHref.trim() && !actionLabel.trim() ? 'Describe the next step too' : undefined)
            }
          />
        </SimpleGrid>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!ready} loading={command.isPending} onClick={() => void submit()}>
            Record observation
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** "35" → "0.35", "7.5" → "0.075": a percentage as a ratio, by moving the decimal point. */
export function percentToRatio(value: string): string {
  const [whole = '0', frac = ''] = value.trim().split('.');
  const digits = (whole.padStart(3, '0') + frac).replace(/^-/, '');
  const out = `${digits.slice(0, -2 - frac.length) || '0'}.${digits.slice(-2 - frac.length)}`;
  return out.replace(/^0+(?=\d)/, '').replace(/\.?0+$/, '') || '0';
}
