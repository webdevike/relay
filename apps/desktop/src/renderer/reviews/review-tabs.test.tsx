import { MantineProvider } from '@mantine/core'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as TilingStore from '../tiling/tiling-store'

const ROW = {
  repo: 'eCardSystems/api',
  number: 172,
  title: 'Fix the thing',
  url: 'https://github.com/eCardSystems/api/pull/172',
  author: 'sam',
  draft: false,
  updatedAt: Date.now(),
}
const TICKET = {
  key: 'ENG-6648',
  title: 'Row borders',
  url: 'https://linear.app/ecard/issue/ENG-6648',
  reason: 'assigned you',
  actor: 'sam',
  updatedAt: Date.now(),
  unread: false,
}
const THREAD = {
  kind: 'reply',
  channel: 'C0123',
  channelName: '#ui-ux',
  threadTs: '1793389459.456979',
  ts: '1793389459.456979',
  author: 'sam',
  text: 'hello there',
  url: 'https://x.slack.com/archives/C0123/p1793389459456979',
  updatedAt: Date.now(),
}

/** Per-test answers by channel (the PR page's writes, guide, approvable); they win over the defaults. */
let handlers: Record<string, (arg: Record<string, unknown>) => unknown> = {}
const invoke = vi.fn(async (ch: string, arg?: Record<string, unknown>) => {
  const h = handlers[ch]
  if (h) return h(arg ?? {})
  if (ch === 'reviews.queue') {
    return {
      ok: true,
      value: {
        needs: [ROW],
        reviewing: [],
        completed: [],
        completedTotal: 0,
        created: [],
        fetchedAt: Date.now(),
        done: {},
      },
    }
  }
  if (ch === 'reviews.linearQueue') return { ok: true, value: [TICKET] }
  if (ch === 'reviews.slackQueue') {
    return { ok: true, value: { rows: [THREAD], fetchedAt: Date.now() } }
  }
  if (ch === 'reviews.pr') return { ok: false, error: { code: 'x', message: 'no gh in tests' } }
  return { ok: false, error: { code: 'x', message: 'not in tests' } }
})
const listeners = new Map<string, Set<(v: unknown) => void>>()
/** Main's push of an item session (`reviews.astraUpdate`). */
const pushAstra = (item: unknown): void =>
  act(() => {
    for (const cb of listeners.get('reviews.astraUpdate') ?? []) cb(item)
  })
