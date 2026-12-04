// One ticket as its own page (`ticket:ENG-12`, `ticket:item/<id>`, `ticket:ENG-12/pr/o/r/7`), after
// Linear's issue view: a top bar (Board > column > key, prev/next over the board's order), a
// centered main column (title, summary, description, sub-issues, resources, activity) beside the
// properties sidebar, or, with the sidebar folded, a one-line status strip. A PR's page shows the
// PR view (TicketPrPage) under the same top bar (Board > column > key > PR #n, prev/next over the
// ticket's PRs). Reviews' Linear rows open this page too; while the
// ticket waits in the Reviews inbox the top bar carries Reviews' Done. Esc goes PR, ticket, then
// Reviews (when it came from there) or the board through the window's history, so the page left
// comes back as it was.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { ActionIcon, UnstyledButton } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { useElementSize, useMergedRef } from '@mantine/hooks'
import { notifications } from '@mantine/notifications'
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconCircle,
  IconCircleCheckFilled,
  IconCopy,
  IconDots,
  IconExternalLink,
  IconLayoutKanban,
  IconLink,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconMessageCircle,
  IconPaperclip,
  IconPlus,
  IconRefresh,
} from '@tabler/icons-react'
import type { AgentCard, ReviewPrHit } from '@evaos/contract'
import { placeKey, placeOf, type Place } from '@evaos/shell-core'
import { invoke } from '../ipc'
import { setReviewTitle } from '../eva/names-store'
import { openLink } from '../navigation/open-link'
import { openPlace } from '../navigation/navigate'
import { historyJump, navHistoryStore } from '../navigation/nav-history'
import { useReplacePlace } from '../pages/place-host'
import { DISMISS_PRIORITY, useDismissable } from '../hotkeys/dismiss'
import { InboxDone, reviewsBefore } from '../reviews/InboxDone'
import { EvaDrawer, EvaMenu } from '../overlay'
import { TicketPrPage } from './TicketPrPage'
import { SummaryCard } from './SummaryCard'
import { PrList } from './PrList'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { COLUMN_TITLE } from '../agents-board/board-view'
import { PR_ICON } from '../agents-board/CardChips'
import type { TicketPr } from '../agents-board/ticket-prs'
import { Activity, TicketDescription } from './Activity'
import { NewIssueDialog, ResourceDialog, useIssueActionsEnabled } from './IssueActions'
import { useTicketMutation } from './use-mutation'
import { RecordLinkContext } from './RecordMarkdown'
import { Reactions } from './Reactions'
import { MutationNotice } from './Composer'
import { Resources, SendTicketDialog } from './Resources'
import { StatusStrip } from './StatusStrip'
import { TicketSidebar } from './TicketSidebar'
import {
  pagePrs,
  prId,
  setSidebarOpen,
  useTicketData,
  useTicketsUi,
  type TicketData,
} from './ticket-data'
import {
  boardOrder,
  cardOfRef,
  cardPlace,
  parseTicketPlace,
  ticketHome,
  ticketPlace,
  type TicketRef,
} from './ticket-place'
import './tickets.css'

/** Re-renders every 30 s, so "5m ago" stays true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(t)
  }, [])
  return now
}

/**
 * Back to `target` through the window's history: the nearest earlier entry in this tab showing it
 * (so the board comes back with its scroll), else this tab is pointed there.
 */
function backTo(target: Place, replace: (p: Place) => void): void {
  const h = navHistoryStore.getState()
  const here = h.entries[h.index]
  const want = placeKey(target)
  for (let i = h.index - 1; i >= 0; i--) {
    const e = h.entries[i]!
    if (here && e.tab !== here.tab) continue
    if (placeKey(e.place) === want) return historyJump(i)
  }
  replace(target)
}

/** Out of a ticket: back to Reviews when it was opened from there, else to the board. */
function leaveTicket(replace: (p: Place) => void): void {
  const reviews = reviewsBefore()
  if (reviews !== null) historyJump(reviews)
  else backTo(placeOf('board'), replace)
}

/** One `reviews.prSearch` per page open (title and branch hits name more PRs). */
function usePrHits(key: string | null): ReviewPrHit[] {
  const [hits, setHits] = useState<ReviewPrHit[]>([])
  useEffect(() => {
    if (key === null) return
    let live = true
    void invoke('reviews.prSearch', { key }).then((r) => {
      if (live && r.ok) setHits(r.value)
    })
    return () => {
      live = false
    }
  }, [key])
  return hits
}

