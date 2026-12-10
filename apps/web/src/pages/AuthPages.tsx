/** Sign in / sign up / forgot password, and choosing a new password from an email link. */
import { useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Group,
  Paper,
  PasswordInput,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import { IconLogo } from '../components/Icons';
import { supabaseAuth, supabaseConfigured } from '../api/auth';
import { getSession, setSession, signInDev, signInWithTokens, useSession } from '../api/session';
import { notifySuccess } from '../lib/forms';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="auth-bg">
      <Paper withBorder p={36} radius="xl" className="auth-card">
        <Stack gap="lg">
          <Group gap="sm" wrap="nowrap">
            <span className="shell-logo">
              <IconLogo size={20} />
            </span>
            <div>
              <div className="shell-brand-name">MOM Platform</div>
              <div className="shell-brand-sub">Manufacturing operations</div>
            </div>
          </Group>
          <Title order={2}>{title}</Title>
          {children}
        </Stack>
      </Paper>
    </div>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong';
}

function SupabaseSignIn() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<string | null>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const signIn = () =>
    run(async () => {
      signInWithTokens(await supabaseAuth.signIn(email.trim(), password));
      await navigate({ to: '/organizations' });
    });

  const signUp = () =>
    run(async () => {
      if (password.length < MIN_PASSWORD)
        throw new Error(`Use at least ${MIN_PASSWORD} characters`);
      const tokens = await supabaseAuth.signUp(email.trim(), password, fullName.trim());
      if (tokens) {
        signInWithTokens(tokens);
        await navigate({ to: '/organizations' });
      } else {
        setInfo('Check your email to confirm your address, then sign in.');
        setTab('sign-in');
      }
    });

  const reset = () =>
    run(async () => {
      if (!EMAIL.test(email.trim())) throw new Error('Enter your email address first');
      await supabaseAuth.sendPasswordReset(email.trim());
      setInfo('If an account exists for this email, a reset link is on its way.');
    });

  return (
    <Tabs value={tab} onChange={setTab}>
      <Tabs.List grow mb="md">
        <Tabs.Tab value="sign-in">Sign in</Tabs.Tab>
        <Tabs.Tab value="sign-up">Create account</Tabs.Tab>
      </Tabs.List>
      <Stack
        component="form"
        onSubmit={(e) => {
          e.preventDefault();
          void (tab === 'sign-in' ? signIn() : signUp());
        }}
      >
        {info && <Alert color="teal">{info}</Alert>}
        {error && <Alert color="red">{error}</Alert>}
        {tab === 'sign-up' && (
          <TextInput
            label="Full name"
            value={fullName}
            onChange={(e) => setFullName(e.currentTarget.value)}
            autoComplete="name"
          />
        )}
        <TextInput
          label="Email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          autoComplete="email"
          data-autofocus
        />
        <PasswordInput
          label="Password"
          required
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          autoComplete={tab === 'sign-in' ? 'current-password' : 'new-password'}
        />
        <Button type="submit" loading={busy}>
          {tab === 'sign-in' ? 'Sign in' : 'Create account'}
        </Button>
        {tab === 'sign-in' && (
          <Anchor component="button" type="button" size="sm" onClick={() => void reset()}>
            Forgot your password?
          </Anchor>
        )}
      </Stack>
    </Tabs>
  );
}

/** Local development: services run with MOM_AUTH_MODE=dev and trust these headers. */
function DevSignIn() {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const valid = name.trim() !== '' && EMAIL.test(email.trim());
  return (
    <Stack
      component="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        signInDev(name, email);
        void navigate({ to: '/organizations' });
      }}
    >
      <Alert color="orange" title="Development sign-in">
        Supabase Auth is not configured (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY). The services
        must run with MOM_AUTH_MODE=dev. Never use this mode in production.
      </Alert>
      <TextInput
        label="Name"
        value={name}
        onChange={(e) => setName(e.currentTarget.value)}
        data-autofocus
      />
      <TextInput
        label="Email"
        description="Your identity: invitations are matched on it"
        value={email}
        onChange={(e) => setEmail(e.currentTarget.value)}
      />
      <Button type="submit" disabled={!valid}>
        Continue
      </Button>
    </Stack>
  );
}

export function SignInPage() {
  return <Frame title="Welcome">{supabaseConfigured ? <SupabaseSignIn /> : <DevSignIn />}</Frame>;
}

/** After a recovery or invitation link: choose a password. */
export function ResetPasswordPage() {
  const navigate = useNavigate();
  const session = useSession();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!session.user || session.mode !== 'supabase') {
    return (
      <Frame title="Reset password">
        <Text size="sm">
          This page opens from the link in your password-reset email. The link may have expired.
        </Text>
        <Button variant="default" onClick={() => void navigate({ to: '/sign-in' })}>
          Back to sign in
        </Button>
      </Frame>
    );
  }

  const submit = async () => {
    setError(null);
    if (password.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters`);
    if (password !== confirm) return setError('The passwords do not match');
    setBusy(true);
    try {
      await supabaseAuth.updatePassword(getSession().accessToken ?? '', password);
      setSession({ mustSetPassword: false });
      notifySuccess('Password saved');
      await navigate({ to: '/organizations' });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame title="Choose a password">
      <Stack
        component="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Text size="sm" c="dimmed">
          Signed in as {session.user.email}
        </Text>
        {error && <Alert color="red">{error}</Alert>}
        <PasswordInput
          label="New password"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          autoComplete="new-password"
          data-autofocus
        />
        <PasswordInput
          label="Repeat password"
          value={confirm}
          onChange={(e) => setConfirm(e.currentTarget.value)}
          autoComplete="new-password"
        />
        <Button type="submit" loading={busy}>
          Save password
        </Button>
      </Stack>
    </Frame>
  );
}
