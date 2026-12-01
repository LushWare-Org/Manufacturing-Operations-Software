import { Button, Stack, Text, Title } from '@mantine/core';
import {
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  useNavigate,
} from '@tanstack/react-router';
import { Shell } from './components/Shell';
import { ItemDetailPage } from './pages/ItemDetailPage';
import { ItemsPage } from './pages/ItemsPage';
import { SettingsPage } from './pages/SettingsPage';
import { SitesPage } from './pages/SitesPage';

function NotFound() {
  const navigate = useNavigate();
  return (
    <Stack align="flex-start">
      <Title order={2}>Page not found</Title>
      <Text c="dimmed">The page you opened does not exist.</Text>
      <Button onClick={() => void navigate({ to: '/items' })}>Go to items</Button>
    </Stack>
  );
}

const root = createRootRoute({
  component: () => (
    <Shell>
      <Outlet />
    </Shell>
  ),
  notFoundComponent: NotFound,
});

const index = createRoute({
  getParentRoute: () => root,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: '/items' });
  },
});
const items = createRoute({ getParentRoute: () => root, path: '/items', component: ItemsPage });
const item = createRoute({
  getParentRoute: () => root,
  path: '/items/$itemId',
  component: ItemDetailPage,
});
const sites = createRoute({ getParentRoute: () => root, path: '/sites', component: SitesPage });
const settings = createRoute({
  getParentRoute: () => root,
  path: '/settings',
  component: SettingsPage,
});

export const router = createRouter({
  routeTree: root.addChildren([index, items, item, sites, settings]),
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
