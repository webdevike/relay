import { useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Accordion,
  ActionIcon,
  Badge,
  Collapse,
  Group,
  Spoiler,
  Timeline,
  UnstyledButton,
} from '@mantine/core'
import {
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconCircleDashed,
  IconClock,
  IconFileText,
  IconFolder,
  IconHourglass,
  IconMessage,
  IconPlayerPlayFilled,
  IconX,
} from '@tabler/icons-react'
import { VAULT_STAGES, type AgentCard, type VaultTicket } from '@evaos/contract'
import type { Place } from '@evaos/shell-core'
import type { TicketDetail } from '@relay/protocol'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { openContext } from '../context/open-context'
import { MarkdownMedia } from '../chat/markdown/MarkdownMedia'
import { mediaUrl } from '../chat/widgets/media-url'
import { CompareWidget } from '../chat/widgets/rich/CompareWidget'
import { setReviewTitle } from '../eva/names-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { openAddress, openLink } from '../navigation/open-link'
import { openTargetOf } from '../navigation/open-target'
import { StateMark } from '../tickets/LinearStatus'
import { useTicketData } from '../tickets/ticket-data'
import { Tooltip } from '../ui/Tooltip'
import {
  PAST,
  STATUS_WORD,
  firstParagraph,
  fmtDate,
  fmtDuration,
  groupMedia,
  isBugFix,
  linkPaths,
  logByStage,
  moveParts,
  parseLedger,
  stageIndex,
  stageMedia,
  stageViews,
  whatItIs,
  type CheckReport,
  type Finding,
  type Ledger,
  type LogEntry,
  type MediaItem,
  type StageStatus,
  type StageView,
} from './ticket-detail-model'
import {
  currentActivity,
  lastSaid,
  overallLine,
  resultLine,
  stageLives,
  type Lives,
  type StageLive,
} from './live-model'
import { followLive, useLive } from './live-store'
import { QuickLinks, prHost, webUrl } from './TicketRail'
import { VaultMarkdown, type VaultLinks } from './VaultMarkdown'
import { followFile, followTicket, useVault } from './vault-store'
import './vault.css'
import './ticket-detail.css'

// A ticket's own page (`vault:ENG-12`), opened from the rail's "Currently tracking" rows. Top to
// bottom: the header with the rail's quick links; a summary card (what the ticket is, where it is
// now, what happens next and who acts, its PR and time in the current stage); the seven stages as
// accordion rows like GitHub's checks (status, name, one-line summary, time), all collapsed; then
// everything else (the ledger's sections, Timeline) behind one "More details" disclosure. A stage
// whose check.json carries a summary or findings opens on a report card: the plain summary with
// its impact tally, what happens next, each finding its own collapsed row over its repro and
// evidence, then the full report and its ledger lines collapsed. Read-only; files open in Files.

/** Stages own their folder's media past this many; the rest are a Files link away. */
const MEDIA_SHOWN = 12

export function TicketDetailPage({ place }: { place: Place }) {
  const key = place.page.slice('vault:'.length)
  return <TicketView key={key} ticketKey={key} />
}

function FollowFiles({ paths }: { paths: readonly string[] }) {
  useMountEffect(() => {
    const stops = paths.map(followFile)
    return () => {
      for (const stop of stops) stop()
    }
  })
  return null
}

/** The tab reads `ENG-12 Title`, as the ticket page's does. */
function TabTitle({ ticketKey, title }: { ticketKey: string; title: string }) {
  useMountEffect(() => setReviewTitle(`linear:${ticketKey}`, `${ticketKey} ${title}`))
  return null
}

function TicketView({ ticketKey }: { ticketKey: string }) {
  useMountEffect(() => followTicket(ticketKey))
  useMountEffect(startAgentsBoard)
  useMountEffect(() => followLive(ticketKey))
  const ticket = useVault((s) => s.tickets[ticketKey])
  const root = useVault((s) => s.root)
  const card = useAgentsBoard((s) => s.board?.cards.find((c) => c.key === ticketKey) ?? null)
  const linear = useTicketData(ticketKey).detail
  if (ticket === undefined || root === null)
    return <div className="eva-td-note">Reading {ticketKey}</div>
  if ('error' in ticket) return <div className="eva-td-note">{ticket.error}</div>
  return <Detail ticket={ticket} root={root} card={card} linear={linear} />
}

/** The ticket's Linear facts (host sync, else Reviews' Linear read); null while loading or unavailable. */
type Linear = TicketDetail | null

/** The ticket's PR: the ledger's `pr:`, else the board's. */
const prOf = (ticket: VaultTicket, card: AgentCard | null): string | null =>
  webUrl(ticket.pr) ?? card?.ticket?.prs[0]?.url ?? card?.pr?.url ?? null

