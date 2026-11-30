// The PR page's sidebar (PLAN T5.2), after the board prototype: Status (the PR's state and why it
// can't merge, in plain words), Reviewers with Request review (picker, then the gate's confirm),
// Checks one row per job with how long it ran and Re-run failed once per failed Actions run,
// Conflicts, Merge (base from head and the split Merge button), Linked tickets, Labels and Details.
// Folded, `PrStrip` says the same in one line in the header; both read `prStatusOf`, as the ticket
// page's strip does. Writes go only through the host gate and only show when the host sent actions
// facts.
import { useMemo, useState } from 'react'
import { Button, Checkbox, Loader, TextInput, UnstyledButton } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import {
  IconAlertTriangle,
  IconCheck,
  IconCircleCheckFilled,
  IconCircleDashed,
  IconCircleXFilled,
  IconMessageCircle,
  IconExternalLink,
  IconGitMerge,
  IconGitPullRequest,
  IconChevronDown,
  IconChevronRight,
  IconGitPullRequestClosed,
  IconGitPullRequestDraft,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconTicket,
  IconX,
} from '@tabler/icons-react'
import type { ReviewPr } from '@evaos/contract'
import { openLink } from '../navigation/open-link'
import { openPlace } from '../navigation/navigate'
import { EvaPopover } from '../overlay'
import { ConfirmPost, MutationNotice } from '../tickets/Composer'
import { mergeOfferOf, prSignalsOfReview, prStatusOf, type PrStatus } from '../tickets/pr-status'
import { ticketPlace } from '../tickets/ticket-place'
import { MergeBox } from './MergeBox'
import { ApprovalNote } from '../tickets/ApprovalNote'
import { prLoginOf, prWritesOn, usePrWrite } from './pr-write'
import { Avatar, RailSection } from './review-ui'
import { agoPhrase } from './review-model'

const REVIEW_STATE: Record<string, { label: string; tone: string }> = {
  PENDING: { label: 'Pending', tone: 'amber' },
  APPROVED: { label: 'Approved', tone: 'green' },
  CHANGES_REQUESTED: { label: 'Changes', tone: 'red' },
  COMMENTED: { label: 'Commented', tone: 'gray' },
  DISMISSED: { label: 'Dismissed', tone: 'gray' },
}

export function reviewStateOf(state: string): { label: string; tone: string } {
  return REVIEW_STATE[state] ?? { label: state.toLowerCase(), tone: 'gray' }
}

export function prStatusOfPr(pr: ReviewPr): PrStatus {
  return prStatusOf(prSignalsOfReview(pr))
}

const STATE_GLYPH: Record<string, typeof IconGitPullRequest> = {
  Open: IconGitPullRequest,
  Draft: IconGitPullRequestDraft,
  Merged: IconGitMerge,
  Closed: IconGitPullRequestClosed,
}

/** The PR's state as a pill with its glyph: Open, Draft, Merged or Closed. */
export function PrStatePill({ pr, testid }: { pr: ReviewPr; testid?: string }) {
  const { state } = prStatusOfPr(pr)
  const Glyph = STATE_GLYPH[state] ?? IconGitPullRequest
  return (
    <span className="eva-rv-state" data-pr={state.toLowerCase()} data-testid={testid}>
      <Glyph size={13} stroke={1.75} aria-hidden />
      {state}
    </span>
  )
}

/** What the folded sidebar says, inline in the header: why it can't merge, checks, conflicts. */
export function PrStrip({ pr }: { pr: ReviewPr }) {
  const s = prStatusOfPr(pr)
  const conflict = conflictFact(pr)
  return (
    <span className="eva-rv-strip" data-testid="pr-strip">
      <span className="eva-rv-strip-line" data-tone={s.tone} data-testid="pr-strip-line">
        {pr.state === 'MERGED' ? `Merged into ${pr.base}` : s.line}
      </span>
      <span className="eva-rv-dim">{s.checks}</span>
      {conflict ? <span className="eva-rv-dim">{conflict}</span> : null}
    </span>
  )
}

