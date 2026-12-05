// The card stack on the composer of an assistant's thread, against the fake host: only what waits
// on Isaac, its open asks (oldest in front). Collapsed it is an inset tab with a sliver behind it;
// open it grows up into the front card with dots under it. What the thread runs (its worker
// sessions, helpers, terminals) is no card but a chip under the header. CARD_STACK_PROOF=<dir>
// writes light and dark screenshots of each state there.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test as base, expect } from './fixtures'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT } from './helpers/paths'

const PROOF = process.env.CARD_STACK_PROOF ?? ''
const AGENT = 'nova'

let fx: ChatFixture
let host: FakeRelayHost
const test = base.extend({
  launchEnv: async ({}, use) => {
    fx = makeChatFixture()
    const evaRoot = path.join(fx.root, 'eva-root')
    fs.cpSync(EVA_FIXTURE_ROOT, evaRoot, { recursive: true })
    fs.mkdirSync(path.join(evaRoot, '.omp/assistant'), { recursive: true })
    fs.writeFileSync(
      path.join(evaRoot, '.omp/assistant/agents.json'),
      JSON.stringify({ agents: [{ id: AGENT, title: 'Nova', scope: 'Work', avatar: 'nova-1' }] }),
    )
    const relayDir = path.join(fx.root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    await use({ ...fx.launchEnv, EVAOS_EVA_ROOT: evaRoot, EVAOS_RELAY_DIR: relayDir })
    await host.close()
    fx.cleanup()
  },
})
test.use({ startOnChat: false, toolPanes: false })

const sel = (id: string): string => `[data-testid="${id}"]`

type MainGlobal = { __evaosTest: { win: { setContentSize(w: number, h: number): void } } }
type ShellHooks = { __evaosShell: { setAppearance(a: 'light' | 'dark'): void } }

const T0 = Date.now() - 60 * 60_000
const ASKS = [
  {
    id: 'a1b2c3d4',
    source: 'replies',
    label: 'Which drone design?',
    question: 'I compared three airframes for the Bug Bux spray run.',
    replies: ['Quad frame', 'Hex frame', 'Fixed wing hybrid'],
    at: T0,
  },
  {
    id: 'e5f6a7b8',
    source: 'replies',
    label: 'Publish the OTA?',
    question: 'Build 4.12.0 passed all 38 checks. It reaches about 1,200 devices.',
    replies: ['Publish now', 'Hold'],
    at: T0 + 60_000,
  },
]
const TERMINAL = {
  id: 'harness:guardian',
  kind: 'harness',
  owner: `assistant:${AGENT}`,
  status: 'working',
  title: 'Workshop look on rigged Guardian',
  intent: 'Comparing shot 4 against the reference frame',
  startedAt: Date.now() - 35 * 60_000 - 12_000,
  updatedAt: Date.now(),
  open: { to: 'terminal', pane: 'guardian' },
}
const WORKER = {
  id: 'session:w1',
  kind: 'session',
  owner: `assistant:${AGENT}`,
  status: 'working',
  title: 'Rename foo in work/bar',
  intent: 'Reading the call sites',
  startedAt: Date.now() - 3 * 60_000,
  updatedAt: Date.now(),
  open: { to: 'chat', thread: 'session:w1', session: 'w1' },
}
// A helper a worker session started: the host lists it under the assistant that owns the session.
const HELPER = {
  id: 'helper:/s/w1/TripoClubs.jsonl',
  kind: 'helper',
  owner: `assistant:${AGENT}`,
  status: 'working',
  title: 'TripoClubs',
  intent: 'Rendering the club heads',
  startedAt: Date.now() - 5 * 60_000,
  updatedAt: Date.now(),
  open: { to: 'subagent', file: '/s/w1/TripoClubs.jsonl', name: 'TripoClubs' },
}

async function openThread(app: ElectronApplication, shell: Page): Promise<void> {
  await app.evaluate(
    (_e, [w, h]) => (globalThis as unknown as MainGlobal).__evaosTest.win.setContentSize(w, h),
    [1200, 800] as const,
  )
  host.setAsks(AGENT, ASKS)
  host.upsert({
    id: 'p4-ecard',
    status: 'idle',
    kind: 'assistant',
    assistant: AGENT,
    title: 'Nova',
  })
  await shell.getByTestId('nav-assistants').click()
  await shell.getByTestId(`sidebar-agent-${AGENT}`).click()
  await expect(shell.locator(sel('chat-log'))).toBeVisible()
}

async function shots(shell: Page, name: string): Promise<void> {
  if (PROOF === '') return
  fs.mkdirSync(PROOF, { recursive: true })
  for (const s of ['light', 'dark'] as const) {
    await shell.evaluate((v) => (window as unknown as ShellHooks).__evaosShell.setAppearance(v), s)
    await expect(shell.locator('html')).toHaveAttribute('data-resolved', s)
    await shell.waitForTimeout(150)
    await shell.screenshot({ path: path.join(PROOF, `${name}-${s}.png`) })
  }
}

test('the card stack holds only questions; what runs is a chip under the header', async ({
  app,
  shell,
}) => {
  await openThread(app, shell)
  const stack = shell.locator(sel('card-stack'))
  const tab = shell.locator(sel('card-stack-tab'))

  // Questions only: the oldest in front, its label on the tab, a sliver for the next, no count.
  await expect(stack).toHaveAttribute('data-front', 'ask:a1b2c3d4')
  await expect(tab).toHaveText('Which drone design?')
  await expect(shell.locator(sel('card-stack-peek'))).toBeVisible()
  await expect(stack).not.toContainText(/\d+ of \d+/)

  // What runs is a chip each under the header, never a card: the worker session, the helper it
  // started, a terminal.
  host.setActivity([TERMINAL, WORKER, HELPER])
  const badge = shell.locator(sel('worker-badge-session:w1'))
  await expect(badge).toHaveAttribute('data-state', 'running')
  await expect(badge).toContainText(/Rename foo in work\/bar\s*3m \d\ds/)
  const helper = shell.locator(sel(`worker-badge-${HELPER.id}`))
  await expect(helper).toHaveAttribute('data-state', 'running')
  await expect(helper).toContainText(/TripoClubs\s*5m \d\ds/)
  await expect(shell.locator(sel('worker-badge-harness:guardian'))).toContainText(/35m \d\ds/)
  await tab.click()
  await expect(stack).toHaveAttribute('data-state', 'expanded')
  const dots = shell.locator(sel('card-stack-dot'))
  await expect(dots).toHaveCount(2)
  expect(await dots.evaluateAll((els) => els.map((e) => e.dataset['cardId']))).toEqual([
    'ask:a1b2c3d4',
    'ask:e5f6a7b8',
  ])
  // Open: title and collapse only in the header; the detail, the options and a typed answer.
  const head = shell.locator('.eva-stack-head')
  await expect(head.getByRole('button')).toHaveCount(1)
  await expect(head.getByRole('button')).toHaveAccessibleName('Collapse')
  const card = shell.locator(sel('card-stack-card'))
  await expect(card).toContainText('I compared three airframes for the Bug Bux spray run.')
  await expect(card.getByRole('button', { name: 'Hex frame' })).toBeVisible()
  await expect(card.getByRole('textbox', { name: 'Or type an answer' })).toBeVisible()
  // The active dot is the wider pill.
  const widths = await dots.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))
  expect(widths).toEqual([16, 6])
  await shell.mouse.move(5, 5)
  await shots(shell, '01-question-open')

  // Two answers sit side by side.
  await dots.nth(1).click()
  await expect(shell.locator(sel('card-stack-title'))).toHaveText('Publish the OTA?')
  await expect(card.getByRole('button', { name: 'Publish now' })).toBeVisible()
  await shots(shell, '02-question-two-answers-open')

  // Collapsed on a question: the tab and its sliver.
  await shell.locator(sel('card-stack-collapse')).click()
  await expect(stack).toHaveAttribute('data-state', 'collapsed')
  await expect(tab).toHaveText('Publish the OTA?')
  await shots(shell, '03-question-tab-collapsed')

  // Esc folds it.
  await tab.click()
  await shell.keyboard.press('Escape')
  await expect(stack).toHaveAttribute('data-state', 'collapsed')

  // A click outside folds the open card too.
  await tab.click()
  await shell.locator(sel('chat-log')).click({ position: { x: 20, y: 20 } })
  await expect(stack).toHaveAttribute('data-state', 'collapsed')

  // Answering the front question resolves it on the host; the stack moves on.
  await tab.click()
  await dots.first().click()
  await card.getByRole('button', { name: 'Hex frame' }).click()
  await expect.poll(() => host.openAsks(AGENT).map((a) => a.id)).toEqual(['e5f6a7b8'])
  await expect(stack).toHaveAttribute('data-front', 'ask:e5f6a7b8')
  await expect(dots).toHaveCount(0)

  // Nothing waiting: no tab at all; the ended helper stays a done chip, the failed worker a red one.
  host.setAsks(AGENT, [])
  host.setActivity([
    { ...WORKER, status: 'failed', updatedAt: Date.now() },
    { ...HELPER, status: 'done', updatedAt: Date.now() },
  ])
  await expect(stack).toHaveCount(0)
  await expect(badge).toHaveAttribute('data-state', 'failed')
  await expect(helper).toHaveAttribute('data-state', 'done')
})