/** The board's cards in reading order, for prev/next. */
function useBoardOrder(): AgentCard[] {
  const board = useAgentsBoard((s) => s.board)
  // Search and attention filters select a starting card, not the scope of the issue stepper.
  return useMemo(
    () =>
      boardOrder(
        (board?.cards ?? []).filter((c) => !c.stale),
        [],
      ),
    [board],
  )
}

function Crumbs({
  at,
  card,
  title,
  go,
  leave,
}: {
  at: TicketRef
  card: AgentCard | null
  title: string
  go: (p: Place) => void
  leave: () => void
}) {
  const key = at.kind === 'key' ? at.id : (card?.key ?? at.id)
  return (
    <nav className="eva-tk-crumbs" aria-label="Breadcrumb" data-testid="ticket-crumbs">
      <UnstyledButton className="eva-tk-crumb" onClick={leave} data-testid="ticket-crumb-board">
        <IconLayoutKanban size={14} stroke={1.5} aria-hidden />
        Board
      </UnstyledButton>
      {card && at.pr ? (
        <>
          <IconChevronRight size={13} stroke={1.75} className="eva-tk-dim" aria-hidden />
          <UnstyledButton className="eva-tk-crumb" onClick={() => backTo(ticketHome(at), go)}>
            {COLUMN_TITLE[card.column]}
          </UnstyledButton>
        </>
      ) : null}
      <IconChevronRight size={13} stroke={1.75} className="eva-tk-dim" aria-hidden />
      {at.pr ? (
        <UnstyledButton className="eva-tk-crumb" onClick={() => backTo(ticketHome(at), go)}>
          {key}
        </UnstyledButton>
      ) : (
        <span className="eva-tk-crumb-cur">
          <span className="eva-tk-dim">{key}</span>
          <span className="eva-tk-crumb-t">{title}</span>
        </span>
      )}
      {at.pr ? (
        <>
          <IconChevronRight size={13} stroke={1.75} className="eva-tk-dim" aria-hidden />
          <span className="eva-tk-crumb-cur">PR #{at.pr.number}</span>
        </>
      ) : null}
    </nav>
  )
}

/** Copies `text` and says so. */
function copyText(text: string, what: string): void {
  void navigator.clipboard.writeText(text).then(
    () => notifications.show({ message: `Copied ${what}.` }),
    () => notifications.show({ color: 'red', message: `Couldn't copy ${what}.` }),
  )
}

/** The ticket's More menu beside the breadcrumb: copy its Linear link or its ID, open it in Linear. */
function MoreMenu({
  id,
  linearUrl,
  sendTitle,
  onRefresh,
}: {
  id: string
  linearUrl: string | null
  sendTitle: string | null
  onRefresh: () => void
}) {
  const [open, setOpen] = useState(false)
  const [sending, setSending] = useState(false)
  return (
    <>
      <EvaMenu opened={open} onChange={setOpen} position="bottom-start" width={220}>
        <EvaMenu.Target>
          <ActionIcon
            variant="subtle"
            color="gray"
            size={26}
            aria-label="More"
            data-testid="ticket-more"
          >
            <IconDots size={15} stroke={1.5} />
          </ActionIcon>
        </EvaMenu.Target>
        <EvaMenu.Dropdown>
          <EvaMenu.Item
            leftSection={<IconRefresh size={15} stroke={1.5} />}
            onClick={onRefresh}
            data-testid="ticket-refresh"
          >
            Refresh
          </EvaMenu.Item>
          {sendTitle && linearUrl ? (
            <EvaMenu.Item onClick={() => setSending(true)} data-testid="ticket-send">
              Send to Astra
            </EvaMenu.Item>
          ) : null}
          {linearUrl ? (
            <EvaMenu.Item
              leftSection={<IconLink size={15} stroke={1.5} />}
              onClick={() => copyText(linearUrl, 'the issue link')}
              data-testid="ticket-copy-link"
            >
              Copy issue link
            </EvaMenu.Item>
          ) : null}
          <EvaMenu.Item
            leftSection={<IconCopy size={15} stroke={1.5} />}
            onClick={() => copyText(id, id)}
            data-testid="ticket-copy-id"
          >
            Copy ID
          </EvaMenu.Item>
          {linearUrl ? (
            <EvaMenu.Item
              leftSection={<IconExternalLink size={15} stroke={1.5} />}
              onClick={() => openLink(linearUrl, { reviews: false })}
            >
              Open in Linear
            </EvaMenu.Item>
          ) : null}
        </EvaMenu.Dropdown>
      </EvaMenu>
      {sending && sendTitle && linearUrl ? (
        <SendTicketDialog
          ticketKey={id}
          title={sendTitle}
          url={linearUrl}
          onClose={() => setSending(false)}
        />
      ) : null}
    </>
  )
}

