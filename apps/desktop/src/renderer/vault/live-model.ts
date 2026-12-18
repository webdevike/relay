// What each stage of the ticket detail is doing right now, in plain words: running (what runs, for
// how long, what it does this minute), waiting (on whom or what), or done (one plain line from its
// check, never raw check notes). Pure: the view hands it the stages, the ledger, the auto-work
// facts (`vault.live`), the board card and the PR facts the host syncs.
import type { AgentCard, VaultLive, VaultLiveStep } from '@evaos/contract'
import type { CardTimelinePr } from '@relay/protocol'
import { PAST, fmtDuration, stageIndex, type Ledger, type StageView } from './ticket-detail-model'

/** auto-work's restart waits (lib.ts RETRY_BACKOFF_MS) and how many it makes (MAX_RETRIES). */
const RETRY_BACKOFF_MS = [10 * 60_000, 60 * 60_000, 4 * 3_600_000]
const MAX_RETRIES = 3
/** Self-QA runs per loop (lib.ts MAX_QA_RUNS). */
const MAX_QA_RUNS = 2
/** A self-review or self-QA run still unanswered past this is no longer running (it died unheard). */
const RUN_STALE_MS = 3 * 3_600_000

const SPEC = 0
const BREAK_IT = 3
const PR = 4
const SELF_REVIEW = 5
const SELF_QA = 6

/** Who or what a waiting stage waits for (its tone). */
export type WaitOn = 'you' | 'ci' | 'review' | 'queue' | 'retry' | 'agent'

export type StageLive =
  | {
      kind: 'running'
      /** What runs, for the summary line (`Break it round 3`). */
      title: string
      since: number | null
      /** What it does this minute, in plain words; null between steps. */
      activity: string | null
      /** The live session's steps show when the row opens. */
      feed: boolean
    }
  | { kind: 'waiting'; on: WaitOn; text: string }
  /** Not checked, but not idle either (`Reviewed; checked when the PR goes ready`). */
  | { kind: 'noted'; text: string }

export interface LiveInput {
  stages: readonly StageView[]
  ledger: Ledger | null
  live: VaultLive | null
  card: AgentCard | null
  /** The ticket's PRs as the host syncs them (`tickets.timeline`); empty when unknown. */
  prs: readonly CardTimelinePr[]
  now: number
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)
const done = (s: StageView): boolean => s.status === 'pass' || s.status === 'unchecked'

/** `a`, `a or b`, `a, b or c` (`and` the same way). */
const listOf = (names: readonly string[], word: 'or' | 'and'): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1)}`

/** A ledger line's first sentence, without its asides: `none: ...` is nothing. */
const firstSentence = (s: string): string =>
  s
    .replace(/\s*\([^)]*\)?/g, '')
    .split(/(?<=[.;])\s+/)[0]!
    .replace(/[.;]$/, '')
    .replace(/^none\b.*$/i, '')

/** A name's first word, possessive: `Noah's`. */
const firstName = (name: string): string => name.split(/\s+/)[0] ?? name

/** The break-it round the ledger last started (`break-it round 3 (...)`), else null. */
export function breakItRound(ledger: Ledger | null): number | null {
  let round: number | null = null
  for (const e of ledger?.log ?? []) {
    const m = /break-it round (\d+)/i.exec(e.text)
    if (m) round = Math.max(round ?? 0, Number(m[1]))
  }
  return round
}

/** What runs when a session works a stage: its name, Break it with its round. */
function stageWork(stage: StageView, ledger: Ledger | null): string {
  const round = stage.index === BREAK_IT ? breakItRound(ledger) : null
  return round === null ? stage.label : `${stage.label} round ${round}`
}

/** The handed work the running session is on, in plain words; null when it runs its stage's own. */
function handedWork(h: NonNullable<VaultLive['watch']>['handoff']): string | null {
  if (h === null) return null
  switch (h.kind) {
    case 'ci':
      return 'Fixing the failing CI'
    case 'sync':
      return 'Bringing the branch up to date'
    case 'review':
      return 'Fixing the self-review findings'
    case 'qa':
      return h.detail ? `Fixing ${h.detail} self-QA failures` : 'Fixing the self-QA failures'
    case 'comments':
      return 'Answering review comments'
    case 'moved':
      return 'Moving the PR'
    case 'other':
      return null
  }
}

/** The step the session is on: the newest call still running, else the newest step. */
export function currentActivity(steps: readonly VaultLiveStep[]): string | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!
    if (s.kind === 'tool') return s.done ? null : s.text
  }
  return null
}

/** The agent's newest words in the session. */
export function lastSaid(steps: readonly VaultLiveStep[]): string | null {
  for (let i = steps.length - 1; i >= 0; i--) if (steps[i]!.kind === 'said') return steps[i]!.text
  return null
}

