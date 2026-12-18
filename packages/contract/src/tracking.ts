import { z } from 'zod'
import type { AgentCard } from './agents-board'

// "Currently tracking": the tickets an assistant's thread rail shows. By default only what is
// actively being worked: In Progress or In Review in Linear and touched by agent work in the last
// three days. Each assistant can steer its own rail with an override file
// (`work/eva/agents/<id>/tracking.json`, written by `relay-linux tracking`): tickets always shown,
// tickets never shown, and other states or another activity window. The rail, the Board's
// `tracking.show` agent action and the CLI all read the rule from here.

const DAY_MS = 86_400_000

/** States the default rule keeps (Linear state names, any case). */
export const TRACKING_STATES: readonly string[] = ['In Progress', 'In Review']
/** Days of agent work the default rule looks back. */
export const TRACKING_DAYS = 3

const TrackingKeySchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9]*-\d+$/)
  .max(40)

/** An assistant's override of the default rule (its `tracking.json`); a missing file is none. */
export const TrackingOverrideSchema = z
  .object({
    /** Always shown, whatever the rule says (a ticket the board has a card for). */
    include: z.array(TrackingKeySchema).max(200).default([]),
    /** Never shown; beats `include`. */
    exclude: z.array(TrackingKeySchema).max(200).default([]),
    /** Linear states kept instead of TRACKING_STATES; null keeps the default. */
    states: z.array(z.string().trim().min(1).max(80)).min(1).max(20).nullable().default(null),
    /** Days of agent work instead of TRACKING_DAYS; null keeps the default. */
    activityDays: z.number().positive().max(365).nullable().default(null),
    updatedAt: z.string().max(40).optional(),
  })
  .strict()
export type TrackingOverride = z.output<typeof TrackingOverrideSchema>

/** What the rule keeps: Linear states and the activity window. */
export interface TrackingRule {
  states: readonly string[]
  activityDays: number
}

export const DEFAULT_TRACKING_RULE: TrackingRule = {
  states: TRACKING_STATES,
  activityDays: TRACKING_DAYS,
}

/** The rule an override makes: its states and days where set, else the default's. */
export function trackingRule(o: TrackingOverride | null): TrackingRule {
  return {
    states: o?.states ?? TRACKING_STATES,
    activityDays: o?.activityDays ?? TRACKING_DAYS,
  }
}

/** Ledger stages after which the work is over (dev cycle stage 11, shipped, closed, archived). */
const FINISHED_STAGE =
  /^(11\b|after merge|ship(ped)?\b|done\b|closed\b|merged\b|archived?\b|cancel)/i
/** The ledger says QA has it. */
const QA_HANDOFF = /\b(handed (it )?(over )?to (qa|steve)|qa by steve|in qa\b)/i
/** The ledger says the work moved to another ticket. */
const FOLDED = /\b(?:fold(?:ed|ing)? into|duplicate of|merged into)\s+([A-Z][A-Z0-9]*-\d+)/i

const lower = (s: string): string => s.trim().toLowerCase()

function ago(ms: number): string {
  const h = Math.max(0, Math.round(ms / 3_600_000))
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}

/**
 * Whether `card` is actively worked, by `rule` (the default: In Progress or In Review in Linear
 * and agent work in the last three days), and why. Dropped: parents with sub-issues that are not
 * worked directly (no ledger of their own, no session running on them), tickets the
 * ledger folded into another, Done, Canceled and Duplicate, every state outside the rule, tickets
 * handed to QA (the ledger's move or words, unless the rule keeps In QA), and no agent work
 * (ledger, check, auto-work, session) in the window. With no Linear state the ledger's stage
 * stands in: a finished one drops.
 */
