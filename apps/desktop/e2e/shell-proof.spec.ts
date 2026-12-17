import * as fs from 'node:fs'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { pickScheme } from './helpers/appearance'
import { startStaticServer, type StaticServer } from './helpers/static-server'
import { proofShot } from './helpers/proofShot'
import { openPage, viewVisible } from './helpers/web'

type G = {
  __evaosTest: {
    win: { setContentSize(w: number, h: number): void }
  }
}
type Snap = {
  active: number
  list: Array<{ id: number; page: string; pinned: boolean; title: string }>
}
type Shell = {
  __evaosShell: {
    tabs(): Snap
    openPlace(p: string, n?: boolean, extra?: { settingsSection: string }): void
  }
}

// Fixed scheme so System appearance is deterministic; the fixture opens on a chat.
test.use({ colorScheme: 'dark', startOnChat: true })

let server: StaticServer
test.beforeAll(async () => {
  server = await startStaticServer()
})
test.afterAll(async () => {
  await server.close()
})

const sel = (id: string): string => `[data-testid=${id}]`
const PHASE = { phase: 'phase-2' }

async function size(app: ElectronApplication, shell: Page, w: number, h: number): Promise<void> {
  await app.evaluate(
    (_e, [ww, hh]) => (globalThis as unknown as G).__evaosTest.win.setContentSize(ww!, hh!),
    [w, h],
  )
  await expect.poll(() => shell.evaluate(() => window.innerWidth)).toBe(w)
  await expect.poll(() => shell.evaluate(() => window.innerHeight)).toBe(h)
  // Layout settled: the card rects stop moving.
  let last = ''
  await expect
    .poll(
      async () => {
        const now = JSON.stringify([await box(shell, 'main-card'), await box(shell, 'tool-pane')])
        const same = now === last
        last = now
        return same
      },
      { intervals: [150] },
    )
    .toBe(true)
}

async function box(shell: Page, id: string) {
  const b = await shell
    .locator(id === 'tool-pane' ? '[data-pane-kind=tool]' : sel(id))
    .first()
    .boundingBox()
  if (!b) throw new Error(`no box for ${id}`)
  return b
}

/** The page opened before each test: a web page tab in the tool pane beside the chat. */
let pageId = ''
async function loadPage(shell: Page, app: ElectronApplication): Promise<void> {
  pageId = await openPage(shell, server.url('/a.html'), 'Page A')
  await expect.poll(() => viewVisible(app, pageId)).toBe(true)
}

const resolved = (shell: Page) => expect(shell.locator('html'))
const tabs = (shell: Page): Promise<Snap> =>
  shell.evaluate(() => (window as unknown as Shell).__evaosShell.tabs())
async function finish(app: ElectronApplication, shell: Page, name: string): Promise<void> {
  const file = await proofShot(app, shell, name, PHASE)
  expect(fs.existsSync(file)).toBe(true)
  expect(fs.statSync(file).size).toBeGreaterThan(5_000)
}

test.beforeEach(async ({ app, shell }) => {
  await size(app, shell, 1280, 800)
  await loadPage(shell, app)
})

test('shell-dark-1280x800', async ({ app, shell }) => {
  await pickScheme(shell, 'dark')
  await resolved(shell).toHaveAttribute('data-resolved', 'dark')
  await expect(shell.locator(sel('shell'))).toHaveAttribute('data-sidebar-state', 'open')
  expect((await box(shell, 'sidebar')).width).toBe(272)
  // The default tool pane takes about a third of the room right of the sidebar.
  const tool = await box(shell, 'tool-pane')
  const main = await box(shell, 'main-card')
  expect(Math.abs(tool.width / (tool.width + main.width) - 0.34)).toBeLessThan(0.01)
  await finish(app, shell, 'shell-dark-1280x800')
})

test('shell-light-1280x800', async ({ app, shell }) => {
  await pickScheme(shell, 'light')
  await resolved(shell).toHaveAttribute('data-resolved', 'light')
  await finish(app, shell, 'shell-light-1280x800')
})

