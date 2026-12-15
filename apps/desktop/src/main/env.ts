import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { REMOTE_FILE, relayConfigDir, type RelayRemote } from './relay/device'
import { ownBuild } from './update/packaged'
import { ownVariant, variantProfile, type VariantProfile } from './variant'

export interface Env {
  evaRoot: string
  ompBin: string
  /**
   * EVAOS_OMP_PROFILES_DIR: omp profiles, one folder per profile (the usage meter's accounts).
   * Live default `~/.omp/profiles`; otherwise the fixture profiles.
   */
  ompProfilesDir: string
  configDir: string
  /** Live default only: the pre-rename folder to move into configDir once. */
  legacyConfigDir: string | null
  sessionsDir: string
  diaExportCmd: string[] | null
  /** `eva` (Isaac's home base, every page) or `starter` (a new user: the pages profile.ts lists). */
  profile: 'eva' | 'starter'
  /** False until the first-run setup wizard finishes (starter only). */
  setupComplete: boolean
  /** The home base folder (same as evaRoot). */
  homeRoot: string
  live: boolean
  /**
   * The one copy Isaac uses day to day: packaged, or EVAOS_STABLE=1 (the supervisor runs it from
   * the stable checkout). Everything else is "Relay Dev" and can never touch the stable app's
   * config folder or CDP port.
   */
  stable: boolean
  instance: 'stable' | 'dev'
  /** RELAY_VARIANT (stamped into a packaged build): `standard` Relay or the side-by-side `fresh`. */
  variant: VariantProfile
  /** EVAOS_BUILD: the build id (short sha) shown in the footer and state.read; null when unset. */
  build: string | null
  e2e: boolean
  /** EVAOS_SHOW_INACTIVE=1: the window shows without taking focus (supervisor restarts). */
  showInactive: boolean
  /** EVAOS_HIDDEN_WINDOW=1: transparent, click-through, never-active window (all test launches). */
  hiddenWindow: boolean
  noMotion: boolean
  repoRoot: string
  habitGateBin: string
  jobRunBin: string
  /** EVAOS_NOW raw ISO 8601 string; null when unset. */
  now: string | null
  habitPhotosDir: string
  /** EVAOS_AGENT_DIR: omp agent dir (session-pins.json, blobs). */
  agentDir: string
  /** EVAOS_CLAUDE_BRIDGE_BIN: Claude harness bridge script. */
  claudeBridgeBin: string
  /** EVAOS_CLAUDE_BIN: claude CLI. */
  claudeBin: string
  /**
   * EVAOS_HERDR_BIN: herdr, which new omp chats start in (like native EvaOS). Live default: herdr
   * on PATH or in the usual install folders; null when there is none, and in dev and tests unless
   * set, so a new chat starts a local omp child.
   */
  herdrBin: string | null
  /**
   * Relay's config folder (serve.json, devices.json) to connect to. EVAOS_RELAY_DIR wins (e2e
   * points it at a fake host); stable live default `$XDG_CONFIG_HOME/relay` or `~/.config/relay`
   * (the phone-link identity belongs to the stable app); null in Relay Dev and tests, where
   * Relay is never connected.
   */
  relayDir: string | null
  /**
   * A Relay Host on another Mac to connect to instead, paired with a PIN: EVAOS_RELAY_REMOTE
   * (`host:port`) wins over `host` in `<configDir>/relay-remote.json`; null for the local host.
   */
  relayRemote: RelayRemote | null
  /**
   * Chrome DevTools Protocol port on 127.0.0.1 so Eva can drive the running app with Playwright.
   * Live default 9339 for the stable app and 9340 for Relay Dev (Dia 9222, eva-browser 9292,
   * Slack 9333, Chrome 9444); EVAOS_CDP_PORT overrides, 0 turns it off; null in tests. Relay Dev
   * may never take 9339.
   */
  cdpPort: number | null
  /**
   * The agent control API (main/agent-control) on a random 127.0.0.1 port, announced in
   * `<configDir>/agent-control.json`. On for the live app; EVAOS_AGENT_CONTROL=1/0 overrides.
   */
  agentControl: boolean
  /**
   * Canvas boards: shared content, not app config. EVAOS_CANVAS_DIR wins; live uses the folder
   * native EvaOS and the canvas skill use; otherwise `<configDir>/canvases`.
   */
  canvasDir: string
  /** Non-live default only: fixture boards copied into canvasDir when it does not exist yet. */
  canvasSeedDir: string | null
  /** Live only: native EvaOS pins, read once when Relay has no canvas pins of its own. */
  nativeCanvasPins: string | null
  /** Live only: native EvaOS's chat.json, read once to seed starred models Relay lacks. */
  nativeChatSettings: string | null
}