function Detail({
  ticket,
  root,
  card,
  linear,
}: {
  ticket: VaultTicket
  root: string
  card: AgentCard | null
  linear: Linear
}) {
  const files = useVault((s) => s.files)
  const notes = ticket.stages.flatMap((s) =>
    s.files.filter((f) => f.kind === 'markdown' || f.name === 'check.json').map((f) => f.path),
  )
  const reads = [ticket.ledger, ...notes]
  const model = useMemo(() => {
    const text = (path: string): string | null => {
      const f = files[path]
      return f?.kind === 'text' ? f.text : null
    }
    const ledgerText = text(ticket.ledger)
    const ledger = ledgerText === null ? null : parseLedger(ledgerText)
    const fromLedger = stageIndex(ledger?.fields.get('stage') ?? '')
    const current =
      fromLedger ?? (ticket.current === null ? null : VAULT_STAGES.indexOf(ticket.current))
    return {
      text,
      ledger,
      current,
      stages: stageViews(ticket, ledger, current, text, Date.now()),
      media: stageMedia(ticket, text),
      byStage: logByStage(ledger?.log ?? []),
    }
  }, [files, ticket])
  const key = ticket.key
  const title = linear?.title ?? ticket.title ?? card?.title ?? key
  const labels = linear?.labels.map((l) => l.name) ?? card?.ticket?.labels.map((l) => l.name) ?? []
  const links: VaultLinks = {
    root,
    file: ticket.ledger,
    open(path, e) {
      openAddress({ kind: 'file', path: `${root}/${path}` }, openTargetOf(e))
      return true
    },
    reveal(path) {
      openAddress({ kind: 'file', path: path.startsWith('/') ? path : `${root}/${path}` })
    },
  }
  const ctx: Ctx = {
    key,
    root,
    links,
    model,
    card,
    bug: isBugFix(title, labels),
    working: card?.running
      ? `${card.agent ?? 'An agent'} is working on it now${card.intent ? `: ${card.intent}` : ''}`
      : null,
  }
  return (
    <div className="eva-td" data-testid="ticket-detail">
      <FollowFiles key={reads.join('\n')} paths={reads} />
      {title !== key ? <TabTitle key={title} ticketKey={key} title={title} /> : null}
      <Header ticket={ticket} card={card} linear={linear} title={title} />
      <Brief ctx={ctx} ticket={ticket} linear={linear} card={card} />
      <Stages ctx={ctx} />
      <MoreDetails ctx={ctx} linear={linear} card={card} />
    </div>
  )
}

interface Ctx {
  key: string
  root: string
  links: VaultLinks
  model: {
    text: (path: string) => string | null
    ledger: Ledger | null
    current: number | null
    stages: StageView[]
    media: MediaItem[][]
    byStage: LogEntry[][]
  }
  card: AgentCard | null
  bug: boolean
  /** Who works on the ticket now (its board card's running session), else null. */
  working: string | null
}

function Header({
  ticket,
  card,
  linear,
  title,
}: {
  ticket: VaultTicket
  card: AgentCard | null
  linear: Linear
  title: string
}) {
  const state = linear?.state ?? card?.ticket?.state ?? null
  const stateName = state?.name ?? card?.linear?.state ?? null
  const assignee = linear?.assignee?.name ?? card?.ticket?.assignee?.name ?? null
  const pr = prOf(ticket, card)
  const linearUrl = webUrl(ticket.linear) ?? card?.linear?.url ?? linear?.url ?? null
  return (
    <header className="eva-td-head">
      <div className="eva-td-head-row">
        <div className="eva-td-meta">
          <span className="eva-td-key">{ticket.key}</span>
          {stateName ? (
            <span className="eva-td-state" data-testid="ticket-detail-state">
              {state ? <StateMark state={state} /> : null}
              {stateName}
            </span>
          ) : null}
          {assignee ? <span className="eva-td-dim">{assignee}</span> : null}
        </div>
        <QuickLinks ticketKey={ticket.key} pr={pr} linear={linearUrl} />
      </div>
      <h2 className="eva-td-title">{title}</h2>
    </header>
  )
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="eva-td-section">
      <h3 className="eva-td-label">{label}</h3>
      {children}
    </section>
  )
}

