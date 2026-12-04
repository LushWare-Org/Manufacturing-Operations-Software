/** People: members and their roles (organization-wide or per plant), and invitations. */
import { useEffect, useState } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Group,
  Modal,
  Select,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
  Tooltip,
} from '@mantine/core';
import type { Member, Role } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { useSites } from '../api/hooks';
import {
  useCreateInvitation,
  useInvitations,
  useMemberAction,
  useMembers,
  useRevokeInvitation,
  useRoles,
  useSetMemberRoles,
} from '../api/platform';
import { LifecycleActions } from '../components/LifecycleActions';
import { QueryState } from '../components/QueryState';
import { StatusBadge } from '../components/StatusBadge';
import { notifyError, notifySuccess } from '../lib/forms';
import { formatDateTime } from '../lib/labels';

interface Assignment {
  role_id: string;
  site_id: string | null;
}

function useSiteLabel() {
  const sites = useSites();
  return (id: string | null) =>
    id ? (sites.data?.find((s) => s.id === id)?.code ?? 'plant') : 'All plants';
}

function RoleScopePicker({
  roles,
  value,
  onChange,
}: {
  roles: Role[];
  value: Assignment;
  onChange: (v: Assignment) => void;
}) {
  const sites = useSites();
  const role = roles.find((r) => r.id === value.role_id);
  return (
    <Group grow align="flex-end">
      <Select
        label="Role"
        data={roles.map((r) => ({ value: r.id, label: r.name }))}
        value={value.role_id || null}
        onChange={(v) =>
          onChange({ role_id: v ?? '', site_id: role?.code === 'owner' ? null : value.site_id })
        }
      />
      <Select
        label="Scope"
        disabled={role?.code === 'owner'}
        data={[
          { value: '', label: 'All plants' },
          ...(sites.data ?? []).map((s) => ({ value: s.id, label: `${s.code} · ${s.name}` })),
        ]}
        value={value.site_id ?? ''}
        onChange={(v) => onChange({ ...value, site_id: v || null })}
      />
    </Group>
  );
}