vi.mock('../ipc', () => ({
  invoke: (...a: unknown[]) => invoke(...(a as [string, Record<string, unknown>])),
  on: (channel: string, cb: (v: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set()
    listeners.set(channel, set)
    set.add(cb)
    return () => set.delete(cb)
  },
}))
const openPlace = vi.fn()
vi.mock('../navigation/navigate', () => ({
  openPlace: (...a: unknown[]) => openPlace(...a),
  setNavigator: () => {},
}))
const openLink = vi.fn()
vi.mock('../navigation/open-link', () => ({ openLink: (...a: unknown[]) => openLink(...a) }))
const openPlaceBeside = vi.fn()
vi.mock('../tiling/tiling-store', async (orig) => ({
  ...(await orig<typeof TilingStore>()),
  openPlaceBeside: (...a: unknown[]) => openPlaceBeside(...a),
}))

import { createTabs, placeOf, type Place } from '@evaos/shell-core'
import { activePlace, tabsStore } from '../tabs/tabs-store'
import { ticketPlace } from '../tickets/ticket-place'
import { InboxDone } from './InboxDone'
import { ReviewPage } from './ReviewPage'
import { ReviewsList } from './ReviewsList'
import { ReviewsPage } from './ReviewsPage'
import { reviewPlaceOf } from './review-place'
import { loadLinear, openReviewItem, resetReviewsForTests, reviewsStore } from './reviews-store'
import type { ReviewPr } from '@evaos/contract'
import { applyUiPrefs, getPref, parseBool } from '../ui-prefs'
import { PrView } from './PrView'
import { PrComments } from './PrComments'

const seed = (here: Place): void =>
  tabsStore.setState(
    {
      tabs: createTabs([{ id: 0, here, back: [], forward: [], pinned: false }], 0),
      loaded: true,
    },
    true,
  )
const wrap = (ui: React.ReactNode) => render(<MantineProvider>{ui}</MantineProvider>)

const PR_PLACE = reviewPlaceOf({ kind: 'pr', repo: ROW.repo, number: ROW.number })
const TICKET_PLACE = ticketPlace(TICKET.key)
const LEGACY_TICKET_PLACE = reviewPlaceOf({ kind: 'linear', key: TICKET.key })
const THREAD_PLACE = reviewPlaceOf({
  kind: 'slack',
  channel: THREAD.channel,
  threadTs: THREAD.threadTs,
})

beforeEach(() => {
  invoke.mockClear()
  handlers = {}
  openPlace.mockClear()
  openLink.mockClear()
  openPlaceBeside.mockClear()
  resetReviewsForTests()
  reviewsStore.setState({ view: 'for-me' })
  seed(placeOf('reviews'))
})

describe('queue rows open review places', () => {
  it('a plain click on the Reviews page selects in place, as before', async () => {
    wrap(<ReviewsList />)
    fireEvent.click(await screen.findByTestId('review-row-172'))
    expect(reviewsStore.getState().selected?.number).toBe(172)
    expect(openPlace).not.toHaveBeenCalled()
  })

  it('a plain click elsewhere goes to the item’s own place in this tab, like a chat or board', async () => {
    seed(placeOf('dashboard'))
    wrap(<ReviewsList />)
    fireEvent.click(await screen.findByTestId('review-row-172'))
    expect(openPlace).toHaveBeenLastCalledWith(PR_PLACE, { newTab: false })
    expect(reviewsStore.getState().selected).toBeNull()
  })

  it('Cmd-click and middle-click open a background tab, Cmd+Shift-click a split', async () => {
    wrap(<ReviewsList />)
    openPlaceBeside.mockClear()
    const pr = await screen.findByTestId('review-row-172')
    fireEvent.click(pr, { metaKey: true })
    expect(openPlaceBeside).toHaveBeenLastCalledWith(PR_PLACE)
    fireEvent.click(pr, { metaKey: true, shiftKey: true })
    expect(openPlaceBeside).toHaveBeenCalledTimes(2)
    fireEvent(pr, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(openPlaceBeside).toHaveBeenCalledTimes(3)
    const ticket = await screen.findByTestId('review-ticket-ENG-6648')
    fireEvent.click(ticket, { metaKey: true, shiftKey: true })
    expect(openPlaceBeside).toHaveBeenLastCalledWith(TICKET_PLACE)
    const thread = await screen.findByTestId('review-slack-row')
    fireEvent(thread, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(openPlaceBeside).toHaveBeenLastCalledWith(THREAD_PLACE)
    // None of these leave the workspace's own tab, and the page's selection never moved.
    expect(openPlace).not.toHaveBeenCalled()
    expect(reviewsStore.getState().selected).toBeNull()
    // A right-button auxclick is not a middle-click.
    fireEvent(pr, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }))
    expect(openPlaceBeside).toHaveBeenCalledTimes(5)
  })

  it('the context menu offers a new tab, a split pane and the browser', async () => {
    wrap(<ReviewsList />)
    fireEvent.contextMenu(await screen.findByTestId('review-row-172'))
    fireEvent.click(await screen.findByTestId('review-row-menu-tab'))
    expect(openPlace).toHaveBeenLastCalledWith(PR_PLACE, { newTab: true })
    fireEvent.contextMenu(await screen.findByTestId('review-ticket-ENG-6648'))
    fireEvent.click(await screen.findByTestId('review-row-menu-split'))
    expect(openPlaceBeside).toHaveBeenLastCalledWith(TICKET_PLACE)
    fireEvent.contextMenu(await screen.findByTestId('review-row-172'))
    fireEvent.click(await screen.findByTestId('review-row-menu-link'))
    expect(openLink).toHaveBeenLastCalledWith(ROW.url, { reviews: false })
  })

  it('marks the row of the review tab that is open', async () => {
    seed(PR_PLACE)
    wrap(<ReviewsList />)
    await waitFor(() =>
      expect(screen.getByTestId('review-row-172')).toHaveAttribute('data-active', 'true'),
    )
  })

  it('a Linear row opens its ticket page (the Board’s), on the Reviews page too', async () => {
    wrap(<ReviewsList />)
    fireEvent.click(await screen.findByTestId('review-ticket-ENG-6648'))
    expect(openPlace).toHaveBeenLastCalledWith(TICKET_PLACE, { newTab: false })
    expect(reviewsStore.getState().selected).toBeNull()
    fireEvent.contextMenu(screen.getByTestId('review-ticket-ENG-6648'))
    fireEvent.click(await screen.findByTestId('review-row-menu-tab'))
    expect(openPlace).toHaveBeenLastCalledWith(TICKET_PLACE, { newTab: true })
  })

  it('marks the Linear row of the ticket page that is open', async () => {
    seed(TICKET_PLACE)
    wrap(<ReviewsList />)
    await waitFor(() =>
      expect(screen.getByTestId('review-ticket-ENG-6648')).toHaveAttribute('data-active', 'true'),
    )
  })
})

describe('ReviewPage', () => {
  it('turns a Linear review place (an older tab) into its ticket page', async () => {
    seed(LEGACY_TICKET_PLACE)
    wrap(<ReviewPage place={LEGACY_TICKET_PLACE} />)
    await waitFor(() => expect(activePlace(tabsStore.getState())).toEqual(TICKET_PLACE))
    expect(openPlace).not.toHaveBeenCalled()
  })

  it('shows a Slack thread from the place alone', async () => {
    seed(THREAD_PLACE)
    wrap(<ReviewPage place={THREAD_PLACE} />)
    expect(await screen.findByTestId('review-place')).toBeInTheDocument()
  })

  it('a Linear item a link asked Reviews for goes on to its ticket page in that tab', async () => {
    wrap(<ReviewsPage place={placeOf('reviews')} />)
    await act(async () => {
      openReviewItem(TICKET.url)
    })
    await waitFor(() => expect(activePlace(tabsStore.getState())).toEqual(TICKET_PLACE))
    expect(reviewsStore.getState().ticketAsk).toBeNull()
  })

  it('loads the pull request itself, not the page selection, and says when it cannot', async () => {
    seed(PR_PLACE)
    wrap(<ReviewPage place={PR_PLACE} />)
    expect(
      await screen.findByText("Couldn't load the pull request: no gh in tests"),
    ).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith('reviews.pr', { repo: ROW.repo, number: 172 })
    expect(reviewsStore.getState().selected).toBeNull()
  })

  it('refuses an id the app did not make', () => {
    const odd = placeOf('review:other:1')
    wrap(<ReviewPage place={odd} />)
    expect(screen.getByTestId('review-place-unknown')).toBeInTheDocument()
  })
})

describe('the ticket page header: Reviews Done', () => {
  const header = () => wrap(<InboxDone ticketKey={TICKET.key} title={TICKET.title} />)

  it('marks the inbox ticket done with the same reviews.done, then leaves for Reviews', async () => {
    handlers['reviews.done'] = () => ({ ok: true, value: { [TICKET.url]: Date.now() } })
    seed(TICKET_PLACE)
    await loadLinear(false)
    header()
    fireEvent.click(await screen.findByTestId('review-done'))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('reviews.done', {
        url: TICKET.url,
        updatedAt: expect.any(Number),
        done: true,
      }),
    )
    // Held back like the inbox row: the button goes, and the tab goes back to Reviews.
    await waitFor(() => expect(screen.queryByTestId('review-done')).toBeNull())
    expect(activePlace(tabsStore.getState()).page).toBe('reviews')
    expect(calls('reviews.linearComment')).toEqual([])
  })

  it('keeps the ticket open when Done fails', async () => {
    handlers['reviews.done'] = () => ({ ok: false, error: { code: 'x', message: 'offline' } })
    seed(TICKET_PLACE)
    await loadLinear(false)
    header()
    fireEvent.click(await screen.findByTestId('review-done'))
    await waitFor(() => expect(calls('reviews.done')).toHaveLength(1))
    expect(screen.getByTestId('review-done')).toBeInTheDocument()
    expect(activePlace(tabsStore.getState())).toEqual(TICKET_PLACE)
  })

  it('shows no Done for a ticket that is not waiting in the inbox', async () => {
    await loadLinear(false)
    wrap(<InboxDone ticketKey="ENG-1" title="Elsewhere" />)
    expect(screen.queryByTestId('review-done')).toBeNull()
  })
})

