import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPr } from '@evaos/contract'
import signedImages from '@relay/protocol/fixtures/signed-images.json'
import { imageSources } from '@relay/protocol/markdown-images'
import type { MainContext } from '../context'
import type { ToolRun } from '../context-popover/pr-source'
import { createConfigStore } from '../config-store'
import { registerReviewsIpc } from './reviews-ipc'
import { REVIEWS_MEDIA_DIR, reviewsMediaFile } from './review-media'

const handlers = new Map<string, (args: unknown) => Promise<unknown>>()
vi.mock('../ipc/handle', () => ({
  handle: (_ctx: unknown, channel: string, fn: (args: unknown) => Promise<unknown>) =>
    handlers.set(channel, fn),
}))
vi.mock('./linear-inbox', () => ({ registerLinearInbox: () => {} }))
vi.mock('./slack-inbox', () => ({ registerSlackInbox: () => {} }))
vi.mock('./astra-sessions', () => ({ registerAstraSessions: () => {} }))

const HEAD = 'a'.repeat(40)
const BASE = 'c'.repeat(40)
const PARENTHETICAL_UPLOAD =
  'https://private-user-images.githubusercontent.com/1/a(b).png?jwt=SECRETJWT'
const externalImage = 'https://example.com/a.png'
const privateDestinations: Partial<Record<string, string>> = {
  'signed URL as its own link text': signedImages.signed,
  'entity-escaped signed URL as link text': signedImages.signed,
  'signed URL with parentheses as the text and destination of a link': PARENTHETICAL_UPLOAD,
}
const cases = [
  ...Object.entries(signedImages.forms).map(([name, body]) => ({
    name,
    body,
    source: signedImages.signed,
    review: true,
  })),
  ...Object.entries(signedImages.links).map(([name, body]) => ({
    name,
    body,
    source:
      privateDestinations[name] ??
      (name === "signed URL in a public image's title" ? externalImage : null),
    review: false,
  })),
]
const caseBody = (id: number, body: string): string => `### Fixture ${id}\n\n${body}`
const providerBytes = (url: string) =>
  new Uint8Array([0x89, 0x50, url === PARENTHETICAL_UPLOAD ? 2 : 1])
const raw = {
  number: 7,
  title: 'Lock',
  url: 'https://github.com/o/r/pull/7',
  state: 'OPEN',
  isDraft: false,
  author: { login: 'sam' },
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  body: cases.map(({ body }, i) => caseBody(i, body)).join('\n\n'),
  baseRefName: 'main',
  headRefName: 'lock',
  headRefOid: HEAD,
  baseRefOid: BASE,
  additions: 0,
  deletions: 0,
  commits: [],
  files: [],
  reviewRequests: [],
  latestReviews: [],
  reviews: cases.flatMap(({ body, review }, i) =>
    review
      ? [
          {
            author: { login: `review-${i}` },
            state: 'COMMENTED',
            body,
            submittedAt: '2026-11-01T00:00:00Z',
          },
        ]
      : [],
  ),
  comments: cases.map(({ body }, i) => ({
    author: { login: `comment-${i}` },
    body,
    createdAt: '2026-11-01T00:00:00Z',
  })),
  assignees: [],
  labels: [],
  milestone: null,
  projectItems: [],
  statusCheckRollup: [],
}
const run: ToolRun = async (_bin, args) => {
  if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify(raw) }
  if (args[0] === 'api' && args[1] === `repos/o/r/compare/${BASE}...${HEAD}`)
    return { code: 0, stdout: '' }
  if (args[0] === 'auth') return { code: 0, stdout: 'tok\n' }
  return { code: 1, stdout: '' }
}

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviews media ipc '))
  const ctx = {
    config: createConfigStore(dir),
    env: { live: true, e2e: false, claudeBin: 'claude', evaRoot: dir, configDir: dir },
  } as unknown as MainContext
  registerReviewsIpc(ctx, run)
})
afterEach(() => {
  handlers.clear()
  vi.unstubAllGlobals()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('reviews.pr answers no signed image URL', () => {
  it.each(['served', 'unavailable'] as const)(
    'localizes the media from each original description section, comment and review without leaking private URLs (%s)',
    async (mode) => {
      const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
        return mode === 'served'
          ? new Response(providerBytes(url), { headers: { 'content-type': 'image/png' } })
          : new Response('no', { status: 404 })
      })
      vi.stubGlobal('fetch', fetch)
      const pr = (await handlers.get('reviews.pr')!({ repo: 'o/r', number: 7 })) as ReviewPr
      for (const secret of signedImages.secrets) expect(JSON.stringify(pr)).not.toContain(secret)
      const sections = new Map(
        [
          ...pr.body.matchAll(
            /^### Fixture (\d+)\n+([\s\S]*?)(?=^### Fixture \d+\n|$(?![\s\S]))/gm,
          ),
        ].map((section) => [Number(section[1]), section[2]]),
      )
      const check = (name: string, body: string, expected: string | null): void => {
        const sources = imageSources(body)
        if (expected === null || expected === externalImage) {
          expect(sources, name).toEqual(expected === null ? [] : [externalImage])
          return
        }
        if (mode === 'unavailable') {
          expect(sources, name).toEqual(['/reviews/media/unavailable'])
          return
        }
        expect(sources, name).toEqual([
          expect.stringMatching(/^\/reviews\/media\/[0-9a-f]{40}\.png$/),
        ])
        const file = reviewsMediaFile(path.join(dir, REVIEWS_MEDIA_DIR), sources[0]!)
        expect(file, name).not.toBeNull()
        expect([...fs.readFileSync(file!)], name).toEqual([...providerBytes(expected)])
      }
      for (const [i, { name, source, review }] of cases.entries()) {
        expect(sections.has(i), `description: ${name}`).toBe(true)
        check(`description: ${name}`, sections.get(i)!, source)
        const comment = pr.timeline.find(
          (row) => row.kind === 'comment' && row.author === `comment-${i}`,
        )
        expect(comment, `comment: ${name}`).toBeDefined()
        check(`comment: ${name}`, comment!.body, source)
        if (review) {
          const reviewRow = pr.timeline.find(
            (row) => row.kind === 'review' && row.author === `review-${i}`,
          )
          expect(reviewRow, `review: ${name}`).toBeDefined()
          check(`review: ${name}`, reviewRow!.body, source)
        }
      }
      expect(new Set(fetch.mock.calls.map(([url]) => url))).toEqual(
        new Set([signedImages.signed, PARENTHETICAL_UPLOAD]),
      )
      for (const [, init] of fetch.mock.calls) {
        expect(new Headers(init?.headers).get('authorization')).toBeNull()
      }
    },
  )
})
