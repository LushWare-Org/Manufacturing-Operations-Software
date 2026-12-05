/** The signed-in user's profile, notifications, and the organization's audit log. */
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Code,
  Group,
  Paper,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import type { AuditRecord } from '@mom/contracts';
import { describeError } from '../api/client';
import {
  useAudit,
  useImageUpload,
  useMarkNotificationsRead,
  useNotifications,
  useProfile,
  useUpdateProfile,
} from '../api/platform';
import { ImagePicker, MAX_IMAGE_BYTES } from '../components/FormParts';
import { QueryState } from '../components/QueryState';
import { notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime } from '../lib/labels';
import {
  LOCALES,
  colorSchemeOf,
  localeLabel,
  type ColorSchemePreference,
} from '../lib/preferences';

export function ProfilePage() {
  const profile = useProfile();
  const update = useUpdateProfile();
  const upload = useImageUpload('avatar');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [timeZone, setTimeZone] = useState<string | null>(null);
  const [locale, setLocale] = useState('en');
  const [colorScheme, setColorScheme] = useState<ColorSchemePreference>('auto');
  useEffect(() => {
    if (!profile.data) return;
    setFullName(profile.data.full_name);
    setPhone(profile.data.phone ?? '');
    setTimeZone(profile.data.time_zone);
    setLocale(profile.data.locale);
    setColorScheme(colorSchemeOf(profile.data));
  }, [profile.data]);

  const localeOptions = (LOCALES.includes(locale) ? LOCALES : [locale, ...LOCALES]).map((code) => ({
    value: code,
    label: `${localeLabel(code)} (${code})`,
  }));

  const save = async () => {
    try {
      await update.mutateAsync({
        // A name can't be cleared once set, but a missing one must not block other settings.
        ...(fullName.trim() ? { full_name: fullName.trim() } : {}),
        phone: phone || null,
        time_zone: timeZone,
        locale,
        // Keep preference keys this screen doesn't edit.
        preferences: { ...profile.data?.preferences, color_scheme: colorScheme },
      });
      notifySuccess('Profile saved');
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  const changeAvatar = async (file: File) => {
    if (file.size > MAX_IMAGE_BYTES) return notifyError('The image is larger than 5 MB');
    try {
      const path = await upload.mutateAsync(file);
      await update.mutateAsync({ avatar_path: path });
      notifySuccess('Picture updated');
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Stack maw={640}>
      <Title order={2}>My profile</Title>
      <QueryState isLoading={profile.isLoading} error={profile.error}>
        {profile.data && (
          <Stack>
            <ImagePicker
              url={profile.data.avatar_url}
              label="Picture"
              loading={upload.isPending}
              onPick={(f) => void changeAvatar(f)}
            />
            <TextInput
              label="Email"
              value={profile.data.email}
              disabled
              description="Managed by your sign-in account"
            />
            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <TextInput
                label="Full name"
                description={
                  fullName.trim() ? undefined : 'Add your name so colleagues recognise you'
                }
                value={fullName}
                onChange={(e) => setFullName(e.currentTarget.value)}
              />
              <TextInput
                label="Phone"
                value={phone}
                onChange={(e) => setPhone(e.currentTarget.value)}
              />
              <Select
                label="Time zone"
                data={Intl.supportedValuesOf('timeZone')}
                searchable
                clearable
                value={timeZone}
                onChange={setTimeZone}
              />
              <Select
                label="Language and formats"
                description="Used for dates and numbers"
                data={localeOptions}
                searchable
                allowDeselect={false}
                value={locale}
                onChange={(v) => v && setLocale(v)}
              />
            </SimpleGrid>
            <Stack gap={4}>
              <Text size="sm" fw={500}>
                Appearance
              </Text>
              <SegmentedControl
                w="fit-content"
                value={colorScheme}
                onChange={(v) => setColorScheme(v as ColorSchemePreference)}
                data={[
                  { value: 'auto', label: 'System' },
                  { value: 'light', label: 'Light' },
                  { value: 'dark', label: 'Dark' },
                ]}
              />
            </Stack>
            <Group justify="flex-end">
              <Button onClick={() => void save()} loading={update.isPending}>
                Save
              </Button>
            </Group>
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

export function NotificationsPage() {
  const notifications = useNotifications();
  const markRead = useMarkNotificationsRead();
  return (
    <Stack maw={760}>
      <Group justify="space-between">
        <Title order={2}>Notifications</Title>
        {(notifications.data?.unread_count ?? 0) > 0 && (
          <Button
            variant="default"
            onClick={() => markRead.mutate(undefined)}
            loading={markRead.isPending}
          >
            Mark all as read
          </Button>
        )}
      </Group>
      <QueryState isLoading={notifications.isLoading} error={notifications.error}>
        {notifications.data?.items.length === 0 ? (
          <Text c="dimmed">Nothing yet.</Text>
        ) : (
          <Stack gap="xs">
            {notifications.data?.items.map((n) => (
              <Paper
                key={n.id}
                withBorder
                p="sm"
                style={{ opacity: n.read_at ? 0.65 : 1, cursor: n.read_at ? 'default' : 'pointer' }}
                onClick={() => !n.read_at && markRead.mutate(n.id)}
              >
                <Group justify="space-between" wrap="nowrap">
                  <div>
                    <Text fw={n.read_at ? 400 : 600}>{n.title}</Text>
                    {n.body && <Text size="sm">{n.body}</Text>}
                  </div>
                  <Text size="xs" c="dimmed">
                    {formatDateTime(n.created_at)}
                  </Text>
                </Group>
              </Paper>
            ))}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

const RESOURCE_TYPES = ['Tenant', 'Site', 'Department', 'Member', 'Invitation', 'Role', 'Document'];

function Changes({ record }: { record: AuditRecord }) {
  const changes = Object.entries(record.changes ?? {});
  if (record.status === 'rejected') {
    return (
      <Text size="xs" c="red">
        {String((record.error as { code?: string } | null)?.code ?? 'rejected')}
      </Text>
    );
  }
  if (changes.length === 0)
    return (
      <Text size="xs" c="dimmed">
        —
      </Text>
    );
  return (
    <Stack gap={2}>
      {changes.slice(0, 4).map(([field, { from, to }]) => (
        <Text key={field} size="xs">
          <Code>{field}</Code> {JSON.stringify(from)} → {JSON.stringify(to)}
        </Text>
      ))}
      {changes.length > 4 && (
        <Text size="xs" c="dimmed">
          +{changes.length - 4} more
        </Text>
      )}
    </Stack>
  );
}

export function AuditPage() {
  const [resourceType, setResourceType] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const audit = useAudit({ resourceType, status });
  const rows = audit.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Stack>
      <div>
        <Title order={2}>Audit log</Title>
        <Text c="dimmed" size="sm">
          Every change and every refused attempt, with who, when and what changed. Read-only.
        </Text>
      </div>
      <Group>
        <Select
          placeholder="All resources"
          data={RESOURCE_TYPES}
          value={resourceType}
          onChange={setResourceType}
          clearable
        />
        <Select
          placeholder="All outcomes"
          data={[
            { value: 'executed', label: 'Executed' },
            { value: 'rejected', label: 'Rejected' },
          ]}
          value={status}
          onChange={setStatus}
          clearable
        />
      </Group>
      <QueryState isLoading={audit.isLoading} error={audit.error}>
        <Table.ScrollContainer minWidth={860}>
          <Table striped verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Who</Table.Th>
                <Table.Th>Action</Table.Th>
                <Table.Th>Resource</Table.Th>
                <Table.Th>Changes</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td>{formatDateTime(r.recorded_at)}</Table.Td>
                  <Table.Td>{String(r.actor.name ?? r.actor.id ?? '')}</Table.Td>
                  <Table.Td>
                    <Group gap={4} wrap="nowrap">
                      <Text size="sm">{r.command_type.split('.')[1] ?? r.command_type}</Text>
                      {r.status === 'rejected' && (
                        <Badge size="xs" color="red" variant="light">
                          refused
                        </Badge>
                      )}
                    </Group>
                    {r.reason && (
                      <Text size="xs" c="dimmed">
                        “{r.reason}”
                      </Text>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm">{r.resource_type ?? '—'}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Changes record={r} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
        {audit.hasNextPage && (
          <Button
            variant="default"
            onClick={() => void audit.fetchNextPage()}
            loading={audit.isFetchingNextPage}
          >
            Load more
          </Button>
        )}
      </QueryState>
    </Stack>
  );
}
