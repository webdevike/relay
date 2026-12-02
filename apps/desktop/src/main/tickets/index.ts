// The `tickets.*` IPC: the host's synced Linear tickets through host-tickets.ts, or a fallback
// reason (the Board then keeps its local agent cards). Pushes become one debounced
// `tickets.changed`; main/agents-board reads the board with `ticketsSnapshot()` and refreshes on
// `onTicketsChanged`. `timeline.facts` (the Board Timeline's release days and cadence) asks the
// same host, so every Mac plans on the Mini's GitHub reads, joined to Isaac's shipped work.
import { join } from 'node:path'
import { DEFAULT_RELEASE_CADENCE, type ShippedFacts, type TimelineFacts } from '@evaos/contract'
import { isHostRecordMedia, recordWebLink } from '@relay/protocol/record-media'
import {
  HandledTarget,
  MAX_TICKET_WATCH,
  MAX_TICKET_WATCH_TTL_MS,
  TICKETS_DISCUSSION_FEATURE,
  TICKETS_FEATURE,
  TICKETS_RELEASES_FEATURE,
  TICKETS_TIMELINE_FEATURE,
  TicketMutation,
  ticketDiscussionMutation,
  type TicketsOp,
  type TicketsStatus,
  type TicketDetail,
} from '@relay/protocol'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import type { RelayFeatures, RelayFrames, RelaySource } from '../relay/client'
import {
  copyHostMedia,
  hostMedia,
  REVIEWS_MEDIA_DIR,
  UNAVAILABLE_MEDIA,
} from '../reviews/review-media'
import { isAgentNeeds, markAgentHandled } from '../agents-board/agent-handled'
import type { ShippedRead } from '../timeline/shipped'
import {
  ask,
  createHostTickets,
  fallback,
  type HostTickets,
  type TicketsView,
} from './host-tickets'

/** Push bursts become one `tickets.changed`, like `agents.changed`. */
const CHANGED_DEBOUNCE_MS = 400
/** A watch outlives a few board loads; the board refreshes it well before. */
const WATCH_TTL_MS = Math.min(10 * 60_000, MAX_TICKET_WATCH_TTL_MS)

type ReleaseFacts = Omit<TimelineFacts, keyof ShippedFacts>

const noReleases = (why: string): ReleaseFacts => ({
  releases: null,
  ...DEFAULT_RELEASE_CADENCE,
  notes: [why],
})

let bridge: HostTickets | null = null

/** The host's board as this launch holds it; null when the host doesn't serve tickets. */
export function ticketsSnapshot(): TicketsView | null {
  return bridge?.snapshot() ?? null
}

const changedHooks = new Set<(keys: string[] | null) => void>()
/** Runs on every (debounced) tickets change; answers the unsubscribe. */
export function onTicketsChanged(cb: (keys: string[] | null) => void): () => void {
  changedHooks.add(cb)
  return () => changedHooks.delete(cb)
}

/** Keeps these keys synced although they aren't Isaac's (agent cards' keys the board lacks). */
export function ticketsWatch(keys: readonly string[]): void {
  if (!bridge || keys.length === 0) return
  const op = { kind: 'watch', keys: keys.slice(0, MAX_TICKET_WATCH), ttlMs: WATCH_TTL_MS } as const
  void bridge.req(op).catch(() => undefined)
}

async function renderableTicket(
  ticket: TicketDetail,
  dir: string,
  origin: string | null,
): Promise<TicketDetail> {
  const local = hostMedia(dir, () => origin)
  const [description, comments, resources] = await Promise.all([
    local(ticket.description),
    Promise.all(
      ticket.comments.map(async (comment) => {
        const [body, quotedText] = await Promise.all([
          local(comment.body),
          comment.quotedText === null ? null : local(comment.quotedText),
        ])
        return { ...comment, body, quotedText }
      }),
    ),
    ticket.resources &&
      Promise.all(
        ticket.resources.map(async (resource) => ({
          ...resource,
          url: isHostRecordMedia(resource.url)
            ? await copyHostMedia(resource.url, dir, origin)
            : (recordWebLink(resource.url) ?? UNAVAILABLE_MEDIA),
        })),
      ),
  ])
  return { ...ticket, description, comments, ...(resources === undefined ? {} : { resources }) }
}

