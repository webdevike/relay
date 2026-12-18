// The Agents board (`agents.board`, `agents.changed`): main reads the ledgers, every assistant's
// auto-work state and registered sessions, the host's activity list, PR facts and the host's
// synced Linear tickets (or, without them, local Linear states), and derive.ts places the cards.
// Slow facts come from background caches; a change in any source pushes `agents.changed` so an
// open board refreshes. On a thin client the ledgers and the assistants' files are the Mini's: the
// board reads a copy kept through the host (vault/board-mirror.ts) and its ledger links open them
// in Files under VAULT_HOST_ROOT.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { watchTrees, type TreeWatch } from '../tree-watch'
import { z } from 'zod'
import type { ActivityItem } from '@evaos/chat-core/activity'
import { sessionId } from '@evaos/chat-core/session-id'
import {
  VAULT_HOST_ROOT,
  trackingRule,
  trackingVerdicts,
  type AgentBoard,
  type AgentRunners,
  type Assistant,
  type TicketsFallback,
} from '@evaos/contract'
import { TICKETS_FEATURE, TICKETS_WRITES_FEATURE } from '@relay/protocol'
import type { ChatHandles } from '../chat'
import type { MainContext } from '../context'
import { clockFor } from '../eva/runtime'
import { emit, handle } from '../ipc/handle'
import { relayConfigDir } from '../relay/device'
import type { RelayFeatures } from '../relay/client'
import { ECARD_DIR, ITEMS_DIR, ecardLedgerChange } from '@evaos/chat-core/ledgers'
import { ItemReader } from '../context-popover/items'
import type { PrSource } from '../context-popover/pr-source'
import {
  assistantNotes,
  assistantSessions,
  hostThreadFile,
  LineCache,
  sessionTitle,
  subagentsOf,
} from '../context-popover/sessions'
import { itemOwners } from '../context-popover/snapshot'
import { onTicketsChanged, ticketsSnapshot, ticketsWatch } from '../tickets'
import { fallback, type TicketsView } from '../tickets/host-tickets'
import {
  buildBoard,
  linearKeys,
  watchKeys,
  type AutoWork,
  type Run,
  type SyncedTickets,
} from './derive'
import type { LinearStates } from './linear-states'
import { agentHandled } from './agent-handled'
import { TrackingReader, trackingFile } from './tracking'
import type { HostVault } from '../vault/host'
import { startBoardMirror } from '../vault/board-mirror'

/** File and source bursts become one `agents.changed`. */
const CHANGED_DEBOUNCE_MS = 400
/** Registered sessions per assistant the board reads (open ones always; closed ones newest first). */
const SESSIONS_PER_AGENT = 40
/** The same watch list goes out again only this often (the host's watch lasts 10 min). */
const REWATCH_MS = 4 * 60_000

const AutoWorkJson = z.object({
  tickets: z
    .record(
      z.string(),
      z.object({
        phase: z.string(),
        phaseAt: z.string().optional(),
        pr: z.string().optional(),
        bouncedAt: z.string().optional(),
        bounceNote: z.string().optional(),
      }),
    )
    .optional(),
  started: z
    .record(
      z.string(),
      z.object({
        title: z.string().optional(),
        url: z.string().optional(),
        at: z.string().optional(),
        phase: z.string().optional(),
        state: z.string().optional(),
        sessionFile: z.string().optional(),
        endedAt: z.string().optional(),
        escalatedAt: z.string().optional(),
        note: z.string().optional(),
      }),
    )
    .optional(),
  flagged: z.array(z.string()).optional(),
})

/** An assistant's auto-work.json, parsed again only when the file changed. */
class AutoWorkReader {
  private readonly seen = new Map<
    string,
    { mtimeMs: number; data: z.infer<typeof AutoWorkJson> | null }
  >()

  constructor(private readonly evaRoot: string) {}

