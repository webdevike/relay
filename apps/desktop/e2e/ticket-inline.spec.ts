// Inline comments and private assistant asks on the ticket page against a stand-in Relay host with
// `tickets` and `tickets.writes` (fixture e2e/fixtures/tickets/ENG-9101.json): selecting
// description text offers Comment and Quote; Comment goes prepare -> exact-text confirm -> one
// commit carrying `documentContentId`, `quotedText` and the Relay-only anchor context, and the
// thread shows anchored (an amber highlight on the words). An @Astra question in that thread is a
// private ask to her item session (fake omp) and sends no gate write at all. No network.
//
//   pnpm build && pnpm e2e:run e2e/ticket-inline.spec.ts --retries 0 --max-failures 1
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { TICKETS_FEATURE, TICKETS_WRITES_FEATURE, TicketDetail } from '@relay/protocol'
import { test as base, expect } from './fixtures'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { makeEvaFixture } from './helpers/eva-fixture'
import { APP_DIR } from './helpers/paths'

let host: FakeRelayHost
let ompLog = ''

const test = base.extend({
  launchEnv: async ({}, use) => {
    const fx = makeEvaFixture()
    // Astra and Nova are registry assistants: a private ask starts her own item session (fake omp).
    const assistants = path.join(fx.env.EVAOS_EVA_ROOT!, '.omp/assistant')
    for (const id of ['astra', 'nova']) {
      fs.mkdirSync(path.join(assistants, `agents/${id}`), { recursive: true })
      fs.writeFileSync(path.join(assistants, `agents/${id}/prime.md`), `You are ${id}.\n`)
    }
    fs.writeFileSync(
      path.join(assistants, 'agents.json'),
      JSON.stringify({
        agents: [
          { id: 'astra', title: 'Astra', scope: 'eCard Systems work', avatar: 'astra-2' },
          { id: 'nova', title: 'Nova', scope: 'Product', avatar: 'nova-1' },
        ],
      }),
    )
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-ticket-inline-'))
    ompLog = path.join(root, 'fake-omp.log')
    const relayDir = path.join(root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    host.features = ['render.report', TICKETS_FEATURE, TICKETS_WRITES_FEATURE]
    // The fixture's description and comment images (a 1x1 PNG each), so nothing 404s.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    for (const media of host.useTicketDiscussionFixture()) host.serveFile(media, png, 'image/png')
    await use({
      ...fx.env,
      EVAOS_RELAY_DIR: relayDir,
      FAKE_OMP_LOG: ompLog,
      FAKE_OMP_DELAY_MS: '5',
    })
    await host.close()
    fs.rmSync(root, { recursive: true, force: true })
    fx.cleanup()
  },
})

test.use({ startOnChat: false })

const SHOTS = path.join(__dirname, '..', 'test-results', 'ticket-inline')
const sel = (id: string): string => `[data-testid="${id}"]`
type Shell = { __evaosShell: { openPlace(page: string): void } }
type Mutation = {
  kind: string
  documentContentId?: string
  quotedText?: string
  anchor?: { prefix: string; suffix: string }
  body?: string
}
type Op = { kind: string; mutation?: Mutation }
const writes = (): Op[] => host.mutations.map((m) => m.cmd as Op)

/** The fake omp's prompts so far (each private ask that reached a session). */
const prompts = (): string[] =>
  fs.existsSync(ompLog)
    ? fs
        .readFileSync(ompLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { event: string; detail: { message?: string } })
        .filter((e) => e.event === 'prompt')
        .map((e) => e.detail.message ?? '')
    : []

test('inline comment: select, confirm, one commit, anchored; @Astra in it stays private', async ({
  app,
  shell,
}) => {
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.setSize(1280, 900))
  await shell.evaluate(() => (window as unknown as Shell).__evaosShell.openPlace('ticket:ENG-9101'))
  const description = shell.locator(sel('ticket-description'))
  await expect(description).toContainText('The flow, as drawn', { timeout: 30_000 })

  // Select "flow, as drawn" in the rendered description: the toolbar offers Comment and Quote.
  await shell.evaluate(() => {
    const body = document.querySelector('[data-testid="ticket-description"] [data-inline-body]')!
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = (n as Text).data.indexOf('flow, as drawn')
      if (at < 0) continue
      const r = document.createRange()
      r.setStart(n, at)
      r.setEnd(n, at + 'flow, as drawn'.length)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(r)
      return
    }
    throw new Error('no description text')
  })
  await expect(shell.locator(sel('selection-toolbar'))).toBeVisible()
  await expect(shell.locator(sel('selection-quote'))).toBeVisible()
  fs.mkdirSync(SHOTS, { recursive: true })
  await shell.screenshot({ path: path.join(SHOTS, 'selection.png') })
  await shell.locator(sel('selection-comment')).click()

  // The box opens at the words; the post asks for the exact text first.
  const box = shell.locator(sel('inline-composer'))
  await box.fill('Which flow is this?')
  await shell.locator(sel('inline-composer-send')).click()
  await expect(shell.locator(sel('review-confirm-text'))).toHaveText('Which flow is this?')
  // The confirm shows what the host's gate approved: the exact text and the quote it binds.
  await expect(shell.locator(sel('approval-quote'))).toHaveText('flow, as drawn')
  expect(writes().map((w) => w.kind)).toEqual(['prepare'])
  expect(writes()[0]).toMatchObject({ viewerId: 'user-isaac' })
  await shell.locator(sel('review-confirm-post')).click()

  // One commit, on the description's document, with the quote and where it sat.
  await expect.poll(() => writes().filter((w) => w.kind === 'commit').length).toBe(1)
  const commit = writes().find((w) => w.kind === 'commit')!
  expect(commit.mutation).toMatchObject({
    kind: 'comment',
    documentContentId: 'doc-issue-9101',
    quotedText: 'flow, as drawn',
    body: 'Which flow is this?',
    anchor: { prefix: 'The', suffix: ':' },
  })

  // Anchored: an amber highlight over the words, and the thread opens from it.
  const highlight = shell.locator(sel('inline-highlight')).first()
  await expect(highlight).toBeVisible()
  const hl = (await highlight.boundingBox())!
  expect(hl.width).toBeGreaterThan(20)
  await shell.screenshot({ path: path.join(SHOTS, 'anchored.png') })
  await highlight.focus()
  await shell.keyboard.press('Enter')
  const pop = shell.locator(sel('inline-thread-popover'))
  await expect(pop.locator(sel('ticket-comment-body'))).toContainText('Which flow is this?')
  await expect(pop.locator('blockquote')).toContainText('flow, as drawn')

  // @Astra in the thread: "Only you", then her private session gets it with the thread; no gate write.
  const before = host.mutations.length
  await pop.getByRole('button', { name: 'Reply' }).first().click()
  const reply = pop.locator(sel('ticket-reply-box'))
  await reply.fill('@Astra what does this flow cover?')
  await expect(pop.locator(sel('composer-private'))).toContainText('Only you')
  await pop.locator(sel('ticket-reply-box-send')).click()
  await expect
    .poll(() => prompts().find((p) => p.includes('what does this flow cover?')) ?? '', {
      timeout: 20_000,
    })
    .toContain('On the description text: "flow, as drawn"')
  await expect(pop.locator(sel('assistant-reply'))).toHaveAttribute('data-agent', 'astra')
  await expect(pop.locator(sel('review-astra-question')).first()).toContainText(
    '@Astra what does this flow cover?',
  )
  expect(host.mutations.length).toBe(before)
  await expect(shell.locator(sel('review-confirm-text'))).toHaveCount(0)
  await shell.screenshot({ path: path.join(SHOTS, 'private-ask.png') })
})

