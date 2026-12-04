/**
 * Lifecycle action buttons. Only actions valid in the current state are shown
 * (the server returns `allowed_actions`). Actions that stop normal use ask for a
 * reason, which is recorded in the audit and state-transition logs.
 */
import { useState } from 'react';
import { Button, Group, Modal, Stack, Text, Textarea } from '@mantine/core';
import { ACTION_LABELS, DESTRUCTIVE_ACTIONS } from '../lib/labels';

interface Props<A extends keyof typeof ACTION_LABELS> {
  actions: readonly A[];
  entityLabel: string;
  disabled?: boolean;
  loading?: boolean;
  onRun: (action: A, reason?: string) => Promise<unknown>;
  size?: 'xs' | 'sm';
  /** Also ask for a reason for these actions (e.g. completing an order short). */
  needsReason?: (action: A) => boolean;
}

export function LifecycleActions<A extends keyof typeof ACTION_LABELS>({
  actions,
  entityLabel,
  disabled,
  loading,
  onRun,
  size = 'sm',
  needsReason,
}: Props<A>) {
  const [pending, setPending] = useState<A | null>(null);
  const [reason, setReason] = useState('');

  if (actions.length === 0) return null;

  const run = async (action: A, withReason?: string) => {
    try {
      await onRun(action, withReason);
      setPending(null);
      setReason('');
    } catch {
      // The caller reports the error; keep the dialog open so the user can retry.
    }
  };

  return (
    <>
      <Group gap="xs" wrap="nowrap">
        {actions.map((action) => {
          const destructive = DESTRUCTIVE_ACTIONS.has(action);
          return (
            <Button
              key={action}
              size={size}
              variant={destructive ? 'light' : 'default'}
              color={destructive ? 'red' : undefined}
              disabled={disabled}
              loading={loading && pending === action}
              onClick={(e) => {
                e.stopPropagation();
                if (destructive || needsReason?.(action)) setPending(action);
                else void run(action);
              }}
            >
              {ACTION_LABELS[action]}
            </Button>
          );
        })}
      </Group>
      <Modal
        opened={pending !== null}
        onClose={() => setPending(null)}
        title={pending ? `${ACTION_LABELS[pending]} ${entityLabel}` : ''}
        centered
      >
        <Stack>
          <Text size="sm" c="dimmed">
            The reason is stored in the audit log with your name.
          </Text>
          <Textarea
            label="Reason"
            placeholder="e.g. Quality hold pending inspection"
            autosize
            minRows={2}
            maxLength={1000}
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            data-autofocus
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button
              color="red"
              loading={loading}
              onClick={() => pending && void run(pending, reason)}
            >
              {pending ? ACTION_LABELS[pending] : ''}
            </Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
