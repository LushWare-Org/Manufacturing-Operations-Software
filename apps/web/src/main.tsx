import '@mantine/core/styles.css';
import './components/viz.css';
import '@mantine/notifications/styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MantineProvider, createTheme } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { supabaseAuth } from './api/auth';
import { ApiError } from './api/client';
import { signInWithTokens } from './api/session';
import { router } from './router';

const theme = createTheme({ primaryColor: 'blue', defaultRadius: 'md' });

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      // Never retry client errors (permission, validation, not found).
      retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
    },
  },
});

// Email links (invitation, password recovery, sign-up confirmation) carry a session
// in the URL fragment: adopt it before the router decides where to go.
try {
  const fromLink = await supabaseAuth.consumeUrlSession();
  if (fromLink) {
    signInWithTokens(fromLink.tokens, {
      mustSetPassword: fromLink.type === 'recovery' || fromLink.type === 'invite',
    });
  }
} catch {
  // An expired or invalid link: the user simply signs in.
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <Notifications position="top-right" />
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </MantineProvider>
  </StrictMode>,
);
