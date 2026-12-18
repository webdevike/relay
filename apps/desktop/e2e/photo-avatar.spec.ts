import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Locator } from '@playwright/test'
import { test as base, expect } from './fixtures'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT } from './helpers/paths'

// An assistant whose registry portrait names a photo (`avatar.image`, a file under the Eva root)
// shows that photo, cropped round, on its rail head and its thread's header notch; the assistants
// with drawn portraits keep their DiceBear faces. PHOTO_AVATAR_PROOF=<dir> writes screenshots there.
const PROOF = process.env.PHOTO_AVATAR_PROOF ?? ''
const PHOTO = path.join(__dirname, 'fixtures/assistants/mint.jpg')

let fx: ChatFixture
let host: FakeRelayHost
let evaRoot: string
const test = base.extend({
  launchEnv: async ({}, use) => {
    fx = makeChatFixture()
    evaRoot = path.join(fx.root, 'eva-root')
    fs.cpSync(EVA_FIXTURE_ROOT, evaRoot, { recursive: true })
    fs.mkdirSync(path.join(evaRoot, '.omp/assistant/agents/mint'), { recursive: true })
    fs.copyFileSync(PHOTO, path.join(evaRoot, '.omp/assistant/agents/mint/avatar.jpg'))
    fs.writeFileSync(
      path.join(evaRoot, '.omp/assistant/agents.json'),
      JSON.stringify({
        agents: [
          { id: 'astra', title: 'Astra', avatar: 'astra-2' },
          {
            id: 'nova',
            title: 'Nova',
            avatar: {
              style: 'micah',
              seed: 'nova-17',
              colors: { paper: '#e7f5ff', accent: '#f76707' },
            },
          },
          {
            id: 'mint',
            title: 'Mint',
            avatar: {
              style: 'micah',
              seed: 'mint',
              colors: { paper: '#d0ebff', accent: '#0c8599' },
              image: '.omp/assistant/agents/mint/avatar.jpg',
            },
          },
        ],
      }),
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
const line = (entry: unknown): string => JSON.stringify(entry)

/** The `<img>` a portrait frame draws, once it has decoded: its src and drawn width. */
async function drawn(frame: Locator): Promise<{ src: string; width: number; fit: string }> {
  const img = frame.locator('img').first()
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0)
  return img.evaluate((el: HTMLImageElement) => ({
    src: el.src,
    width: el.naturalWidth,
    fit: getComputedStyle(el).objectFit,
  }))
}

test("a photo portrait shows on the rail and the thread's header; drawn portraits stay drawn", async ({
  shell,
}) => {
  const mintHead = await drawn(shell.locator(sel('rail-portrait-mint')))
  expect(mintHead.src).toMatch(/^relay-media:\/\/media\/\?src=.*avatar\.jpg$/)
  expect(mintHead.fit).toBe('cover')
  for (const id of ['nova', 'astra'])
    expect((await drawn(shell.locator(sel(`rail-portrait-${id}`)))).src).toMatch(
      /^data:image\/svg\+xml/,
    )

  // Mint's thread, as omp writes it: the header notch wears the photo.
  fs.writeFileSync(
    path.join(fx.sessionsDir, '2026-12-18T00-00-00-000Z_mint-1.jsonl'),
    [
      line({
        type: 'session',
        version: 3,
        id: 'mint-1',
        timestamp: new Date().toISOString(),
        cwd: evaRoot,
      }),
      line({
        type: 'message',
        id: 'u1',
        parentId: null,
        message: { role: 'user', content: 'Hi Mint' },
      }),
      line({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hey Isaac, ready when you are.' }],
          stopReason: 'stop',
        },
      }),
    ].join('\n') + '\n',
  )
  host.upsert({ id: 'mint-1', status: 'idle', kind: 'assistant', assistant: 'mint', title: 'Mint' })
  await shell.locator(sel('rail-agent-mint')).click()
  await expect(shell.locator(sel('chat-log'))).toContainText('ready when you are', {
    timeout: 10_000,
  })
  const notch = await drawn(shell.locator(`${sel('agent-notch')} ${sel('agent-portrait-mint')}`))
  expect(notch.src).toBe(mintHead.src)

  if (PROOF !== '') {
    fs.mkdirSync(PROOF, { recursive: true })
    await shell.waitForTimeout(500)
    await shell.screenshot({ path: path.join(PROOF, 'window.png') })
    await shell
      .locator('.eva-rail, [data-testid="assistant-rail"]')
      .first()
      .screenshot({ path: path.join(PROOF, 'rail.png') })
    await shell.locator(sel('agent-notch')).screenshot({ path: path.join(PROOF, 'header.png') })
  }
})
