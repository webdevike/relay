import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { Button, Loader, SegmentedControl, Textarea } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { notifications } from '@mantine/notifications'
import {
  IconArrowRight,
  IconCheck,
  IconChevronLeft,
  IconExternalLink,
  IconLayoutSidebarRightCollapse,
  IconTimeline,
  IconLayoutSidebarRightExpand,
  IconMessage,
  IconRefresh,
  IconX,
} from '@tabler/icons-react'
import type { ReviewApprove, ReviewPr } from '@evaos/contract'
import { invoke } from '../ipc'
import { openLink } from '../navigation/open-link'
import { EvaDrawer, EvaModal } from '../overlay'
import { ApprovalNote } from '../tickets/ApprovalNote'
import { ConfirmPost, MutationNotice } from '../tickets/Composer'
import { prSignalsOfReview } from '../tickets/pr-status'
import { parseBool, parseOneOf, usePref } from '../ui-prefs'
import { PrComments } from './PrComments'
import { PrSidebar, PrStatePill, PrStrip, type LinkedPr, type LinkedTicket } from './PrSidebar'
import { prLoginOf, usePrWrite } from './pr-write'
import { PrTimeline } from './PrTimeline'
import { ReviewFiles } from './ReviewFiles'
import { ReviewGuide } from './ReviewGuide'
import {
  canSubmitReview,
  type ReviewFormEvent,
  type ReviewSubmission,
} from './review-submit.machine'
import { useReviewSubmission } from './review-submit'
import { agoPhrase } from './review-model'
import { Avatar, useLocal } from './review-ui'
import { refreshRowStatus } from './row-status'

const TABS = ['guide', 'diff', 'comments'] as const
type Tab = (typeof TABS)[number]
const parseTab = parseOneOf(TABS)

/** Below this width the page is a narrow pane: the sidebar starts folded and opens over the tab. */
export const NARROW_PX = 760

const COMPACT_PX = 600
type PrViewport = 'wide' | 'narrow' | 'compact'