function Doc({ ctx, text, file }: { ctx: Ctx; text: string; file?: string }) {
  return (
    <VaultMarkdown
      text={linkPaths(text)}
      links={file === undefined ? ctx.links : { ...ctx.links, file }}
    />
  )
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

const PR_WORD = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' } as const

const NO_PRS: never[] = []

/** Each stage's live state (running, waiting, noted) from auto-work, read again as it changes. */
function useLives(ctx: Ctx): Lives {
  const live = useLive((s) => s.live[ctx.key] ?? null)
  const prs = useLive((s) => s.prs[ctx.key]) ?? NO_PRS
  return stageLives({
    stages: ctx.model.stages,
    ledger: ctx.model.ledger,
    live,
    card: ctx.card,
    prs,
    now: Date.now(),
  })
}

/** A pulsing dot: something runs now. */
function LiveDot() {
  return <span className="eva-td-live-dot" aria-hidden />
}

/** The ticket's live state in one line, over the summary rows. */
function LiveLine({ ctx }: { ctx: Ctx }) {
  const lives = useLives(ctx)
  const line = overallLine(lives, Date.now())
  if (line === null) return null
  return (
    <p
      className="eva-td-live-line"
      data-kind={line.kind}
      data-on={line.on ?? undefined}
      data-testid="ticket-detail-live"
    >
      {line.kind === 'running' ? (
        <LiveDot />
      ) : (
        <IconHourglass size={16} stroke={1.75} aria-hidden />
      )}
      <span>{line.text}</span>
      {line.activity ? <span className="eva-td-dim">{line.activity}</span> : null}
    </p>
  )
}

/**
 * Where the ticket stands, in plain words: what it is (the description's, else the spec's, one
 * sentence), where it is now (the ledger's `now`, else the current stage and its line), what
 * happens next (the current stage's check.json `next`, else the ledger's) and whose move it is,
 * then its PR and how long it has been in the current stage on one quiet row.
 */
function Brief({
  ctx,
  ticket,
  linear,
  card,
}: {
  ctx: Ctx
  ticket: VaultTicket
  linear: Linear
  card: AgentCard | null
}) {
  const { ledger, current, stages, text } = ctx.model
  const field = (name: string): string | null => ledger?.fields.get(name)?.trim() || null
  const spec = stages[0]?.files.find((f) => f.name === 'spec.md' || f.name === 'ticket.md')
  const what =
    whatItIs(linear?.description ?? '') || whatItIs((spec && text(spec.path)) ?? '') || null
  const stage = current !== null && current < PAST ? (stages[current] ?? null) : null
  const now =
    field('now') ??
    (stage ? `${stage.label}: ${stageLine(stage)}` : current === PAST ? 'After merge' : null)
  const nextText = stage?.report?.next || field('next') || card?.next || null
  const move = field('move') ?? card?.move ?? null
  const pr = prOf(ticket, card)
  const prState =
    card?.ticket?.prs.find((p) => p.url === pr)?.state ??
    card?.ticket?.prs[0]?.state ??
    card?.pr?.state ??
    null
  const host = pr === null ? null : prHost(pr)
  const prNumber = pr === null ? null : (/\/(\d+)\/?$/.exec(pr)?.[1] ?? null)
  const since = stage?.since ?? null
  if (ledger === null) return <div className="eva-td-dim">Reading the ledger</div>
  return (
    <section className="eva-td-brief" data-testid="ticket-detail-brief">
      <LiveLine ctx={ctx} />
      <dl className="eva-td-brief-rows">
        {what ? (
          <>
            <dt>What it is</dt>
            <dd className="eva-td-brief-what">{what}</dd>
          </>
        ) : null}
        {now ? (
          <>
            <dt>Now</dt>
            <dd className="eva-td-brief-now" data-testid="ticket-detail-now">
              {now}
            </dd>
          </>
        ) : null}
        {nextText || move ? (
          <>
            <dt>Next</dt>
            <dd className="eva-td-brief-next">
              {nextText ? <span>{cap(nextText)}</span> : null}
              {move ? (
                <Badge
                  className="eva-td-brief-who"
                  size="sm"
                  variant="light"
                  color="gray"
                  radius="sm"
                  tt="none"
                  fw={500}
                >
                  {cap(move)}&rsquo;s move
                </Badge>
              ) : null}
            </dd>
          </>
        ) : null}
      </dl>
      {pr !== null || since !== null ? (
        <div className="eva-td-facts" data-testid="ticket-detail-facts">
          {pr !== null && host !== null ? (
            <Tooltip label={`Open the PR on ${host.name}`} openDelay={300}>
              <UnstyledButton
                className="eva-td-fact"
                onClick={(e: MouseEvent) => openLink(pr, { target: openTargetOf(e) })}
              >
                <host.Icon size={14} stroke={1.5} aria-hidden />
                {prNumber ? `PR ${prNumber}` : 'PR'}
                {prState ? <span className="eva-td-fact-dim">{PR_WORD[prState]}</span> : null}
              </UnstyledButton>
            </Tooltip>
          ) : null}
          {stage !== null && since !== null ? (
            <span className="eva-td-fact">
              <IconClock size={14} stroke={1.5} aria-hidden />
              {fmtDuration(Math.max(0, Date.now() - since))} in {stage.label}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

/** Everything else the ledger holds (its sections, Timeline, After merge), hidden until asked for. */
function MoreDetails({ ctx, linear, card }: { ctx: Ctx; linear: Linear; card: AgentCard | null }) {
  const [open, setOpen] = useState(false)
  const { ledger, current, byStage } = ctx.model
  const field = (name: string): string | null => ledger?.fields.get(name)?.trim() || null
  const what = firstParagraph(linear?.description ?? '') || field('title')
  const next = field('next') ?? card?.next ?? null
  const move = field('move') ?? card?.move ?? null
  const assignee = linear?.assignee?.name ?? card?.ticket?.assignee?.name ?? null
  const waiting = [move ? cap(move) : null, assignee ? `Linear: ${assignee}` : null]
    .filter((x) => x !== null)
    .join(' · ')
  const repo = field('repo')
  const branch = field('branch')
  const afterMerge = current !== null && current >= PAST ? byStage[PAST]! : []
  const id = `td-more-${ctx.key}`
  return (
    <section className="eva-td-more">
      <UnstyledButton
        className="eva-td-more-toggle"
        data-testid="ticket-detail-more"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
      >
        <IconChevronDown
          size={14}
          stroke={1.75}
          className="eva-td-more-chevron"
          data-open={open || undefined}
          aria-hidden
        />
        {open ? 'Fewer details' : 'More details'}
      </UnstyledButton>
      <Collapse expanded={open} id={id}>
        {open ? (
          <div className="eva-td-overview" data-testid="ticket-detail-more-body">
            <div className="eva-td-summary" data-testid="ticket-detail-summary">
              {what ? (
                <Section label="What it does">
                  <Doc ctx={ctx} text={what} />
                </Section>
              ) : null}
              {next ? (
                <Section label="Next step">
                  <Doc ctx={ctx} text={next} />
                </Section>
              ) : null}
              {waiting ? (
                <Section label="Waiting on">
                  <p className="eva-td-text">{waiting}</p>
                </Section>
              ) : null}
              {ledger && ledger.open.length > 0 ? (
                <Section label="Open questions">
                  {ledger.open.map((o, i) => (
                    <Doc key={i} ctx={ctx} text={o} />
                  ))}
                </Section>
              ) : null}
              {repo || branch ? (
                <Section label="Code">
                  {repo ? <p className="eva-td-mono">{repo}</p> : null}
                  {branch ? <p className="eva-td-mono eva-td-dim">{branch}</p> : null}
                </Section>
              ) : null}
            </div>
            <div className="eva-td-side">
              {ledger && ledger.log.length > 0 ? (
                <section className="eva-td-card" data-testid="ticket-detail-timeline">
                  <h3 className="eva-td-label">Timeline</h3>
                  <Activity log={ledger.log} />
                </section>
              ) : null}
              {afterMerge.length > 0 ? (
                <Section label="After merge">
                  <LogLines ctx={ctx} entries={afterMerge} />
                </Section>
              ) : null}
            </div>
          </div>
        ) : null}
      </Collapse>
    </section>
  )
}

const STATUS_ICON: Record<StageStatus, typeof IconCheck> = {
  pass: IconCheck,
  fail: IconX,
  current: IconPlayerPlayFilled,
  unchecked: IconCheck,
  upcoming: IconCircleDashed,
}

function StatusIcon({ status }: { status: StageStatus }) {
  const Glyph = STATUS_ICON[status]
  return (
    <span className="eva-td-status" data-status={status} aria-hidden>
      <Glyph size={status === 'upcoming' ? 16 : 12} stroke={2} />
    </span>
  )
}

const checkedAt = (iso: string): string =>
  `Checked ${new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`

/** A stage's time; the check's own time as its tooltip. */
function StageTime({ stage }: { stage: StageView }) {
  if (!stage.time) return null
  const at = stage.check?.at
  const time = <span className="eva-td-time">{stage.time}</span>
  return at ? (
    <Tooltip label={checkedAt(at)} openDelay={300}>
      {time}
    </Tooltip>
  ) : (
    time
  )
}

/** A check.json with something to read beyond its verdict: a plain summary or findings. */
const hasReport = (r: CheckReport | null): r is CheckReport =>
  r !== null && (r.summary !== '' || r.findings.length > 0)

/** A stage's one line: its check's plain result (live-model.ts resultLine), else its status. */
const stageLine = (s: StageView): string => resultLine(s) ?? STATUS_WORD[s.status]

/** One line of the ledger: a stage move in stage words, or a note without its Markdown marks. */
function lineText(e: LogEntry): ReactNode {
  if (e.kind === 'note') return e.text.replace(/[`*_]/g, '')
  const { from, to } = moveParts(e.text)
  if (from === null) return to
  return (
    <>
      {from}
      <IconArrowRight size={11} stroke={2} className="eva-td-arrow" aria-label="to" />
      {to}
    </>
  )
}

/** The ledger's log, oldest first, one clamped line per entry (the full line on hover). */
function Activity({ log }: { log: readonly LogEntry[] }) {
  return (
    <Timeline
      active={log.length - 1}
      bulletSize={9}
      lineWidth={1}
      className="eva-td-tl"
      classNames={{ item: 'eva-td-tl-item', itemBody: 'eva-td-tl-body' }}
    >
      {log.map((e, i) => (
        <Timeline.Item key={i}>
          <span
            className="eva-td-tl-line"
            data-kind={e.kind}
            title={e.kind === 'move' ? undefined : e.text}
          >
            {lineText(e)}
          </span>
          {e.date ? <span className="eva-td-tl-date">{fmtDate(e.date)}</span> : null}
        </Timeline.Item>
      ))}
    </Timeline>
  )
}

function LogLines({ ctx, entries }: { ctx: Ctx; entries: readonly LogEntry[] }) {
  return (
    <div className="eva-td-log">
      {entries.map((e, i) => (
        <div key={i} className="eva-td-log-row">
          <span className="eva-td-log-date">{e.date ? fmtDate(e.date) : ''}</span>
          {e.kind === 'move' ? (
            <span className="eva-td-log-move">{lineText(e)}</span>
          ) : (
            <Doc ctx={ctx} text={e.text} />
          )}
        </div>
      ))}
    </div>
  )
}

/** A running or waiting stage's status mark; else its check's. */
function LiveIcon({ stage, live }: { stage: StageView; live: StageLive | null }) {
  if (live?.kind === 'running')
    return (
      <span className="eva-td-status" data-status="running" aria-hidden>
        <LiveDot />
      </span>
    )
  if (live?.kind === 'waiting' && stage.status !== 'fail')
    return (
      <span className="eva-td-status" data-status="waiting" data-on={live.on} aria-hidden>
        <IconHourglass size={13} stroke={2} />
      </span>
    )
  return <StatusIcon status={stage.status} />
}

/**
 * A stage row's words: `Running · 4m` and what it does now, what it waits for (a failed stage's
 * headline after it), else its check's plain line.
 */
function StageWords({ stage, live }: { stage: StageView; live: StageLive | null }) {
  if (live === null)
    return (
      <span className="eva-td-stage-word" data-status={stage.status} title={stageLine(stage)}>
        {stageLine(stage)}
      </span>
    )
  const main =
    live.kind === 'running'
      ? `Running${live.since === null ? '' : ` · ${fmtDuration(Math.max(0, Date.now() - live.since))}`}`
      : live.text
  const sub =
    live.kind === 'running' ? live.activity : stage.status === 'fail' ? stageLine(stage) : null
  return (
    <span
      className="eva-td-stage-word"
      data-live={live.kind}
      data-on={live.kind === 'waiting' ? live.on : undefined}
      title={sub ? `${main}: ${sub}` : main}
      data-testid={`ticket-detail-stage-live-${stage.index}`}
    >
      {main}
      {sub ? <span className="eva-td-stage-sub">{sub}</span> : null}
    </span>
  )
}

/**
 * A running stage opened: the live session's last steps in plain words (newest last, the one under
 * way marked), the agent's newest words, how long it has run, and Open session.
 */
function LiveFeed({ ctx, live }: { ctx: Ctx; live: Extract<StageLive, { kind: 'running' }> }) {
  const session = useLive((s) => s.live[ctx.key]?.session ?? null)
  const now = Date.now()
  const steps = (session?.steps ?? []).filter((s) => s.kind === 'tool').slice(-10)
  const said = session ? lastSaid(session.steps) : null
  const doing = session ? currentActivity(session.steps) : live.activity
  return (
    <section className="eva-td-feed" data-testid="ticket-detail-feed">
      <div className="eva-td-feed-head">
        <LiveDot />
        <span className="eva-td-feed-title">
          {live.title}
          {live.since === null ? '' : ` · ${fmtDuration(Math.max(0, now - live.since))}`}
        </span>
        {session ? (
          <UnstyledButton
            className="eva-td-fact"
            data-testid="ticket-detail-open-session"
            onClick={(e: MouseEvent) =>
              openContext({ kind: 'chat', file: session.open }, openTargetOf(e))
            }
          >
            <IconMessage size={14} stroke={1.5} aria-hidden />
            Open session
          </UnstyledButton>
        ) : null}
      </div>
      {said ? <p className="eva-td-feed-said">{said}</p> : null}
      {steps.length > 0 ? (
        <ol className="eva-td-feed-steps" aria-live="polite">
          {steps.map((s, i) => (
            <li key={`${s.at}:${i}`} data-done={s.done || undefined}>
              {s.done ? (
                <IconCheck size={12} stroke={2} className="eva-td-feed-mark" aria-hidden />
              ) : (
                <LiveDot />
              )}
              <span className="eva-td-feed-text" title={s.detail ?? undefined}>
                {s.text}
              </span>
              <span className="eva-td-time">
                {now - s.at < 60_000
                  ? `${Math.max(1, Math.round((now - s.at) / 1000))}s`
                  : fmtDuration(now - s.at)}
              </span>
            </li>
          ))}
        </ol>
      ) : doing ? (
        <p className="eva-td-text">{doing}</p>
      ) : null}
    </section>
  )
}

/** Every stage as an accordion row (GitHub checks), all collapsed; Escape folds them again. */
function Stages({ ctx }: { ctx: Ctx }) {
  const { stages } = ctx.model
  const lives = useLives(ctx)
  const [open, setOpen] = useState<string[]>([])
  return (
    <Accordion
      multiple
      value={open}
      onChange={setOpen}
      chevronPosition="right"
      className="eva-td-acc"
      classNames={{
        item: 'eva-td-acc-item',
        control: 'eva-td-acc-control',
        label: 'eva-td-acc-label',
        chevron: 'eva-td-acc-chevron',
        content: 'eva-td-acc-content',
      }}
      data-testid="ticket-detail-stages"
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key !== 'Escape' || open.length === 0) return
        e.stopPropagation()
        setOpen([])
      }}
    >
      {stages.map((s) => (
        <Accordion.Item
          key={s.index}
          value={String(s.index)}
          data-testid={`ticket-detail-stage-${s.index}`}
        >
          <StageRow ctx={ctx} stage={s} live={lives.stages[s.index] ?? null} open={open} />
        </Accordion.Item>
      ))}
    </Accordion>
  )
}

/** One stage's row (inside its Accordion.Item): mark, name, words, time; opened, its feed and record. */
function StageRow({
  ctx,
  stage,
  live,
  open,
}: {
  ctx: Ctx
  stage: StageView
  live: StageLive | null
  open: readonly string[]
}) {
  return (
    <>
      <Accordion.Control icon={<LiveIcon stage={stage} live={live} />}>
        <span className="eva-td-acc-head">
          <span className="eva-td-stage-name" data-status={stage.status}>
            {stage.label}
          </span>
          <StageWords stage={stage} live={live} />
          {live?.kind === 'running' ? null : <StageTime stage={stage} />}
        </span>
      </Accordion.Control>
      <Accordion.Panel>
        {open.includes(String(stage.index)) ? (
          <>
            {live?.kind === 'running' ? <LiveFeed ctx={ctx} live={live} /> : null}
            <StageDetail ctx={ctx} stage={stage} running={live?.kind === 'running'} />
          </>
        ) : null}
      </Accordion.Panel>
    </>
  )
}

function FileLink({ ctx, path, name }: { ctx: Ctx; path: string; name: string }) {
  return (
    <Tooltip label={`Open ${path} in Files`} openDelay={300}>
      <UnstyledButton className="eva-td-file" onClick={(e: MouseEvent) => ctx.links.open(path, e)}>
        <IconFileText size={14} stroke={1.5} aria-hidden />
        <span>{name}</span>
      </UnstyledButton>
    </Tooltip>
  )
}

/**
 * Everything one stage recorded: its result line, notes, media, ledger lines, documents, files.
 * A running stage with nothing recorded yet shows only its live feed.
 */
function StageDetail({ ctx, stage, running }: { ctx: Ctx; stage: StageView; running: boolean }) {
  const { text, byStage, media: allMedia } = ctx.model
  const log = byStage[stage.index] ?? []
  const media = allMedia[stage.index] ?? []
  const docs = stage.files.filter((f) => f.kind === 'markdown' && f.name !== 'check.md')
  const check = stage.check
  const result = resultLine(stage) || check?.summary || null
  // The check's own notes under the plain line, the first one too when the line rewords it.
  const notes = check
    ? [result === check.summary ? '' : check.summary, check.rest].filter(Boolean).join('\n')
    : ''
  const empty = stage.files.length === 0 && log.length === 0 && media.length === 0
  const folder = stage.files[0]?.path.slice(
    0,
    stage.files[0].path.length - stage.files[0].name.length - 1,
  )
  if (hasReport(stage.report))
    return (
      <ReportCard ctx={ctx} stage={stage} report={stage.report} log={log}>
        {media.length > 0 ? <Media ctx={ctx} items={media} folder={folder ?? null} /> : null}
      </ReportCard>
    )
  return (
    <div className="eva-td-stage-body">
      {result ? (
        <p className="eva-td-result" data-fail={stage.status === 'fail' || undefined}>
          {result}
        </p>
      ) : empty && !running ? (
        <p className="eva-td-result">
          {stage.status === 'upcoming'
            ? 'Not run yet.'
            : stage.status === 'current'
              ? 'In progress.'
              : 'Nothing recorded for this stage.'}
        </p>
      ) : null}
      {notes ? (
        <Spoiler
          maxHeight={72}
          showLabel="Show more"
          hideLabel="Show less"
          className="eva-td-spoiler"
        >
          <Doc ctx={ctx} text={notes} file={stage.checkPath ?? undefined} />
        </Spoiler>
      ) : null}
      {media.length > 0 ? <Media ctx={ctx} items={media} folder={folder ?? null} /> : null}
      {log.length > 0 ? (
        <Section label="Ledger">
          <LogLines ctx={ctx} entries={log} />
        </Section>
      ) : null}
      {docs.map((d) => {
        const body = text(d.path)
        return body === null ? null : (
          <Section key={d.path} label={d.name}>
            <Spoiler
              maxHeight={220}
              showLabel="Show all"
              hideLabel="Show less"
              className="eva-td-spoiler"
            >
              <Doc ctx={ctx} text={body} file={d.path} />
            </Spoiler>
          </Section>
        )
      })}
      {stage.files.length > 0 ? (
        <Section label="Files">
          <div className="eva-td-files">
            {stage.files.map((f) => (
              <FileLink key={f.path} ctx={ctx} path={f.path} name={f.name} />
            ))}
          </div>
        </Section>
      ) : null}
    </div>
  )
}

/** An impact (`wrong result`) as a quiet pill's words (`Wrong result`). */
const impactWord = (impact: string): string => impact.charAt(0).toUpperCase() + impact.slice(1)

/**
 * The nested rows of a stage's report (each finding, Full report, Ledger): Mantine's separated
 * accordion, each item its own inset well (ticket-detail.css .eva-td-well).
 */
function Wells({ children }: { children: ReactNode }) {
  return (
    <Accordion
      multiple
      variant="separated"
      radius="sm"
      chevronPosition="left"
      className="eva-td-wells"
      classNames={{
        item: 'eva-td-well',
        control: 'eva-td-well-control',
        label: 'eva-td-well-label',
        content: 'eva-td-well-content',
      }}
    >
      {children}
    </Accordion>
  )
}

/**
 * A stage's report card (its check.json, a fail's or a pass Isaac decided): the plain summary with
 * its impact tally, what happens next and who acts, each finding a well over its detail, then the
 * full report and the stage's ledger lines, collapsed.
 */
function ReportCard({
  ctx,
  stage,
  report,
  log,
  children,
}: {
  ctx: Ctx
  stage: StageView
  report: CheckReport
  log: readonly LogEntry[]
  children: ReactNode
}) {
  const docs = stage.files.filter((f) => f.kind === 'markdown' && f.name !== 'check.md')
  const n = report.findings.length
  const tally = Object.entries(report.impactCounts)
  const files = [
    ...report.files,
    ...stage.files.map((f) => f.path).filter((p) => !report.files.includes(p)),
  ]
  const working = stage.status === 'fail' ? ctx.working : null
  return (
    <div
      className="eva-td-stage-body"
      data-testid="ticket-detail-report"
      data-verdict={report.verdict}
    >
      {report.summary ? (
        <section className="eva-td-verdict" data-testid="ticket-detail-verdict">
          <p className="eva-td-verdict-text">{report.summary}</p>
          {tally.length > 0 ? (
            <Group gap={6} aria-label="Findings by impact">
              {tally.map(([impact, count]) => (
                <Badge
                  key={impact}
                  size="md"
                  variant="light"
                  color="gray"
                  radius="sm"
                  tt="none"
                  fw={500}
                >
                  {impactWord(impact)} {count}
                </Badge>
              ))}
            </Group>
          ) : null}
        </section>
      ) : null}
      {report.next || working ? (
        <Section label="What happens next">
          {report.next ? <p className="eva-td-text">{report.next}</p> : null}
          {working ? <p className="eva-td-dim">{working}</p> : null}
        </Section>
      ) : null}
      {n > 0 ? (
        <Section label={`${n} finding${n === 1 ? '' : 's'}`}>
          <Wells>
            {report.findings.map((f) => (
              <FindingRow key={f.id} ctx={ctx} finding={f} />
            ))}
          </Wells>
        </Section>
      ) : null}
      {children}
      {docs.length > 0 || stage.check?.rest || log.length > 0 ? (
        <Wells>
          {docs.length > 0 || stage.check?.rest ? (
            <Accordion.Item value="report">
              <Accordion.Control>Full report</Accordion.Control>
              <Accordion.Panel>
                <div className="eva-td-stage-body">
                  {stage.check?.rest ? (
                    <Doc ctx={ctx} text={stage.check.rest} file={stage.checkPath ?? undefined} />
                  ) : null}
                  {docs.map((d) => {
                    const body = ctx.model.text(d.path)
                    return body === null ? null : (
                      <Section key={d.path} label={d.name}>
                        <Doc ctx={ctx} text={body} file={d.path} />
                      </Section>
                    )
                  })}
                </div>
              </Accordion.Panel>
            </Accordion.Item>
          ) : null}
          {log.length > 0 ? (
            <Accordion.Item value="ledger">
              <Accordion.Control>Ledger</Accordion.Control>
              <Accordion.Panel>
                <LogLines ctx={ctx} entries={log} />
              </Accordion.Panel>
            </Accordion.Item>
          ) : null}
        </Wells>
      ) : null}
      <div className="eva-td-files">
        {files.map((p) => (
          <FileLink key={p} ctx={ctx} path={p} name={p.slice(p.lastIndexOf('/') + 1)} />
        ))}
      </div>
    </div>
  )
}

/** One finding: id, short title and its `file:line` (opens there in Files), over its detail. */
function FindingRow({ ctx, finding: f }: { ctx: Ctx; finding: Finding }) {
  const where = f.where ?? null
  const at = f.path
  const chip = where?.slice(where.lastIndexOf('/') + 1)
  return (
    <Accordion.Item value={f.id} data-testid={`finding-${f.id}`}>
      <div className="eva-td-finding-row">
        <Accordion.Control>
          <span className="eva-td-finding-id">{f.id}</span>
          <span className="eva-td-finding-title">{f.title}</span>
          {f.severity ? <span className="eva-td-finding-sev">{f.severity}</span> : null}
          {f.impact ? (
            <Badge
              className="eva-td-finding-impact"
              size="sm"
              variant="light"
              color="gray"
              radius="sm"
              tt="none"
              fw={500}
            >
              {impactWord(f.impact)}
            </Badge>
          ) : null}
        </Accordion.Control>
        {where === null ? null : at === undefined ? (
          <span className="eva-td-where" data-static title={where}>
            {chip}
          </span>
        ) : (
          <Tooltip label={`Open ${where} in Files`} openDelay={300}>
            <UnstyledButton
              className="eva-td-where"
              onClick={(e: MouseEvent) =>
                openAddress(
                  { kind: 'file', path: `${ctx.root}/${at}`, ...(f.line ? { line: f.line } : {}) },
                  openTargetOf(e),
                )
              }
            >
              {chip}
            </UnstyledButton>
          </Tooltip>
        )}
      </div>
      <Accordion.Panel>
        <Doc ctx={ctx} text={f.detail} />
      </Accordion.Panel>
    </Accordion.Item>
  )
}

function OpenInFiles({ ctx, path }: { ctx: Ctx; path: string }) {
  return (
    <Tooltip label={`Open ${path} in Files`} openDelay={300}>
      <ActionIcon
        className="eva-td-media-open"
        variant="default"
        size="md"
        aria-label="Open in Files"
        onClick={(e: MouseEvent) => ctx.links.open(path, e)}
      >
        <IconFolder size={16} stroke={1.5} />
      </ActionIcon>
    </Tooltip>
  )
}

/**
 * A stage's media full width: before/after pairs as one compare (a slider when both are one frame,
 * else side by side), images (click to zoom), videos inline.
 */
function Media({ ctx, items, folder }: { ctx: Ctx; items: MediaItem[]; folder: string | null }) {
  const entries = groupMedia(items, ctx.bug)
  const shown = entries.slice(0, MEDIA_SHOWN)
  const abs = (m: MediaItem): string => `${ctx.root}/${m.path}`
  return (
    <div className="eva-td-media-list" data-testid="ticket-detail-media">
      {shown.map((e) =>
        e.kind === 'pair' ? (
          <div key={`pair:${e.key}`} className="eva-td-media" data-testid="ticket-detail-compare">
            <CompareWidget
              spec={{
                widget: 'compare',
                before: { src: abs(e.before) },
                after: { src: abs(e.after) },
              }}
            />
            <OpenInFiles ctx={ctx} path={e.after.path} />
          </div>
        ) : (
          <div key={e.item.path} className="eva-td-media">
            {e.item.kind === 'video' ? (
              <video
                src={mediaUrl(abs(e.item))}
                className="eva-td-video"
                controls
                muted
                playsInline
                preload="metadata"
                aria-label={e.item.name}
              />
            ) : (
              <MarkdownMedia src={abs(e.item)} alt={e.item.name} />
            )}
            <OpenInFiles ctx={ctx} path={e.item.path} />
          </div>
        ),
      )}
      {entries.length > shown.length && folder !== null ? (
        <UnstyledButton
          className="eva-td-file"
          onClick={(e: MouseEvent) => ctx.links.open(folder, e)}
        >
          <IconFolder size={14} stroke={1.5} aria-hidden />
          <span>
            {entries.length - shown.length} more in {folder.slice(folder.lastIndexOf('/') + 1)}
          </span>
        </UnstyledButton>
      ) : null}
    </div>
  )
}
