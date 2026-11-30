// After building Relay Desktop:
// EVAOS_BOARD_UI_CHECK=<path/to/ui-check.ts> pnpm e2e:run e2e/board-provider-proof.spec.ts --project=parallel --output=test-results/provider --retries 0 --max-failures 1
// Keep the default comparison screenshots local, or set EVAOS_BOARD_PROOF_DIR to an output directory.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { runInNewContext } from 'node:vm'
import type { Locator, Page } from '@playwright/test'
import { PNG } from 'pngjs'
import { expect, test as base } from './fixtures'
import { pickScheme } from './helpers/appearance'
import {
  startBoardThrowawayHost,
  type BoardThrowawayHost,
  type ProviderEvent,
} from './helpers/board-throwaway-host'
import { FIXTURES_DIR, REPO_ROOT } from './helpers/paths'

const SIZE = { width: 1440, height: 900 }
const TICKET = 'ENG-7752'
const TICKET_BODY = 'Saved the date range after reopening the report.'
const PR_BODY = 'Reviewed the quarter boundary in the changed report.'
const REVIEW_BODY = 'Please keep the saved range when the report is reopened with another quarter.'
const REVIEW_HEAD = 'c'.repeat(40)
const REJECTED = 'Disposable provider rejects this exact draft.'
const QUOTE = 'a range across multiple quarters'
const BLOCK = 'Keep the saved range when reopening the report.'
const QUOTE_NOTE = 'Keep this exact range wording in the acceptance criteria.'
const BLOCK_NOTE = 'Check the restore behavior with one saved range.'
const OUT = process.env.EVAOS_BOARD_PROOF_DIR ?? path.join(REPO_ROOT, 'proof/board-parity/actual')

const test = base.extend<{ providerHost: BoardThrowawayHost }>({
  providerHost: async ({ configDir }, use, testInfo) => {
    const host = await startBoardThrowawayHost(configDir)
    try {
      await use(host)
    } finally {
      try {
        if (testInfo.status !== testInfo.expectedStatus) {
          await testInfo.attach('disposable-provider-at-failure', {
            body: JSON.stringify(host.readProvider(), null, 2),
            contentType: 'application/json',
          })
        }
      } finally {
        await host.stop()
      }
    }
  },
  launchEnv: async ({ providerHost }, use) => use(providerHost.env),
})

test.use({ startOnChat: false, toolPanes: false, reducedMotion: 'reduce' })

async function shot(shell: Page, name: string): Promise<void> {
  await shell.mouse.move(SIZE.width - 12, SIZE.height - 12)
  const png = await shell.screenshot({
    path: path.join(OUT, `${name}.png`),
    scale: 'css',
    animations: 'disabled',
  })
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([SIZE.width, SIZE.height])
}

async function selectText(shell: Page, body: Locator, quote: string): Promise<void> {
  // Measure caret positions, then let Chromium select naturally with real Playwright mouse input.
  const hit = await body.evaluate((el, text) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = (node as Text).data.indexOf(text)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.collapse(true)
      const first = range.getBoundingClientRect()
      range.setStart(node, at + text.length)
      range.collapse(true)
      const last = range.getBoundingClientRect()
      return {
        start: [first.left, first.top + first.height / 2],
        end: [last.left, last.top + last.height / 2],
      }
    }
    throw new Error(`Cannot select ${text}`)
  }, quote)
  await shell.mouse.move(hit.start[0]!, hit.start[1]!)
  await shell.mouse.down()
  try {
    await shell.mouse.move(hit.end[0]!, hit.end[1]!, { steps: 10 })
  } finally {
    await shell.mouse.up()
  }
  expect(await shell.evaluate(() => window.getSelection()?.toString().trim())).toBe(quote)
}

/** Sample Chromium's decoded bytes through its real local media URL, without mutating the DOM. */
async function expectDecodedImage(
  image: Locator,
  fixture: 'before.png' | 'after.png',
): Promise<void> {
  const expected = PNG.sync.read(
    fs.readFileSync(path.join(FIXTURES_DIR, 'agent-widgets/media', fixture)),
  )
  const x = 10
  const y = 60
  const offset = 4 * (y * expected.width + x)
  await expect
    .poll(() =>
      image.evaluate(
        async (img: HTMLImageElement, sample) => {
          if (!img.complete || img.naturalWidth < 1) return null
          const blob = await (await fetch(img.currentSrc)).blob()
          const bitmap = await createImageBitmap(blob, sample.x, sample.y, 1, 1, {
            colorSpaceConversion: 'none',
          })
          try {
            const context = new OffscreenCanvas(1, 1).getContext('2d')!
            context.drawImage(bitmap, 0, 0)
            return [img.naturalWidth, img.naturalHeight, ...context.getImageData(0, 0, 1, 1).data]
          } finally {
            bitmap.close()
          }
        },
        { x, y },
      ),
    )
    .toEqual([expected.width, expected.height, ...expected.data.subarray(offset, offset + 4)])
}

