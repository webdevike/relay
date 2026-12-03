// The floating dictation indicator (main/dictation/index.ts opens it): its own small window over
// every app, click-through, never focused. Theme comes from the saved Relay theme, read again each
// time it appears so it follows light and dark.
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Group, Loader, Paper, Text } from '@mantine/core'
import type { DictationView } from '@evaos/contract'
import '@mantine/core/styles.css'
import '../styles/tokens.css'
import './indicator.css'
import { invoke, on } from '../ipc'
import { parseSavedTheme, seedTheme, ThemeProvider } from '../theme/theme-config'

const BARS = [0.55, 0.85, 1, 0.85, 0.55]

async function loadTheme(): Promise<void> {
  try {
    const r = await invoke('theme.load', {})
    seedTheme(parseSavedTheme(r.ok ? r.value.theme : null))
  } catch {
    seedTheme(undefined)
  }
}

function Level() {
  const [level, setLevel] = useState(0)
  useEffect(() => on('dictation.level', (l) => setLevel(l.value)), [])
  return (
    <span className="relay-dictation-bars" aria-hidden>
      {BARS.map((weight, i) => (
        <span key={i} style={{ height: `${20 + 80 * level * weight}%` }} />
      ))}
    </span>
  )
}

function Indicator() {
  const [view, setView] = useState<DictationView>({ phase: 'hidden' })
  useEffect(() => {
    let shown = false
    void invoke('dictation.view', {}).then((r) => {
      if (!r.ok) return
      shown = r.value.phase !== 'hidden'
      setView(r.value)
    })
    return on('dictation.viewChanged', (next) => {
      if (!shown && next.phase !== 'hidden') void loadTheme()
      shown = next.phase !== 'hidden'
      setView(next)
    })
  }, [])
  if (view.phase === 'hidden') return null
  return (
    <Paper className="relay-dictation" withBorder shadow="sm" radius="xl" role="status">
      <Group gap="xs" wrap="nowrap">
        {view.phase === 'listening' ? <Level /> : null}
        {view.phase === 'working' ? <Loader size={12} color="var(--mantine-color-dimmed)" /> : null}
        <Text size="sm" c={view.phase === 'error' ? 'red' : undefined} truncate>
          {view.phase === 'listening'
            ? view.handsFree
              ? 'Listening · tap fn to finish'
              : 'Listening'
            : view.phase === 'working'
              ? 'Writing'
              : view.message}
        </Text>
      </Group>
    </Paper>
  )
}

void loadTheme().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider>
        <Indicator />
      </ThemeProvider>
    </StrictMode>,
  )
})
