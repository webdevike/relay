import { createStore, useStore } from 'zustand'
import { notifications } from '@mantine/notifications'
import { DEFAULT_SNAPSHOT_CHANGE, type MarkdownStyle } from '@evaos/contract'
import { invoke } from '../ipc'

export interface SettingsState {
  markdown_style: MarkdownStyle
  show_thinking: boolean
  show_tools: boolean
  harness: Harness
  /** Starred models as `provider/id`, in star order (chat.json `favorite_models`). */
  favorite_models: string[]
  /** Percent of a shared screen that must change before a new snapshot is saved (1-50). */
  meeting_snapshot_change: number
  loaded: boolean
}

export type Harness = 'omp' | 'claude'

export type SettingKey = 'show_thinking' | 'show_tools'

export const SAVE_ERROR_COPY =
  'Could not save your settings. Check that the Relay config folder is writable, then try again.'

export const settingsStore = createStore<SettingsState>(() => ({
  markdown_style: 'classic',
  show_thinking: false,
  show_tools: false,
  harness: 'omp',
  favorite_models: [],
  meeting_snapshot_change: DEFAULT_SNAPSHOT_CHANGE,
  loaded: false,
}))

let started: Promise<void> | null = null

/** Loads chat.json settings once; a failed load keeps the defaults. */
export function startSettings(): Promise<void> {
  started ??= (async () => {
    try {
      const r = await invoke('settings.load', {})
      if (r.ok) {
        settingsStore.setState({
          markdown_style: r.value.markdown_style ?? 'classic',
          show_thinking: r.value.show_thinking,
          show_tools: r.value.show_tools,
          harness: r.value.harness,
          // Older mains (and test mocks) may omit the key.
          favorite_models: Array.isArray(r.value.favorite_models) ? r.value.favorite_models : [],
          meeting_snapshot_change:
            typeof r.value.meeting_snapshot_change === 'number'
              ? r.value.meeting_snapshot_change
              : DEFAULT_SNAPSHOT_CHANGE,
          loaded: true,
        })
        return
      }
    } catch {
      // keep defaults
    }
    settingsStore.setState({ loaded: true })
  })()
  return started
}

type SavedKey =
  'markdown_style' | SettingKey | 'harness' | 'favorite_models' | 'meeting_snapshot_change'

const chains: Record<SavedKey, Promise<void>> = {
  markdown_style: Promise.resolve(),
  show_thinking: Promise.resolve(),
  show_tools: Promise.resolve(),
  harness: Promise.resolve(),
  favorite_models: Promise.resolve(),
  meeting_snapshot_change: Promise.resolve(),
}

function fail(): void {
  notifications.show({ color: 'red', message: SAVE_ERROR_COPY, autoClose: 8000 })
}

/** Optimistic: applies at once, saves in order per key, reverts with a toast on failure. */
export function setSetting(key: SettingKey, value: boolean): Promise<void> {
  return save(key, value)
}

export function setMarkdownStyle(value: MarkdownStyle): Promise<void> {
  return save('markdown_style', value)
}

/** Which harness new chats use. Same optimistic save and rollback as the switches. */
export function setHarness(value: Harness): Promise<void> {
  return save('harness', value)
}

/** The screen-share snapshot threshold in percent. Same optimistic save and rollback. */
export function setSnapshotChange(value: number): Promise<void> {
  return save('meeting_snapshot_change', Math.min(50, Math.max(1, Math.round(value))))
}

/** Stars or unstars a `provider/id` model spec; a new star goes last. Same optimistic save. */
export function toggleFavorite(spec: string): Promise<void> {
  const list = settingsStore.getState().favorite_models
  return save(
    'favorite_models',
    list.includes(spec) ? list.filter((s) => s !== spec) : [...list, spec],
  )
}

function save<K extends SavedKey>(key: K, value: SettingsState[K]): Promise<void> {
  const previous = settingsStore.getState()[key]
  settingsStore.setState({ [key]: value } as Pick<SettingsState, K>)
  const run = async (): Promise<void> => {
    try {
      const r = await invoke('settings.save', { [key]: value })
      if (r.ok) {
        settingsStore.setState({ [key]: r.value[key] } as Pick<SettingsState, K>)
        return
      }
    } catch {
      // fall through to revert
    }
    settingsStore.setState({ [key]: previous } as Pick<SettingsState, K>)
    fail()
  }
  chains[key] = chains[key].then(run, run)
  return chains[key]
}

export function useSettings<T>(selector: (s: SettingsState) => T): T {
  return useStore(settingsStore, selector)
}

/** Test helper. */
export function resetSettingsForTest(): void {
  started = null
  chains.markdown_style = Promise.resolve()
  chains.show_thinking = Promise.resolve()
  chains.show_tools = Promise.resolve()
  chains.harness = Promise.resolve()
  chains.favorite_models = Promise.resolve()
  chains.meeting_snapshot_change = Promise.resolve()
  settingsStore.setState({
    markdown_style: 'classic',
    show_thinking: false,
    show_tools: false,
    harness: 'omp',
    favorite_models: [],
    meeting_snapshot_change: DEFAULT_SNAPSHOT_CHANGE,
    loaded: false,
  })
}