function StatusSection({ pr }: { pr: ReviewPr }) {
  const s = prStatusOfPr(pr)
  return (
    <RailSection title="Status">
      <div>
        <PrStatePill pr={pr} />
      </div>
      <div className="eva-rv-strip-line" data-tone={s.tone} data-testid="pr-status-line">
        {pr.state === 'MERGED' ? `Merged into ${pr.base}` : s.line}
      </div>
      {s.note ? (
        <div className="eva-rv-dim" data-testid="pr-status-note">
          {s.note}
        </div>
      ) : null}
    </RailSection>
  )
}

function conflictFact(pr: ReviewPr): string | null {
  if (pr.mergeable === 'CONFLICTING' || pr.actions?.mergeStateStatus === 'DIRTY')
    return `Conflicts with ${pr.base}`
  if (pr.mergeable === 'MERGEABLE' || pr.actions?.mergeable === 'MERGEABLE')
    return `No conflicts with ${pr.base}`
  return null
}

function ConflictsSection({ pr }: { pr: ReviewPr }) {
  const fact = conflictFact(pr)
  const conflicts = pr.mergeable === 'CONFLICTING' || pr.actions?.mergeStateStatus === 'DIRTY'
  return (
    <RailSection title="Conflicts">
      {conflicts ? (
        <UnstyledButton
          className="eva-rv-conflicts"
          onClick={() => openLink(`${pr.url}/conflicts`, { reviews: false })}
          data-testid="pr-conflicts"
        >
          <IconAlertTriangle size={14} />
          Conflicts with {pr.base}
          <IconExternalLink size={12} className="eva-rv-dim" />
        </UnstyledButton>
      ) : fact ? (
        <div className="eva-rv-strip-line" data-tone="ok" data-testid="pr-no-conflicts">
          {fact}
        </div>
      ) : (
        <div className="eva-rv-dim">
          {pr.state === 'MERGED' ? 'No pending merge' : 'Not reported by GitHub'}
        </div>
      )}
    </RailSection>
  )
}

/** Who can be asked: the PR's people who aren't its author or already reviewers. */
function candidatesOf(pr: ReviewPr): string[] {
  const taken = new Set([pr.author.login, ...pr.reviewers.map((r) => r.login)])
  return [...new Set([...pr.assignees, ...pr.participants])].filter((l) => !taken.has(l))
}

/** Logins typed in the box: separated by commas or spaces, without a leading @. */
const typedLogins = (text: string): string[] =>
  text
    .split(/[\s,]+/)
    .map((l) => l.replace(/^@/, ''))
    .filter(Boolean)