export function registerTicketsIpc(
  ctx: MainContext,
  frames: RelayFrames & RelayFeatures & Pick<RelaySource, 'onChange'>,
  origin: () => string | null,
  /** Isaac's shipped work for the Timeline (main/timeline/shipped.ts). */
  shipped: () => Promise<ShippedRead>,
): () => void {
  const host = createHostTickets(frames)
  bridge = host
  let timer: ReturnType<typeof setTimeout> | null = null
  let keys: Set<string> | null = new Set()
  let status: TicketsStatus | undefined
  const flush = (): void => {
    timer = null
    const payload = { keys: keys ? [...keys] : null, ...(status ? { status } : {}) }
    keys = new Set()
    status = undefined
    emit(ctx, 'tickets.changed', payload)
    for (const cb of [...changedHooks]) cb(payload.keys)
  }
  const offChange = host.onChange((k, s) => {
    if (k === null) keys = null
    else if (keys) for (const key of k) keys.add(key)
    if (s) status = s
    timer ??= setTimeout(flush, CHANGED_DEBOUNCE_MS)
  })

  handle(ctx, 'tickets.board', async () => {
    const b = await host.board()
    if (!('ok' in b)) return b
    if (!b.status.features.tickets) return fallback('off')
    return { source: 'host', rev: b.rev, board: b.board, status: b.status }
  })
  const mediaDir = join(ctx.config.dir, REVIEWS_MEDIA_DIR)
  handle(ctx, 'tickets.ticket', async ({ key }) => {
    const answer = await ask(host, { kind: 'ticket', key }, (res) => {
      if (!res.ticket) throw new Error(`The Mini’s Relay Host has no ${key}.`)
      if (frames.hostHas(TICKETS_DISCUSSION_FEATURE)) {
        const viewer = res.status?.identity.linear
        if (!viewer) throw new Error('The host could not confirm its Linear account.')
        return { ticket: res.ticket, discussion: { viewerId: viewer.viewerId, name: viewer.name } }
      }
      return { ticket: res.ticket }
    })
    if (answer.source === 'fallback') return answer
    return { ...answer, ticket: await renderableTicket(answer.ticket, mediaDir, origin()) }
  })
  handle(ctx, 'tickets.watch', ({ keys: watch }) =>
    ask(host, { kind: 'watch', keys: watch, ttlMs: WATCH_TTL_MS }, () => ({})),
  )
  handle(ctx, 'tickets.sync', () => ask(host, { kind: 'sync' }, () => ({})))
  handle(ctx, 'tickets.seen', ({ key }) =>
    ask(host, { kind: 'seen', key }, (res) => ({
      previousSeenAt: res.previousSeenAt ?? null,
    })),
  )
  handle(ctx, 'tickets.handled', ({ target, undo }) => {
    const t = HandledTarget.parse(target)
    if (!isAgentNeeds(t)) return ask(host, { kind: 'handled', target: t, undo }, () => ({}))
    // The host never sees an agent card's own reason: main keeps its Mark as handled.
    markAgentHandled(ctx.config, t, undo)
    return { source: 'host' as const }
  })
  const write = (op: Extract<TicketsOp, { kind: 'prepare' | 'commit' }>) => {
    if (frames.hostHas(TICKETS_DISCUSSION_FEATURE) && !ticketDiscussionMutation(op.mutation.kind)) {
      return {
        source: 'host' as const,
        refused: { code: 'writesOff', message: 'Only discussion writes are enabled on this host.' },
      }
    }
    return ask(host, op, (res) =>
      res.refused ? { refused: res.refused } : { approval: res.approval, outcome: res.outcome },
    )
  }
  handle(ctx, 'tickets.prepare', ({ viewerId, mutation }) =>
    write({ kind: 'prepare', viewerId, mutation: TicketMutation.parse(mutation) }),
  )
  handle(ctx, 'tickets.commit', ({ viewerId, approvalId, opId, mutation }) =>
    write({
      kind: 'commit',
      viewerId,
      opId,
      mutation: TicketMutation.parse(mutation),
      ...(approvalId === undefined ? {} : { approvalId }),
    }),
  )
  handle(ctx, 'tickets.summary', ({ key }) =>
    ask(host, { kind: 'summary', key }, (res) => {
      if (!res.summary) throw new Error('The Mini’s Relay Host sent no summary.')
      return { summary: res.summary }
    }),
  )
  // A Board card's timeline: the host reads Linear, GitHub and the agent's records on the Mini, so
  // every Mac shows the same.
  handle(ctx, 'tickets.timeline', ({ key }) => {
    if (frames.hostHas(TICKETS_FEATURE) && !frames.hostHas(TICKETS_TIMELINE_FEATURE))
      return {
        source: 'fallback' as const,
        reason: 'oldHost' as const,
        message: 'The Mini’s Relay Host can’t read card timelines yet. Update it to see them.',
      }
    return ask(host, { kind: 'timeline', key }, (res) => {
      if (!res.timeline) throw new Error('The Mini’s Relay Host sent no timeline.')
      return { timeline: res.timeline }
    })
  })
  // The Board Timeline's release facts, from the host on every Mac (it reads GitHub with its gh).
  const releases = async (): Promise<ReleaseFacts> => {
    if (!frames.hostHas(TICKETS_RELEASES_FEATURE))
      return noReleases('This Relay Host serves no release history (update it)')
    const a = await host.req({ kind: 'releases' })
    if (!('ok' in a)) return noReleases(a.message)
    const r = a.res.releases
    if (!r) return noReleases('The Relay Host sent no release history')
    return {
      releases: r.days,
      releaseDay: r.releaseDay,
      regressionDay: r.regressionDay,
      notes: r.error ? [r.error] : [],
    }
  }
  handle(ctx, 'timeline.facts', async () => {
    const [r, s] = await Promise.all([releases(), shipped()])
    return { ...r, ...s, notes: [...r.notes, ...s.notes] }
  })

  return () => {
    clearTimeout(timer ?? undefined)
    offChange()
    host.stop()
    if (bridge === host) bridge = null
  }
}
