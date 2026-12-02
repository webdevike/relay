// The card timeline popover's rules (design E, approved 2026-12-02): who acted on each event, the
// phase it belongs to (Ticket, PR, Review, Merged, Shipped), the current phase and what comes next.
// Pure over the host's CardTimeline (protocol tickets.ts) and a clock.
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCircleCheck,
  IconEye,
  IconGitMerge,
  IconGitPullRequest,
  IconMessage,
  IconRocket,
  IconTestPipe,
  IconTicket,
  IconUser,
  type Icon,
} from '@tabler/icons-react'
import type { CardTimeline, CardTimelineEvent } from '@relay/protocol'

export type Ev = CardTimelineEvent
const DAY = 864e5

const fmt = (t: number, o: Intl.DateTimeFormatOptions): string =>
  new Date(t).toLocaleDateString('en-US', o)
export const shortDay = (t: number): string => fmt(t, { month: 'short', day: 'numeric' })
export const stamp = (iso: string): string =>
  fmt(Date.parse(iso), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** A release day (`YYYY-MM-DD`) at midday UTC, so every time zone reads the same date. */
const releaseMs = (date: string): number => Date.parse(`${date}T17:00:00Z`)
const relDay = (date: string): string =>
  fmt(releaseMs(date), { weekday: 'short', month: 'short', day: 'numeric' })

/** "3h ago", "in 2d", "just now"; past two weeks the date. */
export function rel(iso: string, now: number): string {
  const d = (Date.parse(iso) - now) / DAY
  const a = Math.abs(d)
  if (a < 1 / 24) return 'just now'
  if (a > 13) return shortDay(Date.parse(iso))
  const n = a < 1 ? `${Math.round(a * 24)}h` : `${Math.round(a)}d`
  return d < 0 ? `${n} ago` : `in ${n}`
}
export function age(iso: string, now: number): string {
  const d = (now - Date.parse(iso)) / DAY
  return d < 1 ? `${Math.max(1, Math.round(d * 24))}h` : `${Math.round(d)}d`
}
export const first = (name: string): string => name.split(' ')[0] ?? name
export const initials = (name: string): string =>
  name
    .split(/\s+/)
    .map((w) => w[0] ?? '')
    .slice(0, 2)
    .join('')
    .toUpperCase()
const list = (xs: string[]): string =>
  xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`

// ---- Who acted, and what kind of event it was
export type Who = 'agent' | 'person' | 'system'
export const whoOf = (e: Ev): Who =>
  e.kind.startsWith('agent')
    ? 'agent'
    : /deploy|release|ci|check/.test(e.kind) || /^(github|linear|ci)$/i.test(e.actor)
      ? 'system'
      : 'person'
type Type = 'agent' | 'wait' | 'ticket' | 'comment' | 'pr' | 'review' | 'ci' | 'ship'
export function typeOf(e: Ev): Type {
  const k = e.kind
  if (k === 'agent-wait') return 'wait'
  if (k === 'agent') return 'agent'
  if (/created|state|assignee/.test(k)) return 'ticket'
  if (k === 'comment') return 'comment'
  if (/review|approved|changes/.test(k)) return 'review'
  if (/ci|check/.test(k)) return 'ci'
  if (/deploy|release/.test(k)) return 'ship'
  return 'pr'
}

// ---- Now and next (heuristics over the host's facts)
export type Line = { icon: Icon; text: string; tone?: 'warn' | 'ok' }
export type Derived = { waiting: Line[]; move?: string; next: Line[] }

export function derive(c: CardTimeline, now: number): Derived {
  const open = c.prs.filter((p) => p.state === 'OPEN')
  const waiting: Line[] = []
  const changes = open.filter((p) => p.changes.length)
  const inReview = open.filter((p) => !p.draft && p.reviewers.length)
  const failing = open.filter((p) => p.ci === 'FAILURE' || p.ci === 'ERROR')
  const approved = open.filter(
    (p) => !p.draft && p.approvals.length && !p.changes.length && !p.reviewers.length,
  )
  const done = c.stateType === 'completed'
  if (changes.length)
    waiting.push({
      icon: IconAlertTriangle,
      tone: 'warn',
      text: `${list([...new Set(changes.flatMap((p) => p.changes.map(first)))])} requested changes on ${list(changes.map((p) => p.tag))}`,
    })
  if (inReview.length)
    waiting.push({
      icon: IconUser,
      text: `Waiting on ${list([...new Set(inReview.flatMap((p) => p.reviewers.map(first)))])} to review ${list(inReview.map((p) => p.tag))}`,
    })
  if (failing.length)
    waiting.push({
      icon: IconAlertTriangle,
      tone: 'warn',
      text: `CI failing on ${list(failing.map((p) => p.tag))}`,
    })
  if (!waiting.length && open.length && open.every((p) => p.draft))
    waiting.push({
      icon: IconGitPullRequest,
      text: `${open.length === 1 ? 'Draft PR' : `${open.length} draft PRs`}, not in review yet`,
    })
  if (c.release?.status === 'shipped' && !done)
    waiting.push({
      icon: IconAlertTriangle,
      tone: 'warn',
      text: `Shipped ${relDay(c.release.date)}, ticket still in ${c.state}`,
    })
  if (!waiting.length && done) waiting.push({ icon: IconCircleCheck, tone: 'ok', text: 'Done' })
  if (!waiting.length && !c.prs.length)
    waiting.push({
      icon: IconUser,
      text: c.stateType === 'started' ? 'In progress, no PR yet' : 'Not started',
    })
  const m = c.ledger?.move
  const move =
    m === 'isaac'
      ? 'your move'
      : m === 'noone'
        ? 'waiting on others'
        : m === 'eva' || m === 'astra'
          ? "Astra's move"
          : undefined

  const next: Line[] = []
  for (const p of approved)
    next.push({
      icon: IconGitPullRequest,
      text: `Merge ${p.tag} (approved by ${list(p.approvals.map(first))})`,
    })
  for (const p of changes)
    next.push({
      icon: IconGitPullRequest,
      text: `Address ${list(p.changes.map(first))}'s changes on ${p.tag}`,
    })
  for (const p of failing) next.push({ icon: IconTestPipe, text: `Fix CI on ${p.tag}` })
  for (const s of (c.ledger?.next ?? '').split(/;\s*/).filter(Boolean).slice(0, 3))
    next.push({ icon: IconArrowRight, text: s.charAt(0).toUpperCase() + s.slice(1) })
  if (c.release?.status === 'shipped' && !done)
    next.push({ icon: IconCircleCheck, text: 'Move the ticket to Done' })
  const r = c.release
  if (r?.status === 'target') {
    const left = (Date.parse(r.cutoff) - now) / DAY
    next.push({
      icon: IconRocket,
      ...(left < 2 ? { tone: 'warn' as const } : {}),
      text: `Merge by ${fmt(Date.parse(r.cutoff), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric' })} (${rel(r.cutoff, now)}) for the ${shortDay(releaseMs(r.date))} release`,
    })
  } else if (r?.status === 'on stage')
    next.push({ icon: IconRocket, text: `On stage, ships ${relDay(r.date)}` })
  const q = c.ledger?.open.at(-1)
  if (q && !done && c.stateType !== 'canceled')
    next.push({ icon: IconMessage, text: `Open question: ${q.text}` })
  return { waiting: waiting.slice(0, 2), ...(move ? { move } : {}), next: next.slice(0, 4) }
}