function RequestReview({ pr, onChanged }: { pr: ReviewPr; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [typed, setTyped] = useState('')
  const write = usePrWrite(prLoginOf(pr), () => {
    notifications.show({ message: 'Review requested.', color: 'green' })
    setPicked([])
    setTyped('')
    onChanged()
  })
  const logins = [...new Set([...picked, ...typedLogins(typed)])]
  const request = (): void => {
    setOpen(false)
    write.run({ kind: 'requestReview', repo: pr.repo, number: pr.number, logins })
  }
  const v = write.view
  return (
    <>
      <EvaPopover opened={open} onChange={setOpen} position="bottom-start" width={240}>
        <EvaPopover.Target>
          <UnstyledButton
            className="eva-rv-prow eva-rv-dim"
            disabled={v.kind === 'preparing'}
            onClick={() => setOpen((o) => !o)}
            data-testid="pr-request-review"
          >
            {v.kind === 'preparing' ? <Loader size={13} /> : <IconPlus size={15} stroke={1.5} />}
            Request review
          </UnstyledButton>
        </EvaPopover.Target>
        <EvaPopover.Dropdown>
          <div className="eva-rv-picker" data-testid="pr-reviewer-picker">
            {candidatesOf(pr).map((l) => (
              <Checkbox
                key={l}
                size="xs"
                label={l}
                checked={picked.includes(l)}
                onChange={(e) =>
                  setPicked(
                    e.currentTarget.checked ? [...picked, l] : picked.filter((x) => x !== l),
                  )
                }
              />
            ))}
            <TextInput
              size="xs"
              placeholder="login or org/team"
              value={typed}
              onChange={(e) => setTyped(e.currentTarget.value)}
              data-testid="pr-reviewer-input"
            />
            <Button
              size="xs"
              disabled={logins.length === 0}
              onClick={request}
              data-testid="pr-reviewer-send"
            >
              Request
            </Button>
          </div>
        </EvaPopover.Dropdown>
      </EvaPopover>
      <ConfirmPost
        opened={v.kind === 'confirming' || v.kind === 'committing'}
        title="Request review on GitHub?"
        text={logins.join(', ')}
        note={
          v.kind === 'confirming' ? (
            <ApprovalNote approval={v.approval} />
          ) : (
            `Asks them as you on ${pr.repo}#${pr.number}.`
          )
        }
        confirmLabel="Request review"
        busy={v.kind === 'committing'}
        onConfirm={write.confirm}
        onCancel={write.cancel}
      />
      <MutationNotice view={v} onRetry={write.retry} onDismiss={write.cancel} />
    </>
  )
}

function sidebarReviewers(pr: ReviewPr): ReviewPr['reviewers'] {
  const latest = new Map<string, { login: string; state: string; at: number }>()
  const requested = new Map<string, ReviewPr['reviewers'][number]>()
  const seen = (login: string, state: string, at: number): void => {
    const key = login.toLowerCase()
    if ((latest.get(key)?.at ?? -1) <= at) latest.set(key, { login, state, at })
  }
  for (const r of pr.reviewers) {
    if (r.state === 'PENDING') requested.set(r.login.toLowerCase(), r)
    else seen(r.login, r.state, 0)
  }
  for (const row of pr.timeline)
    if (row.kind === 'review' && row.state && row.state !== 'PENDING')
      seen(row.author, row.state, row.at)
  for (const review of pr.actions?.reviews ?? [])
    if (review.state !== 'PENDING') seen(review.login, review.state, review.at)
  return [...latest.values(), ...requested.values()]
}

function ReviewersSection({ pr, onChanged }: { pr: ReviewPr; onChanged: () => void }) {
  const reviewers = useMemo(() => sidebarReviewers(pr), [pr])
  return (
    <RailSection title="Reviewers">
      {reviewers.length === 0 ? <div className="eva-rv-prow eva-rv-dim">No reviewers</div> : null}
      {reviewers.map((r) => {
        const s = reviewStateOf(r.state)
        const Glyph =
          r.state === 'APPROVED'
            ? IconCircleCheckFilled
            : r.state === 'CHANGES_REQUESTED'
              ? IconCircleXFilled
              : r.state === 'PENDING'
                ? IconCircleDashed
                : IconMessageCircle
        return (
          <div key={`${r.login}:${r.state}`} className="eva-rv-prow" data-testid="pr-reviewer">
            <Avatar login={r.login} />
            <span className="eva-rv-ellipsis" title={r.login}>
              {r.login}
            </span>
            <span className="eva-rv-spacer" />
            <span className="eva-rv-reviewer-mark" data-tone={s.tone} title={s.label}>
              <Glyph size={14} role="img" aria-label={s.label} />
            </span>
          </div>
        )
      })}
      {prWritesOn(pr) && pr.state === 'OPEN' ? (
        <RequestReview pr={pr} onChanged={onChanged} />
      ) : null}
    </RailSection>
  )
}

export interface CheckRow {
  key: string
  name: string
  state: string
  url: string | null
  /** How long it ran, start to finish; null until GitHub says (or older hosts). */
  ms: number | null
  /**
   * On the first failed job of a failed Actions run of the PR's head with a known attempt: Re-run
   * failed (that run's failed jobs) may go.
   */
  rerun: { runId: number; attempt: number; headSha: string } | null
}

const STATE_ORDER = ['fail', 'pending', 'pass', 'skipped']
type ActionCheck = NonNullable<ReviewPr['actions']>['checks'][number]

/** A failed Actions run of the PR's head with a known attempt can re-run its failed jobs. */
function rerunOf(run: ActionCheck[], headSha: string | undefined): CheckRow['rerun'] {
  const runId = run[0]!.runId
  if (runId === null || !headSha) return null
  const attempt = run.find((c) => c.attempt !== null && c.headSha === headSha)?.attempt
  return attempt ? { runId, attempt, headSha } : null
}

/** The PR's checks, one row per check (an Actions job), failing first. */
export function checkRowsOf(pr: ReviewPr): CheckRow[] {
  const checks: ActionCheck[] =
    pr.actions?.checks ??
    pr.checks.map((c) => ({
      ...c,
      workflow: null,
      runId: null,
      runNumber: null,
      attempt: null,
      headSha: '',
    }))
  // Start and finish come with the PR read's checks; the host's actions facts name the same checks.
  const times = new Map(pr.checks.map((c) => [c.url ?? c.name, c] as const))
  const runs = new Map<number, ActionCheck[]>()
  for (const c of checks) if (c.runId !== null) runs.set(c.runId, [...(runs.get(c.runId) ?? []), c])
  const offered = new Set<number>()
  const rows = checks.map((c, i): CheckRow => {
    const t = times.get(c.url ?? c.name)
    const ms = t?.startedAt && t.completedAt ? t.completedAt - t.startedAt : null
    const failedRun = c.state === 'fail' && c.runId !== null && !offered.has(c.runId)
    const rerun = failedRun ? rerunOf(runs.get(c.runId!)!, pr.headSha) : null
    if (rerun) offered.add(rerun.runId)
    return {
      key: `${c.runId ?? 'check'}:${c.name}:${i}`,
      name: c.name,
      state: c.state,
      url: c.url,
      ms,
      rerun,
    }
  })
  return rows.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state))
}

