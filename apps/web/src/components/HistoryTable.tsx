/** Status-transition history (who changed what, when, from which state, and why). */
import { Table, Text } from '@mantine/core';
import type { StateTransition } from '@mom/contracts';
import { formatDateTime } from '../lib/labels';
import { QueryState } from './QueryState';

export function HistoryTable({
  transitions,
  isLoading,
  error,
  names,
}: {
  transitions?: StateTransition[];
  isLoading: boolean;
  error: unknown;
  /** Display names for entity ids; when given, a "What" column is shown. */
  names?: Map<string, string>;
}) {
  const rows = transitions ?? [];
  return (
    <QueryState isLoading={isLoading} error={error}>
      {rows.length === 0 ? (
        <Text c="dimmed">No history yet.</Text>
      ) : (
        <Table verticalSpacing="xs">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>When</Table.Th>
              {names && <Table.Th>What</Table.Th>}
              <Table.Th>Action</Table.Th>
              <Table.Th>From → to</Table.Th>
              <Table.Th>Reason</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((t) => (
              <Table.Tr key={t.id}>
                <Table.Td>{formatDateTime(t.occurred_at)}</Table.Td>
                {names && <Table.Td>{names.get(t.entity_id) ?? t.entity_type}</Table.Td>}
                <Table.Td>{t.action.replace(/_/g, ' ')}</Table.Td>
                <Table.Td>
                  {(t.from_state ?? '–').replace(/_/g, ' ')} → {t.to_state.replace(/_/g, ' ')}
                </Table.Td>
                <Table.Td>{t.reason ?? ''}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </QueryState>
  );
}