// ---- Phases: Ticket, PR, Review, Merged, Shipped
export type PhaseId = 'ticket' | 'pr' | 'review' | 'merged' | 'shipped'
export type Phase = { id: PhaseId; label: string; icon: Icon }
export const PHASES: Phase[] = [
  { id: 'ticket', label: 'Ticket', icon: IconTicket },
  { id: 'pr', label: 'PR', icon: IconGitPullRequest },
  { id: 'review', label: 'Review', icon: IconEye },
  { id: 'merged', label: 'Merged', icon: IconGitMerge },
  { id: 'shipped', label: 'Shipped', icon: IconRocket },
]
function phaseOf(e: Ev): PhaseId {
  const t = typeOf(e)
  if (t === 'ship') return 'shipped'
  if (e.kind === 'merged' || e.kind === 'closed') return 'merged'
  if (
    t === 'review' ||
    /^(asked|handed|marked .* ready|self review clean, marked)|qa/i.test(e.text)
  )
    return 'review'
  if (t === 'ticket' || t === 'comment' || /^picked up|^moved to|^replied/i.test(e.text))
    return 'ticket'
  return 'pr'
}

export function phaseSummary(id: PhaseId, evs: Ev[], c: CardTimeline): string {
  const agent = evs.filter((e) => whoOf(e) === 'agent').length
  const withAgent = (s: string): string => (agent ? `${s}${s ? ', ' : ''}${agent} by Astra` : s)
  const people = (k: string): string[] => [
    ...new Set(evs.filter((e) => e.kind === k).map((e) => first(e.actor))),
  ]
  if (id === 'ticket') {
    const made = evs.find((e) => e.kind === 'created')
    const comments = evs.filter((e) => e.kind === 'comment').length
    return withAgent(
      [
        made && made.actor !== c.me && `Created by ${first(made.actor)}`,
        comments && `${comments} comment${comments > 1 ? 's' : ''}`,
      ]
        .filter(Boolean)
        .join(', '),
    )
  }
  if (id === 'pr')
    return withAgent(
      [...new Set(evs.flatMap((e) => e.text.match(/[\w-]+#\d+/g) ?? []))].slice(0, 2).join(', '),
    )
  if (id === 'review') {
    const a = people('approved')
    const ch = people('changes')
    const asked = evs.filter((e) => /review-request/.test(e.kind) || /^asked/i.test(e.text)).length
    return (
      [
        a.length && `Approved by ${a.join(', ')}`,
        ch.length && `Changes from ${ch.join(', ')}`,
        !a.length && !ch.length && asked && `${asked} request${asked > 1 ? 's' : ''}`,
      ]
        .filter(Boolean)
        .join(', ') || withAgent('')
    )
  }
  if (id === 'merged')
    return [...new Set(evs.map((e) => e.text.replace(/^Merged /, '')))].join(', ')
  return c.release ? `${shortDay(releaseMs(c.release.date))} release` : 'Released'
}

/** The phase bullet's color: the actor who did most of it (Astra violet, people blue, ship green). */
export type Tone = 'orange' | 'violet' | 'blue' | 'green' | 'gray'
const TONE_RANK: Tone[] = ['orange', 'violet', 'blue', 'green', 'gray']
export const toneOf = (e: Ev): Tone => {
  const w = whoOf(e)
  if (w === 'agent') return e.kind === 'agent-wait' ? 'orange' : 'violet'
  if (w === 'person') return 'blue'
  return typeOf(e) === 'ship' ? 'green' : 'gray'
}
export function phaseTone(evs: Ev[]): Tone {
  const n = new Map<Tone, number>()
  for (const e of evs) n.set(toneOf(e), (n.get(toneOf(e)) ?? 0) + 1)
  return TONE_RANK.reduce((best, t) => ((n.get(t) ?? 0) > (n.get(best) ?? 0) ? t : best))
}
/** "Nov 24", "Nov 24-30", "Nov 24-Dec 2". */
export function span(evs: Ev[]): string {
  const sa = shortDay(Date.parse(evs[0]?.at ?? ''))
  const sb = shortDay(Date.parse(evs.at(-1)?.at ?? ''))
  if (sa === sb) return sa
  return sa.split(' ')[0] === sb.split(' ')[0] ? `${sa}-${sb.split(' ')[1]}` : `${sa}-${sb}`
}

export interface PhasePlan {
  /** Phases behind the current one that have events. */
  done: { phase: Phase; evs: Ev[] }[]
  /** The current phase, with every later event folded in so nothing drops out. */
  now: { phase: Phase; evs: Ev[] } | null
  /** `Then Review, Merged (1 of 2), Shipped, target Dec 9 release`; null when nothing is ahead. */
  ahead: { icon: Icon; text: string } | null
}

/**
 * The current phase is the furthest one reached, held back to PR or Review while any PR is still
 * open (a sibling PR merging early does not move the card). A card with no PR work skips PR,
 * Review and Merged; Shipped stays as the goal.
 */
export function phasePlan(c: CardTimeline): PhasePlan {
  const by = new Map<PhaseId, Ev[]>(PHASES.map((p) => [p.id, []]))
  for (const e of c.events) by.get(phaseOf(e))?.push(e)
  const evsOf = (p: Phase): Ev[] => by.get(p.id) ?? []
  const hasPr = c.prs.length > 0
  const phases = PHASES.filter(
    (p) => evsOf(p).length || p.id === 'shipped' || (hasPr && p.id !== 'ticket'),
  )
  const open = c.prs.filter((p) => p.state === 'OPEN')
  const reached = phases.findLastIndex((p) => evsOf(p).length > 0)
  const hold = open.length
    ? phases.findIndex((p) => p.id === (open.every((o) => o.draft) ? 'pr' : 'review'))
    : -1
  const cur = hold >= 0 && hold < reached ? hold : reached
  const current = phases[cur]
  const merged = c.prs.filter((p) => p.state === 'MERGED').length
  const ahead = phases.slice(cur + 1)
  const label = (p: Phase): string =>
    p.id === 'merged' && merged ? `Merged (${merged} of ${c.prs.length})` : p.label
  const target =
    c.release && c.release.status !== 'shipped'
      ? `target ${shortDay(releaseMs(c.release.date))} release`
      : ''
  return {
    done: phases
      .slice(0, Math.max(cur, 0))
      .filter((p) => evsOf(p).length)
      .map((phase) => ({ phase, evs: evsOf(phase) })),
    now: current
      ? {
          phase: current,
          evs: phases
            .slice(cur)
            .flatMap(evsOf)
            .sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
        }
      : null,
    ahead: ahead[0]
      ? {
          icon: ahead[0].icon,
          text: [`Then ${ahead.map(label).join(', ')}`, target].filter(Boolean).join(', '),
        }
      : null,
  }
}
