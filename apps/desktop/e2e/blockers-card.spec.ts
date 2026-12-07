import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test as base, expect } from './fixtures'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost, type HostSession } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT } from './helpers/paths'
import { proofShot } from './helpers/proofShot'
import { pickScheme } from './helpers/appearance'

// Astra's Blockers card sits right under her live meeting card when the call is a SCRUM or standup:
// one quiet row per flagged ticket (what blocks it, the one move), read from the fixed path
// work/eva/agents/astra/blockers.json. No card for another meeting, a bad file or no rows.

const ID = '3b7e9d52-1a4c-4f08-8e6d-2c9a5b1f7d03'
const TITLE = 'eCard SCRUM'
const REAL_BLOCKERS = path.join(os.homedir(), 'Eva/work/eva/agents/astra/blockers.json')
const FALLBACK = {
  generatedAt: new Date().toISOString(),
  rows: [
    {
      key: 'ENG-7479',
      title: '[FE] [devices] Device flags, gated routes and ship the device pages to dev',
      url: 'https://linear.app/ecard-systems/issue/ENG-7479',
      flag: 'ecs-platform-client.devices (dev on, stage/prod off)',
      pr: 'https://github.com/eCardSystems/react-client-reports-app/pull/259',
      shippedAt: null,
      why: "Needs Bill's device revocation to land",
      blockers: [
        { key: 'ENG-7171', title: 'Device revocation', state: 'In Review', owner: null },
        { key: 'ENG-6910', title: 'Device API', state: 'In Progress', owner: null },
      ],
      move: { kind: 'standup', text: 'ENG-7171 has no owner', who: null },
    },
  ],
}

let fx: ChatFixture
let host: FakeRelayHost
const startedAt = Date.now() - 5 * 60_000
const recording = {
  id: ID,
  app: 'Microsoft Teams',
  title: TITLE,
  startedAt,
  endedAt: null,
  device: 'Isaac MacBook',
  stage: 'recording',
  health: 'ok',
  healthDetail: '',
  error: null,
  shadow: false,
  stem: null,
  seconds: 1000,
  assistant: 'astra',
}
const ASTRA: HostSession = {
  id: 'astra-1',
  status: 'idle',
  kind: 'assistant',
  assistant: 'astra',
  title: 'Astra',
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
          { id: 'astra', title: 'Astra', scope: 'eCard Systems work', avatar: 'astra-2' },
          { id: 'nova', title: 'Nova', scope: 'Personal', avatar: 'astra-2' },
        ],
      }),
    )
    fs.writeFileSync(
      path.join(fx.sessionsDir, '2026-11-12T09-00-00-000Z_astra-1.jsonl'),
      [
        {
          type: 'session',
          version: 3,
          id: 'astra-1',
          timestamp: new Date().toISOString(),
          cwd: '/',
        },
        {
          type: 'message',
          id: 'u1',
          parentId: null,
          message: { role: 'user', content: 'Hi Astra' },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: "Morning. I'll keep an eye on the 2:00 Developer Sync and pull anything for you out of it.",
              },
            ],
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    )
    const relayDir = path.join(fx.root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    // Astra's auto-work scan writes this file; Isaac's real one when it exists, else its real rows.
    const blockersFile = path.join(evaRoot, 'work/eva/agents/astra/blockers.json')
    fs.mkdirSync(path.dirname(blockersFile), { recursive: true })
    if (fs.existsSync(REAL_BLOCKERS)) fs.copyFileSync(REAL_BLOCKERS, blockersFile)
    else fs.writeFileSync(blockersFile, JSON.stringify(FALLBACK))
    host.features = ['render.report', 'meetings']
    host.upsert(ASTRA)
    host.meetings.recordings = [recording]
    await use({ ...fx.launchEnv, EVAOS_EVA_ROOT: evaRoot, EVAOS_RELAY_DIR: relayDir })
    await host.close()
    fx.cleanup()
  },
})
test.use({ startOnChat: false, toolPanes: false, reducedMotion: 'reduce' })

const sel = (id: string): string => `[data-testid="${id}"]`
const blockersPath = (): string =>
  path.join(fx.root, 'eva-root/work/eva/agents/astra/blockers.json')

test('a live SCRUM shows the blockers card under the meeting card; it dismisses on its own', async ({
  app,
  shell,
}) => {
  await shell.locator(sel('nav-assistants')).click()
  await shell.locator(sel('sidebar-agent-astra')).click()
  const meeting = shell.locator(sel('meeting-card'))
  await expect(meeting).toContainText(`Meeting in progress · ${TITLE}`, { timeout: 15_000 })

  const card = shell.locator(sel('blockers-card'))
  const file = JSON.parse(fs.readFileSync(blockersPath(), 'utf8')) as typeof FALLBACK
  await expect(card).toBeVisible()
  await expect(card).toContainText(`Blockers · ${file.rows.length}`)
  // Directly below the meeting card.
  const [m, b] = await Promise.all([meeting.boundingBox(), card.boundingBox()])
  expect(b!.y).toBeGreaterThanOrEqual(m!.y + m!.height - 1)
  expect(b!.y - (m!.y + m!.height)).toBeLessThan(16)

  const rows = card.locator(sel('blockers-row'))
  await expect(rows).toHaveCount(file.rows.length)
  const first = file.rows[0]!
  await expect(rows.first()).toContainText(first.key)
  await expect(rows.first().locator(sel('blockers-why'))).toContainText(first.why)
  await proofShot(app, shell, 'blockers-card-light', { phase: 'final-2026-12-07' })
  await pickScheme(shell, 'dark')
  await proofShot(app, shell, 'blockers-card-dark', { phase: 'final-2026-12-07' })

  // Dismissing the blockers leaves the meeting card.
  await card.hover()
  await card.locator(sel('status-card-dismiss')).click()
  await expect(card).toHaveCount(0)
  await expect(meeting).toBeVisible()
})