const HEAD = 'a'.repeat(40)
const ACTIONS: NonNullable<ReviewPr['actions']> = {
  viewerLogin: 'webdevike',
  viewerPermission: 'WRITE',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  methods: { merge: true, squash: true, rebase: false },
  mergeQueue: { required: false, inQueue: false, entryState: null },
  reviews: [{ login: 'noah', state: 'APPROVED', at: 1 }],
  checks: [
    {
      name: 'test',
      state: 'fail',
      url: null,
      workflow: 'CI',
      runId: 7,
      runNumber: 3,
      attempt: 1,
      headSha: HEAD,
    },
    {
      name: 'build',
      state: 'pass',
      url: null,
      workflow: 'CI',
      runId: 7,
      runNumber: 3,
      attempt: null,
      headSha: HEAD,
    },
    {
      name: 'lint',
      state: 'pass',
      url: null,
      workflow: null,
      runId: null,
      runNumber: null,
      attempt: null,
      headSha: HEAD,
    },
  ],
}

const prOf = (over: Partial<ReviewPr> = {}): ReviewPr => ({
  repo: 'eCardSystems/api',
  number: 42,
  title: 'ENG-7 Pay out refunds in one batch',
  url: 'https://github.com/eCardSystems/api/pull/42',
  state: 'OPEN',
  draft: false,
  author: { login: 'todd', avatarUrl: null },
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  body: 'Refunds go out in one batch.',
  bodyReactions: [{ emoji: '🎉', users: ['noah'] }],
  base: 'main',
  head: 'refund-batch',
  headSha: HEAD,
  additions: 1,
  deletions: 1,
  reviewers: [{ login: 'noah', state: 'APPROVED' }],
  assignees: [],
  labels: [],
  milestone: null,
  projects: [],
  participants: ['todd', 'noah', 'sam'],
  commits: [],
  timeline: [
    {
      kind: 'comment',
      author: 'noah',
      body: 'Looks right',
      state: null,
      at: Date.now() - 30_000,
      id: 101,
    },
  ],
  checks: [],
  files: [{ path: 'src/a.ts', additions: 1, deletions: 1, change: 'MODIFIED' }],
  diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
  actions: ACTIONS,
  ...over,
})