  read(agentId: string, agentTitle: string): AutoWork | null {
    const file = path.join(this.evaRoot, 'work/eva/agents', agentId, 'auto-work.json')
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      this.seen.delete(file)
      return null
    }
    let hit = this.seen.get(file)
    if (!hit || hit.mtimeMs !== st.mtimeMs) {
      let data: z.infer<typeof AutoWorkJson> | null = null
      try {
        const parsed = AutoWorkJson.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')))
        data = parsed.success ? parsed.data : null
      } catch {
        data = null
      }
      hit = { mtimeMs: st.mtimeMs, data }
      this.seen.set(file, hit)
    }
    if (!hit.data) return null
    return {
      agent: agentTitle,
      tickets: hit.data.tickets ?? {},
      started: hit.data.started ?? {},
      flagged: hit.data.flagged ?? [],
    }
  }
}

function activityRun(item: ActivityItem, ownerName: (owner: string) => string | null): Run {
  const open = item.open
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    status: item.status,
    intent: item.intent || null,
    agent: ownerName(item.owner),
    at: item.updatedAt,
    session: open.to === 'chat' ? (open.session ?? null) : null,
    open: { kind: 'activity', item },
  }
}

/** Runs the assistant's own files know: sessions it registered, its thread's subagents. */
function assistantRuns(a: Assistant, evaRoot: string, now: number, lines: LineCache): Run[] {
  const workers = [
    ...(a.file ? subagentsOf(a.file, now, lines) : []),
    ...assistantSessions(evaRoot, a.id, now, lines, SESSIONS_PER_AGENT),
  ]
  return workers.map((w): Run => {
    const own = w.session === w.file
    return {
      id: own ? `session:${sessionId(w.file)}` : `helper:${w.file}`,
      kind: own ? 'session' : 'helper',
      title: w.name,
      status: w.running ? 'working' : w.closed === false ? 'open' : 'done',
      intent: w.line || null,
      agent: a.title,
      at: w.at,
      session: own ? sessionId(w.file) : null,
      open: own
        ? { kind: 'chat', file: w.file }
        : { kind: 'subagent', session: w.session, file: w.file, name: w.name },
    }
  })
}

const rank = (r: Run): number =>
  r.status === 'waiting' ? 4 : r.status === 'working' ? 3 : r.status === 'open' ? 2 : 1

/** The host's synced board, or why the board falls back to local Linear states. */
function ticketsView(host: RelayFeatures, connected: boolean): TicketsView | TicketsFallback {
  const view = ticketsSnapshot()
  if (view) return view.status.features.tickets ? view : fallback('off')
  // Serving tickets but no board yet (subscribing), or not connected at all.
  if (!connected || host.hostHas(TICKETS_FEATURE)) return fallback('disconnected')
  return fallback('oldHost')
}

/** `Isaac Weber (eCard), GitHub webdevike`: the accounts the host syncs as. */
function syncAs(view: TicketsView): string | null {
  const { linear, github } = view.status.identity
  const parts = [
    linear ? `${linear.name} (${linear.org})` : null,
    github ? `GitHub ${github.login}` : null,
  ].filter((p) => p !== null)
  return parts.length > 0 ? parts.join(', ').slice(0, 300) : null
}

/** The board's synced tickets from the host's view; null in fallback. */
function syncedOf(view: TicketsView | TicketsFallback, host: RelayFeatures): SyncedTickets | null {
  if ('source' in view) return null
  const writes = view.status.features.writes && host.hostHas(TICKETS_WRITES_FEATURE)
  const viewerId = view.status.identity.linear?.viewerId ?? null
  return { tickets: view.board.tickets, teams: view.board.teams ?? [], writes, viewerId }
}