/** Why a session ended short, for a restart line (lib.ts sessionEnd). */
const ENDED_WHY: Record<string, string> = { failed: 'a crash', timeout: 'hitting the 4-hour limit' }

/** A run the scan started and has not heard back from (`startedAt`, neither handed nor over). */
const unanswered = (
  run: { startedAt: number | null; handed: boolean; outcome: string | null } | null,
  now: number,
): run is { startedAt: number; handed: boolean; outcome: null } =>
  run !== null &&
  run.startedAt !== null &&
  !run.handed &&
  run.outcome === null &&
  now - run.startedAt < RUN_STALE_MS

/**
 * Why the stage the ticket is at (`at`) waits, in order: a restart after a crash, a question for
 * Isaac, a session waiting for a slot, then the PR's state (CI, ready, reviews, merge), then the
 * ledger's whose-move; null when nothing says (it reads as not started).
 */
function waitingOf(at: number, i: LiveInput): StageLive | null {
  const { live, card, ledger, now } = i
  const k = live?.kickoff ?? null
  const w = live?.watch ?? null
  const field = (name: string): string | null => ledger?.fields.get(name)?.trim() || null
  // Closed in Linear: nothing waits. Merged (the ledger past the flow): only QA's handoff can.
  const linearState = card?.ticket?.state.type ?? card?.linear?.stateType ?? null
  if (linearState === 'completed' || linearState === 'canceled') return null
  if (stageIndex(field('stage') ?? '') === PAST)
    return w?.phase === 'post-review'
      ? {
          kind: 'waiting',
          on: 'review',
          text: w.qaHandoffAt ? 'Merged; waiting for QA' : 'Merged; QA handoff next',
        }
      : null

  if (k && w && (k.phase ?? 'intake') === w.phase && k.escalatedAt === null) {
    const why = ENDED_WHY[k.state]
    const n = k.retries
    const end = k.endedAt ?? k.at
    if (why !== undefined && n < MAX_RETRIES && end !== null) {
      const due = end + RETRY_BACKOFF_MS[n]!
      if (due > now)
        return {
          kind: 'waiting',
          on: 'retry',
          text: `Retry in ${fmtDuration(due - now)} after ${why}`,
        }
    }
  }
  if (k?.escalatedAt != null)
    return { kind: 'waiting', on: 'you', text: 'Waiting on you: restarts ran out' }
  if (w?.needs) return { kind: 'waiting', on: 'you', text: `Waiting on you: ${w.needs}` }
  const needsYou = card?.ticket?.needsYou ?? null
  if (needsYou)
    return { kind: 'waiting', on: 'you', text: `Waiting on you: ${firstSentence(needsYou.text)}` }
  // A loop that stopped and asked Isaac through the assistant (lib.ts ReadyLoop/QaLoop outcome).
  if (w?.qa?.outcome === 'escalated')
    return { kind: 'waiting', on: 'you', text: 'Waiting on you: self-QA failures need your call' }
  if (w?.review?.outcome === 'escalated')
    return { kind: 'waiting', on: 'you', text: 'Waiting on you: self-review needs your call' }

  const pending = (w?.handoff && !w.handoff.consumed) || (live?.requestedAt ?? null) !== null
  if (pending && live) {
    if (live.slots.length >= live.maxSlots)
      return {
        kind: 'waiting',
        on: 'queue',
        text: `Queued: ${listOf(live.slots, 'and')} ${live.slots.length === 1 ? 'has' : 'have'} the session slots`,
      }
    return { kind: 'waiting', on: 'queue', text: 'Queued: starts on the next check' }
  }
  // An open loop between runs: the scan starts the next one on its next tick (every few minutes).
  if (at === SELF_QA && w?.qa && w.qa.outcome === null)
    return {
      kind: 'waiting',
      on: 'queue',
      text: `Self-QA run ${Math.min(MAX_QA_RUNS, w.qa.runs + 1)} of ${MAX_QA_RUNS} starts on the next check`,
    }
  if (at === SELF_REVIEW && w?.review && w.review.outcome === null && w.review.startedAt === null)
    return { kind: 'waiting', on: 'queue', text: 'Self-review starts on the next check' }

  const pr = i.prs.find((p) => p.state === 'OPEN') ?? null
  const checks = card?.ticket?.prs[0]?.checks ?? card?.pr?.checks ?? null
  const ci = pr?.ci ?? null
  if (ci === 'PENDING' || (ci === null && checks === 'pending'))
    return { kind: 'waiting', on: 'ci', text: 'Waiting for CI' }
  if (ci === 'FAILURE' || ci === 'ERROR' || (ci === null && checks === 'fail'))
    return { kind: 'waiting', on: 'agent', text: 'CI failed; a fix starts on the next check' }

  const draft = pr?.draft ?? (card?.pr?.state ?? card?.ticket?.prs[0]?.state) === 'draft'
  if (w?.phase === 'pre-review' && draft && at >= SELF_REVIEW) {
    if (field('hold_ready') === 'isaac')
      return { kind: 'waiting', on: 'you', text: 'Waiting on you: your own review before ready' }
    if (w.review === null && !w.go)
      return { kind: 'waiting', on: 'you', text: 'Waiting on you: approve ready for review' }
  }
  if (pr && !pr.draft) {
    if (pr.changes.length > 0)
      return {
        kind: 'waiting',
        on: 'agent',
        text: `${listOf(pr.changes.map(firstName), 'and')} asked for changes`,
      }
    if (pr.reviewers.length > 0)
      return {
        kind: 'waiting',
        on: 'review',
        text: `Waiting for ${listOf(
          pr.reviewers.map((n) => `${firstName(n)}’s`),
          'or',
        )} review`,
      }
    if (pr.approvals.length > 0)
      return { kind: 'waiting', on: 'review', text: 'Approved; waiting to merge' }
  }
  if (w?.phase === 'in-review' && pr === null)
    return { kind: 'waiting', on: 'review', text: 'Waiting for code review' }
  if (w?.phase === 'post-review' || i.prs.some((p) => p.state === 'MERGED'))
    return {
      kind: 'waiting',
      on: 'review',
      text: w?.qaHandoffAt ? 'Merged; waiting for QA' : 'Merged; QA handoff next',
    }

  const move = field('move')
  const next = firstSentence(field('next') ?? '') || null
  if (move === 'isaac')
    return { kind: 'waiting', on: 'you', text: next ? `Waiting on you: ${next}` : 'Waiting on you' }
  if (move) return { kind: 'waiting', on: 'agent', text: `Waiting on ${cap(move)}` }
  return null
}

