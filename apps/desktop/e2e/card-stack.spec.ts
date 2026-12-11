// What waits on Isaac over the composer of an assistant's thread, against the fake host: its open
// asks only (oldest first), one badge each. A badge opens its question card (the composer's reply
// target); the badge again, the card's collapse or Esc closes it. What the thread runs (its worker
// sessions, helpers, terminals) is no badge but a chip under the header. CARD_STACK_PROOF=<dir>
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

test('every open question is a badge over the composer; what runs is a chip under the header', async ({
  app,
  shell,
}) => {
  await openThread(app, shell)
  const badges = shell.locator(sel('ask-badge'))
  const stack = shell.locator(sel('card-stack'))
  const title = shell.locator(sel('card-stack-title'))

  // Questions only, oldest first, a badge each with its label; no card until one is opened.
  await expect(badges).toHaveText(['Which drone design?', 'Publish the OTA?'])
  expect(await badges.evaluateAll((els) => els.map((e) => e.dataset['cardId']))).toEqual([
    'ask:a1b2c3d4',
    'ask:e5f6a7b8',
  ])
  await expect(stack).toHaveCount(0)

  // What runs is a chip each under the header, never a badge: the worker session, the helper it
  // started, a terminal.
  host.setActivity([TERMINAL, WORKER, HELPER])
  const badge = shell.locator(sel('worker-badge-session:w1'))
  await expect(badge).toHaveAttribute('data-state', 'running')
  await expect(badge).toContainText(/Rename foo in work\/bar\s*3m \d\ds/)
  const helper = shell.locator(sel(`worker-badge-${HELPER.id}`))
  await expect(helper).toHaveAttribute('data-state', 'running')
  await expect(helper).toContainText(/TripoClubs\s*5m \d\ds/)
  await expect(shell.locator(sel('worker-badge-harness:guardian'))).toContainText(/35m \d\ds/)
  await expect(badges).toHaveCount(2)

  // A badge opens its card: the label, dismiss and collapse in the header (one question, no page
  // arrows), the question as the lead, its answers as rows. No field of its own: the composer
  // under it is the typed answer.
  await badges.first().click()
  await expect(stack).toHaveAttribute('data-front', 'ask:a1b2c3d4')
  await expect(badges.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(title).toHaveText('Which drone design?')
  const head = stack.locator('.eva-stack-head')
  await expect(head.getByRole('button', { name: 'Dismiss this question' })).toBeVisible()
  await expect(head.getByRole('button', { name: 'Collapse' })).toBeVisible()
  await expect(head.getByRole('button', { name: 'Next question' })).toHaveCount(0)
  await expect(stack).toContainText('I compared three airframes for the Bug Bux spray run.')
  await expect(stack.getByRole('radio', { name: 'Hex frame' })).toBeVisible()
  await expect(stack.getByRole('textbox')).toHaveCount(0)
  await expect(shell.locator(sel('composer-input'))).toHaveAttribute(
    'placeholder',
    'Or type your own answer',
  )
  await shell.mouse.move(5, 5)
  await shots(shell, '01-question-open')

  // The other badge swaps the card.
  await badges.nth(1).click()
  await expect(stack).toHaveAttribute('data-front', 'ask:e5f6a7b8')
  await expect(title).toHaveText('Publish the OTA?')
  await expect(stack.getByRole('radio', { name: 'Publish now' })).toBeVisible()
  await shots(shell, '02-question-two-answers-open')

  // The badge again closes it; the question stays open.
  await badges.nth(1).click()
  await expect(stack).toHaveCount(0)
  await expect(badges).toHaveCount(2)
  await shots(shell, '03-question-badges')

  // Collapse closes it.
  await badges.nth(1).click()
  await shell.locator(sel('card-stack-collapse')).click()
  await expect(stack).toHaveCount(0)

  // Esc closes it.
  await badges.nth(1).click()
  await expect(stack).toBeVisible()
  await shell.keyboard.press('Escape')
  await expect(stack).toHaveCount(0)

  // Answering a question resolves it on the host; its badge and card go.
  await badges.first().click()
  await stack.getByRole('radio', { name: 'Hex frame' }).click()
  await expect.poll(() => host.openAsks(AGENT).map((a) => a.id)).toEqual(['e5f6a7b8'])
  await expect(stack).toHaveCount(0)
  await expect(badges).toHaveText(['Publish the OTA?'])

  // Nothing waiting: no badges at all; the ended helper stays a done chip, the failed worker a red one.
  host.setAsks(AGENT, [])
  host.setActivity([
    { ...WORKER, status: 'failed', updatedAt: Date.now() },
    { ...HELPER, status: 'done', updatedAt: Date.now() },
  ])
  await expect(badges).toHaveCount(0)
  await expect(badge).toHaveAttribute('data-state', 'failed')
  await expect(helper).toHaveAttribute('data-state', 'done')
})