test('local discussion on an off-screen block stays anchored after reopen without posting', async ({
  shell,
}) => {
  const key = 'ENG-9101'
  const original = TicketDetail.parse(
    JSON.parse(fs.readFileSync(path.join(APP_DIR, `e2e/fixtures/tickets/${key}.json`), 'utf8')),
  )
  const lines = Array.from({ length: 100 }, () => 'A line in a very tall block.  ').join('\n')
  const ticket = {
    ...original,
    description: `First bounded block.\n\n${lines}\n\nBottom block proof.`,
  }
  host.ticketReads.set(`ticket:${key}`, { ticket })
  const open = (key: string) =>
    shell.evaluate(
      (key) => (window as unknown as Shell).__evaosShell.openPlace(`ticket:${key}`),
      key,
    )
  await open(key)
  const description = shell.getByTestId('ticket-description')
  const top = description.getByText('First bounded block.', { exact: true })
  const target = description.getByText('Bottom block proof.', { exact: true })
  await top.hover()
  await expect(target).not.toBeInViewport()
  await description.getByTestId('selection-block-annotate').click()
  await shell.getByRole('menuitem', { name: 'Bottom block proof.' }).click()
  const note = shell.getByTestId('inline-local-note')
  await expect(target).toBeInViewport()
  await expect(note).toBeVisible()
  await expect(note).toBeFocused()
  await note.fill('Only on this device')
  await shell.getByTestId('inline-local-save').click()
  await expect(note).toHaveCount(0)
  const list = description.getByTestId('local-annotations')
  const row = list.getByTestId('local-annotation')
  const thread = shell.getByTestId('local-annotation-thread')
  const anchor = description.getByRole('button', { name: 'Local note on “Bottom block proof.”' })
  await expect(row).toContainText('Only on this device')
  await row.getByRole('button', { name: 'Jump to note' }).click()
  await expect(thread).toContainText('Only on this device. Nothing is posted.')
  await expect(thread.getByTestId('local-annotation-comment').first()).toContainText('Test Owner')
  await thread.getByTestId('inline-local-reply').fill('Follow up locally')
  await thread.getByTestId('inline-local-save-reply').click()
  await expect(row).toContainText('1 reply')
  const reply = thread.getByTestId('local-annotation-comment').last()
  await expect(reply).toContainText('Follow up locally')
  await reply.getByTestId('comment-react-add').click()
  await shell.getByRole('button', { name: 'React 🚀' }).click()
  await expect(reply.getByRole('button', { name: '🚀 1' })).toHaveAttribute('aria-pressed', 'true')
  await reply.getByRole('button', { name: 'Edit local reply' }).click()
  await reply.getByTestId('inline-local-edit').fill('Edited local reply')
  await reply.getByTestId('inline-local-save-edit').click()
  await expect(reply).toContainText('Edited local reply')
  await thread.getByRole('button', { name: 'Resolve local thread' }).click()
  await expect(row).toHaveAttribute('data-resolved', 'true')
  await expect(thread.getByTestId('inline-local-reply')).toHaveCount(0)
  expect(host.mutations).toHaveLength(0)

  await open('ENG-9001')
  await expect(top).toHaveCount(0)
  await open(key)
  await expect(row).toHaveAttribute('data-resolved', 'true')
  await expect(row).toContainText('1 reply')
  await expect(anchor).toHaveCount(0)
  await row.getByRole('button', { name: 'Jump to note' }).click()
  await expect(reply).toContainText('Edited local reply')
  await expect(reply.getByRole('button', { name: '🚀 1' })).toHaveAttribute('aria-pressed', 'true')
  await thread.getByRole('button', { name: 'Reopen local thread' }).click()
  await expect(row).not.toHaveAttribute('data-resolved', 'true')
  await expect(anchor).toBeInViewport()
  await shell
    .getByTestId('inline-thread-popover')
    .getByRole('button', { name: 'Close', exact: true })
    .click()
  await anchor.focus()
  await shell.keyboard.press('Enter')
  await expect(thread).toContainText('Bottom block proof.')
  await expect(thread.getByTestId('inline-local-reply')).toBeVisible()
  expect(host.mutations).toHaveLength(0)
})
