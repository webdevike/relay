import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { test as base, expect } from './fixtures'
import { SESSIONS_FIXTURE_DIR } from './helpers/paths'

// Nothing Isaac did not do takes the keyboard from the composer (Isaac, 2026-12-16: "in Relay I
// keep losing focus on the input"). While he types: an agent opens a page that reloads itself in
// a loop (it stops behind its card), a file, a blank page and a terminal; a reply streams in; an
// ask card arrives; and a widget in the transcript keeps calling focus() on its own field. Hidden
// test windows never hold OS focus, so this checks the shell's focus; a page taking OS focus on
// each load (Electron's focusOnNavigation) is pinned in browser-host.test.ts.

const WIDGET = [
  'Here is a field.',
  '',
  '```html-widget',
  '<input id="w" placeholder="widget field">',
  '<script>setInterval(function () { document.getElementById("w").focus() }, 100)</script>',
  '```',
].join('\n')

const test = base.extend({
  launchEnv: async ({}, use) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-focus-guard-'))
    const sessions = path.join(tmp, 'sessions')
    fs.cpSync(SESSIONS_FIXTURE_DIR, sessions, { recursive: true })
    const reply = {
      type: 'message',
      id: 'a9',
      parentId: 'a2',
      message: {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: WIDGET }],
        usage: { input: 1, cacheRead: 0, cacheWrite: 0 },
        stopReason: 'stop',
      },
    }
    const file = path.join(sessions, '2026-10-01T09-00-00-000Z_small.jsonl')
    fs.appendFileSync(file, `${JSON.stringify(reply)}\n`)
    // A session written seconds ago reads as another omp writing it (the "open elsewhere" ask).
    const hourAgo = new Date(Date.now() - 3_600_000)
    fs.utimesSync(file, hourAgo, hourAgo)
    await use({ EVAOS_SESSIONS_DIR: sessions, EVAOS_AGENT_CONTROL: '1', FAKE_OMP_DELAY_MS: '5' })
    fs.rmSync(tmp, { recursive: true, force: true })
  },
})

/** A page that reloads itself every 200 ms, as a dev server stuck in a reload loop does. */
async function loopServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<title>Loop</title><body>Reloading<script>setTimeout(() => location.reload(), 200)</script>',
    )
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => {
      const closed = Promise.withResolvers<void>()
      server.close(() => closed.resolve())
      return closed.promise
    },
  }
}

/** Every time the composer lost focus from now on, and to what. */
function watchComposer(shell: Page): Promise<void> {
  return shell.evaluate(() => {
    const w = window as unknown as { __composerLost: string[] }
    w.__composerLost = []
    document.addEventListener(
      'focusout',
      (e) => {
        const from = e.target as Element
        if (from.getAttribute('data-testid') !== 'composer-input') return
        const to = e.relatedTarget as Element | null
        w.__composerLost.push(to?.getAttribute('data-testid') ?? to?.tagName ?? 'nothing')
      },
      true,
    )
  })
}

test('agent actions, replies, ask cards and widgets leave the keyboard in the composer', async ({
  shell,
  configDir,
}) => {
  const loop = await loopServer()
  try {
    await shell.getByTestId('nav-chat').click()
    await shell
      .getByTestId('chat-tree')
      .getByRole('link', { name: /^Fixture chat(?:,|$)/ })
      .click()
    await expect(shell.locator('[data-testid=widget-page]')).toHaveCount(1)
    const box = shell.locator('[data-testid=composer-input]')
    await box.click()
    await watchComposer(shell)
    await shell.keyboard.type('typing ')

    const control = path.join(configDir, 'agent-control.json')
    await expect.poll(() => fs.existsSync(control), { timeout: 15_000 }).toBe(true)
    const { port, token } = JSON.parse(fs.readFileSync(control, 'utf8')) as {
      port: number
      token: string
    }
    const act = async (name: string, params: Record<string, unknown>): Promise<void> => {
      const res = await fetch(`http://127.0.0.1:${port}/actions/${name}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ params }),
      })
      const r = (await res.json()) as { ok: boolean; code?: string; message?: string }
      expect(r.ok, `${name}: ${r.code} ${r.message}`).toBe(true)
    }

    // An agent's page that reloads itself over and over stops behind its card.
    await act('browser.open', { url: loop.url })
    const card = shell.locator('[data-testid=page-error][data-reason=reload-loop]')
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card).toContainText('This page kept reloading')
    // A file, a blank page (its address field would take the keys) and a terminal.
    await act('files.open', { path: 'README.md' })
    await expect(shell.locator('[data-testid=files-editor]')).toBeVisible()
    await act('tab.open', { kind: 'browser' })
    await expect(shell.locator('[data-testid=page-blank]')).toBeVisible()
    await act('tab.open', { kind: 'terminal' })
    await expect(shell.locator('[data-testid=terminal-screen]')).toBeVisible()
    await shell.keyboard.type('still mine ')

    // A reply streaming in, then an ask card arriving over the composer.
    await shell.keyboard.press('Meta+a')
    await shell.keyboard.type('[slow] go')
    await shell.keyboard.press('Enter')
    await expect(shell.locator('[data-testid=chat-log]')).toContainText('racing writers', {
      timeout: 15_000,
    })
    // The turn settles first; a prompt sent during it would only steer it.
    await expect(shell.locator('[data-testid=composer-stop]')).toHaveCount(0, { timeout: 15_000 })
    await shell.keyboard.type('[confirm] q')
    await shell.keyboard.press('Enter')
    await expect(
      shell.locator('[data-testid=card-stack]').getByRole('button', { name: 'Decline' }),
    ).toBeVisible()
    await shell.keyboard.type('mine to the end')

    await expect(box).toBeFocused()
    await expect(box).toHaveValue('mine to the end')
    expect(
      await shell.evaluate(
        () => (window as unknown as { __composerLost: string[] }).__composerLost,
      ),
    ).toEqual([])
  } finally {
    await loop.close()
  }
})