export interface ResolveEnvInput {
  env: NodeJS.ProcessEnv
  isPackaged: boolean
  repoRoot: string
  homedir: string
  tmpdir: string
  pid: number
  /** `process.platform` by default; picks the support folder (macOS vs XDG). */
  platform?: NodeJS.Platform
}

const DEFAULT_DIA_CMD = [
  'bun',
  '.omp/tools/browser-cookies.ts',
  '.omp/tools/lib/evaos-signed-in-sites.txt',
  'dia',
]

export interface HomeConfig {
  root: string
  profile: 'eva' | 'starter'
  setupComplete: boolean
  hostName?: string
}

export const HOME_FILE = 'home.json'

function expandHome(p: string, homedir: string): string {
  if (p === '~') return homedir
  return p.startsWith('~/') ? path.join(homedir, p.slice(2)) : p
}

/**
 * `<configDir>/home.json` wins; else ~/Eva when it exists (Isaac, unchanged); else a starter
 * ~/Relay that still needs setup. A malformed file is logged and treated as absent. Without
 * `evaDefaults` (Relay Fresh) ~/Eva is never picked and the starter folder is `starterName`.
 */
export function resolveHome(
  configDir: string,
  homedir: string,
  evaDefaults = true,
  starterName = 'Relay',
): HomeConfig {
  const file = path.join(configDir, HOME_FILE)
  if (fs.existsSync(file)) {
    const raw = readJsonFile<Record<string, unknown>>(file)
    if (
      raw &&
      typeof raw === 'object' &&
      typeof raw.root === 'string' &&
      raw.root !== '' &&
      (raw.profile === 'eva' || raw.profile === 'starter') &&
      typeof raw.setupComplete === 'boolean'
    ) {
      const cfg: HomeConfig = {
        root: path.resolve(expandHome(raw.root, homedir)),
        profile: raw.profile,
        setupComplete: raw.setupComplete,
      }
      if (typeof raw.hostName === 'string') cfg.hostName = raw.hostName
      return cfg
    }
    console.error(`[env] ${file} is malformed; falling back to the default home base`)
  }
  const evaDir = path.join(homedir, 'Eva')
  if (evaDefaults && fs.existsSync(evaDir)) {
    return { root: evaDir, profile: 'eva', setupComplete: true }
  }
  return { root: path.join(homedir, starterName), profile: 'starter', setupComplete: false }
}

/**
 * omp's session folder for a cwd: under home `-<relative path>` (`~/Eva` is `-Eva`), elsewhere
 * `--<absolute path>--`, with path separators and `:` turned into `-`.
 */
export function ompSessionFolderName(root: string, homedir: string): string {
  const sep = /[/\\:]/g
  const rel = path.relative(homedir, root)
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return `-${rel.replace(sep, '-')}`
  }
  return `--${root.replace(/^[/\\]/, '').replace(sep, '-')}--`
}

/** Atomically writes `<configDir>/home.json` (configDir is outside the fs write guard). */
export function writeHome(configDir: string, cfg: HomeConfig): void {
  fs.mkdirSync(configDir, { recursive: true })
  const file = path.join(configDir, HOME_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

function real(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** Mirrors the Rust `binary()` lookup: PATH, then the usual install locations; null when absent. */
function findBin(name: string, env: NodeJS.ProcessEnv, homedir: string): string | null {
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
  dirs.push(path.join(homedir, '.local/bin'), path.join(homedir, '.bun/bin'), '/opt/homebrew/bin')
  for (const d of dirs) {
    const candidate = path.join(d, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      /* keep looking */
    }
  }
  return null
}

function findClaude(env: NodeJS.ProcessEnv, homedir: string): string {
  for (const d of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(d, 'claude')
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      /* keep looking */
    }
  }
  return path.join(homedir, '.local/bin/claude')
}

function parseDiaCmd(raw: string | undefined): string[] | null {
  if (!raw) return DEFAULT_DIA_CMD
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string') && parsed.length > 0) {
      return parsed as string[]
    }
  } catch {
    /* fall through */
  }
  throw new Error('EVAOS_DIA_EXPORT_CMD must be a JSON array of strings')
}

