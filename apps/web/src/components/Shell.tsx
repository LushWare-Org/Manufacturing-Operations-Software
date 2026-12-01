import type { ReactNode } from 'react';
import {
  ActionIcon,
  AppShell,
  Badge,
  Burger,
  Group,
  NavLink,
  Text,
  Tooltip,
  useComputedColorScheme,
  useMantineColorScheme,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useSession } from '../api/session';

const NAV = [
  { to: '/items', label: 'Items', hint: 'Item master' },
  { to: '/sites', label: 'Sites', hint: 'Plants and factories' },
  { to: '/settings', label: 'Settings', hint: 'Tenant connection' },
] as const;

export function Shell({ children }: { children: ReactNode }) {
  const [opened, { toggle, close }] = useDisclosure();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const session = useSession();
  const { setColorScheme } = useMantineColorScheme();
  const scheme = useComputedColorScheme('light');

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{ width: 220, breakpoint: 'sm', collapsed: { mobile: !opened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <Text fw={700}>MOM Platform</Text>
          </Group>
          <Group gap="xs" wrap="nowrap">
            {session.tenantId ? (
              <Tooltip label={`Tenant ${session.tenantId}`}>
                <Badge variant="light" visibleFrom="xs">
                  {session.user} · {session.roles}
                </Badge>
              </Tooltip>
            ) : (
              <Badge color="orange" variant="light">
                Not connected
              </Badge>
            )}
            <ActionIcon
              variant="default"
              aria-label="Toggle colour scheme"
              onClick={() => setColorScheme(scheme === 'light' ? 'dark' : 'light')}
            >
              {scheme === 'light' ? '☾' : '☀'}
            </ActionIcon>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            label={item.label}
            description={item.hint}
            active={pathname.startsWith(item.to)}
            onClick={() => {
              void navigate({ to: item.to });
              close();
            }}
          />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  );
}