function ticketsSource(
  view: TicketsView | TicketsFallback,
  synced: SyncedTickets | null,
): AgentBoard['sources']['tickets'] {
  if ('source' in view) {
    const { reason, message } = view
    return {
      source: 'fallback',
      reason,
      message,
      lastSyncAt: null,
      writes: false,
      syncAs: null,
      viewerId: null,
    }
  }
  const { lastSyncAt, lastError } = view.status.freshness
  const message = lastError?.slice(0, 400) ?? null
  const writes = synced?.writes === true
  const viewerId = synced?.viewerId ?? null
  return {
    source: 'host',
    reason: null,
    message,
    lastSyncAt,
    writes,
    issueActions: writes && view.status.features.issueActions === true,
    syncAs: syncAs(view),
    viewerId,
  }
}

/** `tickets.watch` for the board's unsynced keys: when the list changed, else every REWATCH_MS. */
function watcher(now: () => number): (keys: string[]) => void {
  let last = ''
  let at = 0
  return (keys) => {
    const list = [...keys].sort().join(',')
    if (list === '' || (list === last && now() - at < REWATCH_MS)) return
    last = list
    at = now()
    ticketsWatch(keys)
  }
}

export function registerAgentsBoard(
  ctx: MainContext,
  chat: Pick<
    ChatHandles,
    'onSessionsChanged' | 'assistants' | 'relaySessions' | 'sessionFile' | 'activity' | 'frames'
  >,
  prs: PrSource,
  linear: LinearStates,
  vault: HostVault | null,
): Pick<AgentRunners<'main'>, 'tracking.show'> {
  const evaRoot = vault ? path.join(ctx.env.configDir, 'host-eva') : ctx.env.evaRoot
  const clock = clockFor(ctx)
  const hostDir = prs.allowed
    ? (ctx.env.relayDir ?? relayConfigDir(process.env, os.homedir()))
    : null
  const items = new ItemReader(evaRoot)
  const autoWork = new AutoWorkReader(evaRoot)
  const tracking = new TrackingReader(evaRoot)
  const lines = new LineCache()
  const watch = watcher(() => clock.now().getTime())

  let timer: NodeJS.Timeout | undefined
  const changed = (): void => {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      emit(ctx, 'agents.changed', {})
    }, CHANGED_DEBOUNCE_MS)
  }

  // Ledgers and the assistants' state files: watched once the board was first asked for. eCard
  // ticket folders also hold worktrees and proof, so only their ledgers count there. A thin
  // client's copy says itself when it changed.
  let files: TreeWatch[] | null = null
  let mirror: { close(): void } | null = null
  const watchFiles = (): void => {
    if (vault) {
      mirror ??= startBoardMirror(vault, evaRoot, changed)
      return
    }
    const ecard = path.join(evaRoot, ECARD_DIR)
    files ??= [
      watchTrees([path.join(evaRoot, ITEMS_DIR), path.join(evaRoot, 'work/eva/agents')], changed, {
        depth: 1,
        ignored: (p: string) =>
          /(^|\/)\.[^/]*\.tmp$/.test(p) || /\.(png|jpe?g|webm|mp4|log)$/i.test(p),
        label: 'agents-board',
      }),
      watchTrees([ecard], changed, {
        depth: 1,
        ignored: (p: string) => !ecardLedgerChange(ecard, p),
        label: 'agents-board',
      }),
    ]
  }

  const board = (): AgentBoard => {
    watchFiles()
    const now = clock.now().getTime()
    // Without a Relay link (Relay Dev) the host's own record still names each thread.
    const agents: Assistant[] = chat
      .assistants()
      .agents.map((a) =>
        a.file !== null || hostDir === null ? a : { ...a, file: hostThreadFile(hostDir, a.id) },
      )
    const titleOf = new Map(agents.map((a) => [a.id, a.title]))
    const relay = chat.relaySessions()
    const ownerName = (owner: string): string | null => {
      if (owner.startsWith('assistant:')) {
        const id = owner.slice('assistant:'.length)
        return titleOf.get(id) ?? id
      }
      if (!owner.startsWith('session:')) return null
      const id = owner.slice('session:'.length)
      const s = relay?.get(id)
      if (s?.title) return s.title
      const file = chat.sessionFile(id)
      return file ? sessionTitle(file) : null
    }

    // Runs: the host's activity list, then what the assistants' own files say (sessions they
    // registered, their threads' subagents) for anything the host does not list or lists as over.
    const runs = new Map<string, Run>()
    for (const item of chat.activity.activity()) runs.set(item.id, activityRun(item, ownerName))
    for (const run of agents.flatMap((a) => assistantRuns(a, evaRoot, now, lines))) {
      const seen = runs.get(run.id)
      if (!seen || rank(run) > rank(seen)) runs.set(run.id, run)
    }

    // The copy's ledgers are the Mini's: they open from its vault, and their worktrees are not here.
    const all = vault
      ? items.all().map((i) => ({
          ...i,
          file: VAULT_HOST_ROOT + i.file.slice(evaRoot.length),
          worktree: null,
        }))
      : items.all()
    const notes = agents.map((a) => ({
      id: a.id,
      scope: a.scope,
      notes: assistantNotes(evaRoot, a.id),
    }))
    const owners = new Map(
      [...itemOwners(all, notes)].map(([key, id]) => [key, titleOf.get(id) ?? id] as const),
    )
    const auto = agents
      .map((a) => autoWork.read(a.id, a.title))
      .filter((w): w is AutoWork => w !== null)

    // The host's synced tickets; local Linear states only when the host can't serve them.
    const view = ticketsView(chat.frames, relay !== null)
    const synced = syncedOf(view, chat.frames)
    const cards = buildBoard({
      now,
      items: all,
      autoWork: auto,
      runs: [...runs.values()],
      owners,
      pr: (repo, number) => prs.get(repo, number, false),
      linear: (key) => (synced ? null : linear.get(key)),
      linearStarted: synced ? [] : linear.started(),
      tickets: synced,
      agentHandled: agentHandled(ctx.config),
    })
    if (synced) watch(watchKeys(cards))
    else linear.want(linearKeys(cards))
    return {
      cards,
      sources: {
        items: all.length,
        autoWork: auto.length > 0,
        activity: relay !== null,
        linear: synced ? 'ok' : linear.status(),
        tickets: ticketsSource(view, synced),
      },
      tracking: Object.fromEntries(agents.map((a) => [a.id, tracking.read(a.id)])),
      updatedAt: now,
    }
  }
  handle(ctx, 'agents.board', board)

  const offs = [
    chat.onSessionsChanged(changed),
    chat.activity.onActivity(changed),
    prs.onChange(changed),
    linear.onChange(changed),
    onTicketsChanged(changed),
  ]
  ctx.onBeforeQuit(async () => {
    for (const off of offs) off()
    clearTimeout(timer)
    for (const f of files ?? []) f.close()
    mirror?.close()
  })

  return {
    'tracking.show': ({ agent }) => {
      const want = agent.toLowerCase()
      const a = chat
        .assistants()
        .agents.find((x) => x.id.toLowerCase() === want || x.title.toLowerCase() === want)
      if (!a) throw Object.assign(new Error(`No assistant ${agent}`), { code: 'unknown-assistant' })
      const b = board()
      const t = b.tracking[a.id] ?? { override: null, warning: null }
      const names = new Set([a.id.toLowerCase(), a.title.toLowerCase()])
      const tickets = trackingVerdicts(b.cards, names, b.updatedAt, t.override).map((v) => ({
        key: v.key,
        title: v.card?.title ?? null,
        state: v.card?.ticket?.state.name ?? v.card?.linear?.state ?? null,
        shown: v.shown,
        by: v.by,
        why: v.why,
      }))
      return {
        agent: a.id,
        file: trackingFile(evaRoot, a.id),
        override: t.override,
        warning: t.warning,
        rule: trackingRule(t.override),
        tickets,
      }
    },
  }
}