const showPr = (pr: ReviewPr, onRefresh = vi.fn()) =>
  wrap(<PrView pr={pr} fetchedAt={Date.now()} now={Date.now()} onRefresh={onRefresh} />)

const calls = (ch: string) => invoke.mock.calls.filter((c) => c[0] === ch).map((c) => c[1])

/** One assistant's item session on the PR as main sends it: Isaac's ask, then her answer. */
const astraItem = (agent: string, [ask, answer]: string[]) => ({
  url: prOf().url,
  title: `${agent} · api#42`,
  file: 'f.jsonl',
  turns: [
    ...(ask ? [{ id: 'u', role: 'user', text: ask, streaming: false, at: Date.now() }] : []),
    ...(answer
      ? [{ id: 'a', role: 'assistant', text: answer, streaming: false, at: Date.now() }]
      : []),
  ],
  working: false,
  waiting: null,
  error: null,
  agent,
})

/** The gate approves every prepare and every commit lands (a merge reads back `merged`). */
const gateOk = (): void => {
  handlers['reviews.prPrepare'] = () => ({
    ok: true,
    value: {
      source: 'host',
      ok: true,
      approval: { id: 'ap-1', expiresAt: Date.now() + 120_000, summary: 'Write it' },
    },
  })
  handlers['reviews.prCommit'] = (a) => ({
    ok: true,
    value: {
      source: 'host',
      ok: true,
      outcome: { opId: a['opId'], state: 'done', result: { merge: 'merged' } },
    },
  })
}

