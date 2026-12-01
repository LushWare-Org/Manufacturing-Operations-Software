import type { ReactNode } from 'react';
import { Alert, Button, Center, Loader, Stack, Text } from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import { ApiError, describeError } from '../api/client';

/** Loading / error / not-connected states shared by every page. */
export function QueryState({
  isLoading,
  error,
  children,
}: {
  isLoading: boolean;
  error: unknown;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  if (error instanceof ApiError && (error.code === 'NO_SESSION' || error.status === 401)) {
    return (
      <Alert color="orange" title="Not connected">
        <Stack gap="xs" align="flex-start">
          <Text size="sm">Choose a tenant to work with.</Text>
          <Button size="xs" onClick={() => void navigate({ to: '/settings' })}>
            Open settings
          </Button>
        </Stack>
      </Alert>
    );
  }
  if (error) {
    return (
      <Alert color="red" title="Could not load data">
        {describeError(error)}
      </Alert>
    );
  }
  if (isLoading) {
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  }
  return <>{children}</>;
}