function IconButton({
  label,
  onClick,
  disabled,
  testid,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  testid: string
  children: ReactNode
}) {
  return (
    <Tooltip label={label} openDelay={300}>
      <ActionIcon
        variant="subtle"
        color="gray"
        size={26}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        data-testid={testid}
      >
        {children}
      </ActionIcon>
    </Tooltip>
  )
}

/**
 * Prev/next over the board's order (cards with a page; a keyless run is stepped over): `i / n`,
 * down for the next card, up for the one before.
 */
function Stepper({ card, go }: { card: AgentCard | null; go: (p: Place) => void }) {
  const order = useBoardOrder()
  const i = card ? order.findIndex((c) => c.id === card.id) : -1
  if (i < 0) return null
  const step = (d: -1 | 1): void => {
    const next = order[i + d]
    const place = next ? cardPlace(next) : null
    if (place) go(place)
  }
  return (
    <>
      <span className="eva-tk-pos" data-testid="ticket-pos">
        {i + 1} / {order.length}
      </span>
      <IconButton
        label="Next"
        onClick={() => step(1)}
        disabled={i >= order.length - 1}
        testid="ticket-next"
      >
        <IconChevronDown size={15} stroke={1.5} />
      </IconButton>
      <IconButton label="Previous" onClick={() => step(-1)} disabled={i === 0} testid="ticket-prev">
        <IconChevronUp size={15} stroke={1.5} />
      </IconButton>
    </>
  )
}

/** `i / n` over the ticket's PRs on a PR's page: down for the next PR, up for the one before. */
function PrStepper({
  at,
  prs,
  go,
}: {
  at: TicketRef
  prs: readonly TicketPr[]
  go: (p: Place) => void
}) {
  const shown = at.pr
  const i = shown ? prs.findIndex((p) => prId(p) === prId(shown)) : -1
  if (i < 0 || prs.length < 2) return null
  const step = (d: -1 | 1): void => {
    const next = prs[i + d]
    if (next) go(ticketPlace(at.id, { item: at.kind === 'item', pr: next }))
  }
  return (
    <>
      <span className="eva-tk-pos" data-testid="ticket-pr-pos">
        {i + 1} / {prs.length}
      </span>
      <IconButton
        label="Next pull request"
        onClick={() => step(1)}
        disabled={i >= prs.length - 1}
        testid="ticket-pr-next"
      >
        <IconChevronDown size={15} stroke={1.5} />
      </IconButton>
      <IconButton
        label="Previous pull request"
        onClick={() => step(-1)}
        disabled={i === 0}
        testid="ticket-pr-prev"
      >
        <IconChevronUp size={15} stroke={1.5} />
      </IconButton>
    </>
  )
}

function TopBar({
  at,
  card,
  title,
  linearUrl,
  prs,
  go,
  leave,
  onRefresh,
}: {
  at: TicketRef
  card: AgentCard | null
  title: string
  linearUrl: string | null
  prs: readonly TicketPr[]
  go: (p: Place) => void
  leave: () => void
  onRefresh: () => void
}) {
  const sidebar = useTicketsUi((s) => s.sidebar)
  return (
    <header className="eva-tk-top">
      <Crumbs at={at} card={card} title={title} go={go} leave={leave} />
      {at.kind === 'key' && !at.pr ? (
        <MoreMenu
          id={at.id}
          linearUrl={linearUrl}
          sendTitle={card?.kind === 'ticket' ? title : null}
          onRefresh={onRefresh}
        />
      ) : null}
      {at.kind === 'key' && !at.pr ? <InboxDone ticketKey={at.id} title={title} /> : null}
      <span className="eva-tk-spacer" />
      {linearUrl && !at.pr && at.kind === 'item' ? (
        <IconButton
          label="Open in Linear"
          onClick={() => openLink(linearUrl, { reviews: false })}
          testid="ticket-open-linear"
        >
          <IconExternalLink size={15} stroke={1.5} />
        </IconButton>
      ) : null}
      {at.pr ? null : (
        <IconButton
          label={sidebar ? 'Hide properties (])' : 'Show properties (])'}
          onClick={() => setSidebarOpen(!sidebar)}
          testid="ticket-sidebar-toggle"
        >
          {sidebar ? (
            <IconLayoutSidebarRightCollapse size={15} stroke={1.5} />
          ) : (
            <IconLayoutSidebarRightExpand size={15} stroke={1.5} />
          )}
        </IconButton>
      )}
      {at.pr ? <PrStepper at={at} prs={prs} go={go} /> : <Stepper card={card} go={go} />}
    </header>
  )
}

