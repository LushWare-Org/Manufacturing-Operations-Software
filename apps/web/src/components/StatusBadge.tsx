import { Badge } from '@mantine/core';
import { STATUS_COLORS } from '../lib/labels';

export function StatusBadge({ status }: { status: keyof typeof STATUS_COLORS }) {
  return (
    <Badge color={STATUS_COLORS[status]} variant="light" radius="sm">
      {status.replace(/_/g, ' ')}
    </Badge>
  );
}