/** `6s`, `1m 27s`, `1h 4m`. */
export function durationWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function CheckIcon({ state }: { state: string }) {
  if (state === 'pass') return <IconCheck size={15} stroke={2} className="eva-rv-ok" />
  if (state === 'fail') return <IconX size={15} stroke={2} className="eva-rv-bad" />
  if (state === 'pending') return <Loader size={13} color="yellow" className="eva-rv-glyph" />
  return <IconMinus size={15} className="eva-rv-dim" />
}

function ChecksSection({ pr, onChanged }: { pr: ReviewPr; onChanged: () => void }) {
  const rows = checkRowsOf(pr)
  const passing = rows.filter((r) => r.state === 'pass').length
  const [running, setRunning] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const write = usePrWrite(prLoginOf(pr), () => {
    notifications.show({ message: `Re-running the failed jobs of ${running ?? 'the run'}.` })
    onChanged()
  })
  const busy = write.view.kind === 'committing'
  return (
    <RailSection
      title="Checks"
      extra={rows.length > 0 ? `${passing}/${rows.length} passing` : 'none ran'}
    >
      <div className="eva-rv-checks" data-testid="review-checks">
        {rows.map((r) => (
          <div key={r.key}>
            <div className="eva-rv-check" data-testid="pr-check" data-state={r.state}>
              <CheckIcon state={r.state} />
              {r.state === 'fail' ? (
                <UnstyledButton
                  className="eva-rv-check-disclosure eva-rv-ellipsis"
                  onClick={() => setExpanded(expanded === r.key ? null : r.key)}
                  aria-expanded={expanded === r.key}
                  title={r.name}
                >
                  {r.name}
                  {expanded === r.key ? (
                    <IconChevronDown size={13} />
                  ) : (
                    <IconChevronRight size={13} />
                  )}
                </UnstyledButton>
              ) : (
                <UnstyledButton
                  className="eva-rv-ellipsis"
                  disabled={!r.url}
                  onClick={() => r.url && openLink(r.url)}
                  title={r.name}
                >
                  {r.name}
                </UnstyledButton>
              )}
              <span className="eva-rv-spacer" />
              {r.rerun && prWritesOn(pr) ? (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  leftSection={<IconRefresh size={12} />}
                  loading={busy && running === r.name}
                  onClick={() => {
                    setRunning(r.name)
                    write.run({ kind: 'rerun', repo: pr.repo, number: pr.number, ...r.rerun! })
                  }}
                  data-testid="pr-check-rerun"
                >
                  Re-run failed
                </Button>
              ) : (
                <span className="eva-rv-dim eva-rv-nowrap" data-testid="pr-check-time">
                  {r.ms !== null
                    ? durationWords(r.ms)
                    : r.state === 'pending'
                      ? 'running'
                      : r.state}
                </span>
              )}
            </div>
            {expanded === r.key ? (
              <div className="eva-rv-check-detail">
                <span className="eva-rv-dim">Check failed.</span>
                {r.url ? (
                  <Button size="compact-xs" variant="subtle" onClick={() => openLink(r.url!)}>
                    View logs
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ))}
      </div>
      <MutationNotice view={write.view} onRetry={write.retry} onDismiss={write.cancel} />
    </RailSection>
  )
}

/** Base from head, then the merge box's split button; only where the host sent merge facts. */
function MergeSection({ pr, onChanged }: { pr: ReviewPr; onChanged: () => void }) {
  if (pr.discussionOnly) return null
  const offer = mergeOfferOf(pr)
  if (offer.kind === 'hidden' && pr.state !== 'MERGED' && pr.state !== 'CLOSED') return null
  return (
    <RailSection title="Merge">
      <div className="eva-rv-prow eva-rv-mono" data-testid="pr-merge-refs">
        <span className="eva-rv-branch">{pr.base}</span>
        <span className="eva-rv-dim">←</span>
        <span className="eva-rv-branch eva-rv-ellipsis" title={pr.head}>
          {pr.head}
        </span>
      </div>
      {offer.kind === 'hidden' ? (
        <div className="eva-rv-dim">
          {pr.state === 'MERGED' ? 'Merged' : 'Closed without merging'}
        </div>
      ) : (
        <MergeBox pr={pr} onChanged={onChanged} />
      )}
    </RailSection>
  )
}

const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g

/** Linear keys the PR names in its title or branch (a body mention doesn't link it). */
export function linkedTicketsOf(pr: Pick<ReviewPr, 'title' | 'head'>): string[] {
  return [
    ...new Set(
      [...pr.title.matchAll(KEY), ...pr.head.toUpperCase().matchAll(KEY)].map((m) => m[0]),
    ),
  ]
}

/** The ticket whose page shows the PR, with its title. */
export interface LinkedTicket {
  key: string
  title: string
}

export interface LinkedPr {
  repo: string
  number: number
  title: string
  state?: string | undefined
  onOpen: () => void
}

function LinkedSection({
  pr,
  ticket,
  relatedPrs,
  onTicket,
}: {
  pr: ReviewPr
  ticket: LinkedTicket | null
  relatedPrs?: readonly LinkedPr[] | undefined
  onTicket?: (() => void) | undefined
}) {
  const keys = ticket ? [ticket.key] : linkedTicketsOf(pr)
  const related =
    relatedPrs?.filter(
      (other) => other.number !== pr.number || other.repo.toLowerCase() !== pr.repo.toLowerCase(),
    ) ?? []
  if (keys.length === 0 && related.length === 0) return null
  return (
    <RailSection title="Linked">
      {keys.map((k) => (
        <UnstyledButton
          key={k}
          className="eva-rv-prow"
          onClick={() => {
            if (ticket?.key === k && onTicket) onTicket()
            else openPlace(ticketPlace(k))
          }}
          data-testid="pr-linked-ticket"
        >
          <IconTicket size={14} stroke={1.5} className="eva-rv-dim" aria-hidden />
          <span className="eva-rv-dim eva-rv-nowrap">{k}</span>
          {ticket?.key === k ? <span className="eva-rv-ellipsis">{ticket.title}</span> : null}
        </UnstyledButton>
      ))}
      {related.map((p) => {
        const Glyph =
          p.state === 'MERGED'
            ? IconGitMerge
            : p.state === 'DRAFT'
              ? IconGitPullRequestDraft
              : p.state === 'CLOSED'
                ? IconGitPullRequestClosed
                : IconGitPullRequest
        return (
          <UnstyledButton
            key={`${p.repo}#${p.number}`}
            className="eva-rv-prow"
            onClick={p.onOpen}
            title={`${p.repo}#${p.number}: ${p.title}`}
            data-testid="pr-linked-pr"
          >
            <Glyph size={14} className="eva-rv-dim" aria-hidden />
            <span className="eva-rv-dim eva-rv-nowrap">#{p.number}</span>
            <span className="eva-rv-ellipsis">{p.title}</span>
          </UnstyledButton>
        )
      })}
    </RailSection>
  )
}

function Details({ pr, now }: { pr: ReviewPr; now: number }) {
  return (
    <RailSection title="Details">
      {(pr.assignees.length > 0 ? pr.assignees : [null]).map((a) => (
        <div key={a ?? 'nobody'} className="eva-rv-prow" data-testid="pr-assignee">
          {a ? <Avatar login={a} /> : null}
          <span className={a ? 'eva-rv-ellipsis' : 'eva-rv-dim'}>{a ?? 'Nobody'}</span>
          <span className="eva-rv-spacer" />
          <span className="eva-rv-dim">Assignee</span>
        </div>
      ))}
      <div className="eva-rv-prow">
        <span className="eva-rv-dim">Commits</span>
        <span className="eva-rv-spacer" />
        {pr.commits.length}
      </div>
      <div className="eva-rv-prow">
        <span className="eva-rv-dim">Files changed</span>
        <span className="eva-rv-spacer" />
        {pr.files.length}
      </div>
      <div className="eva-rv-prow">
        <span className="eva-rv-dim">Lines</span>
        <span className="eva-rv-spacer" />
        <span className="eva-rv-add">+{pr.additions}</span>
        <span className="eva-rv-del">-{pr.deletions}</span>
      </div>
      {pr.milestone ? (
        <div className="eva-rv-prow">
          <span className="eva-rv-dim">Milestone</span>
          <span className="eva-rv-spacer" />
          {pr.milestone}
        </div>
      ) : null}
      {pr.projects.length > 0 ? (
        <div className="eva-rv-prow">
          <span className="eva-rv-dim">Projects</span>
          <span className="eva-rv-spacer" />
          {pr.projects.join(', ')}
        </div>
      ) : null}
      {pr.createdAt > 0 ? (
        <div className="eva-rv-prow">
          <span className="eva-rv-dim">Created</span>
          <span className="eva-rv-spacer" />
          <time dateTime={new Date(pr.createdAt).toISOString()}>
            {new Date(pr.createdAt).toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
            })}
          </time>
        </div>
      ) : null}
      {pr.updatedAt > 0 ? (
        <div className="eva-rv-prow">
          <span className="eva-rv-dim">Updated</span>
          <span className="eva-rv-spacer" />
          <time
            dateTime={new Date(pr.updatedAt).toISOString()}
            title={new Date(pr.updatedAt).toLocaleString()}
          >
            {agoPhrase(pr.updatedAt, now)}
          </time>
        </div>
      ) : null}
    </RailSection>
  )
}

export function PrSidebar({
  pr,
  ticket,
  relatedPrs,
  onTicket,
  now,
  onChanged,
}: {
  pr: ReviewPr
  ticket: LinkedTicket | null
  relatedPrs?: readonly LinkedPr[] | undefined
  onTicket?: (() => void) | undefined
  now: number
  onChanged: () => void
}) {
  return (
    <aside className="eva-rv-rail eva-rv-side" data-testid="review-rail">
      <StatusSection pr={pr} />
      <ReviewersSection pr={pr} onChanged={onChanged} />
      <ChecksSection pr={pr} onChanged={onChanged} />
      <ConflictsSection pr={pr} />
      <MergeSection pr={pr} onChanged={onChanged} />
      <LinkedSection pr={pr} ticket={ticket} relatedPrs={relatedPrs} onTicket={onTicket} />
      <RailSection title="Labels">
        {pr.labels.length === 0 ? <div className="eva-rv-dim">None</div> : null}
        <div className="eva-rv-labels">
          {pr.labels.map((l) => (
            <span key={l.name} className="eva-rv-label">
              <i className="eva-rv-label-dot" style={{ background: `#${l.color}` }} aria-hidden />
              {l.name}
            </span>
          ))}
        </div>
      </RailSection>
      <Details pr={pr} now={now} />
    </aside>
  )
}