/**
 * Where app config lives: `~/Library/Application Support` on macOS, else the XDG config home
 * (`$XDG_CONFIG_HOME`, default `~/.config`). Relay Host uses the same folders on each OS.
 */
export function supportDirFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: string,
): string {
  if (platform === 'darwin') return path.join(homedir, 'Library/Application Support')
  const xdg = env.XDG_CONFIG_HOME
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(homedir, '.config')
}

/** The stable app's config folder name under the support folder, and Relay Dev's. */
export const STABLE_CONFIG_NAME = 'Relay Desktop'
export const DEV_CONFIG_NAME = 'Relay Dev'
export const STABLE_CDP_PORT = 9339
export const DEV_CDP_PORT = 9340

export function resolveEnv(input: ResolveEnvInput): Env {
  const { env, isPackaged, repoRoot, homedir, tmpdir, pid } = input
  const platform = input.platform ?? process.platform
  const stable = isPackaged || env.EVAOS_STABLE === '1'
  const variant = variantProfile(env.RELAY_VARIANT)
  const hostEnv = variant.hostEnv(homedir)
  // The stable app is always the live app; Relay Dev may opt into live data with EVAOS_LIVE=1.
  const live = stable || env.EVAOS_LIVE === '1'
  const realRoot = path.join(homedir, 'Eva')

  // The app is "Relay"; its folder is "Relay Desktop" because Relay Host already owns "Relay".
  const supportDir = supportDirFor(platform, env, homedir)
  const stableConfigDir = path.join(supportDir, STABLE_CONFIG_NAME)
  const configDir = env.EVAOS_CONFIG_DIR
    ? env.EVAOS_CONFIG_DIR
    : stable
      ? path.join(supportDir, variant.configName)
      : live
        ? path.join(supportDir, DEV_CONFIG_NAME)
        : path.join(tmpdir, `evaos-electron-dev-${pid}`)
  if ((!stable || !variant.evaDefaults) && real(configDir) === real(stableConfigDir)) {
    throw new Error(
      `Refusing to use the stable app's config folder (${stableConfigDir}) from Relay Dev. Only the stable app (EVAOS_STABLE=1) runs there.`,
    )
  }

  // Home base: only a live app reads home.json. An explicit EVAOS_EVA_ROOT is a dev/test
  // override of Isaac's setup and stays the eva profile.
  const home: HomeConfig =
    live && !env.EVAOS_EVA_ROOT
      ? resolveHome(
          configDir,
          homedir,
          variant.evaDefaults,
          variant.evaDefaults ? 'Relay' : 'RelayFresh',
        )
      : { root: realRoot, profile: 'eva', setupComplete: true }
  const evaRoot = env.EVAOS_EVA_ROOT
    ? env.EVAOS_EVA_ROOT
    : live
      ? home.root
      : path.join(repoRoot, 'fixtures/eva-root')
  if ((!live || !variant.evaDefaults) && real(evaRoot) === real(realRoot)) {
    throw new Error(
      `Refusing to use the real Eva root (${realRoot}) in dev or test. Set EVAOS_LIVE=1 to opt in.`,
    )
  }

  const ompBin = env.EVAOS_OMP_BIN
    ? env.EVAOS_OMP_BIN
    : live
      ? (findBin('omp', env, homedir) ?? 'omp')
      : path.join(repoRoot, 'fixtures/fake-omp/fake-omp.mjs')

  const ompProfilesDir = env.EVAOS_OMP_PROFILES_DIR
    ? env.EVAOS_OMP_PROFILES_DIR
    : live
      ? path.join(homedir, '.omp/profiles')
      : path.join(repoRoot, 'fixtures/omp-profiles')

  const herdrBin = env.EVAOS_HERDR_BIN
    ? env.EVAOS_HERDR_BIN
    : live
      ? findBin('herdr', env, homedir)
      : null

  const e2e = env.EVAOS_E2E === '1'
  const relayDir = env.EVAOS_RELAY_DIR
    ? env.EVAOS_RELAY_DIR
    : live && stable && !e2e
      ? (hostEnv.RELAY_CONFIG_DIR ?? relayConfigDir(env, homedir))
      : null
  const sessionsDir = env.EVAOS_SESSIONS_DIR
    ? env.EVAOS_SESSIONS_DIR
    : live
      ? path.join(
          env.PI_CODING_AGENT_DIR || path.join(homedir, '.omp/agent'),
          'sessions',
          ompSessionFolderName(evaRoot, homedir),
        )
      : path.join(repoRoot, 'fixtures/agent/sessions/-fixture')

  // The pre-rename folder only ever existed on macOS.
  const legacyConfigDir =
    stable && variant.evaDefaults && !env.EVAOS_CONFIG_DIR && platform === 'darwin'
      ? path.join(supportDir, 'EvaOS Electron')
      : null

  const cdpPort = parseCdpPort(
    env.EVAOS_CDP_PORT,
    live && !e2e ? (stable ? variant.cdpPort : DEV_CDP_PORT) : null,
  )
  if (!stable && cdpPort === STABLE_CDP_PORT) {
    throw new Error(
      `Refusing CDP port ${STABLE_CDP_PORT} in Relay Dev: it belongs to the stable app. Use ${DEV_CDP_PORT} or another port.`,
    )
  }

  // Native EvaOS keeps boards under its config dir; the canvas skill writes them there.
  const nativeDir = path.join(supportDir, 'EvaOS')
  const nativeCanvasDir = path.join(nativeDir, 'canvases')
  // A starter user has no EvaOS: Relay Host puts their boards in `Relay/canvases` (same path), so
  // canvases made on the host show here. The eva profile keeps the native EvaOS folder.
  const canvasDir = env.EVAOS_CANVAS_DIR
    ? env.EVAOS_CANVAS_DIR
    : live
      ? home.profile === 'starter'
        ? path.join(hostEnv.RELAY_SUPPORT_DIR ?? path.join(supportDir, 'Relay'), 'canvases')
        : nativeCanvasDir
      : path.join(configDir, 'canvases')
  if (!live && real(canvasDir) === real(nativeCanvasDir)) {
    throw new Error(
      `Refusing to use the real canvas folder (${nativeCanvasDir}) in dev or test. Set EVAOS_LIVE=1 to opt in.`,
    )
  }
  const canvasSeedDir =
    !live && !env.EVAOS_CANVAS_DIR ? path.join(repoRoot, 'fixtures/canvases') : null
  // Relay Fresh never reads EvaOS's data.
  const nativeCanvasPins = live && variant.evaDefaults ? path.join(nativeDir, 'canvas.json') : null
  const nativeChatSettings = live && variant.evaDefaults ? path.join(nativeDir, 'chat.json') : null

  const habitGateBin = env.EVAOS_HABIT_GATE_BIN
    ? env.EVAOS_HABIT_GATE_BIN
    : live
      ? path.join(evaRoot, '.omp/tools/habit-gate.ts')
      : path.join(repoRoot, 'fixtures/fake-gate/fake-gate.mjs')

  const jobRunBin = env.EVAOS_JOB_RUN_BIN
    ? env.EVAOS_JOB_RUN_BIN
    : live
      ? path.join(evaRoot, '.omp/tools/job-run.ts')
      : path.join(repoRoot, 'fixtures/fake-job-run/fake-job-run.mjs')

  const habitPhotosDir = env.EVAOS_HABIT_PHOTOS_DIR
    ? env.EVAOS_HABIT_PHOTOS_DIR
    : live
      ? variant.evaDefaults
        ? path.join(homedir, '.config/eva/habit-photos')
        : path.join(configDir, 'habit-photos')
      : path.join(tmpdir, 'evaos-fake-gate/photos')

  const agentDir = env.EVAOS_AGENT_DIR
    ? env.EVAOS_AGENT_DIR
    : live
      ? sharedAgentDir(env.PI_CODING_AGENT_DIR, homedir)
      : path.join(repoRoot, 'fixtures/agent')

  const fakeBridge = path.join(repoRoot, 'fixtures/fake-claude-bridge/fake-bridge.mjs')
  const claudeBridgeBin = env.EVAOS_CLAUDE_BRIDGE_BIN
    ? env.EVAOS_CLAUDE_BRIDGE_BIN
    : live
      ? path.join(evaRoot, '.claude/bridge/session.ts')
      : fakeBridge
  const claudeBin = env.EVAOS_CLAUDE_BIN
    ? env.EVAOS_CLAUDE_BIN
    : live
      ? findClaude(env, homedir)
      : fakeBridge

  const now = env.EVAOS_NOW ? env.EVAOS_NOW : null
  if (now !== null && !Number.isFinite(Date.parse(now))) {
    throw new Error('EVAOS_NOW must be an ISO 8601 date-time')
  }
  const profile = home.profile
  const setupComplete = home.setupComplete
  const homeRoot = evaRoot

  return {
    habitGateBin,
    jobRunBin,
    now,
    habitPhotosDir,
    agentDir,
    claudeBridgeBin,
    claudeBin,
    herdrBin,
    relayDir,
    relayRemote: parseRelayRemote(
      env.EVAOS_RELAY_REMOTE ||
        readJsonFile<{ host?: unknown }>(path.join(configDir, REMOTE_FILE))?.host,
    ),
    evaRoot,
    profile,
    setupComplete,
    homeRoot,
    ompBin,
    ompProfilesDir,
    configDir,
    legacyConfigDir,
    sessionsDir,
    diaExportCmd: parseDiaCmd(env.EVAOS_DIA_EXPORT_CMD),
    live,
    stable,
    instance: stable ? 'stable' : 'dev',
    variant,
    build: env.EVAOS_BUILD ? env.EVAOS_BUILD : null,
    e2e,
    showInactive: env.EVAOS_SHOW_INACTIVE === '1',
    hiddenWindow: env.EVAOS_HIDDEN_WINDOW === '1',
    noMotion: env.EVAOS_NO_MOTION === '1',
    canvasDir,
    canvasSeedDir,
    nativeCanvasPins,
    nativeChatSettings,
    repoRoot,
    cdpPort,
    agentControl: env.EVAOS_AGENT_CONTROL ? env.EVAOS_AGENT_CONTROL === '1' : live,
  }
}