function RolesModal({ member, onClose }: { member: Member | null; onClose: () => void }) {
  const roles = useRoles();
  const save = useSetMemberRoles();
  const siteLabel = useSiteLabel();
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [adding, setAdding] = useState<Assignment>({ role_id: '', site_id: null });

  useEffect(() => {
    setAssignments(member?.roles.map((r) => ({ role_id: r.role_id, site_id: r.site_id })) ?? []);
    setAdding({ role_id: '', site_id: null });
  }, [member]);

  const name = (id: string) => roles.data?.find((r) => r.id === id)?.name ?? 'Role';
  const submit = async () => {
    if (!member) return;
    try {
      await save.mutateAsync({ member, assignments });
      notifySuccess('Roles saved');
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Modal
      opened={member !== null}
      onClose={onClose}
      title={`Roles of ${member?.full_name || member?.email}`}
      size="lg"
      centered
    >
      <Stack>
        {assignments.length === 0 && (
          <Text c="dimmed">No roles: this member can sign in but see nothing.</Text>
        )}
        {assignments.map((a, i) => (
          <Group key={`${a.role_id}|${a.site_id}`} justify="space-between">
            <Text>
              {name(a.role_id)}{' '}
              <Text span c="dimmed">
                · {siteLabel(a.site_id)}
              </Text>
            </Text>
            <ActionIcon
              variant="subtle"
              color="red"
              aria-label="Remove role"
              onClick={() => setAssignments(assignments.filter((_, j) => j !== i))}
            >
              ✕
            </ActionIcon>
          </Group>
        ))}
        <RoleScopePicker roles={roles.data ?? []} value={adding} onChange={setAdding} />
        <Group justify="space-between">
          <Button
            variant="light"
            disabled={!adding.role_id}
            onClick={() => {
              if (
                !assignments.some(
                  (a) => a.role_id === adding.role_id && a.site_id === adding.site_id,
                )
              ) {
                setAssignments([...assignments, adding]);
              }
              setAdding({ role_id: '', site_id: null });
            }}
          >
            Add role
          </Button>
          <Group>
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={() => void submit()} loading={save.isPending}>
              Save roles
            </Button>
          </Group>
        </Group>
        <Text size="xs" c="dimmed">
          You can only grant roles whose permissions you hold yourself. Only owners can grant the
          Owner role.
        </Text>
      </Stack>
    </Modal>
  );
}

function InviteModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const roles = useRoles();
  const invite = useCreateInvitation();
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [scope, setScope] = useState<Assignment>({ role_id: '', site_id: null });
  useEffect(() => {
    if (opened) {
      setEmail('');
      setMessage('');
      setScope({ role_id: '', site_id: null });
    }
  }, [opened]);

  const submit = async () => {
    try {
      await invite.mutateAsync({
        email,
        role_id: scope.role_id,
        site_id: scope.site_id,
        message: message || null,
      });
      notifySuccess(`Invitation sent to ${email}`);
      onClose();
    } catch (error) {
      notifyError(describeError(error));
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Invite someone" centered>
      <Stack>
        <TextInput
          label="Email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          data-autofocus
        />
        <RoleScopePicker roles={roles.data ?? []} value={scope} onChange={setScope} />
        <Textarea
          label="Message (optional)"
          autosize
          minRows={2}
          value={message}
          onChange={(e) => setMessage(e.currentTarget.value)}
        />
        <Text size="xs" c="dimmed">
          Only the person who signs in with this email address can accept. Invitations expire after
          7 days.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => void submit()}
            loading={invite.isPending}
            disabled={!email.includes('@') || !scope.role_id}
          >
            Send invitation
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function MembersTab() {
  const access = useAccess();
  const members = useMembers();
  const act = useMemberAction();
  const siteLabel = useSiteLabel();
  const [editing, setEditing] = useState<Member | null>(null);
  const me = access.grant?.member_id;

  const run = async (
    member: Member,
    action: Member['allowed_actions'][number],
    reason?: string,
  ) => {
    try {
      await act.mutateAsync({ member, action, reason });
      notifySuccess(`${member.full_name || member.email}: ${action} done`);
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };

  return (
    <QueryState isLoading={members.isLoading} error={members.error}>
      <Table.ScrollContainer minWidth={720}>
        <Table striped verticalSpacing="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Roles</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Joined</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {members.data?.map((m) => (
              <Table.Tr key={m.id}>
                <Table.Td>
                  <Text fw={500}>
                    {m.full_name || m.email}{' '}
                    {m.id === me && (
                      <Badge size="xs" variant="light">
                        You
                      </Badge>
                    )}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {m.email}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <Group gap={4}>
                    {m.roles.map((r) => (
                      <Badge key={`${r.role_id}|${r.site_id}`} variant="outline" radius="sm">
                        {r.role_name}
                        {r.site_id ? ` · ${siteLabel(r.site_id)}` : ''}
                      </Badge>
                    ))}
                  </Group>
                </Table.Td>
                <Table.Td>
                  <StatusBadge status={m.status} />
                </Table.Td>
                <Table.Td>{formatDateTime(m.joined_at)}</Table.Td>
                <Table.Td>
                  {m.id !== me && (
                    <Group gap="xs" justify="flex-end" wrap="nowrap">
                      {access.can('organization.role.assign') && m.status !== 'removed' && (
                        <Button size="xs" variant="default" onClick={() => setEditing(m)}>
                          Roles
                        </Button>
                      )}
                      <LifecycleActions
                        size="xs"
                        entityLabel={m.full_name || m.email}
                        actions={m.allowed_actions.filter((a) =>
                          access.can(
                            a === 'remove'
                              ? 'organization.member.remove'
                              : 'organization.member.update',
                          ),
                        )}
                        loading={act.isPending}
                        onRun={(name, reason) => run(m, name, reason)}
                      />
                    </Group>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      <RolesModal member={editing} onClose={() => setEditing(null)} />
    </QueryState>
  );
}

function InvitationsTab() {
  const access = useAccess();
  const invitations = useInvitations();
  const revoke = useRevokeInvitation();
  const siteLabel = useSiteLabel();
  return (
    <QueryState isLoading={invitations.isLoading} error={invitations.error}>
      {invitations.data?.length === 0 ? (
        <Text c="dimmed">No invitations yet.</Text>
      ) : (
        <Table.ScrollContainer minWidth={640}>
          <Table striped verticalSpacing="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Email</Table.Th>
                <Table.Th>Role</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th>Expires</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {invitations.data?.map((inv) => (
                <Table.Tr key={inv.id}>
                  <Table.Td>{inv.email}</Table.Td>
                  <Table.Td>
                    {inv.role_name} · {siteLabel(inv.site_id)}
                  </Table.Td>
                  <Table.Td>
                    <StatusBadge status={inv.status} />
                  </Table.Td>
                  <Table.Td>{formatDateTime(inv.expires_at)}</Table.Td>
                  <Table.Td>
                    {inv.status === 'pending' && access.can('organization.member.invite') && (
                      <Tooltip label="The link stops working immediately">
                        <Button
                          size="xs"
                          variant="light"
                          color="red"
                          loading={revoke.isPending}
                          onClick={() =>
                            void revoke.mutateAsync(inv.id).then(
                              () => notifySuccess('Invitation revoked'),
                              (e: unknown) => notifyError(describeError(e)),
                            )
                          }
                        >
                          Revoke
                        </Button>
                      </Tooltip>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </QueryState>
  );
}

export function MembersPage() {
  const access = useAccess();
  const [inviting, setInviting] = useState(false);
  return (
    <Stack>
      <Group justify="space-between">
        <div>
          <Title order={2}>People</Title>
          <Text c="dimmed" size="sm">
            Members of this organization, their roles, and pending invitations.
          </Text>
        </div>
        {access.can('organization.member.invite') && (
          <Button onClick={() => setInviting(true)}>Invite</Button>
        )}
      </Group>
      <Tabs defaultValue="members">
        <Tabs.List>
          <Tabs.Tab value="members">Members</Tabs.Tab>
          <Tabs.Tab value="invitations">Invitations</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="members" pt="md">
          <MembersTab />
        </Tabs.Panel>
        <Tabs.Panel value="invitations" pt="md">
          <InvitationsTab />
        </Tabs.Panel>
      </Tabs>
      <InviteModal opened={inviting} onClose={() => setInviting(false)} />
    </Stack>
  );
}