for (const mode of ['dark', 'light'] as const) {
  test(`shell-folded-${mode}-820x720`, async ({ app, shell }) => {
    await pickScheme(shell, mode)
    await resolved(shell).toHaveAttribute('data-resolved', mode)
    await size(app, shell, 820, 720)
    await expect(shell.locator(sel('shell'))).toHaveAttribute('data-sidebar-state', 'folded')
    const tool = await box(shell, 'tool-pane')
    const main = await box(shell, 'main-card')
    // In the smallest window both panes keep their smallest widths (chat 480, tool pane 240)
    // beside the assistant rail.
    expect(tool.width).toBeGreaterThanOrEqual(240)
    expect(main.width).toBeGreaterThanOrEqual(480)
    expect(Math.round(tool.x + tool.width)).toBe(820 - 8)
    expect(main.x + main.width).toBeLessThanOrEqual(tool.x)
    await finish(app, shell, `shell-folded-${mode}-820x720`)
  })

  test(`shell-wide-${mode}-1440x900`, async ({ app, shell }) => {
    await pickScheme(shell, mode)
    await resolved(shell).toHaveAttribute('data-resolved', mode)
    await size(app, shell, 1440, 900)
    await expect(shell.locator(sel('shell'))).toHaveAttribute('data-sidebar-state', 'open')
    expect((await box(shell, 'sidebar')).width).toBe(272)
    const tool = await box(shell, 'tool-pane')
    const main = await box(shell, 'main-card')
    expect(Math.abs(tool.width / (tool.width + main.width) - 0.34)).toBeLessThan(0.01)
    // Sub-pixel layout: the 8px gap between the cards may measure a pixel off.
    expect(Math.abs(main.x + main.width + 8 - tool.x)).toBeLessThanOrEqual(1)
    expect(Math.round(tool.x + tool.width)).toBe(1440 - 8)
    await finish(app, shell, `shell-wide-${mode}-1440x900`)
  })
}

/** The id of the tab in front. */
const frontId = async (shell: Page): Promise<number> => {
  const t = await tabs(shell)
  return t.list[t.active]!.id
}

test('tabs-pinned-menu', async ({ app, shell }) => {
  // The first chat's tab, pinned, is a shortcut in every workspace.
  const first = await frontId(shell)
  await shell.locator(sel(`tab-${first}`)).click({ button: 'right' })
  await shell.locator(sel('tab-menu-pin')).click()
  await expect(shell.locator(sel(`tab-pinned-${first}`))).toBeVisible()
  await expect(shell.locator(sel(`tab-close-${first}`))).toHaveCount(0)
  expect((await tabs(shell)).list.find((t) => t.id === first)?.pinned).toBe(true)
  // Two new chats, each its own workspace: the pin stays, the first chat's page does not. An
  // empty new chat closes when left, so the tab count stays at the pin plus the chat in front.
  const start = (await tabs(shell)).list.length
  let prev = first
  for (let i = 0; i < 2; i++) {
    await shell.locator(sel('tab-new')).click()
    await shell.locator(sel('pane-add-new-chat-p1')).click()
    await expect.poll(() => frontId(shell)).not.toBe(prev)
    prev = await frontId(shell)
    await expect.poll(async () => (await tabs(shell)).list.length).toBe(start + 1)
    await expect(shell.locator(sel(`tab-pinned-${first}`))).toBeVisible()
  }
  await expect.poll(() => viewVisible(app, pageId)).toBe(false)
  const now = await frontId(shell)
  expect(now).not.toBe(first)
  await shell.locator(sel(`tab-${now}`)).click({ button: 'right' })
  await expect(shell.locator(sel('tab-menu'))).toBeVisible()
  await expect(shell.locator(sel('tab-menu-close-others'))).toBeVisible()
  await finish(app, shell, 'tabs-pinned-menu')
})