async function confirmComment(
  shell: Page,
  host: BoardThrowawayHost,
  composer: Locator,
  send: Locator,
  body: string,
): Promise<void> {
  const before = host.readProvider().events.filter((e) => e.result !== 'read')
  await composer.fill(body)
  await send.click()
  const modal = shell.getByRole('dialog')
  await expect(modal.getByTestId('review-confirm-text')).toHaveText(body)
  expect(host.readProvider().events.filter((e) => e.result !== 'read')).toEqual(before)
  await modal.getByTestId('review-confirm-post').click()
  await expect(modal).toHaveCount(0)
}

function expectReadback(
  events: ProviderEvent[],
  provider: ProviderEvent['provider'],
  body: string,
): void {
  const commit = events.findIndex(
    (e) => e.provider === provider && e.result === 'committed' && e.body === body,
  )
  expect(commit).toBeGreaterThanOrEqual(0)
  expect(events.slice(commit + 1)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ provider, result: 'read', bodies: expect.arrayContaining([body]) }),
    ]),
  )
}

interface UiAuditReport {
  findings?: { severity: 'error' | 'warn' | 'info' }[]
  error?: string
}

function uiAudit():
  ((options: { scope: string; width: number; mobile: boolean }) => UiAuditReport) | null {
  const script = process.env.EVAOS_BOARD_UI_CHECK
  if (!script) return null
  // The optional audit repo is selected at runtime. Its self-contained, read-only probe runs
  // in Playwright's actual renderer without opening or attaching to another debug endpoint.
  const code = `process.stdout.write((await import(${JSON.stringify(path.resolve(script))})).audit.toString())`
  const source = execFileSync('bun', ['-e', code], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  })
  return runInNewContext(`(${source})`)
}

