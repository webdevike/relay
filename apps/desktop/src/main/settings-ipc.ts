import * as fs from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_SNAPSHOT_CHANGE, MarkdownStyleSchema, type MarkdownStyle } from '@evaos/contract'
import type { ConfigStore } from './config-store'
import type { MainContext } from './context'
import { handle } from './ipc/handle'
import type { WriteQueue } from './write-queue'

/** Where the Rust app keeps these keys. */
const CHAT_FILE = 'chat.json'
/** Older EvaOS Electron builds wrote here; still read as a fallback, never written. */
const LEGACY_FILE = 'settings.json'

export interface ChatSettings {
  markdown_style: MarkdownStyle
  show_thinking: boolean
  show_tools: boolean
  harness: 'omp' | 'claude'
  /** Starred models as `provider/id`, in star order; shared with native EvaOS. */
  favorite_models: string[]
  /** Percent (1-50) of the 256-bit screen hash that must differ before a new screen-share snapshot is saved. */
  meeting_snapshot_change: number
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function readFile(config: ConfigStore, name: string): Record<string, unknown> {
  const v = config.readJson<unknown>(name, {})
  return isRecord(v) ? v : {}
}

function pickBool(key: string, files: Record<string, unknown>[], dflt: boolean): boolean {
  for (const f of files) if (typeof f[key] === 'boolean') return f[key]
  return dflt
}

/** The snapshot threshold, rounded and clamped to 1-50; the default when missing or not a number. */
function pickSnapshotChange(files: Record<string, unknown>[]): number {
  const v = files.map((f) => f['meeting_snapshot_change']).find((x) => typeof x === 'number')
  if (v === undefined || !Number.isFinite(v)) return DEFAULT_SNAPSHOT_CHANGE
  return Math.min(50, Math.max(1, Math.round(v)))
}

export function loadSettings(config: ConfigStore): ChatSettings {
  const files = [readFile(config, CHAT_FILE), readFile(config, LEGACY_FILE)]
  let harness: ChatSettings['harness'] = 'omp'
  for (const f of files) {
    if (f['harness'] === 'omp' || f['harness'] === 'claude') {
      harness = f['harness']
      break
    }
  }
  const favorites = files.map((f) => f['favorite_models']).find(Array.isArray) ?? []
  return {
    markdown_style: MarkdownStyleSchema.safeParse(files[0]?.['markdown_style']).data ?? 'classic',
    show_thinking: pickBool('show_thinking', files, false),
    show_tools: pickBool('show_tools', files, false),
    harness,
    favorite_models: favorites.filter((s): s is string => typeof s === 'string'),
    meeting_snapshot_change: pickSnapshotChange(files),
  }
}

/** One read-modify-write of chat.json: only the patched keys change, unknown keys survive. */
export function saveSettings(config: ConfigStore, patch: Partial<ChatSettings>): ChatSettings {
  const existing = config.readForMerge(CHAT_FILE)
  config.writeJson(CHAT_FILE, { ...existing, ...patch })
  return loadSettings(config)
}

/**
 * Once: when chat.json has no `favorite_models` key, copies native EvaOS's starred models from its
 * chat.json (`nativeFile`, read only). An existing key, even an empty list, is left alone.
 */
export function seedFavorites(config: ConfigStore, nativeFile: string | null): void {
  if (!nativeFile || 'favorite_models' in config.readForMerge(CHAT_FILE)) return
  let native: unknown
  try {
    native = JSON.parse(fs.readFileSync(nativeFile, 'utf8'))
  } catch {
    return
  }
  const list = isRecord(native) ? native['favorite_models'] : undefined
  if (!Array.isArray(list)) return
  saveSettings(config, {
    favorite_models: list.filter((s): s is string => typeof s === 'string'),
  })
}

function exists(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export interface SettingsIpc {
  /** Calls `cb` with the saved settings after every successful settings.save; answers an unsubscribe. */
  onSaved(cb: (s: ChatSettings) => void): () => void
}

export function registerSettingsIpc(ctx: MainContext, queue: WriteQueue): SettingsIpc {
  const listeners = new Set<(s: ChatSettings) => void>()
  // Before any load or save is served, so the first load already sees the seed.
  try {
    seedFavorites(ctx.config, ctx.env.nativeChatSettings)
  } catch (e) {
    console.warn('[settings] could not seed starred models', e)
  }
  handle(ctx, 'settings.load', () => loadSettings(ctx.config))
  handle(ctx, 'settings.save', async (patch) => {
    const saved = await queue.enqueue(() => saveSettings(ctx.config, patch))
    for (const cb of listeners) cb(saved)
    return saved
  })
  handle(ctx, 'chat.harnessStatus', () => ({
    // A bare command name resolves through PATH at spawn time.
    omp: path.isAbsolute(ctx.env.ompBin) ? exists(ctx.env.ompBin) : true,
    claude: exists(ctx.env.claudeBin) && exists(ctx.env.claudeBridgeBin),
  }))
  return {
    onSaved(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
}