test('sidebar-subpage-settings', async ({ app, shell }) => {
  await shell.locator(sel('nav-setting')).click()
  const sb = shell.locator(sel('sidebar'))
  await expect(sb).toHaveAttribute('data-sidebar-level', 'settings')
  await expect(shell.locator(sel('sidebar-back'))).toBeVisible()
  // Theme, Assistants, Chat, Files, Links, Notifications, Meetings, Dictation, Connections, Usage,
  // About, Changelog (Setup is for starter hosts only).
  await expect(shell.locator('[data-testid^=settings-item-]')).toHaveCount(12)
  await expect
    .poll(() =>
      shell
        .locator(sel('sidebar-back'))
        .boundingBox()
        .then((b) => b?.x ?? -1),
    )
    .toBeGreaterThanOrEqual(0)
  await expect
    .poll(
      async () =>
        (await shell.locator('[data-testid^=settings-item-]').first().boundingBox())?.x ?? -1,
    )
    .toBeGreaterThanOrEqual(0)
  await finish(app, shell, 'sidebar-subpage-settings')
})

test('sidebar-subpage-chats', async ({ app, shell }) => {
  await shell.locator(sel('nav-chat')).click()
  await expect(shell.locator(sel('sidebar'))).toHaveAttribute('data-sidebar-level', 'chats')
  const search = shell.locator(sel('sidebar-sub-search'))
  await search.click()
  await shell.keyboard.type('plan')
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('plan')
  await expect(shell.locator(sel('sidebar-sub-empty'))).toBeVisible()
  await finish(app, shell, 'sidebar-subpage-chats')
})

test('settings-chat', async ({ app, shell }) => {
  await shell.evaluate(() =>
    (window as unknown as Shell).__evaosShell.openPlace('settings', false, {
      settingsSection: 'Chat',
    }),
  )
  await expect(shell.locator(sel('settings-chat'))).toBeVisible()
  await expect(shell.locator(sel('settings-show-thinking'))).not.toBeChecked()
  await expect(shell.locator(sel('settings-show-tools'))).not.toBeChecked()
  await finish(app, shell, 'settings-chat')
})

test('settings-theme-light', async ({ app, shell }) => {
  await shell.evaluate(() =>
    (window as unknown as Shell).__evaosShell.openPlace('settings', false, {
      settingsSection: 'Theme',
    }),
  )
  await expect(shell.locator(sel('settings-theme'))).toBeVisible()
  const toggle = shell.getByTestId('theme-color-scheme')
  if ((await toggle.getAttribute('data-scheme')) !== 'light') await toggle.click()
  await resolved(shell).toHaveAttribute('data-resolved', 'light')
  await expect(toggle).toHaveAttribute('data-scheme', 'light')
  await finish(app, shell, 'settings-theme-light')
})

test('appearance-live-switch', async ({ app, shell }) => {
  await pickScheme(shell, 'dark')
  await resolved(shell).toHaveAttribute('data-resolved', 'dark')
  await expect(shell.locator('style[data-mantine-disable-transition]')).toHaveCount(0)
  // Counted inside the shell only: portals on body (a hover tooltip whose open delay ends
  // mid-switch on a loaded machine, nightly 2026-12-13) come and go on their own.
  const before = await shell.evaluate(() => {
    ;(window as unknown as { __sb: Element | null }).__sb =
      document.querySelector('[data-testid=sidebar]')
    return {
      count: document.querySelectorAll('[data-testid=shell] *').length,
      bg: getComputedStyle(document.body).backgroundColor,
    }
  })
  await pickScheme(shell, 'light')
  await resolved(shell).toHaveAttribute('data-resolved', 'light')
  // Mantine inserts a transient transition-disabling style tag during a scheme switch.
  await expect(shell.locator('style[data-mantine-disable-transition]')).toHaveCount(0)
  const after = await shell.evaluate(() => ({
    same:
      (window as unknown as { __sb: Element }).__sb ===
        document.querySelector('[data-testid=sidebar]') &&
      (window as unknown as { __sb: Element }).__sb.isConnected,
    count: document.querySelectorAll('[data-testid=shell] *').length,
    bg: getComputedStyle(document.body).backgroundColor,
  }))
  expect(after.same).toBe(true)
  expect(after.count).toBe(before.count)
  expect(after.bg).not.toBe(before.bg)
  await finish(app, shell, 'appearance-live-switch')
})
