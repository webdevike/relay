import {
  Alert,
  Badge,
  Button,
  Group,
  PasswordInput,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
} from '@mantine/core'
import {
  IconBrandGithub,
  IconBrandGoogle,
  IconBrandOpenai,
  IconDots,
  IconKey,
  IconRoute,
  IconSparkles,
} from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { LoginProvider, SetupProvider } from '@evaos/contract'
import { invoke } from '../ipc'
import relayIcon from '../assets/brand/relay-icon.png'
import { useSetupRun } from './run'
import './setup.css'

/** The sign-ins most people have, first; every other provider omp lists is under More providers. */
const FEATURED: ReadonlyArray<{ id: string; title: string; help: string; icon: ReactNode }> = [
  { id: 'openai-codex', title: 'ChatGPT / Codex', help: 'Use your ChatGPT account', icon: <IconBrandOpenai size={20} /> },
  { id: 'anthropic', title: 'Claude', help: 'Use your Claude account', icon: <IconSparkles size={20} /> },
  { id: 'google-gemini-cli', title: 'Google Gemini', help: 'Google Cloud Code Assist', icon: <IconBrandGoogle size={20} /> },
  { id: 'github-copilot', title: 'GitHub Copilot', help: 'Use your GitHub account', icon: <IconBrandGithub size={20} /> },
  { id: 'openrouter', title: 'OpenRouter', help: 'Connect your OpenRouter account', icon: <IconRoute size={20} /> },
]

/** `openai` and `anthropic` in detect's list are API keys saved in omp's .env. */
const KEY_PROVIDER: Record<string, string> = { openai: 'OpenAI API key', anthropic: 'Anthropic API key' }

const URL_RE = /https:\/\/\S+/

/**
 * First run, the one screen before the first chat: connect at least one AI account omp can use
 * (omp's own provider list, several allowed), then Continue starts the onboarding chat
 * (onboarding.begin relaunches into the home base, where the chat opens).
 */