function useViewport(ref: RefObject<HTMLElement | null>): PrViewport {
  const [viewport, setViewport] = useState<PrViewport>('wide')
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (): void => {
      const width = el.clientWidth
      setViewport(
        width === 0 || width >= NARROW_PX ? 'wide' : width < COMPACT_PX ? 'compact' : 'narrow',
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return viewport
}

const REVIEW_EVENTS = [
  { value: 'comment', label: 'Comment' },
  { value: 'approve', label: 'Approve' },
  { value: 'request-changes', label: 'Request changes' },
] as const

/** Approve on an auto-work draft: straight to Astra (no confirm), the ledger read on open and refresh. */
interface Approval {
  /** Approve shows on an auto-work draft waiting on Isaac; null elsewhere. */
  approval: ReviewApprove | null
  approving: boolean
  error: string | null
  approve: () => Promise<void>
}

function useApproval(pr: ReviewPr, fetchedAt: number): Approval {
  const [approval, setApproval] = useState<ReviewApprove | null>(null)
  const [approving, setApproving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = { repo: pr.repo, number: pr.number }
  useEffect(() => {
    let live = true
    void invoke('reviews.approvable', ref).then((r) => {
      if (live) setApproval(r.ok ? r.value : null)
    })
    return () => {
      live = false
    }
  }, [pr.repo, pr.number, fetchedAt])
  const approve = async (): Promise<void> => {
    setApproving(true)
    setError(null)
    const r = await invoke('reviews.approve', ref)
    setApproving(false)
    if (!r.ok) return setError(`Couldn't reach Astra: ${r.error.message}`)
    setApproval((a) => (a ? { ...a, state: 'sent' } : a))
    if (r.value.status !== 'sent')
      notifications.show({ message: `Test instance, not sent: ${r.value.command}`, color: 'gray' })
    refreshRowStatus()
  }
  return { approval, approving, error, approve }
}

function ApproveButton({ a }: { a: Approval }) {
  if (a.approval?.state === 'running')
    return (
      <Tooltip label="Self-review running" openDelay={300}>
        <span
          className="eva-rv-dim"
          role="img"
          aria-label="Self-review running"
          data-testid="review-approve-running"
        >
          <Loader size={14} />
        </span>
      </Tooltip>
    )
  return (
    <>
      {a.error ? (
        <span className="eva-rv-bad eva-rv-small" data-testid="review-approve-error">
          {a.error}
        </span>
      ) : null}
      {a.approval ? (
        <Button
          size="xs"
          leftSection={<IconCheck size={14} />}
          disabled={a.approval.state === 'sent'}
          loading={a.approving}
          onClick={() => void a.approve()}
          data-testid="review-approve"
        >
          {a.approval.state === 'sent' ? 'Approved' : 'Approve'}
        </Button>
      ) : null}
    </>
  )
}

function IconBtn({
  label,
  onClick,
  testid,
  children,
}: {
  label: string
  onClick: () => void
  testid?: string
  children: ReactNode
}) {
  return (
    <Tooltip label={label} openDelay={300}>
      <button
        type="button"
        className="eva-rv-iconbtn"
        aria-label={label}
        data-testid={testid}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/** Approve, request changes or comment as a GitHub review, after Isaac writes it here. */
function ReviewModal({
  opened,
  busy,
  form,
  error,
  note,
  disabled,
  locked,
  onSubmit,
  send,
}: {
  opened: boolean
  busy: boolean
  form: ReviewSubmission
  error: string | null
  note?: ReactNode
  disabled: boolean
  locked: boolean
  onSubmit: () => void
  send: (event: ReviewFormEvent) => void
}) {
  const { event, body } = form
  const close = (): void => send({ type: 'review.close' })
  return (
    <EvaModal opened={opened} onClose={close} title="Review changes" size={480}>
      <SegmentedControl
        fullWidth
        disabled={busy || locked}
        value={event}
        onChange={(v) => send({ type: 'review.choose', event: v as ReviewSubmission['event'] })}
        data={REVIEW_EVENTS.map((e) => ({ value: e.value, label: e.label }))}
        data-testid="review-event"
      />
      <Textarea
        mt="sm"
        autosize
        minRows={3}
        label="Review summary"
        placeholder={event === 'approve' ? 'Optional summary' : 'Describe your review'}
        disabled={busy || locked}
        value={body}
        onChange={(e) => send({ type: 'review.edit', body: e.currentTarget.value })}
        data-testid="review-body"
      />
      {error ? (
        <div className="eva-rv-pr-load-error" role="alert" data-testid="review-submit-error">
          {error}
        </div>
      ) : null}
      {note}
      <div className="eva-rv-modal-actions">
        <Button variant="default" onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button
          loading={busy}
          disabled={disabled || !canSubmitReview(form)}
          onClick={onSubmit}
          data-testid="review-submit"
        >
          Submit review on GitHub
        </Button>
      </div>
    </EvaModal>
  )
}

const CHECKS_WORD = {
  pass: 'Checks passing',
  fail: 'Checks failing',
  pending: 'Checks running',
  none: 'No checks',
} as const

function ChecksWord({ pr }: { pr: ReviewPr }) {
  const checks = prSignalsOfReview(pr).checks ?? 'none'
  return (
    <span className="eva-rv-ci" data-ci={checks} data-testid="review-head-checks">
      {checks === 'pass' ? (
        <IconCheck size={13} stroke={2} />
      ) : checks === 'fail' ? (
        <IconX size={13} stroke={2} />
      ) : checks === 'pending' ? (
        <Loader size={11} color="yellow" />
      ) : null}
      {CHECKS_WORD[checks]}
    </span>
  )
}

/** Title and #n; state, repo, head into base, author; checks and lines (and, folded, the strip). */
function Head({ pr, folded }: { pr: ReviewPr; folded: boolean }) {
  const author = pr.author.name || pr.author.login
  return (
    <div className="eva-rv-head eva-rv-prhead">
      <h1 className="eva-rv-title eva-rv-title-wrap">
        {pr.title} <span className="eva-rv-dim">#{pr.number}</span>
      </h1>
      <div className="eva-rv-meta">
        <PrStatePill pr={pr} testid="review-head-state" />
        <span className="eva-rv-mono" title={pr.repo} data-testid="review-head-id">
          {pr.repo.split('/')[1]}
        </span>
        <span className="eva-rv-branch eva-rv-mono eva-rv-ellipsis" title={pr.head}>
          {pr.head}
        </span>
        <IconArrowRight size={12} className="eva-rv-dim" aria-label="into" />
        <span className="eva-rv-branch eva-rv-mono">{pr.base}</span>
        <span className="eva-rv-who">
          <Avatar login={author} />
          {author}
        </span>
        <ChecksWord pr={pr} />
        <span className="eva-rv-add">+{pr.additions}</span>
        <span className="eva-rv-del">-{pr.deletions}</span>
        {folded ? <PrStrip pr={pr} /> : null}
      </div>
    </div>
  )
}

function Tabs({
  pr,
  tab,
  onTab,
  id,
}: {
  pr: ReviewPr
  tab: Tab
  onTab: (t: Tab) => void
  id: string
}) {
  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: 'guide', label: 'Guide' },
    { id: 'diff', label: 'Diff', count: pr.files.length },
    { id: 'comments', label: 'Comments', count: pr.reviewComments?.length ?? 0 },
  ]
  const move = (e: KeyboardEvent<HTMLButtonElement>, i: number): void => {
    const count = tabs.length
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? count - 1
          : e.key === 'ArrowLeft'
            ? (i - 1 + count) % count
            : e.key === 'ArrowRight'
              ? (i + 1) % count
              : null
    if (next === null) return
    e.preventDefault()
    onTab(tabs[next]!.id)
    document.getElementById(`${id}-${tabs[next]!.id}`)?.focus()
  }
  return (
    <nav className="eva-rv-tabs" role="tablist" aria-label="Pull request views">
      {tabs.map((t, i) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`${id}-${t.id}`}
          aria-controls={`${id}-panel`}
          tabIndex={tab === t.id ? 0 : -1}
          onKeyDown={(e) => move(e, i)}
          aria-selected={tab === t.id}
          className="eva-rv-tab"
          data-testid={`review-tab-${t.id}`}
          onClick={() => onTab(t.id)}
        >
          {t.label}
          {t.count !== undefined && (t.id === 'diff' || t.count > 0) ? (
            <span className="eva-rv-tabn">{t.count}</span>
          ) : null}
        </button>
      ))}
    </nav>
  )
}

/** Files marked viewed, kept locally per PR. */
function useViewed(url: string) {
  const [viewed, setViewed] = useLocal<string[]>(`eva-reviews-viewed:${url}`, [])
  return {
    set: new Set(viewed),
    mark: (p: string, on: boolean) =>
      setViewed(on ? [...viewed, p] : viewed.filter((v) => v !== p)),
  }
}

function TabBody({
  pr,
  tab,
  now,
  viewport,
  focusCommentId,
  onTab,
  onRefresh,
  onReload,
}: {
  pr: ReviewPr
  tab: Tab
  now: number
  viewport: PrViewport
  focusCommentId: string | null
  onTab: (t: Tab) => void
  onRefresh: () => void
  onReload: (() => Promise<boolean>) | undefined
}) {
  const [focusFile, setFocusFile] = useState<string | null>(null)
  const [timelineFor, setTimelineFor] = useState<{ target: string | null } | null>(null)
  const timeline = timelineFor !== null && timelineFor.target === focusCommentId
  const viewed = useViewed(pr.url)
  if (tab === 'comments')
    return (
      <>
        <div className="eva-rv-comments-tools">
          <Button
            size="compact-xs"
            variant={timeline ? 'light' : 'subtle'}
            leftSection={<IconTimeline size={14} />}
            aria-pressed={timeline}
            data-testid="review-comments-timeline"
            onClick={() => setTimelineFor(timeline ? null : { target: focusCommentId })}
          >
            {timeline ? 'Back to conversation' : 'Timeline'}
          </Button>
        </div>
        <div className="eva-rv-comments-stack" hidden={timeline}>
          <PrComments
            pr={pr}
            now={now}
            onChanged={onRefresh}
            focusCommentId={timeline ? null : focusCommentId}
          />
        </div>
        {timeline ? <PrTimeline pr={pr} now={now} /> : null}
      </>
    )
  return (
    <div className="eva-rv-scroll">
      {tab === 'diff' ? (
        <ReviewFiles
          pr={pr}
          viewed={viewed.set}
          focus={focusFile}
          layout={viewport}
          onViewed={viewed.mark}
          onChanged={onRefresh}
        />
      ) : (
        <ReviewGuide
          pr={pr}
          viewed={viewed.set}
          onViewed={viewed.mark}
          onViewInDiff={(p) => {
            setFocusFile(p)
            onTab('diff')
          }}
          onStale={onReload}
        />
      )}
    </div>
  )
}

/** The sidebar's place: open as kept (wide), or folded unless opened here (narrow). */
function useSidebar(narrow: boolean) {
  const [kept, setKept] = usePref<boolean>('reviews.prSidebar', true, parseBool)
  const [narrowOpen, setNarrowOpen] = useState(false)
  const open = narrow ? narrowOpen : kept
  const toggle = (): void => (narrow ? setNarrowOpen(!narrowOpen) : setKept(!kept))
  return { open, toggle }
}

export interface PrViewProps {
  pr: ReviewPr
  fetchedAt: number
  now: number
  onBack?: () => void
  onRefresh: () => void
  /** Reloads only the PR: true when a new PR came, false when the read failed (the Guide says so). */
  onReload?: () => Promise<boolean>
  onDone?: () => void
  refreshError?: string | null
  /**
   * Set inside a ticket's page (its top bar has the breadcrumb): no top bar of the PR's own, its
   * buttons at the end of the tab row, the Guide first, and the Linear ticket in Linked (null on a
   * work item's page, which has none).
   */
  ticket?: LinkedTicket | null
  relatedPrs?: readonly LinkedPr[] | undefined
  onTicket?: (() => void) | undefined
  focusCommentId?: string | null
}

/** Refresh, Open on GitHub, Approve, Review, Done and the sidebar toggle. */
function Actions({
  p,
  compact,
  sideOpen,
  onSide,
  onReview,
}: {
  p: PrViewProps
  compact: boolean
  sideOpen: boolean
  onSide: () => void
  onReview: () => void
}) {
  const approval = useApproval(p.pr, p.fetchedAt)
  return (
    <>
      <IconBtn
        label={`Updated ${agoPhrase(p.fetchedAt, p.now)}. Refresh`}
        onClick={p.onRefresh}
        testid="review-refresh"
      >
        <IconRefresh size={14} />
      </IconBtn>
      <IconBtn label="Open on GitHub" onClick={() => openLink(p.pr.url, { reviews: false })}>
        <IconExternalLink size={14} />
      </IconBtn>
      <ApproveButton a={approval} />
      <Button
        size="xs"
        variant="default"
        leftSection={<IconMessage size={14} />}
        onClick={onReview}
        data-testid="review-changes"
      >
        Review changes
      </Button>
      {p.onDone ? (
        <Button
          size="xs"
          variant="default"
          leftSection={<IconCheck size={14} />}
          onClick={p.onDone}
          data-testid="review-done"
        >
          Done
        </Button>
      ) : null}
      <IconBtn
        label={compact ? 'Details' : sideOpen ? 'Hide sidebar' : 'Show sidebar'}
        onClick={onSide}
        testid="pr-sidebar-toggle"
      >
        {sideOpen ? (
          <IconLayoutSidebarRightCollapse size={14} />
        ) : (
          <IconLayoutSidebarRightExpand size={14} />
        )}
      </IconBtn>
    </>
  )
}

export function PrView(props: PrViewProps) {
  const { pr, now, onRefresh, ticket, relatedPrs, onTicket } = props
  const inTicket = ticket !== undefined
  const tabsId = useId()
  const root = useRef<HTMLElement>(null)
  const viewport = useViewport(root)
  const narrow = viewport !== 'wide'
  const compact = viewport === 'compact'
  const side = useSidebar(narrow)
  const focusCommentId = props.focusCommentId ?? null
  const [reviewTab, setReviewTab] = usePref<Tab>('reviews.prTab', 'comments', parseTab)
  const [linkedView, setLinkedView] = useState<{ tab: Tab; target: string | null }>({
    tab: focusCommentId ? 'comments' : 'guide',
    target: focusCommentId,
  })
  const tab = inTicket
    ? focusCommentId && linkedView.target !== focusCommentId
      ? 'comments'
      : linkedView.tab
    : reviewTab
  const setTab = (tab: Tab): void => {
    if (inTicket) setLinkedView({ tab, target: focusCommentId })
    else setReviewTab(tab)
  }
  const [review, sendReview] = useReviewSubmission(pr, onRefresh)
  const openReview = (): void =>
    sendReview({ type: 'review.open', headSha: pr.headSha ?? null, login: prLoginOf(pr) })
  const writeReview = usePrWrite(review.context.login, () => sendReview({ type: 'review.posted' }))
  const gate = writeReview.view
  const { headSha, login } = review.context
  const gateMissing =
    pr.reviewSubmitGate === false || (pr.reviewSubmitGate === true && (!headSha || !login))
  const confirming = gate.kind === 'confirming' || gate.kind === 'committing'
  const writing =
    review.matches('submitting') || gate.kind === 'preparing' || gate.kind === 'committing'
  const decided = (event: ReviewFormEvent): void => {
    if (writing) return
    if (event.type === 'review.choose' || event.type === 'review.edit') {
      if (gate.kind === 'unknown') return
      if (gate.kind === 'failed' || gate.kind === 'refused') writeReview.cancel()
    }
    sendReview(event)
  }
  const submitReview = (): void => {
    if (gateMissing || writing || gate.kind === 'unknown' || !canSubmitReview(review.context))
      return
    if (pr.reviewSubmitGate !== true) {
      sendReview({ type: 'review.submit' })
      return
    }
    if (!headSha || !login) return
    writeReview.run({
      kind: 'submitReview',
      repo: pr.repo,
      number: pr.number,
      commitId: headSha,
      event: review.context.event,
      body: review.context.body.trim(),
    })
  }
  const actions = (
    <Actions
      compact={compact}
      p={props}
      sideOpen={side.open}
      onSide={side.toggle}
      onReview={openReview}
    />
  )
  const sidebar = side.open ? (
    <PrSidebar
      pr={pr}
      ticket={ticket ?? null}
      relatedPrs={relatedPrs}
      onTicket={onTicket}
      now={now}
      onChanged={onRefresh}
    />
  ) : null
  return (
    <section
      ref={root}
      className="eva-rv-detail"
      data-narrow={narrow || undefined}
      data-compact={compact || undefined}
      data-sidebar={side.open ? 'open' : 'folded'}
      data-testid="review-detail"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.key !== ']' || e.altKey || e.ctrlKey || e.metaKey) return
        if (
          (e.target as HTMLElement).closest(
            'input, textarea, select, [contenteditable], [role="dialog"]',
          )
        )
          return
        e.preventDefault()
        side.toggle()
      }}
    >
      {inTicket ? null : (
        <header className="eva-rv-topbar">
          {props.onBack ? (
            <IconBtn label="Back to inbox" onClick={props.onBack} testid="review-back">
              <IconChevronLeft size={14} />
            </IconBtn>
          ) : null}
          <span className="eva-rv-spacer" />
          {actions}
        </header>
      )}
      {props.refreshError ? (
        <div className="eva-rv-pr-load-error" role="alert">
          Couldn't refresh the pull request: {props.refreshError}
        </div>
      ) : null}
      <div className="eva-rv-main eva-rv-pr-main">
        <div className="eva-rv-content">
          <Head pr={pr} folded={compact || !side.open} />
          <div className="eva-rv-tabrow">
            <Tabs pr={pr} tab={tab} onTab={setTab} id={tabsId} />
            {inTicket ? <div className="eva-rv-tabacts">{actions}</div> : null}
          </div>
          <div
            className="eva-rv-tabpanel"
            id={`${tabsId}-panel`}
            role="tabpanel"
            aria-labelledby={`${tabsId}-${tab}`}
            tabIndex={0}
          >
            <TabBody
              key={pr.url}
              pr={pr}
              tab={tab}
              now={now}
              viewport={viewport}
              focusCommentId={focusCommentId}
              onTab={setTab}
              onRefresh={onRefresh}
              onReload={props.onReload}
            />
          </div>
        </div>
        {compact ? null : sidebar}
      </div>
      {compact ? (
        <EvaDrawer
          opened={side.open}
          onClose={side.toggle}
          position="bottom"
          size="82%"
          title="Details"
          testid="review-details-sheet"
        >
          <div className="eva-rv eva-rv-mobile-properties">{sidebar}</div>
        </EvaDrawer>
      ) : null}
      <ReviewModal
        opened={!review.matches('idle') && !confirming}
        busy={writing}
        form={review.context}
        error={
          gateMissing
            ? 'Relay Host cannot confirm this review against the viewed commit and account. Refresh the PR or update Relay Host.'
            : review.context.error
        }
        note={
          gate.kind === 'unknown' ? (
            <div className="eva-tk-notice" role="status">
              <span>{gate.message}</span>
              <Button size="compact-xs" variant="subtle" onClick={writeReview.retry}>
                Check again
              </Button>
            </div>
          ) : (
            <MutationNotice
              view={gate}
              onRetry={writeReview.retry}
              onDismiss={writeReview.cancel}
            />
          )
        }
        disabled={gateMissing || gate.kind === 'unknown'}
        locked={gate.kind === 'unknown'}
        send={decided}
        onSubmit={submitReview}
      />
      <ConfirmPost
        opened={confirming}
        title="Submit review on GitHub?"
        text={gate.kind === 'confirming' ? gate.approval.text : review.context.body.trim()}
        note={gate.kind === 'confirming' ? <ApprovalNote approval={gate.approval} /> : null}
        confirmLabel="Submit review"
        busy={gate.kind === 'committing'}
        onConfirm={writeReview.confirm}
        onCancel={writeReview.cancel}
      />
    </section>
  )
}
