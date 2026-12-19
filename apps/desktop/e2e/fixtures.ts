import {
  test as base,
  expect,
  _electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  APP_DIR,
  EVA_FIXTURE_ROOT,
  FAKE_CLAUDE_BRIDGE,
  FAKE_GATE,
  FAKE_JOB_RUN,
  FAKE_OMP,
  SESSIONS_FIXTURE_DIR,
} from './helpers/paths'

interface Fixtures {
  launchEnv: Record<string, string>
  startOnChat: boolean
  /**
   * Tool panes show as the panel toggle opens them; an empty one (a new chat's) gets Files from its
   * launcher, so Files is right of the chat. false: none (a new chat is a workspace of its own and
   * starts with just the pinned tabs).
   */
  toolPanes: boolean
  configDir: string
  app: ElectronApplication
  shell: Page
  rendererErrors: string[]
}

/** Never inherit EVAOS_* from the test process: a spec must not launch the app in live mode by accident. */
export function buildLaunchEnv(
  configDir: string,
  launchEnv: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('EVAOS_')) env[k] = v
  }
  Object.assign(env, {
    EVAOS_E2E: '1',
    EVAOS_CONFIG_DIR: configDir,
    EVAOS_EVA_ROOT: EVA_FIXTURE_ROOT,
    EVAOS_OMP_BIN: FAKE_OMP,
    EVAOS_SESSIONS_DIR: SESSIONS_FIXTURE_DIR,
    // Phase 3: every launch runs the unlocked fake gate with per-test state, so no spec sees a gate overlay.
    EVAOS_HABIT_GATE_BIN: FAKE_GATE,
    EVAOS_JOB_RUN_BIN: FAKE_JOB_RUN,
    FAKE_GATE_STATE: path.join(configDir, 'fake-gate.json'),
    FAKE_GATE_PHOTOS: path.join(configDir, 'habit-photos'),
    EVAOS_HABIT_PHOTOS_DIR: path.join(configDir, 'habit-photos'),
    // Phase 4: no spec can start a real Claude run.
    EVAOS_CLAUDE_BRIDGE_BIN: FAKE_CLAUDE_BRIDGE,
    EVAOS_CLAUDE_BIN: FAKE_CLAUDE_BRIDGE,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    ...launchEnv,
    // Last, so no spec can make a test window visible over Isaac's work.
    EVAOS_HIDDEN_WINDOW: '1',
  })
  return env
}

/**
 * Chromium's switch that keeps a test app off the Mac's speakers: tests run on Isaac's Mac Mini and
 * must never make a sound there (a voice sample played out loud from a hidden instance, 2026-12-18).
 */
export const MUTE_AUDIO = '--mute-audio'

/**
 * `recordVideo`: Playwright records the window (still hidden) into that dir as webm. Silent twice
 * over: `--mute-audio`, and every web contents (now and later) muted.
 */
export async function launchApp(
  configDir: string,
  launchEnv: Record<string, string> = {},
  recordVideo?: { dir: string; size?: { width: number; height: number } },
): Promise<ElectronApplication> {
  const app = await _electron.launch({
    args: ['.', MUTE_AUDIO],
    cwd: APP_DIR,
    env: buildLaunchEnv(configDir, launchEnv),
    ...(recordVideo ? { recordVideo } : {}),
  })
  await app.evaluate(({ app: electronApp, webContents }) => {
    for (const w of webContents.getAllWebContents()) w.setAudioMuted(true)
    electronApp.on('web-contents-created', (_event, w) => w.setAudioMuted(true))
  })
  return app
}

/**
 * Shows the tool panes the way Isaac does: the panel toggle brings back the workspace's tool tabs,
 * or with none opens an empty pane listing what it opens (dock/AddMenu PaneLauncher), where he
 * picks Files.
 */
export async function showToolPanes(page: Page): Promise<void> {
  type Hooks = { __evaosShell: { setPanel(open: boolean): void } }
  await page.evaluate(() => (window as unknown as Hooks).__evaosShell.setPanel(true))
  const tab = page.locator('[data-pane-kind=tool] [data-pane-tab]').first()
  const launcher = page.locator('[data-testid^=pane-launcher-]')
  await expect(tab.or(launcher)).toBeVisible()
  if (await launcher.isVisible())
    await launcher.locator('[data-testid^=pane-launch-tool-files-]').click()
  await expect(tab).toBeVisible()
}

export const test = base.extend<Fixtures>({
  launchEnv: [{}, { option: true }],
  startOnChat: [true, { option: true }],
  toolPanes: [true, { option: true }],
  configDir: async ({}, use, testInfo) => {
    // Per-worker prefix: parallel workers never share a config dir (or a path to confuse by hand).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `evaos-e2e-w${testInfo.parallelIndex}-`))
    await use(dir)
    // Retries: something the app started can still be writing here as it exits, and rm then races
    // it with ENOTEMPTY on a loaded Mac (memory-setup, nightly 2026-11-29).
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  },
  app: async ({ configDir, launchEnv }, use) => {
    const app = await launchApp(configDir, launchEnv)
    await use(app)
    await app.close()
  },
  rendererErrors: async ({}, use) => {
    await use([])
  },
  shell: async ({ app, rendererErrors, startOnChat, toolPanes }, use) => {
    const page = await app.firstWindow()
    page.on('pageerror', (e) => rendererErrors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') rendererErrors.push(`console: ${m.text()}`)
    })
    await page.waitForSelector('[data-testid=rail]')
    await page.waitForFunction(() =>
      Boolean((window as unknown as { __evaosShell?: unknown }).__evaosShell),
    )
    type Hooks = { __evaosShell: { openChat(): void; setPanel(open: boolean): void } }
    await page.waitForSelector('[data-pane-kind=app]', { state: 'attached' })
    if (startOnChat) {
      // A new chat is a workspace of its own: it starts with just the pinned tabs.
      await page.evaluate(() => (window as unknown as Hooks).__evaosShell.openChat())
      await page.waitForSelector('[data-testid=chat-pane]', { state: 'visible' })
    }
    // Tool panes (Files right of a new chat), or none.
    if (toolPanes) await showToolPanes(page)
    else {
      await page.evaluate(() => (window as unknown as Hooks).__evaosShell.setPanel(false))
      await page.waitForSelector('[data-pane-kind=tool]', { state: 'hidden' })
    }
    await use(page)
    // A spec that quits the app itself (quit lifecycle) leaves nothing to ask.
    const mainErrors = await app
      .evaluate(
        () =>
          (globalThis as unknown as { __evaosTest?: { errors: string[] } }).__evaosTest?.errors ??
          [],
      )
      .catch(() => [] as string[])
    expect(rendererErrors, 'renderer console errors').toEqual([])
    expect(mainErrors, 'main-side console errors').toEqual([])
  },
})

export { expect }
