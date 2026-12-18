import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test as base, expect } from './fixtures'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT, REPO_ROOT } from './helpers/paths'
import { proofShot } from './helpers/proofShot'
import { startStaticServer, type StaticServer } from './helpers/static-server'
import { pageTab, type BrowserHooks } from './helpers/web'

// A live call floats over the panes while its thread is not the focused view: the call bar's card
// docked bottom right, clear of every composer, dragged to another corner (remembered), with Mute
// and End, and a click back to the thread, where only the bar above the composer shows. The call
// runs on the staged lane (no microphone, WebRTC or host). Proof in proof/call-float/.

let fx: ChatFixture
let host: FakeRelayHost
let server: StaticServer
const line = (o: unknown): string => JSON.stringify(o)

function thread(dir: string, id: string, cwd: string, text: string): void {
  fs.writeFileSync(
    path.join(dir, `2026-12-18T09-00-00-000Z_${id}.jsonl`),
    [
      line({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd }),
      line({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: text } }),
    ].join('\n') + '\n',
  )
}

const test = base.extend({
  launchEnv: async ({}, use) => {
    fx = makeChatFixture()
    const evaRoot = path.join(fx.root, 'eva-root')
    fs.cpSync(EVA_FIXTURE_ROOT, evaRoot, { recursive: true })
    fs.mkdirSync(path.join(evaRoot, '.omp/assistant'), { recursive: true })
    fs.writeFileSync(
      path.join(evaRoot, '.omp/assistant/agents.json'),
      JSON.stringify({
        agents: [
          { id: 'astra', title: 'Astra', scope: 'Work', avatar: 'astra-1' },
          { id: 'nova', title: 'Nova', scope: 'Personal', avatar: 'nova-1' },
        ],
      }),
    )
    const relayDir = path.join(fx.root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    thread(fx.sessionsDir, 'astra-1', evaRoot, 'Hi Astra')
    thread(fx.sessionsDir, 'nova-1', evaRoot, 'Hi Nova')
    for (const a of ['astra', 'nova']) {
      host.upsert({ id: `${a}-1`, status: 'idle', kind: 'assistant', assistant: a, title: a })
    }
    await use({
      ...fx.launchEnv,
      EVAOS_EVA_ROOT: evaRoot,
      EVAOS_RELAY_DIR: relayDir,
      EVAOS_AGENT_CONTROL: '1',
    })
    await host.close()
    fx.cleanup()
  },
})
test.use({ startOnChat: false, toolPanes: false })
test.beforeAll(async () => {
  server = await startStaticServer()
})
test.afterAll(async () => {
  await server.close()
})

const sel = (id: string): string => `[data-testid="${id}"]`
type Hooks = {
  __evaosShell: {
    openPlace(page: string): void
    setPanel(open: boolean): void
    setAppearance(a: 'light' | 'dark'): void
    liveCall: { start(agent: string): void; send(event: Record<string, unknown>): void }
  }
}
const hooks = (shell: Page) => ({
  open: (page: string) =>
    shell.evaluate((p) => (window as unknown as Hooks).__evaosShell.openPlace(p), page),
  call: (agent: string) =>
    shell.evaluate((a) => (window as unknown as Hooks).__evaosShell.liveCall.start(a), agent),
  say: (text: string) =>
    shell.evaluate(
      (delta) =>
        (window as unknown as Hooks).__evaosShell.liveCall.send({ type: 'voice.said', delta }),
      text,
    ),
})

type Rect = { x: number; y: number; width: number; height: number }
const rectOf = async (shell: Page, selector: string): Promise<Rect> => {
  const box = await shell.locator(selector).first().boundingBox()
  if (!box) throw new Error(`${selector} has no box`)
  return box
}
const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/** Every visible composer's rect. */
const composers = (shell: Page): Promise<Rect[]> =>
  shell.evaluate(() =>
    [...document.querySelectorAll('[data-testid=composer]')]
      .map((c) => c.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })),
  )

