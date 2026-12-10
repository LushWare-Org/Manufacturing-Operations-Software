/**
 * One calculation run of Cost & Performance Management (docs/DEV_SECTIONS/K §6.2): what it was
 * calculated from, which planned-time basis it actually used, the issues it raised and the runs it
 * replaced. Every figure on the cost and OEE screens comes from a run, so this is where a number
 * is traced back to its inputs.
 */
import { useState, type ReactNode } from 'react';
import {
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Drawer,
  Group,
  Stack,
  Table,
  Text,
  Title,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { CalculationRun, DataQualityIssue } from '@mom/contracts';
import { useCalculationRun, useDataQualityIssues } from '../api/costPerformance';
import { CpBadge, dateTime, day, Empty, Facts, label, PlantName } from './CostParts';
import { QueryState } from './QueryState';

/** Issues that mean a machine-day did not use the published schedule the policy asks for. */
const SCHEDULE_FALLBACK = ['NO_SCHEDULE', 'SCHEDULE_NOT_MACHINE_LEVEL'];

const BASIS_LABEL: Record<string, string> = {
  schedule: 'Published schedule',
  calendar: 'Plant calendar',
  status: 'Machine status (no calendar)',
};

type Inputs = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const count = (v: unknown) => (Array.isArray(v) ? v.length : typeof v === 'number' ? v : null);
const many = (v: unknown, noun: string) => {
  const n = count(v);
  return n === null ? '–' : `${n} ${noun}${n === 1 ? '' : 's'}`;
};
/** A record the run used: applied (with a short id to match the raw inputs) or none. */
const ref = (v: unknown, none: string) => {
  const id = str(v);
  return id ? `applied (${id.slice(0, 8)}…)` : none;
};

/** The inputs of a run in words, by run type; anything unrecognised stays in the raw view. */
function usedRows(r: CalculationRun, issues: DataQualityIssue[]): [string, ReactNode][] {
  const i: Inputs = r.inputs ?? {};
  switch (r.run_type) {
    case 'machine_performance': {
      const basis = str(i.planned_time_basis);
      const fallback = issues.find((x) => SCHEDULE_FALLBACK.includes(x.code));
      const cal = i.calendar as { shifts?: number; closed?: boolean } | null | undefined;
      const schedules = Array.isArray(i.schedules) ? (i.schedules as unknown[]) : [];
      return [
        [
          'Planned time basis',
          <Stack gap={0} key="basis">
            <Text size="sm" fw={600} data-testid="run-basis">
              {basis ? (BASIS_LABEL[basis] ?? basis) : 'not recorded'}
            </Text>
            {fallback && (
              <Text size="xs" c="orange">
                Fell back from the schedule: {fallback.message}
              </Text>
            )}
          </Stack>,
        ],
        ['Machine-day', str(i.day) ? day(String(i.day)) : '–'],
        ['Published schedules', schedules.length ? many(schedules, 'schedule') : 'none'],
        [
          'Calendar',
          cal
            ? `${many(cal.shifts, 'shift')}${cal.closed ? ' · closed day' : ''}`
            : 'none for this plant',
        ],
        ['Status changes', many(i.status_points, 'point')],
        ['Manual stops', many(i.manual_stops, 'stop')],
        ['Output records', many(i.outputs, 'record')],
        ['Machine rate', ref(i.rate_id, 'none: machine cost not available')],
        ['Policy version', str(i.policy_version) ?? '–'],
      ];
    }
    case 'production_order_cost': {
      const order = (i.order ?? {}) as { version?: number; status?: string };
      return [
        ['Order', order.status ? `${label(order.status)} · version ${order.version ?? '–'}` : '–'],
        ['Material facts', many(i.material_facts, 'fact')],
        ['Labor facts', many(i.labor_facts, 'fact')],
        ['Output groups', many(i.output_groups, 'group')],
        ['Work orders', many(i.work_orders, 'work order')],
        ['Machines', many(i.machines, 'machine')],
        ['Rates applied', many(i.rates, 'rate')],
        ['Standard cost', ref(i.standard_cost_id, 'none: no variance vs standard')],
        ['Allocations', many(i.allocations, 'allocation')],
        ['Adjustments', many(i.adjustments, 'adjustment')],
        ['Cost lines', many(i.lines, 'line')],
        ['Policy version', str(i.policy_version) ?? '–'],
      ];
    }
    case 'allocation': {
      const pool = (i.pool ?? {}) as { amount?: string; version?: number };
      const rule = (i.rule ?? {}) as { driver?: string; version?: number };
      return [
        ['Pool amount', str(pool.amount) ?? '–'],
        ['Rule driver', rule.driver ? label(rule.driver) : '–'],
        ['Shares', many(i.shares, 'share')],
      ];
    }
    default:
      return [];
  }
}

function RunDetail({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  const run = useCalculationRun(id);
  const issues = useDataQualityIssues({ run_id: id, limit: 100 });
  const navigate = useNavigate();
  const [raw, setRaw] = useState(false);
  const r = run.data;
  const issueRows = issues.data?.pages.flatMap((p) => p.items) ?? [];
  const subject = r ? (
    r.subject_type === 'production_order' && r.subject_id ? (
      <Anchor
        size="sm"
        onClick={() =>
          void navigate({ to: `/cost-performance/production-costs/${r.subject_id}` } as never)
        }
      >
        {r.subject_label ?? 'order'}
      </Anchor>
    ) : r.subject_type === 'machine_day' && r.subject_id ? (
      <Anchor
        size="sm"
        onClick={() => void navigate({ to: `/cost-performance/machines/${r.subject_id}` } as never)}
      >
        {r.subject_label ?? 'machine'}
      </Anchor>
    ) : (
      `${label(r.subject_type)} ${r.subject_label ?? ''}`
    )
  ) : null;
  return (
    <QueryState isLoading={run.isLoading} error={run.error}>
      {r && (
        <Stack>
          <Group gap="xs">
            <CpBadge status={r.status} />
            <Badge variant="outline" color="gray" size="sm">
              method {r.method_version}
            </Badge>
          </Group>
          {r.error && (
            <Alert color="red" title="The run failed">
              {r.error}
            </Alert>
          )}
          <Facts
            rows={[
              ['Subject', subject],
              ['Plant', r.site_id ? <PlantName key="p" siteId={r.site_id} /> : '–'],
              [
                'Period',
                r.period_start
                  ? `${day(r.period_start)}${r.period_end && r.period_end !== r.period_start ? ` – ${day(r.period_end)}` : ''}`
                  : '–',
              ],
              ['Started', dateTime(r.started_at)],
              ['Completed', r.completed_at ? dateTime(r.completed_at) : '–'],
              ['Reason', r.reason ?? '–'],
              ['Configuration version', String(r.config_version)],
              [
                'Replaces',
                r.supersedes_run_id ? (
                  <Anchor key="s" size="sm" onClick={() => onOpen(r.supersedes_run_id!)}>
                    previous run
                  </Anchor>
                ) : (
                  'nothing (first run)'
                ),
              ],
              [
                'Replaced by',
                r.superseded_by_run_id ? (
                  <Anchor key="b" size="sm" onClick={() => onOpen(r.superseded_by_run_id!)}>
                    newer run
                  </Anchor>
                ) : (
                  'current'
                ),
              ],
            ]}
          />
          {r.status === 'superseded' && !r.superseded_by_run_id && (
            <Text size="xs" c="dimmed">
              The inputs had not changed since the current run, so its results were kept.
            </Text>
          )}
          <div>
            <Title order={5} mb={4}>
              What it was calculated from
            </Title>
            {usedRows(r, issueRows).length > 0 ? (
              <Facts rows={usedRows(r, issueRows)} />
            ) : (
              <Empty>See the raw inputs below.</Empty>
            )}
          </div>
          <div>
            <Title order={5} mb={4}>
              Data quality issues ({r.issue_count})
            </Title>
            <QueryState isLoading={issues.isLoading} error={issues.error}>
              {issueRows.length === 0 ? (
                <Empty>
                  {r.issue_count > 0
                    ? 'A later run of the same subject raised these issues again; see that run.'
                    : 'None.'}
                </Empty>
              ) : (
                <Table fz="xs" aria-label="Issues of the run">
                  <Table.Tbody>
                    {issueRows.map((x) => (
                      <Table.Tr key={x.id}>
                        <Table.Td w={90}>
                          <CpBadge status={x.severity} />
                        </Table.Td>
                        <Table.Td>
                          {x.message}
                          <Text size="xs" c="dimmed">
                            {x.code} · {x.status}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                  </Table.Tbody>
                </Table>
              )}
            </QueryState>
          </div>
          <div>
            <Button size="compact-sm" variant="subtle" onClick={() => setRaw((v) => !v)}>
              {raw ? 'Hide raw inputs' : 'Show raw inputs'}
            </Button>
            {raw && (
              <Code block mt="xs" style={{ maxHeight: 360, overflow: 'auto' }}>
                {JSON.stringify(r.inputs, null, 2)}
              </Code>
            )}
            {r.input_digest && (
              <Text size="xs" c="dimmed" mt={4}>
                Input digest {r.input_digest.slice(0, 16)}… · run {r.id}
              </Text>
            )}
          </div>
        </Stack>
      )}
    </QueryState>
  );
}

/** Drawer of one calculation run; links to the runs it replaced or was replaced by open in place. */
export function RunDrawer({ runId, onClose }: { runId: string | null; onClose: () => void }) {
  // A run reached from the opened one, remembered only while the same run stays opened.
  const [shown, setShown] = useState<{ from: string; id: string } | null>(null);
  const id = shown && shown.from === runId ? shown.id : runId;
  return (
    <Drawer
      opened={runId !== null}
      onClose={() => {
        setShown(null);
        onClose();
      }}
      position="right"
      size="lg"
      title="Calculation run"
    >
      {id && runId && (
        <RunDetail key={id} id={id} onOpen={(next) => setShown({ from: runId, id: next })} />
      )}
    </Drawer>
  );
}
