// Activity: everything agents are running, as one list the host builds and pushes to every device
// (relay packages/protocol/src/activity.ts). This app does not depend on @relay/protocol, so the
// schema below is a copy with the same names: keep them in sync, line for line. The host is the only
// writer, so the Mini and the MacBook agree; what a client adds is only how it groups and draws it.
import { z } from 'zod'

const ms = z.number().finite()

export const ACTIVITY_KINDS = ['helper', 'session', 'harness', 'canvas'] as const
export const ActivityKind = z.enum(ACTIVITY_KINDS)
export type ActivityKind = z.infer<typeof ActivityKind>

/** `waiting` is waiting on Isaac: an approval, a question, a permission prompt. */
export const ACTIVITY_STATUSES = ['working', 'waiting', 'done', 'failed'] as const
export const ActivityStatus = z.enum(ACTIVITY_STATUSES)
export type ActivityStatus = z.infer<typeof ActivityStatus>

/** Who owns an item: a thread key (`assistant:nova`, `session:<omp id>`), or `other`. */
export const ActivityOwner = z.string().min(1).max(200)

/** Where a click goes. */
export const ActivityOpen = z.discriminatedUnion('to', [
  z.object({
    to: z.literal('chat'),
    thread: ActivityOwner,
    session: z.string().max(200).optional(),
  }),
  z.object({ to: z.literal('subagent'), file: z.string().max(4096), name: z.string().max(200) }),
  z.object({ to: z.literal('terminal'), pane: z.string().max(100) }),
  z.object({ to: z.literal('canvas'), slug: z.string().regex(/^[a-z0-9-]{1,80}$/) }),
])
export type ActivityOpen = z.infer<typeof ActivityOpen>

/** How long a working run has left (relay packages/protocol/src/eta.ts; `etaView` there reads it). */
export const ActivityEta = z.object({
  from: z.number().finite(),
  totalMs: z.number().finite().positive(),
  lowMs: z.number().finite().positive(),
  highMs: z.number().finite().positive(),
  typicalMs: z.number().finite().positive(),
  runs: z.number().int().nonnegative(),
  confidence: z.enum(['rough', 'confident']),
  overrunning: z.boolean(),
  steps: z
    .object({ done: z.number().int().nonnegative(), total: z.number().int().positive() })
    .optional(),
})
export type ActivityEta = z.infer<typeof ActivityEta>

export const ActivityItem = z.object({
  id: z.string().min(1).max(4200),
  kind: ActivityKind,
  owner: ActivityOwner,
  title: z.string().max(300),
  status: ActivityStatus,
  /** The latest tool intent or status line; for `waiting`, what Isaac is being asked. */
  intent: z.string().max(400),
  startedAt: ms,
  updatedAt: ms,
  model: z.string().max(120).optional(),
  /** Company behind `model` ("anthropic", "openai"), when the source says. */
  vendor: z.string().max(40).optional(),
  /** The model's thinking level ("high"), when the source says. */
  thinking: z.string().max(20).optional(),
  /** An active run's latest intent lines, oldest first (at most 4); absent from older hosts. */
  log: z.array(z.string().max(400)).max(4).optional(),
  /** Dollars spent so far, when the source says. */
  cost: z.number().finite().nonnegative().optional(),
  /** How long a working run has left, when the host can tell. */
  eta: ActivityEta.optional(),
  open: ActivityOpen,
})
export type ActivityItem = z.infer<typeof ActivityItem>

/** The label a row leads with. */
export const ACTIVITY_KIND_LABEL: Readonly<Record<ActivityKind, string>> = {
  helper: 'Helper',
  session: 'Session',
  harness: 'Harness',
  canvas: 'Canvas',
}

export const isActive = (item: ActivityItem): boolean =>
  item.status === 'working' || item.status === 'waiting'

/** The thread an assistant page or chat shows items for: `assistant:<id>` or `session:<id>`. */
export const sameOwner = (item: ActivityItem, thread: string | null): boolean =>
  thread !== null && item.owner === thread

/** An item that is the thread's own chat (an assistant listing itself). */
export const isSelf = (item: ActivityItem, thread: string | null): boolean =>
  item.open.to === 'chat' && item.open.thread === thread && item.owner === thread

export interface ActivitySections {
  /** Blocked on Isaac, oldest ask first. With a thread: its own; without one: any owner's. */
  waiting: ActivityItem[]
  /** In progress under this thread (helpers are the Artifacts rows, so they are not repeated here). */
  mine: ActivityItem[]
  /** In progress under other owners, grouped. Empty when a thread is given: its page shows its own work only. */
  others: Array<{ owner: string; items: ActivityItem[] }>
  /** Finished or failed today under this thread. */
  earlier: ActivityItem[]
}