/** One agent action the way relay-ctl sends it, as Nova's thread. */
async function control(
  configDir: string,
  action: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const file = path.join(configDir, 'agent-control.json')
  await expect.poll(() => fs.existsSync(file), { timeout: 15_000 }).toBe(true)
  const { port, token } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    port: number
    token: string
  }
  const res = await fetch(`http://127.0.0.1:${port}/actions/${action}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ params, scope: 'agent:nova' }),
  })
  const r = (await res.json()) as { ok: boolean; value?: Record<string, unknown>; message?: string }
  expect(r, `${action}: ${r.message}`).toMatchObject({ ok: true })
  return r.value ?? {}
}

/** The live page views on screen, as the window draws them over the shell. */
const pageViews = (app: ElectronApplication): Promise<Rect[]> =>
  app.evaluate(() =>
    (globalThis as unknown as BrowserHooks).__evaosTest.hooks.browser.host
      .views()
      .filter((v) => v.getVisible())
      .map((v) => v.getBounds()),
  )

/** Drags the floating card by its line to `to`. */
async function dragCard(shell: Page, to: { x: number; y: number }): Promise<void> {
  const card = await rectOf(shell, sel('live-call-float'))
  const grab = { x: card.x + 60, y: card.y + card.height / 2 }
  await shell.mouse.move(grab.x, grab.y)
  await shell.mouse.down()
  await shell.mouse.move(grab.x + (to.x - grab.x) / 3, grab.y + (to.y - grab.y) / 3, { steps: 6 })
  await shell.mouse.move(to.x, to.y, { steps: 10 })
  await shell.mouse.up()
}

const PROOF = path.join(REPO_ROOT, 'proof', 'call-float')

/** A composite proof shot; an EVAOS_PROOF=1 run keeps it in proof/call-float/. */
async function shot(app: ElectronApplication, shell: Page, name: string): Promise<void> {
  const file = await proofShot(app, shell, name, { phase: 'call-float' })
  if (process.env.EVAOS_PROOF !== '1') return
  fs.mkdirSync(PROOF, { recursive: true })
  fs.renameSync(file, path.join(PROOF, `${name}.png`))
  const dir = path.dirname(file)
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
}

test('a live call floats off its thread, docks clear of composers and pages, drags to a corner and leads back', async ({
  app,
  shell,
  configDir,
}) => {
  const h = hooks(shell)
  const float = shell.locator(sel('live-call-float'))
  await h.open('agent:nova')
  await expect(shell.locator(sel('chat-log'))).toContainText('Hi Nova', { timeout: 10_000 })

  // The thread is the focused view: only the bar above its composer.
  await h.call('nova')
  await expect(shell.locator(sel('live-call-bar'))).toContainText('Listening')
  await h.say('Saturday looks clear, I put the tee time on hold.')
  await expect(shell.locator(sel('live-call-bar'))).toContainText('Speaking')
  await expect(float).toHaveCount(0)
  await shot(app, shell, '1-chat-focused')

  // Another assistant's thread: the card floats bottom right, over nobody's composer.
  await h.open('agent:astra')
  await expect(shell.locator(sel('chat-log'))).toContainText('Hi Astra', { timeout: 10_000 })
  await expect(float).toBeVisible()
  await expect(float).toHaveAttribute('data-corner', 'bottom-right')
  await expect(shell.locator(sel('live-call-bar'))).toHaveCount(0)
  await h.say(' Anything else?')
  await expect(shell.locator(sel('live-call-float-card'))).toContainText('Anything else?')
  const tiling = await rectOf(shell, sel('tiling'))
  await expect
    .poll(async () => {
      const f = await rectOf(shell, sel('live-call-float'))
      return tiling.x + tiling.width - (f.x + f.width) < 40 && f.y > tiling.y + tiling.height / 2
    })
    .toBe(true)
  const docked = await rectOf(shell, sel('live-call-float'))
  for (const c of await composers(shell)) expect(overlaps(docked, c)).toBe(false)
  await shot(app, shell, '2-another-tab-bottom-right')

  // Dragged up to the top left: it snaps to that corner and keeps it.
  await dragCard(shell, { x: tiling.x + 120, y: tiling.y + 140 })
  await expect(float).toHaveAttribute('data-corner', 'top-left')
  await expect
    .poll(async () => {
      const f = await rectOf(shell, sel('live-call-float'))
      return f.x - tiling.x < 40 && f.y < tiling.y + tiling.height / 2
    })
    .toBe(true)
  // The drag was not a click: the thread did not open.
  await expect(shell.locator(sel('chat-log'))).toContainText('Hi Astra')
  expect(await shell.evaluate(() => localStorage.getItem('eva-call-float-corner'))).toBe('top-left')
  const top = await rectOf(shell, sel('live-call-float'))
  for (const c of await composers(shell)) expect(overlaps(top, c)).toBe(false)
  await shot(app, shell, '3-dragged-top-left')

  // Mute from the card; dark theme too.
  await float.locator(sel('live-call-mute')).click()
  await expect(float.locator(sel('live-call-mute'))).toHaveAttribute('aria-pressed', 'true')
  await expect(float.locator(sel('live-call-clock'))).toContainText('muted')
  await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.setAppearance('dark'))
  await shot(app, shell, '4-muted-dark')
  await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.setAppearance('light'))

  // A click on the card goes back to the call's thread: the card hides, the bar shows muted.
  await float.locator('.eva-status-main').click()
  await expect(shell.locator(sel('chat-log'))).toContainText('Hi Nova')
  await expect(float).toHaveCount(0)
  await expect(shell.locator(sel('live-call-bar'))).toContainText('muted')

  // A tool pane focused beside the thread: the card floats again, clear of the composer.
  await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.setPanel(true))
  await shell.locator('[data-pane-kind=tool] .dv-content-container').first().click()
  await expect(float).toBeVisible()
  const beside = await rectOf(shell, sel('live-call-float'))
  for (const c of await composers(shell)) expect(overlaps(beside, c)).toBe(false)
  await shot(app, shell, '5-tool-pane-focused')

  // A live web page in the tool pane (a native view that paints over the shell), its pane
  // focused, the card dragged back to the bottom right: it docks beside the page, not under it.
  const tabId = (await control(configDir, 'browser.open', { url: server.url('/shop.html') }))
    .tabId as string
  await pageTab(shell, tabId).click()
  await expect(float).toBeVisible()
  await expect.poll(async () => (await pageViews(app)).length).toBeGreaterThan(0)
  await dragCard(shell, { x: tiling.x + tiling.width - 80, y: tiling.y + tiling.height - 60 })
  await expect(float).toHaveAttribute('data-corner', 'bottom-right')
  await expect
    .poll(async () => {
      const f = await rectOf(shell, sel('live-call-float'))
      const panel = await rectOf(shell, `[data-testid=web-panel][data-tab-id="${tabId}"]`)
      const bar = await rectOf(shell, sel('live-call-bar'))
      const clear = [panel, bar, ...(await pageViews(app)), ...(await composers(shell))]
      return clear.every((r) => !overlaps(f, r))
    })
    .toBe(true)
  await shot(app, shell, '6-beside-live-page')

  // End from the card: the call is over, the card and the bar are gone.
  await float.locator(sel('live-call-end')).click()
  await expect(float).toHaveCount(0)
  await expect(shell.locator(sel('live-call-bar'))).toHaveCount(0)
})
