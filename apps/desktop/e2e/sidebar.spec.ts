import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { pickScheme } from './helpers/appearance'
import { startStaticServer, type StaticServer } from './helpers/static-server'

type Snap = {
  active: number
  list: Array<{ id: number; page: string; pinned: boolean; title: string }>
}
type Shell = { __evaosShell: { tabs(): Snap; openPlace(p: string, n?: boolean): void } }

test.use({ startOnChat: false, colorScheme: 'dark' })

let server: StaticServer
test.beforeAll(async () => {
  server = await startStaticServer()
})
test.afterAll(async () => {
  await server.close()
})

const tabs = (shell: Page): Promise<Snap> =>
  shell.evaluate(() => (window as unknown as Shell).__evaosShell.tabs())
const sel = (id: string): string => `[data-testid=${id}]`
const level = (shell: Page): Promise<string | null> =>
  shell.locator(sel('sidebar')).getAttribute('data-sidebar-level')

test('nav rows and counts come from the fixture root', { tag: '@smoke' }, async ({ shell }) => {
  const ids = await shell.$$eval('[data-testid=sidebar-main] [data-testid^="nav-"]', (els) =>
    els.map((e) => e.getAttribute('data-testid')),
  )
  // Fixture runs have no Relay, so Dashboards holds only the built-in Overview.
  expect(ids).toEqual([
    'nav-board',
    'nav-chat',
    'nav-rooms',
    'nav-skills',
    'nav-canvas',
    'nav-studio',
    'nav-feed',
    'nav-reviews',
    'nav-test-bench',
    'nav-jobs',
    'nav-habits',
    'nav-meetings',
    'nav-dashboard',
    'nav-setting',
    'nav-usage',
  ])
  await expect(shell.locator(sel('nav-dashboard'))).toHaveAttribute('data-active', 'true')
  await expect(shell.locator(sel('count-jobs'))).toHaveText('1')
})

test('plain click replaces, cmd-click opens beside, pinned opens another', async ({ shell }) => {
  await shell.locator(sel('nav-habits')).click()
  await expect.poll(async () => (await tabs(shell)).list.map((t) => t.title)).toEqual(['Habits'])
  await expect(shell.locator(sel('nav-habits'))).toHaveAttribute('data-active', 'true')
  await expect(shell.locator(sel('nav-dashboard'))).not.toHaveAttribute('data-active', 'true')

  // Cmd opens the page in the background as a page tab beside, not as another app tab.
  await shell.locator(sel('nav-dashboard')).click({ modifiers: ['Meta'] })
  await expect(shell.locator('[data-testid="pane-tab-view:page:dashboard"]')).toBeVisible()
  expect((await tabs(shell)).list.map((t) => t.title)).toEqual(['Habits'])

  const first = (await tabs(shell)).list[0]!
  await shell.locator(`[data-testid=tab-${first.id}]`).click({ button: 'right' })
  await shell.locator(sel('tab-menu-pin')).click()
  await shell.locator(`[data-testid=tab-pinned-${first.id}]`).click()
  await expect.poll(async () => (await tabs(shell)).active).toBe(0)
  // A pinned tab is never taken along: Jobs opens a tab of its own.
  await shell.locator(sel('nav-jobs')).click()
  await expect.poll(async () => (await tabs(shell)).list.length).toBe(2)
  const list = (await tabs(shell)).list
  expect(list[0]!.page).toBe('habits')
  expect(list[0]!.pinned).toBe(true)
})

test('chats sub-page slides, Back and Esc return, Cmd+F focuses its search', async ({ shell }) => {
  await shell.locator(sel('nav-chat')).click()
  await expect.poll(() => level(shell)).toBe('chats')
  await expect(shell.locator(sel('sidebar-sub-chats'))).toBeVisible()
  await expect(shell.locator(sel('chat-pane'))).toBeVisible()
  await expect(shell.locator(sel('chat-tree'))).toBeVisible()
  await shell.keyboard.press('Meta+f')
  await expect(shell.locator(sel('sidebar-sub-search'))).toBeFocused()
  await shell.keyboard.press('Escape')
  await shell.locator(sel('sidebar-sub-chats')).click({ position: { x: 20, y: 300 } })
  await shell.locator(sel('sidebar-back')).click()
  await expect.poll(() => level(shell)).toBe('root')
  expect((await tabs(shell)).list.map((t) => t.page)).toEqual(['chat'])

  await shell.locator(sel('nav-chat')).click()
  await expect.poll(() => level(shell)).toBe('chats')
  await shell.locator(sel('sidebar-sub-chats')).click({ position: { x: 20, y: 300 } })
  await shell.keyboard.press('Escape')
  await expect.poll(() => level(shell)).toBe('root')
  expect((await tabs(shell)).list.map((t) => t.page)).toEqual(['chat'])

  await shell.locator(sel('nav-chat')).click()
  await shell.locator(sel('chat-new')).click()
  await expect.poll(async () => (await tabs(shell)).list.map((t) => t.title)).toContain('New chat')
})

test('settings sub-page opens a settings section', async ({ shell }) => {
  await shell.locator(sel('nav-setting')).click()
  await expect.poll(() => level(shell)).toBe('settings')
  // Theme, Assistants, Chat, Files, Links, Notifications, Meetings, Dictation, Connections, Usage,
  // About, Changelog (Setup is for starter hosts only).
  await expect(shell.locator('[data-testid^=settings-item-]')).toHaveCount(12)
  await shell.locator(sel('settings-item-chat')).click()
  await expect
    .poll(async () => (await tabs(shell)).list[(await tabs(shell)).active]!.title)
    .toBe('Settings: Chat')
  await expect(shell.locator(sel('settings-item-chat'))).toHaveAttribute('data-active', 'true')
})

test('hide and show with Cmd+F, reload action', async ({ shell }) => {
  await shell.locator(sel('nav-chat')).click()
  await expect.poll(() => level(shell)).toBe('chats')

  await shell.keyboard.press('Meta+b')
  await expect(shell.locator(sel('shell'))).toHaveAttribute('data-sidebar-state', 'hidden')
  await shell.keyboard.press('Meta+f')
  await expect(shell.locator(sel('shell'))).toHaveAttribute('data-sidebar-state', 'open')
  await expect(shell.locator(sel('sidebar-sub-search'))).toBeFocused()

  await shell.keyboard.press('Meta+r')
  await expect
    .poll(() =>
      shell.evaluate(() =>
        (
          (window as unknown as { __evaosHotkeys?: Array<{ action: string }> }).__evaosHotkeys ?? []
        ).some((h) => h.action === 'reload'),
      ),
    )
    .toBe(true)
})

test('Appearance in the sidebar does not recreate the sidebar', async ({ shell }) => {
  await shell.evaluate(() => {
    ;(window as unknown as { __sb: Element | null }).__sb =
      document.querySelector('[data-testid=sidebar]')
  })
  await pickScheme(shell, 'light')
  await expect(shell.locator('html')).toHaveAttribute('data-resolved', 'light')
  expect(
    await shell.evaluate(() => {
      const el = (window as unknown as { __sb: Element }).__sb
      return el.isConnected && el === document.querySelector('[data-testid=sidebar]')
    }),
  ).toBe(true)
})