function SubIssues({ data, go }: { data: TicketData; go: (p: Place) => void }) {
  const children = data.detail?.children ?? []
  const [creating, setCreating] = useState(false)
  const enabled = useIssueActionsEnabled() && data.writeMode === 'gate'
  if (children.length === 0 && !enabled) return null
  const done = children.filter((c) => c.done).length
  return (
    <section className="eva-tk-subs" data-testid="ticket-subs">
      {enabled && data.detail ? (
        <>
          <UnstyledButton className="eva-tk-addsub" onClick={() => setCreating(true)}>
            <IconPlus size={14} stroke={1.75} aria-hidden />
            Add sub-issues
          </UnstyledButton>
          <NewIssueDialog
            opened={creating}
            onClose={() => setCreating(false)}
            parent={data.detail}
            onCreated={data.refresh}
          />
        </>
      ) : null}
      {children.length ? (
        <h3 className="eva-tk-h3">
          Sub-issues <span className="eva-tk-dim">{`${done}/${children.length}`}</span>
        </h3>
      ) : null}
      {children.map((c) => (
        <UnstyledButton
          key={c.key}
          className="eva-tk-subrow"
          onClick={() => go(ticketPlace(c.key))}
        >
          {c.done ? (
            <IconCircleCheckFilled size={15} className="eva-tk-subdone" aria-label="Done" />
          ) : (
            <IconCircle size={15} className="eva-tk-dim" aria-hidden />
          )}
          <span className="eva-tk-dim">{c.key}</span>
          <span className={c.done ? 'eva-tk-dim eva-tk-rel-t' : 'eva-tk-rel-t'}>{c.title}</span>
        </UnstyledButton>
      ))}
    </section>
  )
}

/** Scrolls to the comment box and puts the caret in it (Reply on the summary). */
function focusComposer(page: HTMLElement | null): void {
  const box = page?.querySelector<HTMLElement>('[data-ticket-composer]')
  box?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  box?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
}

/** The Linear part of the main column: description, then the comments; or why it's missing. */
function LinearMain({ at, data }: { at: TicketRef; data: TicketData }) {
  if (data.unavailable)
    return (
      <div className="eva-tk-unavail" role="status" data-testid="ticket-unavailable">
        {data.unavailable}
      </div>
    )
  if (data.detail === null)
    return (
      <div className="eva-tk-dim eva-tk-loading" data-testid="ticket-loading">
        Reading {at.id}
      </div>
    )
  return <TicketDescription data={data} />
}

function DescriptionActions({ data }: { data: TicketData }) {
  const enabled = useIssueActionsEnabled() && data.writeMode === 'gate'
  const [adding, setAdding] = useState(false)
  const w = useTicketMutation(data.me.linearViewerId, data.refresh)
  const d = data.detail
  if (!d || (!enabled && !d.reactions?.length)) return null
  return (
    <>
      <div className="eva-tk-desc-actions">
        <Reactions
          reactions={d.reactions ?? []}
          meId={data.me.linearViewerId}
          canReact={enabled && w.view.kind !== 'committing'}
          onSet={(emoji, on) => w.run({ kind: 'issueReact', issueId: d.id, emoji, on })}
        />
        {enabled ? (
          <ActionIcon
            variant="subtle"
            color="gray"
            size={24}
            aria-label="Attach link"
            onClick={() => setAdding(true)}
          >
            <IconPaperclip size={15} />
          </ActionIcon>
        ) : null}
      </div>
      <MutationNotice view={w.view} onDismiss={w.cancel} onRetry={w.retry} />
      {adding ? (
        <ResourceDialog
          ticket={d}
          viewerId={data.me.linearViewerId}
          onClose={() => setAdding(false)}
          onAdded={data.refresh}
        />
      ) : null}
    </>
  )
}

