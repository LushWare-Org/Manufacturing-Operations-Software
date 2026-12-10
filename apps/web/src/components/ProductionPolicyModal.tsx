import { useState } from 'react';
import { Alert, Button, Group, Modal, Select, Stack, Switch, Text } from '@mantine/core';
import type { ApprovalEngine, ProductionPolicy } from '@mom/contracts';
import { describeError } from '../api/client';
import { useProductionPolicy, useUpdateProductionPolicy } from '../api/production';
import { ENGINE_HINT, engineOptions } from '../lib/approval-engine';
import { notifySuccess } from '../lib/forms';
import { QueryState } from './QueryState';

/** Production settings: whether releasing an order needs an approval, and who decides it. */
export function ProductionPolicyModal({ onClose }: { onClose: () => void }) {
  const policy = useProductionPolicy();
  return (
    <Modal opened onClose={onClose} title="Order release approval" centered size="lg">
      <QueryState isLoading={policy.isLoading} error={policy.error}>
        {policy.data && <PolicyForm key={policy.data.version} p={policy.data} onClose={onClose} />}
      </QueryState>
    </Modal>
  );
}

function PolicyForm({ p, onClose }: { p: ProductionPolicy; onClose: () => void }) {
  const save = useUpdateProductionPolicy();
  const [required, setRequired] = useState(p.release_requires_approval);
  const [engine, setEngine] = useState<ApprovalEngine>(p.approval_engine);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setError(null);
    try {
      await save.mutateAsync({
        version: p.version,
        body: { release_requires_approval: required, approval_engine: engine },
      });
      notifySuccess('Release approval saved');
      onClose();
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <Stack>
      {error && <Alert color="red">{error}</Alert>}
      <Switch
        label="Releasing a production order needs an approval"
        description="Release then stores a release request; the order is released when it is approved, after its checks run again."
        checked={required}
        onChange={(e) => setRequired(e.currentTarget.checked)}
      />
      <Select
        label="Release requests decided in"
        description={ENGINE_HINT}
        disabled={!required}
        allowDeselect={false}
        data={engineOptions('Production')}
        value={engine}
        onChange={(x) => x && setEngine(x as ApprovalEngine)}
      />
      {required && engine === 'module' && (
        <Text size="xs" c="dimmed">
          Anyone with the release permission in the plant may approve, except the requester.
        </Text>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>
          Cancel
        </Button>
        <Button loading={save.isPending} onClick={() => void go()}>
          Save
        </Button>
      </Group>
    </Stack>
  );
}
