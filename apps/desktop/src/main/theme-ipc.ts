import { app, dialog } from 'electron'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { z } from 'zod'
import { SavedThemeSchema, type SavedTheme } from '@evaos/contract'
import type { ConfigStore } from './config-store'
import type { MainContext } from './context'
import { handle } from './ipc/handle'
import type { WriteQueue } from './write-queue'

// theme.json: { config, preset } from the renderer's Texo-style theme, plus app.lastBackground.
const FILE = 'theme.json'
export const DEFAULT_BACKGROUND = '#181817'
/** Theme background pictures live here, copied by content hash (served by relay-media). */
const BACKGROUNDS = 'backgrounds'
const PICTURE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif']

/**
 * Copies a picture into `<configDir>/backgrounds/<sha256 prefix>.<ext>` and answers the copy's
 * path; the same picture twice is one file. Throws for a missing file or a type Chromium can't draw.
 */
export function importBackground(configDir: string, source: string): string {
  const file = source.startsWith('~/') ? path.join(os.homedir(), source.slice(2)) : source
  const ext = path.extname(file).slice(1).toLowerCase()
  if (!path.isAbsolute(file)) throw new Error(`Not an absolute path: ${source}`)
  if (!PICTURE_EXTENSIONS.includes(ext)) {
    throw new Error(`Not a picture Relay can show (${PICTURE_EXTENSIONS.join(', ')}): ${source}`)
  }
  const bytes = fs.readFileSync(file)
  const dir = path.join(configDir, BACKGROUNDS)
  const dest = path.join(
    dir,
    `${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.${ext}`,
  )
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(dest, bytes)
  }
  return dest
}

const AppStateSchema = z.object({ lastBackground: z.unknown().optional() }).passthrough()
const ThemeFileSchema = z.object({ app: AppStateSchema.optional() }).passthrough()
type ThemeFile = z.infer<typeof ThemeFileSchema>

/** A file whose app key is not an object loses only that key, never the rest. */
function readFile(raw: unknown): ThemeFile {
  const parsed = ThemeFileSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const whole = z.object({}).passthrough().safeParse(raw)
  return whole.success ? { ...whole.data, app: undefined } : {}
}

/** The saved preset config, or null when the file holds none (first run, or an older theme format). */
export function loadTheme(config: ConfigStore): { theme: SavedTheme | null } {
  const parsed = SavedThemeSchema.safeParse(config.readJson<unknown>(FILE, {}))
  return { theme: parsed.success ? parsed.data : null }
}

/** Replaces the theme and keeps only app state beside it, so an older format does not linger. */
export function saveTheme(config: ConfigStore, theme: SavedTheme): void {
  const { app: appState } = readFile(config.readForMerge(FILE))
  config.writeJson(FILE, { ...(appState ? { app: appState } : {}), ...theme })
}

export function saveLastBackground(config: ConfigStore, color: string): void {
  const doc = readFile(config.readForMerge(FILE))
  config.writeJson(FILE, { ...doc, app: { ...doc.app, lastBackground: color } })
}

export function readLastBackground(config: ConfigStore): string {
  const color = readFile(config.readJson<unknown>(FILE, {})).app?.lastBackground
  return typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : DEFAULT_BACKGROUND
}

export function registerThemeIpc(ctx: MainContext, queue: WriteQueue): void {
  handle(ctx, 'theme.load', () => loadTheme(ctx.config))
  handle(ctx, 'theme.save', async (theme) => {
    await queue.enqueue(() => saveTheme(ctx.config, theme))
    return {}
  })
  handle(ctx, 'theme.pickBackground', async () => {
    const res = await dialog.showOpenDialog(ctx.win as never, {
      title: 'Choose a background picture',
      buttonLabel: 'Use picture',
      properties: ['openFile'],
      filters: [{ name: 'Pictures', extensions: PICTURE_EXTENSIONS }],
    })
    const file = res.canceled ? undefined : res.filePaths[0]
    return { path: file ? importBackground(ctx.env.configDir, file) : null }
  })
  handle(ctx, 'theme.importBackground', ({ path: source }) => ({
    path: importBackground(ctx.env.configDir, source),
  }))
  handle(ctx, 'app.setBackground', async ({ color }) => {
    if (!ctx.win.isDestroyed()) ctx.win.setBackgroundColor(color)
    if (!ctx.shell.webContents.isDestroyed()) ctx.shell.setBackgroundColor(color)
    await queue.enqueue(() => saveLastBackground(ctx.config, color))
    return {}
  })
  handle(ctx, 'app.quit', () => {
    // After the reply is delivered. The quit guard intercepts before-quit.
    setImmediate(() => app.quit())
    return {}
  })
}
