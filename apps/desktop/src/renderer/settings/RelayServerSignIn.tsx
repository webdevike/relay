import { Anchor, Button, Group, PasswordInput, Text, TextInput } from '@mantine/core'
import { IconCircleCheck } from '@tabler/icons-react'
import { useState } from 'react'
import type { RelayRemoteStatus } from '@evaos/contract'
import { placeOf } from '@evaos/shell-core'
import { invoke } from '../ipc'
import { openPlace } from '../navigation/navigate'
import { useRelayRemote } from '../pages/nav-gate'

/** `https://relay.example.com` as people say it (`relay.example.com`); a legacy `host:port` as is. */
function serverLabel(url: string): string {
  return url.startsWith('https://') ? url.slice('https://'.length) : url
}

type Attempt = { kind: 'idle' } | { kind: 'pending' } | { kind: 'failed'; error: string }

/** Server address, username and password; signs in and keeps the error beside the form. */
function SignInForm({ server: initialServer }: { server: string }) {
  const [server, setServer] = useState(initialServer)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [attempt, setAttempt] = useState<Attempt>({ kind: 'idle' })
  const pending = attempt.kind === 'pending'
  const ready = server.trim() !== '' && username.trim() !== '' && password !== ''
  const submit = async (): Promise<void> => {
    setAttempt({ kind: 'pending' })
    const r = await invoke('relay.remote.login', { url: server, username, password })
    if (r.ok && r.value.ok) {
      setPassword('')
      setAttempt({ kind: 'idle' })
      return
    }
    setAttempt({
      kind: 'failed',
      error: r.ok ? (r.value.ok ? '' : r.value.error) : "Couldn't sign in. Try again.",
    })
  }
  return (
    <form
      className="eva-remote-form"
      data-testid="relay-remote-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready && !pending) void submit()
      }}
    >
      <Text size="sm" fw={500}>
        Sign in to your Relay server
      </Text>
      <TextInput
        size="sm"
        label="Server address"
        placeholder="relay.example.com"
        data-testid="relay-remote-server"
        value={server}
        disabled={pending}
        autoComplete="url"
        spellCheck={false}
        onChange={(e) => setServer(e.currentTarget.value)}
      />
      <TextInput
        size="sm"
        label="Username"
        data-testid="relay-remote-username"
        value={username}
        disabled={pending}
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => setUsername(e.currentTarget.value)}
      />
      <PasswordInput
        size="sm"
        label="Password"
        data-testid="relay-remote-password"
        value={password}
        disabled={pending}
        autoComplete="current-password"
        onChange={(e) => setPassword(e.currentTarget.value)}
      />
      {attempt.kind === 'failed' ? (
        <Text size="sm" c="red" role="alert" data-testid="relay-remote-error">
          {attempt.error}
        </Text>
      ) : null}
      <Group gap="sm" wrap="nowrap">
        <Button
          size="sm"
          type="submit"
          disabled={!ready}
          loading={pending}
          data-testid="relay-remote-sign-in"
        >
          Sign in
        </Button>
        <Anchor
          size="sm"
          c="dimmed"
          component="button"
          type="button"
          onClick={() => openPlace(placeOf('setup'))}
        >
          Set up Relay Host on this Mac instead
        </Anchor>
      </Group>
    </form>
  )
}

function RestartButton() {
  return (
    <Button
      size="sm"
      variant="default"
      data-testid="relay-remote-restart"
      onClick={() => void invoke('relay.remote.restart', {})}
    >
      Restart now
    </Button>
  )
}

function SignedIn({ status, url }: { status: RelayRemoteStatus; url: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="eva-remote-signed-in" data-testid="relay-remote-signed-in">
      <Group gap={6} wrap="nowrap">
        <IconCircleCheck size={16} stroke={1.5} className="eva-remote-ok" aria-hidden />
        <Text size="sm">Signed in to {serverLabel(url)}</Text>
      </Group>
      {status.restartNeeded ? (
        <Text size="sm" c="dimmed">
          Restart Relay to connect to it.
        </Text>
      ) : null}
      <Group gap="sm" wrap="nowrap">
        {status.restartNeeded ? <RestartButton /> : null}
        <Button
          size="sm"
          variant="subtle"
          color="gray"
          loading={busy}
          data-testid="relay-remote-sign-out"
          onClick={() => {
            setBusy(true)
            void invoke('relay.remote.signOut', {}).finally(() => setBusy(false))
          }}
        >
          Sign out
        </Button>
      </Group>
    </div>
  )
}

/**
 * The Relay Host row's sign-in to a Relay server: the form while there is none (and no local host
 * is connected), "Signed in to ..." with Sign out after, and a restart when the server changed.
 */
export function RelayServerSignIn() {
  const status = useRelayRemote((s) => s)
  // Off by default (EVAOS_MANAGED_LOGIN=1 or managed-client.json switch it on).
  if (status === null || !status.loginEnabled) return null
  const { url } = status
  if (url !== null && status.needsSignIn && !status.restartNeeded) {
    return (
      <div className="eva-remote-panel">
        <Text size="sm" data-testid="relay-remote-signed-out-by-server">
          Your Relay server signed this Mac out. Sign in again to reconnect.
        </Text>
        <SignInForm server={serverLabel(url)} />
      </div>
    )
  }
  if (url !== null) {
    return (
      <div className="eva-remote-panel">
        <SignedIn status={status} url={url} />
      </div>
    )
  }
  if (status.restartNeeded) {
    return (
      <div className="eva-remote-panel eva-remote-signed-in" data-testid="relay-remote-signed-out">
        <Text size="sm">Signed out. Restart Relay to finish.</Text>
        <Group gap="sm">
          <RestartButton />
        </Group>
      </div>
    )
  }
  // This Mac's own Relay Host is connected: nothing to sign in to.
  if (status.active === null && status.connected) return null
  return (
    <div className="eva-remote-panel">
      <SignInForm server="" />
    </div>
  )
}