const sameDay = (a: number, b: number): boolean =>
  new Date(a).toDateString() === new Date(b).toDateString()

/**
 * The popover's sections for `thread`. With a thread (an assistant's page or a chat) only what that
 * thread owns is listed: waiting on Isaac, running, finished today. Helpers of `thread` are left
 * out: the Artifacts rows draw those (with their transcripts), so one helper is never listed twice.
 * Without a thread (a page with no owner) everything is listed, the other owners grouped:
 * `ownerOrder` ranks them (assistants first); anything else sorts by name after them.
 */
export function activitySections(
  items: readonly ActivityItem[],
  thread: string | null,
  now: number,
  ownerOrder: readonly string[] = [],
): ActivitySections {
  const notMyHelper = (i: ActivityItem): boolean => !(i.kind === 'helper' && sameOwner(i, thread))
  const shown = items.filter((i) => notMyHelper(i) && !isSelf(i, thread))
  const waiting = shown
    .filter((i) => i.status === 'waiting' && (thread === null || sameOwner(i, thread)))
    .sort((a, b) => a.updatedAt - b.updatedAt)
  const working = shown.filter((i) => i.status === 'working')
  const mine = working.filter((i) => sameOwner(i, thread)).sort((a, b) => b.startedAt - a.startedAt)
  const byOwner = new Map<string, ActivityItem[]>()
  for (const i of thread === null ? working : []) {
    byOwner.set(i.owner, [...(byOwner.get(i.owner) ?? []), i])
  }
  const rank = (owner: string): number => {
    const at = ownerOrder.indexOf(owner)
    return at >= 0
      ? at
      : ownerOrder.length + (owner === 'other' || owner.startsWith('session:') ? 1 : 0)
  }
  const others = [...byOwner]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([owner, list]) => ({ owner, items: list.sort((a, b) => b.startedAt - a.startedAt) }))
  const earlier = shown
    .filter(
      (i) =>
        (i.status === 'done' || i.status === 'failed') &&
        sameOwner(i, thread) &&
        sameDay(i.updatedAt, now),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
  return { waiting, mine, others, earlier }
}

/** How long a chip stays once its run ended: a check, or red when it failed. */
export const WORKER_LINGER_MS = 30 * 60_000

/** A run's chip state: `waiting` is blocked on Isaac; `failed` once the host reports it. */
export type WorkerState = 'running' | 'waiting' | 'done' | 'failed'

export const workerState = (item: ActivityItem): WorkerState =>
  item.status === 'working' ? 'running' : item.status

/**
 * The id a finished chip is cleared under in the host's dismissed-card set (`card.dismiss`,
 * `cards.dismissed`, at most 200 characters), so Clear done on desktop and on the phone hide the
 * same chips. A helper's id carries its transcript path, often too long: those are hashed.
 */
export function chipCardId(runId: string): string {
  const id = `chip:${runId}`
  return id.length <= 200 ? id : `chip:#${hash53(runId)}`
}

/** cyrb53: a 53-bit string hash, base 36. */
function hash53(s: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/**
 * `chips` with the ones still in progress (running, or waiting on Isaac) first, then the finished
 * ones (Isaac, 2026-12-09); each group keeps its order, so a chip moves back when its run ends.
 */
export function inProgressFirst<T>(chips: readonly T[], inProgress: (chip: T) => boolean): T[] {
  return [...chips.filter(inProgress), ...chips.filter((c) => !inProgress(c))]
}

/**
 * Everything `thread` runs, as its sideways chip row under the header (Isaac, 2026-12-03 and
 * 2026-12-04: no running cards; the stack on the composer holds only what waits on Isaac): the
 * sessions it started for its own work (agent-session runs, auto-work), its helpers and theirs
 * (the host lists a helper of a session the assistant owns under the assistant), its canvas rooms
 * and terminals, never the thread's own chat; while they run, and for `WORKER_LINGER_MS` after
 * they ended unless Clear done cleared them (`cleared`: the dismissed-card set, `chipCardId`).
 * Oldest first, so a chip keeps its place as others come and go; the row puts the ones in
 * progress first (`inProgressFirst`).
 */
export function chipRuns(
  items: readonly ActivityItem[],
  thread: string | null,
  now: number,
  cleared: readonly string[] = [],
): ActivityItem[] {
  return items
    .filter(
      (i) =>
        sameOwner(i, thread) &&
        !isSelf(i, thread) &&
        (isActive(i) ||
          (now - i.updatedAt < WORKER_LINGER_MS && !cleared.includes(chipCardId(i.id)))),
    )
    .sort((a, b) => a.startedAt - b.startedAt)
}