export interface Lives {
  /** By stage index; null: its check's own line, or not started. */
  stages: Array<StageLive | null>
  /** Past the seven (all done): what the ticket runs or waits for now (review, merge, QA). */
  after: StageLive | null
}

/**
 * Each stage's live state. Running work goes on the stage it belongs to: a session on the first
 * stage not done, a self-review on Self-review, a self-QA run on Self-QA. Otherwise the first stage
 * not done says why it waits; with every stage done, `after` does.
 */
export function stageLives(i: LiveInput): Lives {
  const out: Array<StageLive | null> = i.stages.map(() => null)
  const { live, now } = i
  const w = live?.watch ?? null
  const k = live?.kickoff ?? null
  // Self-review ran on the draft (its check is written once the PR goes ready).
  const reviewed =
    w?.review != null && (w.review.handed || w.review.outcome !== null || w.qa !== null)
  const at = i.stages.findIndex((s) => !done(s) && !(s.index === SELF_REVIEW && reviewed))
  if (reviewed && i.stages[SELF_REVIEW] && !done(i.stages[SELF_REVIEW]))
    out[SELF_REVIEW] = { kind: 'noted', text: 'Reviewed; checked when the PR goes ready' }

  if (unanswered(w?.qa ?? null, now) && i.stages[SELF_QA])
    out[SELF_QA] = {
      kind: 'running',
      title: `Self-QA run ${Math.max(1, w!.qa!.runs)} of ${MAX_QA_RUNS}`,
      since: w!.qa!.startedAt,
      activity: 'Testing the change in the app the way QA would',
      feed: false,
    }
  if (unanswered(w?.review ?? null, now) && i.stages[SELF_REVIEW])
    out[SELF_REVIEW] = {
      kind: 'running',
      title: 'Self-review',
      since: w!.review!.startedAt,
      activity: 'A fresh reviewer is reading the change',
      feed: false,
    }

  const sessionUp = k !== null && (k.state === 'running' || k.state === 'starting')
  let after: StageLive | null = null
  if (sessionUp) {
    const stage = at >= 0 ? i.stages[at]! : null
    const h = w?.handoff ?? null
    // The work handed to this session (handed just before it started, or since).
    const handed = h && h.consumed && k.at !== null && h.at >= k.at - 5 * 60_000 ? h : null
    const running: StageLive = {
      kind: 'running',
      title: handedWork(handed) ?? (stage ? stageWork(stage, i.ledger) : 'Follow-up work'),
      // Since the handed work came, else since the stage started: its own start, the check before
      // it (a stage past the ledger's has no start of its own), else this session's.
      since: handed
        ? Math.max(handed.at, k.at ?? 0)
        : (stage?.since ?? (Date.parse(i.stages[at - 1]?.check?.at ?? '') || null) ?? k.at),
      activity: currentActivity(live?.session?.steps ?? []),
      feed: live?.session != null,
    }
    if (at >= 0) out[at] = running
    else after = running
  } else if (at >= 0) {
    out[at] ??= waitingOf(at, i)
  } else {
    after = waitingOf(i.stages.length, i)
  }
  return { stages: out, after }
}