export function activelyTracked(
  card: AgentCard,
  now: number,
  rule: TrackingRule = DEFAULT_TRACKING_RULE,
): { keep: boolean; why: string } {
  const drop = (why: string) => ({ keep: false, why })
  // A parent is an umbrella (ENG-6804) unless an agent works the ticket itself (ENG-7985 with
  // its backend sub-issue).
  const sub = card.ticket?.sub
  if (sub && sub.total > 0 && card.stage === null && !card.running)
    return drop(`parent of ${sub.total} sub-issues`)
  const ledger = [card.stage, card.next].filter((s): s is string => !!s).join(' / ')
  const folded = FOLDED.exec(ledger)
  if (folded && folded[1] !== card.key) return drop(`folded into ${folded[1]}`)
  const state =
    card.ticket?.state ??
    (card.linear ? { name: card.linear.state, type: card.linear.stateType } : null)
  if (state) {
    if (state.type === 'completed' || state.type === 'canceled')
      return drop(`${state.name} in Linear`)
    if (!rule.states.some((s) => lower(s) === lower(state.name)))
      return drop(`${state.name} in Linear`)
  } else if (card.column === 'done' || FINISHED_STAGE.test(card.stage?.trim() ?? '')) {
    return drop(`ledger stage ${card.stage ?? 'done'}, no Linear state`)
  }
  const keepsQa = rule.states.some((s) => lower(s) === 'in qa')
  if (!keepsQa && (card.move === 'steve' || QA_HANDOFF.test(ledger))) return drop('handed to QA')
  const at = card.workAt
  const within = at !== null && now - at <= rule.activityDays * DAY_MS
  if (!card.running && !within) {
    const last = at === null ? 'none' : ago(now - at)
    return drop(`no agent work in ${rule.activityDays} days (last ${last})`)
  }
  const where = state ? state.name : `ledger stage ${card.stage ?? 'unknown'}`
  return {
    keep: true,
    why: `${where}, ${card.running ? 'running now' : `worked ${ago(now - at!)}`}`,
  }
}

/** One candidate for an assistant's rail and why it is on it or not. */
export interface TrackVerdict {
  key: string
  /** The board's card; null for an included key the board has no card for. */
  card: AgentCard | null
  shown: boolean
  /** What decided: the rule (the default or the override's states and days), or the override's lists. */
  by: 'rule' | 'include' | 'exclude'
  why: string
}

const TICKET_KEY = /^[A-Z][A-Z0-9]*-\d+$/

/** Linear priority order: urgent 1 .. low 4, then no priority last. */
function priorityRank(c: AgentCard): number {
  const p = c.ticket?.priority ?? c.linear?.priority ?? 0
  return p === 0 ? 5 : p
}

/**
 * Every candidate for the rail of the assistant called any of `names` (lower case: its id and
 * title): its ticket cards and the override's included keys. `exclude` beats `include`, which
 * beats the rule. Shown ones come first in rail order (Linear priority, then most recently
 * active), then the rest by key.
 */
export function trackingVerdicts(
  cards: readonly AgentCard[],
  names: ReadonlySet<string>,
  now: number,
  override: TrackingOverride | null,
): TrackVerdict[] {
  const rule = trackingRule(override)
  const include = new Set(override?.include)
  const exclude = new Set(override?.exclude)
  const out: TrackVerdict[] = []
  const seen = new Set<string>()
  for (const card of cards) {
    const mine = card.agent !== null && names.has(card.agent.toLowerCase())
    if (!TICKET_KEY.test(card.key) || seen.has(card.key) || !(mine || include.has(card.key)))
      continue
    seen.add(card.key)
    const { key } = card
    if (exclude.has(key)) out.push({ key, card, shown: false, by: 'exclude', why: 'excluded' })
    else if (include.has(key)) out.push({ key, card, shown: true, by: 'include', why: 'included' })
    else {
      const r = activelyTracked(card, now, rule)
      out.push({ key, card, shown: r.keep, by: 'rule', why: r.why })
    }
  }
  for (const key of include) {
    if (seen.has(key)) continue
    const why = exclude.has(key) ? 'excluded' : 'included, but no ledger or Linear issue for it'
    out.push({ key, card: null, shown: false, by: exclude.has(key) ? 'exclude' : 'include', why })
  }
  const shown = out
    .filter((v) => v.shown)
    .sort(
      (a, b) =>
        priorityRank(a.card!) - priorityRank(b.card!) ||
        (b.card!.activityAt ?? 0) - (a.card!.activityAt ?? 0),
    )
  const hidden = out.filter((v) => !v.shown).sort((a, b) => a.key.localeCompare(b.key))
  return [...shown, ...hidden]
}