function TicketMain({
  at,
  m,
  now,
  go,
}: {
  at: TicketRef
  m: TicketPageModel
  now: number
  go: (p: Place) => void
}) {
  const { data, card } = m
  const main = useRef<HTMLElement>(null)
  const linear = at.kind === 'key'
  return (
    <RecordLinkContext.Provider
      value={(url) => {
        const pr = m.prs.find((p) => p.url.toLowerCase() === url.toLowerCase())
        return pr ? ticketPlace(at.id, { item: at.kind === 'item', pr }) : null
      }}
    >
      <main className="eva-tk-main" ref={main}>
        <h1 className="eva-tk-title" data-page-title>
          {m.title}
        </h1>
        {m.prs.length ? (
          <div className="eva-tk-mobile-prs" aria-label="Linked pull requests">
            {m.prs.map((pr) => {
              const Glyph = PR_ICON[pr.state ?? 'open']
              return (
                <UnstyledButton
                  key={prId(pr)}
                  className="eva-tk-mobile-pr"
                  data-pr={pr.state}
                  onClick={() => go(ticketPlace(at.id, { item: at.kind === 'item', pr }))}
                >
                  <Glyph className="eva-tk-prglyph" size={14} />#{pr.number}
                  {pr.state ? ` · ${pr.state}` : ''}
                </UnstyledButton>
              )
            })}
          </div>
        ) : null}
        {linear ? (
          <SummaryCard data={data} card={card} onReply={() => focusComposer(main.current)} />
        ) : null}
        <PrList at={at} prs={m.prs} data={data} card={card} go={go} />
        {linear ? <LinearMain at={at} data={data} /> : null}
        {linear ? <DescriptionActions data={data} /> : null}
        <SubIssues data={data} go={go} />
        <Resources
          at={at}
          data={data}
          card={card}
          prs={m.prs}
          facts={data.detail?.prFacts ?? []}
          linearUrl={m.linearUrl}
          now={now}
          go={go}
        />
        {linear && data.detail ? (
          <>
            <hr className="eva-tk-hr" />
            <Activity data={data} focusCommentId={at.comment} />
          </>
        ) : null}
      </main>
    </RecordLinkContext.Provider>
  )
}

/** The tab is named like a review tab: `ENG-12 Title`, remembered for the next start. */
function useTabTitle(at: TicketRef, title: string | null): void {
  useEffect(() => {
    if (at.kind === 'key' && title) setReviewTitle(`linear:${at.id}`, `${at.id} ${title}`)
  }, [at.kind, at.id, title])
}

interface TicketPageModel {
  card: AgentCard | null
  data: TicketData
  prs: TicketPr[]
  title: string
  linearUrl: string | null
}

/** The title and Linear link the page knows: Linear's, else the card's. */
function knownOf(detail: TicketData['detail'], card: AgentCard | null) {
  return {
    title: detail?.title ?? card?.title ?? null,
    linearUrl: detail?.url ?? card?.linear?.url ?? null,
  }
}

/** Everything the page shows for `at`: its card, the Linear read, its PRs, title and link. */
function useTicketPage(at: TicketRef): TicketPageModel {
  const cards = useAgentsBoard((s) => s.board?.cards)
  const card = useMemo(() => cardOfRef(cards ?? [], at), [cards, at])
  const key = at.kind === 'key' ? at.id : null
  const data = useTicketData(key)
  const hits = usePrHits(key)
  const prs = useMemo(
    () => pagePrs({ key: key ?? card?.key ?? null, detail: data.detail, card, hits }),
    [key, card, data.detail, hits],
  )
  const known = knownOf(data.detail, card)
  useTabTitle(at, known.title)
  return { card, data, prs, title: known.title ?? at.id, linearUrl: known.linearUrl }
}

function TicketBody({
  at,
  m,
  now,
  sidebar,
}: {
  at: TicketRef
  m: TicketPageModel
  now: number
  sidebar: boolean
}) {
  return (
    <div className="eva-tk-scroll">
      <div className="eva-tk-body" data-side={sidebar ? 'on' : 'off'}>
        <TicketMain at={at} m={m} now={now} go={openPlace} />
        {sidebar ? (
          <TicketSidebar at={at} data={m.data} card={m.card} prs={m.prs} go={openPlace} />
        ) : null}
      </div>
    </div>
  )
}

