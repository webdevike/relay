// The tickets bridge against a stand-in Relay host: a host listing the `tickets` feature serves
// the fixture board (e2e/fixtures/tickets) to `tickets.board`; a host without it gets no
// `tickets.*` frame at all and the app answers a fallback.
//
//   pnpm build && pnpm e2e:run e2e/tickets-bridge.spec.ts --retries 0 --max-failures 1
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Page } from '@playwright/test'
import type { InvokeChannel, InvokeInput } from '@evaos/contract'
import {
  TICKETS_DISCUSSION_FEATURE,
  TICKETS_FEATURE,
  TICKETS_WRITES_FEATURE,
  TicketDetail,
  TicketsOp,
} from '@relay/protocol'
import { test as base, expect } from './fixtures'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { APP_DIR } from './helpers/paths'

let host: FakeRelayHost

const test = base.extend<{ hostFeatures: string[] }>({
  hostFeatures: [[], { option: true }],
  launchEnv: async ({ hostFeatures }, use) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-tickets-bridge-'))
    const relayDir = path.join(root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    host.features = hostFeatures
    await use({ EVAOS_RELAY_DIR: relayDir })
    await host.close()
    fs.rmSync(root, { recursive: true, force: true })
  },
})

type Answer = { ok: boolean; value: Record<string, unknown> }
function board(shell: Page): Promise<Answer> {
  return shell.evaluate(() =>
    (window as unknown as { eva: { invoke(c: string, i: unknown): Promise<Answer> } }).eva.invoke(
      'tickets.board',
      {},
    ),
  )
}

function invokeOnPage<K extends InvokeChannel>(shell: Page, channel: K, input: InvokeInput<K>) {
  type Reply =
    { ok: true; value: { source: string; discussion?: { viewerId: string } } } | { ok: false }
  return shell.evaluate(
    ({ channel, input }) => {
      const { eva } = window as unknown as {
        eva: { invoke(channel: string, input: unknown): Promise<Reply> }
      }
      return eva.invoke(channel, input)
    },
    { channel, input },
  )
}

test.describe('a host with tickets', () => {
  test.use({ hostFeatures: ['render.report', TICKETS_FEATURE, TICKETS_WRITES_FEATURE] })

  test('serves the fixture board to the app', async ({ shell }) => {
    await expect
      .poll(async () => (await board(shell)).value.source, { timeout: 30_000 })
      .toBe('host')
    const { value } = await board(shell)
    const tickets = (value.board as { tickets: Array<{ key: string }> }).tickets
    expect(tickets.map((t) => t.key)).toEqual(['ENG-9001', 'ENG-9002'])
    // One subscribe per connection; the held board answers later asks.
    const ops = host.ticketFrames.map((f) => (f.op as { kind: string }).kind)
    expect(ops.filter((k) => k === 'subscribe')).toHaveLength(1)
  })
})

test.describe('a host without tickets', () => {
  test.use({ hostFeatures: ['render.report'] })

  test('gets no tickets frame and the app falls back', async ({ shell }) => {
    await expect
      .poll(async () => (await board(shell)).value.reason, { timeout: 30_000 })
      .toBe('oldHost')
    expect(host.ticketFrames).toEqual([])
  })
})

for (const synced of [false, true]) {
  test.describe(`a discussion-only host ${synced ? 'with' : 'without'} board sync`, () => {
    test.use({ hostFeatures: [TICKETS_DISCUSSION_FEATURE, ...(synced ? [TICKETS_FEATURE] : [])] })

    test('loads the verified viewer and sends only discussion mutations', async ({ shell }) => {
      const ticket = TicketDetail.parse(
        JSON.parse(
          fs.readFileSync(path.join(APP_DIR, 'e2e/fixtures/tickets/ENG-9001.json'), 'utf8'),
        ),
      )
      host.ticketReads.set('ticket:ENG-9001', { ticket, status: host.tickets.status })
      const ticketRead = () => invokeOnPage(shell, 'tickets.ticket', { key: 'ENG-9001' })
      await expect
        .poll(async () => {
          const result = await ticketRead()
          return result.ok && result.value.source
        })
        .toBe('host')
      const result = await ticketRead()
      if (!result.ok || result.value.source !== 'host' || !result.value.discussion)
        throw new Error('No discussion viewer')
      const viewerId = result.value.discussion.viewerId
      const reply = await invokeOnPage(shell, 'tickets.prepare', {
        viewerId,
        mutation: { kind: 'comment', issueId: ticket.id, body: 'Fixture discussion only' },
      })
      expect(reply).toMatchObject({
        ok: true,
        value: { approval: { text: 'Fixture discussion only' } },
      })
      const blocked = await invokeOnPage(shell, 'tickets.commit', {
        viewerId,
        opId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
        mutation: { kind: 'subscribe', issueId: ticket.id, on: true },
      })
      expect(blocked).toMatchObject({ ok: true, value: { refused: { code: 'writesOff' } } })
      expect(host.mutations.map((entry) => entry.cmd.kind)).toEqual(['prepare'])
      const ops = host.ticketFrames.map((frame) => TicketsOp.parse(frame.op).kind)
      expect(ops.includes('subscribe')).toBe(synced)
      expect(ops).not.toContain('commit')
    })
  })
}
