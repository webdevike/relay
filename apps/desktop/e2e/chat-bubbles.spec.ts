// A reply in several bubbles: an assistant reply with `[[bubble]]` lines shows as consecutive
// bubbles from that assistant, the marker never shows, the tap-to-answer chips sit under the bubble
// that holds the question, and the open-ask badge over the composer jumps to and flashes that
// bubble (its edge and "Waiting on you" tag there, not on the reply's other bubbles). Each bubble
// reacts on its own, with its own key and excerpt.
// Saves screenshots to proof/chat-bubbles/ (EVAOS_PROOF=1).
//
//   source scripts/env.sh
//   pnpm -C apps/desktop exec electron-vite build
//   EVAOS_PROOF=1 pnpm -C apps/desktop exec playwright test e2e/chat-bubbles.spec.ts
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test as base, expect } from './fixtures'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT, REPO_ROOT } from './helpers/paths'
import { proofShot } from './helpers/proofShot'

const OUT = path.join(REPO_ROOT, 'proof', 'chat-bubbles')
const T0 = 1792486874000
const AGENT = 'nova'
const REPLY = 'Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?\n[[replies: Yes | No]]'
const REPLY_AT = T0 + 5000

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
test.use({ startOnChat: false, reducedMotion: 'reduce', toolPanes: false })

const sel = (id: string): string => `[data-testid="${id}"]`
const LOG = '[data-testid=chat-pane] [data-testid=chat-log]'

const prompt = (id: string, parent: string | null, text: string, at: number): string =>
  JSON.stringify({
    type: 'message',
    id,
    parentId: parent,
    message: { role: 'user', content: text, attribution: 'user', timestamp: at },
  })
const reply = (id: string, parent: string, text: string, at: number): string =>
  JSON.stringify({
    type: 'message',
    id,
    parentId: parent,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      stopReason: 'stop',
      timestamp: at,
    },
  })

type MainGlobal = {
  __evaosTest: { win: { setContentSize(w: number, h: number): void } }
}

async function shot(app: ElectronApplication, shell: Page, name: string): Promise<void> {
  await shell.waitForTimeout(150)
  const tmp = await proofShot(app, shell, name, { phase: 'chat-bubbles' })
  fs.mkdirSync(OUT, { recursive: true })
  fs.copyFileSync(tmp, path.join(OUT, `${name}.png`))
  fs.rmSync(tmp, { force: true })
}

const row = (shell: Page, id: string) => shell.locator(`[data-testid="msg-${id}"]`)
const BUBBLES = ['b1a', 'b1a~b1', 'b1a~b2']

test('a reply in bubbles: three bubbles, chips under the question, the badge jumps to it, reactions per bubble', async ({
  app,
  shell,
}) => {
  test.setTimeout(180_000)
  await fx.append('p4-ecard', prompt('b1u', 'a1', 'Where are we on X?', T0))
  await fx.append('p4-ecard', reply('b1a', 'b1u', REPLY, REPLY_AT))
  host.upsert({
    id: 'p4-ecard',
    status: 'idle',
    kind: 'assistant',
    assistant: AGENT,
    title: 'Nova',
  })
  await app.evaluate(
    (_e, [w, h]) => (globalThis as unknown as MainGlobal).__evaosTest.win.setContentSize(w, h),
    [1400, 900] as const,
  )
  await shell.getByTestId(`rail-agent-${AGENT}`).click()
  const log = shell.locator(LOG)
  await expect(log).toContainText('Ship it?')

  // 1. Three bubbles in order, no marker or token text, chips under the third only.
  for (const [i, text] of ['Done with X.', 'Detail Y.', 'Ship it?'].entries()) {
    await expect(shell.locator(sel(`bubble-${BUBBLES[i]!}`))).toHaveText(text)
  }
  await expect(log).not.toContainText('[[bubble')
  await expect(log).not.toContainText('[[replies')
  await expect(shell.locator(sel('reply-chips'))).toHaveCount(1)
  await expect(row(shell, 'b1a~b2').locator(sel('reply-chips'))).toHaveText('YesNo')
  const tops = await Promise.all(
    BUBBLES.map(async (id) => (await row(shell, id).boundingBox())?.y ?? -1),
  )
  expect(tops[0]).toBeLessThan(tops[1]!)
  expect(tops[1]).toBeLessThan(tops[2]!)
  await shot(app, shell, 'three-bubbles-chips')

  // 2. Each bubble reacts on its own: its own key (a millisecond on per bubble) and excerpt.
  await row(shell, 'b1a~b1').hover()
  await shell.locator(sel('react-btn-b1a~b1')).click()
  await shell.locator(sel('reaction-bar')).locator(sel('reaction-pick-👍')).click()
  await expect(shell.locator(sel('reaction-badge-b1a~b1'))).toHaveText('👍')
  await expect(shell.locator(sel('reactions-b1a'))).toHaveCount(0)
  await expect(shell.locator(sel('reactions-b1a~b2'))).toHaveCount(0)
  await expect
    .poll(() => host.reactionFrames.filter((f) => f.t === 'reaction.set'))
    .toEqual([
      {
        t: 'reaction.set',
        thread: `assistant:${AGENT}`,
        message: `assistant@${REPLY_AT + 1}`,
        emoji: '👍',
        excerpt: 'Detail Y.',
      },
    ])

  // 3. The conversation moves on, the question stays open: the badge jumps to the third bubble.
  let parent = 'b1a'
  for (let i = 0; i < 12; i++) {
    const at = REPLY_AT + (i + 1) * 20_000
    await fx.append('p4-ecard', prompt(`f${i}u`, parent, `Filler question ${i}`, at))
    await fx.append(
      'p4-ecard',
      reply(`f${i}a`, `f${i}u`, `Filler answer ${i}.\n\nA second paragraph for height.`, at + 5000),
    )
    parent = `f${i}a`
  }
  await expect(log).toContainText('Filler answer 11.')
  host.setAsks(AGENT, [
    {
      id: 'c0ffee01',
      source: 'replies',
      label: 'Ship it?',
      question: 'Ship it?',
      replies: ['Yes', 'No'],
      at: REPLY_AT,
      messageId: 'b1a',
    },
  ])
  await expect(shell.locator(sel('ask-badge'))).toHaveText(['Ship it?'])
  await expect(row(shell, 'b1a~b2')).toHaveCount(0)
  await shell.locator(sel('ask-badge')).click()
  await expect(row(shell, 'b1a~b2')).toBeVisible()
  await expect(row(shell, 'b1a~b2')).toHaveAttribute('data-flash', 'true')
  await expect(row(shell, 'b1a~b2')).toHaveAttribute('data-waiting', 'true')
  await expect(row(shell, 'b1a~b2').locator(sel('waiting-tag'))).toHaveText('Waiting on you')
  await expect(row(shell, 'b1a~b2').locator(sel('reply-chips'))).toBeVisible()
  for (const id of ['b1a', 'b1a~b1']) {
    await expect(row(shell, id)).not.toHaveAttribute('data-waiting', 'true')
    await expect(row(shell, id).locator(sel('reply-chips'))).toHaveCount(0)
  }
  await shot(app, shell, 'badge-jumped-to-question-bubble')

  // 4. A chip answers that bubble's question: its text is what the answer quotes.
  await row(shell, 'b1a~b2').locator(sel('reply-chips')).getByText('Yes').click()
  await expect.poll(() => host.openAsks(AGENT)).toEqual([])
  await expect(row(shell, 'b1a~b2')).not.toHaveAttribute('data-waiting', 'true')
})