test('board ticket and nested PR use real authenticated provider commits and readback', async ({
  app,
  shell,
  providerHost,
}, testInfo) => {
  test.setTimeout(150_000)
  fs.mkdirSync(OUT, { recursive: true })
  const audit = uiAudit()
  const audits: Record<string, UiAuditReport> = {}
  async function capture(name: string, scope: string): Promise<void> {
    await shot(shell, name)
    if (audit) {
      const report = await shell.evaluate(audit, {
        scope: `[data-testid="${scope}"]`,
        width: SIZE.width,
        mobile: false,
      })
      expect(report.error).toBeUndefined()
      expect(Array.isArray(report.findings)).toBe(true)
      audits[name] = report
      fs.writeFileSync(path.join(OUT, 'provider-ui-check.json'), JSON.stringify(audits, null, 2))
    }
  }
  await app.evaluate(({ BaseWindow }, size) => {
    BaseWindow.getAllWindows()[0]!.setContentSize(size.width, size.height)
  }, SIZE)
  await pickScheme(shell, 'dark')
  await shell
    .getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Board', exact: true })
    .click()
  const board = shell.getByTestId('agents-board')
  const card = board.getByTestId(`agents-card-${TICKET}`)
  await expect(card).toBeVisible({ timeout: 30_000 })
  await capture('board', 'agents-board')

  const ticket = shell.getByTestId('ticket-page')
  const description = ticket.getByTestId('ticket-description')
  const ticketBox = ticket.getByTestId('ticket-composer')
  const linkedPr = ticket.getByTestId('ticket-prlist-board-fixture-268')
  await card.click()
  await expect(description).toContainText(QUOTE)
  await expect(linkedPr).toBeVisible()
  const thumbnail = description.getByRole('button', { name: 'Open Ticket screenshot' })
  await capture('ticket', 'ticket-page')
  await thumbnail.scrollIntoViewIfNeeded()
  await expectDecodedImage(thumbnail.locator('img'), 'before.png')
  await capture('media-ticket', 'ticket-page')
  await thumbnail.click()
  const viewer = shell.getByTestId('image-viewer').getByRole('dialog')
  await expect(viewer).toBeVisible()
  await expectDecodedImage(viewer.locator('img'), 'before.png')
  await capture('media-lightbox', 'image-viewer')
  await shell.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)
  const commentThumbnail = ticket.getByRole('button', { name: 'Open Comment screenshot' })
  await commentThumbnail.scrollIntoViewIfNeeded()
  await expectDecodedImage(commentThumbnail.locator('img'), 'after.png')
  await capture('media-comments', 'ticket-page')
  await commentThumbnail.click()
  await expectDecodedImage(viewer.locator('img'), 'after.png')
  await capture('media-comment-lightbox', 'image-viewer')
  await shell.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)

  // Quote an actual selection into the provider composer, then save two separate local notes.
  const text = description.locator('[data-inline-body]')
  await text
    .getByText(`The transaction detail report should accept ${QUOTE}.`)
    .scrollIntoViewIfNeeded()
  await selectText(shell, text, QUOTE)
  await ticket.getByTestId('selection-quote').click()
  await expect(ticketBox).toHaveValue(new RegExp(`> ${QUOTE}`))
  await ticketBox.fill('')
  await text
    .getByText(`The transaction detail report should accept ${QUOTE}.`)
    .scrollIntoViewIfNeeded()
  await selectText(shell, text, QUOTE)
  await ticket.getByTestId('selection-annotate').click()
  const note = shell.getByTestId('inline-local-note')
  const save = shell.getByTestId('inline-local-save')
  await note.fill(QUOTE_NOTE)
  await save.click()
  await description.hover()
  await description.getByTestId('selection-block-annotate').click()
  await shell.getByRole('menuitem', { name: BLOCK }).click()
  await note.fill(BLOCK_NOTE)
  await save.click()
  const local = ticket.getByTestId('local-annotations')
  await expect(local.getByTestId('local-annotation')).toHaveCount(2)
  await expect(local).toContainText(QUOTE_NOTE)
  await expect(local).toContainText(BLOCK_NOTE)
  expect(providerHost.readProvider().events.filter((e) => e.result !== 'read')).toEqual([])
  await local.scrollIntoViewIfNeeded()
  await capture('media-annotation', 'local-annotations')

  await confirmComment(
    shell,
    providerHost,
    ticketBox,
    ticket.getByTestId('ticket-composer-send'),
    TICKET_BODY,
  )
  await expect(
    ticket.getByTestId('ticket-comment-body').getByText(TICKET_BODY, { exact: true }),
  ).toBeVisible()
  expect(providerHost.readProvider().linear).toEqual([
    expect.objectContaining({ body: TICKET_BODY, id: expect.stringMatching(/^[\da-f-]{36}$/) }),
  ])
  await confirmComment(
    shell,
    providerHost,
    ticketBox,
    ticket.getByTestId('ticket-composer-send'),
    REJECTED,
  )
  await expect(ticket.getByTestId('mutation-notice')).toHaveAttribute('data-kind', 'failed')
  await expect(ticketBox).toHaveValue(REJECTED)
  expect(providerHost.readProvider().linear).toHaveLength(1)
  await capture('ticket-provider-rejected', 'ticket-page')

  // Leave the route and come back through the card; validate a new provider read and local reopen.
  await ticket.getByTestId('ticket-crumb-board').click()
  await expect(card).toBeVisible()
  const beforeTicketReopen = providerHost.readProvider().events.length
  await card.click()
  await expect(
    ticket.getByTestId('ticket-comment-body').getByText(TICKET_BODY, { exact: true }),
  ).toBeVisible()
  await expect(local.getByTestId('local-annotation')).toHaveCount(2)
  await expect(local).toContainText(QUOTE_NOTE)
  await expect(local).toContainText(BLOCK_NOTE)
  await expect
    .poll(() =>
      providerHost
        .readProvider()
        .events.slice(beforeTicketReopen)
        .some((e) => e.provider === 'linear' && e.bodies?.includes(TICKET_BODY)),
    )
    .toBe(true)
  const notePopover = shell.getByTestId('inline-thread-popover')
  for (const [target, body] of [
    [QUOTE, QUOTE_NOTE],
    [BLOCK, BLOCK_NOTE],
  ] as const) {
    await local
      .getByTestId('local-annotation')
      .filter({ hasText: body })
      .getByRole('button', { name: 'Jump to note' })
      .click()
    await expect(ticket.getByRole('button', { name: `Local note on “${target}”` })).toBeVisible()
    await expect(notePopover.locator('blockquote')).toHaveText(target)
    await expect(notePopover).toContainText(body)
  }
  await capture('media-annotation-saved-local', 'ticket-page')
  await notePopover.getByRole('button', { name: 'Close' }).click()
  await capture('ticket-reopened', 'ticket-page')

  await linkedPr.click()
  const pr = shell.getByTestId('ticket-pr-page')
  await expect(pr.getByTestId('review-detail')).toBeVisible({ timeout: 30_000 })
  await expect(pr.getByTestId('review-head-id')).toHaveText('board-fixture')
  await expect(pr.getByTestId('review-guide-overview')).toContainText('selected report range')
  await expect(pr.getByTestId('review-guide-section')).toHaveCount(3)
  await expect(pr.getByTestId('review-guide-proof')).toContainText('Proof')
  await capture('pr-guide', 'ticket-pr-page')
  const proofImage = pr.getByTestId('review-guide-proof').getByAltText('PR proof screenshot')
  await proofImage.scrollIntoViewIfNeeded()
  await expectDecodedImage(proofImage, 'before.png')
  await capture('pr-guide-attachment', 'ticket-pr-page')
  await pr.getByTestId('review-tab-diff').click()
  const files = pr.getByTestId('review-files')
  await expect(files.getByTestId('review-file-tree')).toBeVisible()
  await expect(files.locator('[data-file="src/reports/date-range.ts"]')).toContainText(
    'multiQuarter',
  )
  await capture('pr-files', 'ticket-pr-page')
  await pr.getByTestId('review-tab-comments').click()
  await pr.getByTestId('review-comments-timeline').click()
  const prTimeline = pr.getByTestId('review-timeline')
  await expect(prTimeline.getByTestId('review-timeline-event').first()).toBeVisible()
  await expect(prTimeline).toContainText('Keep the selected date range')
  await capture('pr-timeline', 'ticket-pr-page')
  await pr.getByTestId('review-comments-timeline').click()
  const conversation = pr.getByTestId('review-conversation')
  await expect(conversation).toContainText('The range picker is ready for another look.')
  await capture('pr-conversation', 'ticket-pr-page')
  const prBox = pr.getByTestId('review-composer')
  const prSend = pr.getByTestId('review-composer-send')
  await confirmComment(shell, providerHost, prBox, prSend, PR_BODY)
  await expect(conversation.getByText(PR_BODY, { exact: true })).toBeVisible()
  expect(providerHost.readProvider().github).toEqual([
    expect.objectContaining({ id: 101, body: PR_BODY }),
  ])
  await confirmComment(shell, providerHost, prBox, prSend, REJECTED)
  await expect(pr.getByTestId('mutation-notice')).toHaveAttribute('data-kind', 'failed')
  await expect(prBox).toHaveValue(REJECTED)
  expect(providerHost.readProvider().github).toHaveLength(1)
  await capture('pr-provider-rejected', 'ticket-pr-page')

  // A gated GitHub Actions change, not merely a button's visibility or a synthetic optimistic row.
  await pr.getByTestId('pr-check-rerun').click()
  await expect.poll(() => providerHost.readProvider().runAttempt).toBe(2)
  await expect(pr.getByTestId('pr-check')).toHaveAttribute('data-state', 'pending')
  await expect(pr.getByTestId('pr-check-rerun')).toHaveCount(0)

  // Cancel one draft without posting; submit a second only after seeing the provider's exact confirmation.
  const beforeReview = providerHost.readProvider().events.filter((e) => e.result !== 'read')
  const reviewAction = pr.getByTestId('review-changes')
  const review = shell.getByRole('dialog', { name: 'Review changes' })
  await reviewAction.click()
  await review.getByText('Request changes', { exact: true }).click()
  await review.getByTestId('review-body').fill('This canceled draft must never reach the provider.')
  await capture('pr-review-draft', 'review-body')
  await review.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(review).toHaveCount(0)
  expect(providerHost.readProvider().githubReviews).toEqual([])
  expect(providerHost.readProvider().events.filter((e) => e.result !== 'read')).toEqual(
    beforeReview,
  )

  await reviewAction.click()
  await review.getByText('Request changes', { exact: true }).click()
  await review.getByTestId('review-body').fill(REVIEW_BODY)
  await review.getByTestId('review-submit').click()
  await expect(shell.getByTestId('review-confirm-text')).toHaveText(REVIEW_BODY)
  await expect(shell.getByTestId('approval-summary')).toContainText(REVIEW_HEAD.slice(0, 7))
  expect(providerHost.readProvider().events.filter((e) => e.result !== 'read')).toEqual(
    beforeReview,
  )
  await shell.getByTestId('review-confirm-post').click()
  const submittedReview = {
    id: 201,
    body: REVIEW_BODY,
    head: REVIEW_HEAD,
    decision: 'CHANGES_REQUESTED',
  }
  await expect
    .poll(() => providerHost.readProvider().githubReviews)
    .toMatchObject([submittedReview])
  await expect(conversation.getByText(REVIEW_BODY, { exact: true })).toBeVisible()
  await expect(
    pr.getByTestId('pr-reviewer').getByRole('img', { name: 'Changes', exact: true }),
  ).toBeVisible()
  await capture('pr-review-committed', 'ticket-pr-page')

  await shell
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('button', { name: TICKET })
    .click()
  await expect(description).toBeVisible()
  const beforePrReopen = providerHost.readProvider().events.length
  await linkedPr.click()
  await pr.getByTestId('review-tab-comments').click()
  await expect(conversation.getByText(PR_BODY, { exact: true })).toBeVisible()
  await expect(conversation.getByText(REVIEW_BODY, { exact: true })).toBeVisible()
  await expect(pr.getByTestId('pr-check')).toHaveAttribute('data-state', 'pending')
  await expect
    .poll(() =>
      providerHost
        .readProvider()
        .events.slice(beforePrReopen)
        .some((e) => e.provider === 'github' && e.bodies?.includes(PR_BODY)),
    )
    .toBe(true)
  await expect
    .poll(() =>
      providerHost
        .readProvider()
        .events.slice(beforePrReopen)
        .some((e) =>
          e.reviews?.some(
            ({ head, body, decision }) =>
              head === REVIEW_HEAD && body === REVIEW_BODY && decision === submittedReview.decision,
          ),
        ),
    )
    .toBe(true)
  await capture('pr-reopened', 'ticket-pr-page')
  await pr.getByTestId('review-comments-timeline').click()
  const reviewEvent = pr.getByTestId('review-timeline-event').filter({ hasText: REVIEW_BODY })
  await expect(reviewEvent).toContainText('requested changes')
  await capture('pr-review-readback', 'ticket-pr-page')

  await ticket.getByTestId('ticket-crumb-board').click()
  await shell.getByTestId('agents-view-timeline').click()
  await expect(shell.getByTestId('timeline')).toBeVisible()
  await expect(shell.locator(`.wx-bar[data-id=":${TICKET}"]`)).toBeVisible()
  await capture('timeline', 'timeline')

  const proof = providerHost.readProvider().events
  const writes = proof.filter((e) => e.result !== 'read')
  expect(writes).toMatchObject([
    {
      provider: 'linear',
      operation: 'commentCreate',
      result: 'committed',
      body: TICKET_BODY,
      credentialPinned: true,
    },
    {
      provider: 'linear',
      operation: 'commentCreate',
      result: 'rejected',
      body: REJECTED,
      credentialPinned: true,
    },
    {
      provider: 'github',
      operation: 'pr comment',
      result: 'committed',
      body: PR_BODY,
      credentialPinned: true,
    },
    {
      provider: 'github',
      operation: 'pr comment',
      result: 'rejected',
      body: REJECTED,
      credentialPinned: true,
    },
    {
      provider: 'github',
      operation: 'rerun failed',
      result: 'committed',
      id: 7700,
      credentialPinned: true,
    },
    {
      provider: 'github',
      operation: 'submit review',
      result: 'committed',
      ...submittedReview,
      credentialPinned: true,
    },
  ])
  expectReadback(proof, 'linear', TICKET_BODY)
  expectReadback(proof, 'github', PR_BODY)
  expect(proof).toContainEqual({ provider: 'linear', operation: 'private image', result: 'read' })
  expect(proof).toContainEqual({
    provider: 'linear',
    operation: 'private comment image',
    result: 'read',
  })
  expect(proof).toContainEqual({ provider: 'github', operation: 'private image', result: 'read' })
  const evidence = JSON.stringify(proof, null, 2)
  fs.writeFileSync(path.join(OUT, 'provider-events.json'), evidence)
  await testInfo.attach('disposable-provider', { body: evidence, contentType: 'application/json' })
  const auditErrors = Object.entries(audits).flatMap(([capture, report]) =>
    (report.findings ?? [])
      .filter((finding) => finding.severity === 'error')
      .map((finding) => ({ capture, ...finding })),
  )
  expect(auditErrors, 'provider proof UI audit errors').toEqual([])
})