describe('PrView', () => {
  beforeEach(() => applyUiPrefs({}))
  // jsdom has no scrolling; a private thread scrolls its newest answer into view.
  Element.prototype.scrollIntoView ??= () => {}

  it('has Guide, Diff and Comments; Comments first, checks in the sidebar not a tab', async () => {
    handlers['reviews.guide'] = () => ({
      ok: false,
      error: { code: 'x', message: 'no guide in tests' },
    })
    showPr(prOf())
    expect(screen.getByTestId('review-conversation')).toHaveTextContent('Looks right')
    expect(screen.queryByTestId('review-tab-checks')).toBeNull()
    expect(screen.getByTestId('review-checks')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('review-tab-diff'))
    expect(await screen.findByTestId('review-files')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('review-tab-guide'))
    await waitFor(() => expect(calls('reviews.guide')).toHaveLength(1))
    // View in Diff and the dock's Review changes stay on the Guide and Diff tabs.
    expect(screen.getByTestId('review-changes')).toBeInTheDocument()
  })

  it('lists each check and re-runs a failed run once, without a confirm', async () => {
    gateOk()
    // Two failed jobs of one Actions run: one Re-run failed, on the first.
    const checks = ACTIONS.checks.map((c) => (c.name === 'build' ? { ...c, state: 'fail' } : c))
    showPr(prOf({ actions: { ...ACTIONS, checks } }))
    const rows = screen.getAllByTestId('pr-check')
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('test'),
      expect.stringContaining('build'),
      expect.stringContaining('lint'),
    ])
    expect(screen.getAllByTestId('pr-check-rerun')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('pr-check-rerun'))
    await waitFor(() => expect(calls('reviews.prCommit')).toHaveLength(1))
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    expect(calls('reviews.prCommit')[0]).toMatchObject({
      mutation: { kind: 'rerun', runId: 7, attempt: 1, headSha: HEAD },
    })
  })

  it('merges after a confirm naming the head, base, method and outcome: one prepare, one commit', async () => {
    gateOk()
    const onRefresh = vi.fn()
    showPr(prOf(), onRefresh)
    fireEvent.click(screen.getByTestId('pr-merge-start'))
    expect(await screen.findByTestId('pr-merge-Head')).toHaveTextContent('aaaaaaa')
    expect(screen.getByTestId('pr-merge-Base')).toHaveTextContent('main')
    expect(screen.getByTestId('pr-merge-Method')).toHaveTextContent('Squash')
    expect(screen.getByTestId('pr-merge-confirm')).toHaveTextContent('Merge now')
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('pr-merge-confirm'))
    await waitFor(() =>
      expect(screen.getByTestId('pr-merge')).toHaveAttribute('data-state', 'merged'),
    )
    const mutation = {
      kind: 'merge',
      method: 'squash',
      expectHead: HEAD,
      expectBase: 'main',
    }
    expect(calls('reviews.prPrepare')).toEqual([
      { login: 'webdevike', mutation: expect.objectContaining(mutation) },
    ])
    expect(calls('reviews.prCommit')).toEqual([
      expect.objectContaining({
        login: 'webdevike',
        approvalId: 'ap-1',
        mutation: expect.objectContaining(mutation),
      }),
    ])
    expect(onRefresh).toHaveBeenCalled()
  })

  it('a refusal shows the reason and commits nothing', async () => {
    handlers['reviews.prPrepare'] = () => ({
      ok: true,
      value: {
        source: 'host',
        ok: false,
        refused: { code: 'writesOff', message: 'Writes are off on the host' },
      },
    })
    showPr(prOf())
    expect(screen.getByTestId('pr-merge-start')).toHaveTextContent('Merge')
    fireEvent.click(screen.getByTestId('pr-merge-start'))
    fireEvent.click(await screen.findByTestId('pr-merge-confirm'))
    expect(await screen.findByTestId('pr-merge-note')).toHaveTextContent(
      'Writes are off on the host',
    )
    expect(calls('reviews.prCommit')).toHaveLength(0)
  })

  it('never offers auto-merge: a PR GitHub won’t merge right now shows why (the status line’s words), with no button', () => {
    showPr(prOf({ actions: { ...ACTIONS, mergeStateStatus: 'BLOCKED' } }))
    expect(screen.queryByTestId('pr-merge-start')).toBeNull()
    expect(screen.getByTestId('pr-status-line')).toHaveTextContent('Blocked: 1 failing check')
    expect(screen.getByTestId('pr-merge-none')).toHaveTextContent('1 failing check')
  })

  it('hides merge, re-run, request review and reactions without the host’s actions facts', () => {
    showPr(prOf({ actions: undefined }))
    expect(screen.queryByTestId('pr-merge')).toBeNull()
    expect(screen.queryByTestId('pr-check-rerun')).toBeNull()
    expect(screen.queryByTestId('pr-request-review')).toBeNull()
    expect(screen.queryByTestId('pr-react-add')).toBeNull()
    // The status still reads from the PR itself.
    expect(screen.getByTestId('pr-status-line')).toBeInTheDocument()
  })

  it('folds the sidebar to a status strip and keeps the choice', async () => {
    showPr(prOf({ actions: { ...ACTIONS, mergeStateStatus: 'BEHIND' } }))
    expect(screen.queryByTestId('pr-strip')).toBeNull()
    fireEvent.click(screen.getByTestId('pr-sidebar-toggle'))
    expect(screen.queryByTestId('review-rail')).toBeNull()
    expect(screen.getByTestId('pr-strip-line')).toHaveTextContent('Blocked: 1 failing check')
    expect(getPref('reviews.prSidebar', true, parseBool)).toBe(false)
  })

  it('in a compact pane starts folded and opens a Details sheet without changing the kept choice', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(520)
    try {
      showPr(prOf())
      expect(screen.getByTestId('review-detail')).toHaveAttribute('data-narrow', 'true')
      expect(screen.queryByTestId('review-rail')).toBeNull()
      expect(screen.getByTestId('pr-strip')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('pr-sidebar-toggle'))
      expect(await screen.findByTestId('review-rail')).toBeInTheDocument()
      expect(getPref('reviews.prSidebar', true, parseBool)).toBe(true)
    } finally {
      width.mockRestore()
    }
  })

  it('posts a comment only after the gate’s confirm, and asks @Astra privately', async () => {
    gateOk()
    handlers['reviews.astraAsk'] = () => ({
      ok: true,
      value: {
        url: prOf().url,
        title: 'x',
        file: 'f',
        turns: [],
        working: true,
        waiting: null,
        error: null,
      },
    })
    showPr(prOf())
    const box = screen.getByTestId('review-composer')
    fireEvent.change(box, { target: { value: 'Ship it' } })
    fireEvent.click(screen.getByTestId('review-composer-send'))
    expect(await screen.findByTestId('review-confirm-text')).toHaveTextContent('Ship it')
    expect(calls('reviews.prCommit')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('review-confirm-post'))
    await waitFor(() => expect(calls('reviews.prCommit')).toHaveLength(1))
    expect(calls('reviews.prPrepare')[0]).toMatchObject({
      mutation: { kind: 'comment', body: 'Ship it' },
    })

    fireEvent.change(box, { target: { value: '@Astra is the batch idempotent?' } })
    fireEvent.click(screen.getByTestId('review-composer-send'))
    await waitFor(() => expect(calls('reviews.astraAsk')).toHaveLength(1))
    expect(calls('reviews.prPrepare')).toHaveLength(1)
    expect(calls('reviews.comment')).toHaveLength(0)
  })

  it('PR conversation: each assistant in her own private session, nothing public, no Use as reply', async () => {
    gateOk()
    handlers['reviews.astraAsk'] = () => ({ ok: true, value: astraItem('nova', []) })
    showPr(prOf())
    const box = screen.getByTestId('review-composer')
    fireEvent.change(box, { target: { value: '(@Nova, is the batch idempotent?)' } })
    expect(screen.getByTestId('composer-private')).toHaveTextContent('Only you')
    fireEvent.click(screen.getByTestId('review-composer-send'))
    await waitFor(() => expect(calls('reviews.astraAsk')).toHaveLength(1))
    expect(calls('reviews.astraAsk')[0]).toMatchObject({
      url: prOf().url,
      agent: 'nova',
      text: '(@Nova, is the batch idempotent?)',
    })
    await waitFor(() => expect(box).toHaveValue(''))
    // A person and an assistant: private only, Isaac told to write people separately.
    fireEvent.change(box, { target: { value: '**@Astra** and @noah please check' } })
    expect(screen.getByTestId('composer-private')).toHaveTextContent(
      'Write a separate comment for people.',
    )
    fireEvent.click(screen.getByTestId('review-composer-send'))
    await waitFor(() => expect(calls('reviews.astraAsk')).toHaveLength(2))
    expect(calls('reviews.astraAsk')[1]).toMatchObject({ agent: 'astra' })
    pushAstra(astraItem('nova', ['(@Nova, is the batch idempotent?)', 'Yes, by opId.']))
    const reply = await screen.findByTestId('assistant-reply')
    expect(reply).toHaveAttribute('data-agent', 'nova')
    expect(reply).toHaveTextContent('Yes, by opId.')
    expect(screen.queryByTestId('review-astra-use')).toBeNull()
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    expect(calls('reviews.prCommit')).toHaveLength(0)
    expect(calls('reviews.comment')).toHaveLength(0)
  })

  it('PR Diff: an assistant ask on a line goes to her session with the line, never to GitHub', async () => {
    gateOk()
    handlers['reviews.astraAsk'] = () => ({ ok: true, value: astraItem('nova', []) })
    showPr(prOf())
    fireEvent.click(screen.getByTestId('review-tab-diff'))
    fireEvent.click((await screen.findAllByTestId('review-diff-addline'))[0]!)
    const box = await screen.findByTestId('review-inline-composer')
    fireEvent.change(box, { target: { value: '_@Nova_ why b?' } })
    fireEvent.click(screen.getByTestId('review-inline-composer-send'))
    await waitFor(() => expect(calls('reviews.astraAsk')).toHaveLength(1))
    const ask = calls('reviews.astraAsk')[0]!
    expect(ask).toMatchObject({ agent: 'nova', url: prOf().url })
    expect(ask['text']).toMatch(/^\(On src\/a\.ts line 1(, old side)?\) _@Nova_ why b\?$/)
    pushAstra(astraItem('nova', [String(ask['text']), 'Because the batch is new.']))
    const reply = await within(screen.getByTestId('review-files')).findByTestId('assistant-reply')
    expect(reply).toHaveAttribute('data-agent', 'nova')
    expect(within(reply).queryByTestId('review-astra-use')).toBeNull()
    // A reply in her thread stays in it: the same session, naming the anchored thread.
    fireEvent.change(within(reply).getByTestId('review-astra-thread-input'), {
      target: { value: 'and the old side?' },
    })
    fireEvent.click(within(reply).getByRole('button', { name: 'Reply' }))
    await waitFor(() => expect(calls('reviews.astraAsk')).toHaveLength(2))
    expect(calls('reviews.astraAsk')[1]).toMatchObject({ agent: 'nova' })
    expect(calls('reviews.astraAsk')[1]!['text']).toMatch(
      /^\(Reply in your thread on "\(On src\/a\.ts line 1/,
    )
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    expect(calls('reviews.prCommit')).toHaveLength(0)
    expect(calls('reviews.comment')).toHaveLength(0)
  })

  it('a capable host’s read without actions facts refuses the comment (Retry re-reads), never legacy', async () => {
    gateOk()
    const onRefresh = vi.fn()
    showPr(prOf({ actions: undefined, writeGate: true }), onRefresh)
    fireEvent.change(screen.getByTestId('review-composer'), { target: { value: 'Ship it' } })
    fireEvent.click(screen.getByTestId('review-composer-send'))
    expect(await screen.findByTestId('mutation-notice')).toHaveTextContent('PR actions unavailable')
    expect(screen.queryByTestId('review-confirm-post')).toBeNull()
    fireEvent.click(screen.getByTestId('mutation-retry'))
    expect(onRefresh).toHaveBeenCalled()
    expect(screen.getByTestId('review-composer')).toHaveValue('Ship it')
    expect(calls('reviews.comment')).toHaveLength(0)
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    expect(calls('reviews.prCommit')).toHaveLength(0)
  })

  it('without a capable host (old host, flags off) the comment keeps the legacy confirmed path', async () => {
    handlers['reviews.comment'] = () => ({ ok: true, value: { url: 'u' } })
    showPr(prOf({ actions: undefined }))
    fireEvent.change(screen.getByTestId('review-composer'), { target: { value: 'Ship it' } })
    fireEvent.click(screen.getByTestId('review-composer-send'))
    expect(await screen.findByTestId('review-confirm-text')).toHaveTextContent('Ship it')
    expect(calls('reviews.comment')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('review-confirm-post'))
    await waitFor(() =>
      expect(calls('reviews.comment')).toEqual([
        { repo: 'eCardSystems/api', number: 42, body: 'Ship it' },
      ]),
    )
    expect(calls('reviews.prPrepare')).toHaveLength(0)
  })

  it('shows who reacted and sets Isaac’s reaction as desired state', async () => {
    gateOk()
    const onRefresh = vi.fn()
    const pr = prOf()
    const { rerender } = showPr(pr, onRefresh)
    const chip = screen.getAllByTestId('pr-reaction')[0]!
    expect(chip).toHaveTextContent('🎉1')
    fireEvent.click(chip)
    await waitFor(() => expect(calls('reviews.prCommit')).toHaveLength(1))
    expect(calls('reviews.prPrepare')).toHaveLength(0)
    expect(calls('reviews.prCommit')[0]).toMatchObject({
      mutation: { kind: 'react', target: { kind: 'prBody' }, emoji: 'hooray', on: true },
    })
    expect(screen.getAllByTestId('pr-reaction')[0]).toHaveTextContent('🎉1')
    await waitFor(() => expect(onRefresh).toHaveBeenCalled())
    const incoming = { ...pr, bodyReactions: [{ emoji: '🎉', users: ['noah', 'webdevike'] }] }
    rerender(
      <MantineProvider>
        <PrView pr={incoming} fetchedAt={Date.now()} now={Date.now()} onRefresh={onRefresh} />
      </MantineProvider>,
    )
    expect(screen.getAllByTestId('pr-reaction')[0]).toHaveTextContent('🎉2')
  })

  it('discussion-only PR gate confirms the contextual reply and groups the provider readback', async () => {
    gateOk()
    const pr = prOf({ discussionGate: true, discussionOnly: true, writeGate: true })
    const onRefresh = vi.fn()
    const { rerender } = showPr(pr, onRefresh)
    const body = `In reply to [this comment](${pr.url}#issuecomment-101).\n\nReply here`
    handlers['reviews.prPrepare'] = () => ({
      ok: true,
      value: {
        source: 'host',
        ok: true,
        approval: {
          id: 'approval',
          expiresAt: Date.now() + 60_000,
          summary: 'Reply to noah',
          text: body,
        },
      },
    })
    const parent = () =>
      screen.getByText('Looks right').closest<HTMLElement>('[data-testid="pr-comment"]')!
    fireEvent.click(within(parent()).getByTestId('pr-reply'))
    fireEvent.change(screen.getByTestId('pr-reply-box'), { target: { value: 'Reply here' } })
    fireEvent.click(screen.getByTestId('pr-reply-box-send'))
    expect(await screen.findByTestId('review-confirm-text')).toHaveTextContent('issuecomment-101')
    expect(calls('reviews.prCommit')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('review-confirm-post'))
    await waitFor(() => expect(onRefresh).toHaveBeenCalled())
    expect(calls('reviews.prCommit')).toEqual([
      expect.objectContaining({
        approvalId: 'approval',
        login: 'webdevike',
        mutation: {
          kind: 'issueReply',
          repo: pr.repo,
          number: pr.number,
          commentId: 101,
          body: 'Reply here',
        },
      }),
    ])
    expect(within(parent()).queryByText('Reply here')).not.toBeInTheDocument()
    const incoming: ReviewPr = {
      ...pr,
      timeline: [
        ...pr.timeline,
        { kind: 'comment', id: 102, author: 'webdevike', state: null, at: Date.now(), body },
      ],
    }
    rerender(
      <MantineProvider>
        <PrView pr={incoming} fetchedAt={Date.now()} now={Date.now()} onRefresh={onRefresh} />
      </MantineProvider>,
    )
    expect(within(parent()).getByText('Reply here')).toBeVisible()
    expect(screen.queryByTestId('pr-check-rerun')).not.toBeInTheDocument()
  })

  it('focuses only the exact discussion from provider readback, including a later missing row', () => {
    const onChanged = vi.fn()
    const wrong = prOf()
    const renderComments = (pr: ReviewPr, id: string) => (
      <MantineProvider>
        <PrComments pr={pr} now={Date.now()} onChanged={onChanged} focusCommentId={id} />
      </MantineProvider>
    )
    const { rerender } = render(renderComments(wrong, 'line-303'))
    expect(document.querySelector('[data-flash]')).toBeNull()
    const pr: ReviewPr = {
      ...wrong,
      timeline: [
        ...wrong.timeline,
        {
          kind: 'review',
          nodeId: 'review-node',
          body: 'Review body',
          author: 'todd',
          state: 'COMMENTED',
          at: Date.now(),
        },
      ],
      reviewComments: [
        {
          id: 303,
          inReplyTo: null,
          path: 'src/a.ts',
          line: 5,
          originalLine: 5,
          side: 'RIGHT',
          outdated: false,
          author: 'todd',
          body: 'Line body',
          at: Date.now(),
        },
      ],
    }
    for (const [id, body] of [
      ['line-303', 'Line body'],
      ['issue-101', 'Looks right'],
      ['review-review-node', 'Review body'],
    ] as const) {
      rerender(renderComments(pr, id))
      expect(document.activeElement).toHaveAttribute('data-discussion-id', id)
      expect(document.activeElement).toHaveAttribute('data-flash', 'true')
      expect(document.activeElement).toHaveTextContent(body)
    }
  })

  it('submits a draft review (request changes with a summary) through the existing confirm', async () => {
    handlers['reviews.review'] = () => ({ ok: true, value: { ok: true } })
    showPr(prOf())
    fireEvent.click(screen.getByTestId('review-changes'))
    fireEvent.click(await screen.findByText('Request changes'))
    expect(screen.getByTestId('review-submit')).toBeDisabled()
    fireEvent.change(screen.getByTestId('review-body'), { target: { value: 'Needs a test' } })
    fireEvent.click(screen.getByTestId('review-submit'))
    await waitFor(() =>
      expect(calls('reviews.review')).toEqual([
        { repo: 'eCardSystems/api', number: 42, event: 'request-changes', body: 'Needs a test' },
      ]),
    )
  })

  it('links the tickets its title names to their pages', () => {
    showPr(prOf())
    fireEvent.click(screen.getByTestId('pr-linked-ticket'))
    expect(openPlace).toHaveBeenCalledWith(placeOf('ticket:ENG-7'))
  })

  it('says how long each check ran', () => {
    const at = (s: number): number => 1_700_000_000_000 + s * 1000
    const checks = [
      { name: 'test', state: 'pass', url: null, startedAt: at(0), completedAt: at(87) },
      { name: 'build', state: 'pass', url: null, startedAt: at(10), completedAt: at(4000) },
      // Not finished (or an older host): no time, its state instead.
      { name: 'lint', state: 'pass', url: null, startedAt: at(0), completedAt: null },
    ]
    const passing = ACTIONS.checks.map((c) => ({ ...c, state: 'pass', attempt: null }))
    showPr(prOf({ checks, actions: { ...ACTIONS, checks: passing } }))
    expect(screen.getAllByTestId('pr-check-time').map((t) => t.textContent)).toEqual([
      '1m 27s',
      '1h 6m',
      'pass',
    ])
    expect(screen.getByTestId('review-rail')).toHaveTextContent('Checks3/3 passing')
  })

  it('inside a ticket: no top bar of its own, buttons on the tab row, the Guide first, the ticket linked', () => {
    handlers['reviews.guide'] = () => ({ ok: false, error: { code: 'x', message: 'no guide' } })
    wrap(
      <PrView
        pr={prOf()}
        fetchedAt={Date.now()}
        now={Date.now()}
        onRefresh={vi.fn()}
        ticket={{ key: 'ENG-7', title: 'Refund batches' }}
      />,
    )
    expect(document.querySelector('.eva-rv-topbar')).toBeNull()
    expect(screen.getByTestId('review-tab-guide')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('review-changes').closest('.eva-rv-tabrow')).not.toBeNull()
    expect(screen.getByTestId('review-head-state')).toHaveTextContent('Open')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('#42')
    expect(screen.getByTestId('pr-linked-ticket')).toHaveTextContent('ENG-7Refund batches')
  })
})