export function ConnectScreen() {
  const login = useSetupRun()
  const key = useSetupRun()
  const [providers, setProviders] = useState<LoginProvider[] | null>(null)
  const [connected, setConnected] = useState<string[]>([])
  const [listError, setListError] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [pasted, setPasted] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [filter, setFilter] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [keyProvider, setKeyProvider] = useState<SetupProvider>('openai')
  const [apiKey, setApiKey] = useState('')
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  const load = useCallback(async () => {
    const r = await invoke('setup.providers', {})
    if (r.ok) {
      setProviders(r.value.providers)
      setConnected((cur) => [...new Set([...cur, ...r.value.connected])])
      setListError(null)
    } else setListError(r.error.message)
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const labelOf = (id: string): string =>
    FEATURED.find((f) => f.id === id)?.title ??
    providers?.find((p) => p.id === id)?.label ??
    KEY_PROVIDER[id] ??
    id

  const signIn = async (id: string): Promise<void> => {
    setActive(id)
    setPasted('')
    const out = await login.start({ task: 'ai-login', provider: id })
    if (out.ok) {
      setConnected((cur) => (cur.includes(id) ? cur : [...cur, id]))
      setActive(null)
      void load()
    }
  }
  const saveKey = async (): Promise<void> => {
    const out = await key.start({ task: 'ai-key', provider: keyProvider, key: apiKey.trim() })
    setApiKey('')
    if (out.ok) {
      setConnected((cur) => (cur.includes(keyProvider) ? cur : [...cur, keyProvider]))
      setShowKey(false)
    }
  }
  const begin = async (): Promise<void> => {
    setStarting(true)
    setStartError(null)
    const r = await invoke('onboarding.begin', {})
    if (!r.ok) {
      setStartError(r.error.message)
      setStarting(false)
    }
  }

  const others = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return (providers ?? []).filter(
      (p) =>
        !FEATURED.some((f) => f.id === p.id) &&
        (q === '' || p.id.includes(q) || p.label.toLowerCase().includes(q)),
    )
  }, [providers, filter])

  const url = login.view.status === 'running' ? URL_RE.exec(login.view.line)?.[0] : undefined
  const signing = (id: string): ReactNode =>
    active === id && login.view.status !== 'idle' ? (
      <Stack gap={6} className="eva-connect-flow" data-testid={`connect-flow-${id}`}>
        {login.view.status === 'running' ? (
          <>
            <Text size="sm" c="dimmed">
              {login.view.line || 'Finish signing in in your browser.'}
            </Text>
            {url ? (
              <Group>
                <Button size="xs" variant="default" onClick={() => void invoke('setup.openUrl', { url })}>
                  Open the page
                </Button>
              </Group>
            ) : null}
            <Text size="xs" c="dimmed">
              Asked for a key or a code, or the browser shows a page that cannot connect? Paste the
              key, the code or the whole address here.
            </Text>
            <Group gap="xs" wrap="nowrap">
              <PasswordInput
                style={{ flex: 1 }}
                size="xs"
                placeholder="Key, code or address"
                value={pasted}
                onChange={(e) => setPasted(e.currentTarget.value)}
                autoComplete="off"
                data-testid="connect-paste"
              />
              <Button
                size="xs"
                disabled={pasted.trim() === ''}
                onClick={() =>
                  void login.send(pasted.trim()).then(() => setPasted(''))
                }
                data-testid="connect-paste-submit"
              >
                Send
              </Button>
              <Button size="xs" variant="subtle" onClick={login.cancel}>
                Cancel
              </Button>
            </Group>
          </>
        ) : login.view.status === 'err' ? (
          <Text size="sm" c="red" data-testid="connect-error">
            {login.view.message}
          </Text>
        ) : null}
      </Stack>
    ) : null

  const row = (
    id: string,
    title: string,
    help: string,
    icon: ReactNode,
    action: ReactNode,
    below: ReactNode = null,
  ): ReactNode => (
    <div key={id} className="eva-connect-row" data-testid={`connect-${id}`}>
      <div className="eva-connect-row-main">
        <span className="eva-connect-icon">{icon}</span>
        <span className="eva-settings-label">
          <span className="eva-settings-label-title">{title}</span>
          <span className="eva-settings-label-help">{help}</span>
        </span>
        {action}
      </div>
      {below}
    </div>
  )

  const signInButton = (id: string): ReactNode =>
    connected.includes(id) ? (
      <Badge color="green" variant="light" data-testid={`connect-ok-${id}`}>
        Connected
      </Badge>
    ) : (
      <Button
        size="xs"
        variant="default"
        loading={active === id && login.view.status === 'running'}
        disabled={login.view.status === 'running' && active !== id}
        onClick={() => void signIn(id)}
      >
        Sign in
      </Button>
    )

  return (
    <div className="eva-connect" data-testid="setup-connect">
      <div className="eva-connect-col">
        <img className="eva-connect-logo" src={relayIcon} alt="" />
        <h1 className="eva-connect-title">Connect your agent</h1>
        <Text c="dimmed" size="sm" mb="md">
          Choose an account to get started. You can connect more than one.
        </Text>
        {listError ? (
          <Alert color="red" title="Could not list the providers" mb="sm">
            {listError}
          </Alert>
        ) : null}
        <div className="eva-connect-card">
          {FEATURED.map((f) =>
            row(f.id, f.title, f.help, f.icon, signInButton(f.id), signing(f.id)),
          )}
          {row(
            'api-key',
            'API key',
            'Another provider or your own endpoint',
            <IconKey size={20} />,
            connected.includes('openai') || connected.includes('anthropic') ? (
              <Badge color="green" variant="light">
                Connected
              </Badge>
            ) : (
              <Button size="xs" variant="default" onClick={() => setShowKey((v) => !v)} data-testid="connect-key-toggle">
                Add key
              </Button>
            ),
            showKey ? (
              <Stack gap={6} className="eva-connect-flow">
                <SegmentedControl
                  size="xs"
                  value={keyProvider}
                  onChange={(v) => setKeyProvider(v as SetupProvider)}
                  data={[
                    { value: 'openai', label: 'OpenAI' },
                    { value: 'anthropic', label: 'Anthropic' },
                  ]}
                />
                <Group gap="xs" wrap="nowrap">
                  <PasswordInput
                    style={{ flex: 1 }}
                    size="xs"
                    placeholder="Paste your API key"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.currentTarget.value)}
                    autoComplete="off"
                    data-testid="connect-key"
                  />
                  <Button
                    size="xs"
                    disabled={apiKey.trim() === ''}
                    loading={key.view.status === 'running'}
                    onClick={() => void saveKey()}
                    data-testid="connect-key-save"
                  >
                    Save
                  </Button>
                </Group>
                <Text size="xs" c="dimmed">
                  Other providers take their key under More providers. Stored by omp on this Mac.
                </Text>
                {key.view.status === 'err' ? (
                  <Text size="xs" c="red">
                    {key.view.message}
                  </Text>
                ) : null}
              </Stack>
            ) : null,
          )}
          {row(
            'more',
            'More providers',
            'Cursor, Kimi, Grok, local models and more',
            <IconDots size={20} />,
            <Button size="xs" variant="default" onClick={() => setShowAll((v) => !v)} data-testid="connect-more">
              {showAll ? 'Hide' : 'Browse all'}
            </Button>,
            showAll ? (
              <Stack gap={6} className="eva-connect-flow">
                <TextInput
                  size="xs"
                  placeholder="Search providers"
                  value={filter}
                  onChange={(e) => setFilter(e.currentTarget.value)}
                  data-testid="connect-search"
                />
                <ScrollArea.Autosize mah={260}>
                  {others.map((p) => (
                    <div key={p.id}>
                      <Group justify="space-between" wrap="nowrap" py={4}>
                        <Text size="sm">{p.label}</Text>
                        {signInButton(p.id)}
                      </Group>
                      {signing(p.id)}
                    </div>
                  ))}
                </ScrollArea.Autosize>
              </Stack>
            ) : null,
          )}
        </div>
        {connected.length > 0 ? (
          <Stack gap="xs" mt="md" align="center">
            <Text size="sm" data-testid="connect-connected">
              Connected: {connected.map(labelOf).join(', ')}
            </Text>
            <Button onClick={() => void begin()} loading={starting} data-testid="connect-continue">
              Continue
            </Button>
            {startError ? (
              <Text size="sm" c="red">
                {startError}
              </Text>
            ) : null}
          </Stack>
        ) : null}
        <Text c="dimmed" size="sm" ta="center" mt="md">
          Add another later in Settings.
        </Text>
      </div>
    </div>
  )
}