function TicketView({ at }: { at: TicketRef }) {
  const replace = useReplacePlace()
  const m = useTicketPage(at)
  const sidebar = useTicketsUi((s) => s.sidebar)
  const now = useNow()
  const page = useRef<HTMLDivElement>(null)
  const { ref: measure, width } = useElementSize<HTMLDivElement>()
  const pageRef = useMergedRef(page, measure)
  const compact = width > 0 && width < 600 && !at.pr
  const [sheet, setSheet] = useState(false)
  // Opening a card removes the focused button. Keep keyboard navigation inside its page,
  // without taking focus from a text field or another pane.
  useEffect(() => {
    if (document.activeElement === document.body && page.current?.checkVisibility())
      page.current.focus({ preventScroll: true })
  }, [])
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (at.pr || e.key !== ']' || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.repeat)
      return
    const target = e.target
    if (
      !(target instanceof HTMLElement) ||
      !e.currentTarget.contains(target) ||
      target.isContentEditable ||
      target.closest('input, textarea, select, [role="dialog"], [role="menu"]')
    )
      return
    e.preventDefault()
    if (compact) setSheet(!sheet)
    else setSidebarOpen(!sidebar)
  }
  const leave = (): void => backTo(placeOf('board'), replace)
  // Esc: a PR's page goes back to its ticket, the ticket to Reviews when it came from there, else
  // to the board.
  useDismissable(DISMISS_PRIORITY.selection, () =>
    at.pr ? backTo(ticketHome(at), replace) : leaveTicket(replace),
  )
  return (
    <div
      ref={pageRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="eva-tk"
      data-testid="ticket-page"
      data-ticket={at.id}
      data-pr={at.pr ? `${at.pr.repo}#${at.pr.number}` : undefined}
    >
      {compact ? (
        <header className="eva-tk-compactbar">
          <ActionIcon
            aria-label="Back"
            variant="default"
            radius="xl"
            size={34}
            onClick={() => leaveTicket(replace)}
          >
            <IconChevronLeft size={16} />
          </ActionIcon>
          <strong>{at.id}</strong>
          <span className="eva-tk-spacer" />
          <ActionIcon
            aria-label="Properties"
            variant="default"
            radius="xl"
            size={34}
            onClick={() => setSheet(true)}
            data-testid="ticket-compact-properties"
          >
            <IconDots size={16} />
          </ActionIcon>
        </header>
      ) : (
        <TopBar
          at={at}
          card={m.card}
          title={m.title}
          linearUrl={m.linearUrl}
          prs={m.prs}
          go={replace}
          leave={leave}
          onRefresh={m.data.refresh}
        />
      )}
      {at.pr ? (
        <TicketPrPage
          key={`${at.pr.repo}#${at.pr.number}`}
          pr={at.pr}
          focusCommentId={at.comment}
          ticket={at.kind === 'key' ? { key: at.id, title: m.title } : null}
          now={now}
          onTicket={() => backTo(ticketHome(at), replace)}
          relatedPrs={m.prs
            .filter((p) => prId(p) !== prId(at.pr!))
            .map((p) => ({
              repo: p.repo,
              number: p.number,
              title: p.title ?? p.repo,
              ...(p.state ? { state: p.state } : {}),
              onOpen: () => replace(ticketPlace(at.id, { item: at.kind === 'item', pr: p })),
            }))}
        />
      ) : (
        <>
          {sidebar || compact ? null : (
            <StatusStrip at={at} data={m.data} card={m.card} prs={m.prs} go={replace} />
          )}
          <TicketBody at={at} m={m} now={now} sidebar={sidebar && !compact} />
          {compact ? (
            <>
              <EvaDrawer
                opened={sheet}
                onClose={() => setSheet(false)}
                title="Properties"
                size="78%"
                position="bottom"
              >
                <div className="eva-tk-sheet">
                  <TicketSidebar
                    at={at}
                    data={m.data}
                    card={m.card}
                    prs={m.prs}
                    go={(p) => {
                      setSheet(false)
                      openPlace(p)
                    }}
                  />
                </div>
              </EvaDrawer>
              {m.data.detail && (m.data.discussionWriteMode ?? m.data.writeMode) !== 'none' ? (
                <UnstyledButton className="eva-tk-dock" onClick={() => focusComposer(page.current)}>
                  <IconMessageCircle size={16} />
                  Leave a comment…
                </UnstyledButton>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </div>
  )
}

/** The `ticket:` page: the board's store stays live under it, for prev/next and the card's facts. */
export function TicketPage({ place }: { place: Place }) {
  useEffect(() => startAgentsBoard(), [])
  const page = place.page
  const at = useMemo(() => parseTicketPlace(page), [page])
  if (at === null)
    return (
      <div className="eva-tk-dim eva-tk-loading" data-testid="ticket-place-unknown">
        This ticket page is not one the app can open.
      </div>
    )
  return <TicketView key={`${at.kind}:${at.id}`} at={at} />
}