/**
 * omp's shared agent dir (`~/.omp/agent`): the app's config, integrations and pins. Relay is
 * often launched from an omp shell that exported a named profile's dir
 * (`~/.omp/profiles/<p>/agent`); that profile is the shell's, not the app's, so it maps back
 * to the omp home's own agent dir.
 */
export function sharedAgentDir(fromEnv: string | undefined, homedir: string): string {
  if (!fromEnv) return path.join(homedir, '.omp/agent')
  const parent = path.dirname(fromEnv)
  const profiles = path.dirname(parent)
  if (path.basename(fromEnv) === 'agent' && path.basename(profiles) === 'profiles') {
    return path.join(path.dirname(profiles), 'agent')
  }
  return fromEnv
}

/** `host:port` as mobile's `parseManualHost` takes it (IPv6 bracketed); throws when unusable. */
export function parseRelayRemote(raw: unknown): RelayRemote | null {
  if (raw === undefined || raw === '') return null
  const match =
    typeof raw === 'string' ? /^\s*(\[[0-9a-f:]+\]|[^\s:[\]]+):(\d{1,5})\s*$/i.exec(raw) : null
  const port = Number(match?.[2])
  if (!match || port < 1 || port > 65535) {
    throw new Error(`The Relay remote host must be host:port, got ${String(raw)}`)
  }
  const host = match[1]!
  return { host: host.startsWith('[') ? host.slice(1, -1) : host, port }
}

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

