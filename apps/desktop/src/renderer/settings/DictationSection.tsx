import { useEffect, useState } from 'react'
import { Button, Switch } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import type { DictationSettings, DictationStatus } from '@evaos/contract'
import { IS_MAC } from '@evaos/shell-core'
import { invoke, on } from '../ipc'
import { SAVE_ERROR_COPY } from './settings-store'

const ROWS: { key: keyof DictationSettings; title: string; help: string }[] = [
  {
    key: 'fn',
    title: 'Dictate with fn',
    help: 'Hold fn to talk and let go to type it. Double-tap fn to keep listening; tap fn again to finish.',
  },
  {
    key: 'cleanup',
    title: 'Clean up',
    help: 'Adds punctuation, drops filler words and turns spoken lists into lists. Never changes what you said.',
  },
  {
    key: 'autoSubmit',
    title: 'Send after typing',
    help: 'Presses Return once your words are in, so a message goes straight out.',
  },
]

function statusLine(s: DictationStatus): string {
  if (!s.helper) return 'Dictation is not in this build of Relay.'
  if (!s.accessibility) return 'Relay needs Accessibility to hear the fn key and type for you.'
  if (s.microphone !== 'granted') return 'Relay needs the microphone.'
  if (s.model === 'loading')
    return 'Getting the speech model ready. The first time takes about a minute.'
  if (s.model === 'failed')
    return 'The speech model did not load. It tries again on your next dictation.'
  return 'Ready. Speech is recognised on this Mac.'
}

export function DictationSection() {
  const [settings, setSettings] = useState<DictationSettings | null>(null)
  const [status, setStatus] = useState<DictationStatus | null>(null)

  useEffect(() => {
    void invoke('dictation.settings', {}).then((r) => {
      if (r.ok) setSettings(r.value)
    })
    void invoke('dictation.status', {}).then((r) => {
      if (r.ok) setStatus(r.value)
    })
    return on('dictation.statusChanged', setStatus)
  }, [])

  if (!IS_MAC) {
    return (
      <div className="eva-settings-card">
        <div className="eva-settings-row">
          <span className="eva-settings-label">
            <span className="eva-settings-label-title">macOS only</span>
            <span className="eva-settings-label-help">fn-key dictation runs on a Mac.</span>
          </span>
        </div>
      </div>
    )
  }

  const save = (key: keyof DictationSettings, value: boolean): void => {
    if (!settings) return
    const previous = settings
    setSettings({ ...settings, [key]: value })
    void invoke('dictation.save', { [key]: value }).then(
      (r) => {
        if (r.ok) {
          setSettings(r.value)
          return
        }
        setSettings(previous)
        notifications.show({ color: 'red', message: SAVE_ERROR_COPY, autoClose: 8000 })
      },
      () => setSettings(previous),
    )
  }

  const missing =
    status !== null && status.helper && (!status.accessibility || status.microphone !== 'granted')

  return (
    <div className="eva-settings-card">
      {ROWS.map((row) => (
        <label key={row.key} className="eva-settings-row">
          <span className="eva-settings-label">
            <span className="eva-settings-label-title">{row.title}</span>
            <span className="eva-settings-label-help">{row.help}</span>
          </span>
          <Switch
            size="md"
            data-testid={`settings-dictation-${row.key}`}
            aria-label={row.title}
            disabled={settings === null}
            checked={settings?.[row.key] ?? false}
            onChange={(e) => save(row.key, e.currentTarget.checked)}
          />
        </label>
      ))}
      <div className="eva-settings-row">
        <span className="eva-settings-label">
          <span className="eva-settings-label-title">This Mac</span>
          <span className="eva-settings-label-help" data-testid="settings-dictation-status">
            {status ? statusLine(status) : 'Checking.'}
          </span>
          <span className="eva-settings-label-help">
            If fn opens emoji or Apple dictation too, set System Settings &gt; Keyboard &gt; Press
            🌐 key to Do Nothing.
          </span>
        </span>
        {missing ? (
          <Button
            variant="default"
            size="xs"
            onClick={() => {
              void invoke('dictation.requestPermissions', {}).then((r) => {
                if (r.ok) setStatus(r.value)
              })
            }}
          >
            Allow
          </Button>
        ) : null}
      </div>
    </div>
  )
}
