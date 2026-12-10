import { Alert, Anchor, Text } from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import { IN_WORKFLOW_NOTE } from '../lib/approval-engine';

/**
 * Shown on a module approval that Workflow & Approval decides (J §13.1): the module's own
 * decide buttons are hidden and approvers are pointed to their tasks.
 */
export function InWorkflowNote({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate();
  const link = (
    <Anchor size="xs" component="button" onClick={() => void navigate({ to: '/workflow/tasks' })}>
      Open my approval tasks
    </Anchor>
  );
  if (compact) {
    return (
      <Text size="xs" c="dimmed">
        Decided in Workflow & Approval · {link}
      </Text>
    );
  }
  return (
    <Alert color="indigo" variant="light" p="xs">
      <Text size="xs">{IN_WORKFLOW_NOTE}</Text>
      {link}
    </Alert>
  );
}