function parseCdpPort(raw: string | undefined, fallback: number | null): number | null {
  if (raw === undefined || raw === '') return fallback
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`EVAOS_CDP_PORT must be a port number, got ${raw}`)
  }
  return port === 0 ? null : port
}

export function loadEnv(app: { isPackaged: boolean; getAppPath(): string }): Env {
  // A packaged app carries its build in package.json (`relayBuild`, stamped by the deploy).
  const build = process.env.EVAOS_BUILD ?? (app.isPackaged ? ownBuild(app.getAppPath()) : null)
  const variant =
    process.env.RELAY_VARIANT ?? (app.isPackaged ? ownVariant(app.getAppPath()) : null)
  if (variant) process.env.RELAY_VARIANT = variant
  // A variant's own Relay Host env goes to every child (setup scripts, the host, fallbacks that
  // read RELAY_CONFIG_DIR), so nothing it starts finds the standard host's folders.
  Object.assign(process.env, variantProfile(variant ?? undefined).hostEnv(os.homedir()))
  return resolveEnv({
    env: build ? { ...process.env, EVAOS_BUILD: build } : process.env,
    isPackaged: app.isPackaged,
    repoRoot: path.resolve(app.getAppPath(), '../..'),
    homedir: os.homedir(),
    tmpdir: os.tmpdir(),
    pid: process.pid,
  })
}