/** The ticket in one line: the first stage running (`Running Break it round 3 · 9m`), else the first waiting. */
export function overallLine(
  lives: Lives,
  now: number,
): {
  kind: 'running' | 'waiting'
  text: string
  on: WaitOn | null
  activity: string | null
} | null {
  const all = [...lives.stages, lives.after]
  for (const l of all)
    if (l?.kind === 'running')
      return {
        kind: 'running',
        text: `Running ${l.title}${l.since === null ? '' : ` · ${fmtDuration(Math.max(0, now - l.since))}`}`,
        on: null,
        activity: l.activity,
      }
  for (const l of all)
    if (l?.kind === 'waiting') return { kind: 'waiting', text: l.text, on: l.on, activity: null }
  return null
}

/** A PR URL as its words: `https://.../pulls/291` reads `PR 291`; any other URL goes. */
const unUrl = (s: string): string =>
  s
    .replace(/https?:\/\/\S+\/pulls?\/(\d+)\S*/g, 'PR $1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/(?:work|src|apps)\/\S*\/([^/\s]+)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

/** A pass's check notes as one plain line, by what each stage's check writes; null when unknown. */
function passNotes(index: number, notes: string): string | null {
  switch (index) {
    case SPEC: {
      const n = /(\d+) provable acceptance criteri/.exec(notes)
      return n ? `${n[1]} acceptance criteria, ready to build` : null
    }
    case 1: {
      const repos = [...notes.matchAll(/(\S+) at [0-9a-f]{7,} \((\d+) commit/g)]
      if (repos.length === 0) return null
      const commits = repos.reduce((sum, m) => sum + Number(m[2]), 0)
      const word = `${commits} commit${commits === 1 ? '' : 's'}`
      return repos.length === 1
        ? `${word} on ${repos[0]![1]}`
        : `${word} across ${repos.length} repos`
    }
    case 2: {
      const n = /(\d+) acceptance row/.exec(notes)
      return n ? `All ${n[1]} acceptance checks pass` : null
    }
    case BREAK_IT: {
      const rounds = [...notes.matchAll(/round (\d+): ([A-Z]+)(?: \((\d+) demonstrated\))?/g)]
      if (rounds.length === 0) return null
      const last = rounds.at(-1)!
      const n = rounds.length
      const word = `${n} round${n === 1 ? '' : 's'}`
      if (last[2] !== 'BROKEN') return `Nothing broke in round ${last[1]}`
      const breaks = Number(last[3] ?? 0)
      return /decision/i.test(notes)
        ? `Passed after ${word}; Isaac decided the last ${breaks === 1 ? 'break' : `${breaks} breaks`}`
        : `Passed after ${word}`
    }
    case PR: {
      const m = /pulls?\/(\d+)\S*: (.*)/.exec(notes)
      if (!m) return null
      const what = m[2]!
      return [
        `${/\bdraft\b/.test(what) ? 'Draft' : 'Open'} PR ${m[1]}`,
        /CI success/.test(what) ? 'CI green' : null,
        /proof in the body/.test(what) ? 'proof in the body' : null,
      ]
        .filter((x) => x !== null)
        .join(', ')
    }
    case SELF_REVIEW: {
      const m = /(\d+) blocking, (\d+) should-fix/.exec(notes)
      if (!m) return null
      const later = Number(m[2])
      return m[1] === '0'
        ? `No blocking findings${later > 0 ? `; ${later} to fix as follow-ups` : ''}`
        : `${m[1]} blocking findings`
    }
    case SELF_QA: {
      const m = /not applicable before merge \(([^)]*)\)/.exec(notes)
      return m ? `Not needed before merge: ${m[1]}` : null
    }
    default:
      return null
  }
}

/**
 * A stage's plain one line: a fail's headline; a pass's report headline when it tells more than
 * `<Stage> passed`, else its notes in plain words; a check's raw notes only without URLs and paths.
 */
export function resultLine(s: StageView): string | null {
  const headline = s.report?.headline?.trim() || null
  if (s.status === 'fail') return headline ?? (s.reason ? unUrl(s.reason) : null)
  if (s.status !== 'pass') return null
  const generic = headline === null || /^[\w -]+ passed$/i.test(headline)
  if (!generic) return headline
  const notes = s.check ? `${s.check.summary}\n${s.check.rest}` : ''
  return passNotes(s.index, notes) ?? (s.check?.summary ? unUrl(s.check.summary) || null : null)
}
