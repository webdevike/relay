// The Assistants area's data, ported from native EvaOS (eva::load_agents, assistants_view.rs,
// relay::assistant_session): the registry's agents, each with where its thread stands as Relay
// reports it and its last reply as its session file records it.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import {
  AssistantPortraitSchema,
  OmpProfileSchema,
  ProfileAuthSchema,
  TurnFailureSchema,
  type Assistant,
  type AssistantPortrait,
  type AssistantStatus,
  type Assistants,
  type ProfileAuth,
  type TurnFailure,
} from '@evaos/contract'
import { oneLine } from '@evaos/chat-core/session'
import { isNothingToReport, isProbeLine } from '@evaos/chat-core/quiet'
import { stripComputerPlan } from '@evaos/chat-core/computer-plan'
import { sessionId } from '@evaos/chat-core/session-id'
import type { RelaySession } from '../relay/feed'
import { ASK_TOOL } from '../relay/away'

/** The registry, relative to the Eva root. */
export const REGISTRY_FILE = '.omp/assistant/agents.json'

/** How much of the end of a session file is searched for its replies. */
export const TAIL_BYTES = 256 * 1024

/** The newest reply times a thread's `replies` keeps: one past what the rail's 99+ needs. */
export const REPLY_TIMES = 100

/** Characters of a reply kept for its one-line preview. */
export const PREVIEW_CHARS = 200

export interface Agent {
  id: string
  title: string
  /** Empty when the registry gives none. */
  scope: string
  /** The portrait: the registry's designed one, else notionists from its seed, else from the id. */
  avatar: AssistantPortrait
  /** The omp model its session starts on (`provider/id`, maybe `:thinking`), when the registry names one. */
  model?: string
  /**
   * The GPT-Live voice its live calls speak in; null when the registry names none (the host's
   * default). Absent when a remote host from before it lists the agents: it cannot be set there.
   */
  liveVoice?: string | null
}

const AgentSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  scope: z.string().optional().catch(undefined),
  /** A notionists seed, or a designed portrait; anything else draws the id's notionists face. */
  avatar: z.union([z.string(), AssistantPortraitSchema]).optional().catch(undefined),
  model: z.string().trim().min(1).optional().catch(undefined),
  liveVoice: z.string().trim().min(1).optional().catch(undefined),
})

/** Longest registry id the host takes. */
const MAX_ID = 32

/**
 * `Drive Buddy` -> `drive-buddy`: the registry id Relay Host makes from a new assistant's name
 * (apps/linux/src/assistant/admin.ts `idFromTitle`; keep the two in step). Empty when nothing usable is left.
 */
export function assistantIdFrom(title: string): string {
  const slug = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_ID)
    .replace(/-+$/, '')
  return slug === '' ? '' : /^[a-z]/.test(slug) ? slug : `a-${slug}`.slice(0, MAX_ID)
}

/**
 * A registry portrait's `image` as the renderer loads it: a drop path (`/drops/...`) as is, a path
 * relative to the Eva root as an absolute path under it; an escape from the root drops the image.
 */
function resolveImage(portrait: AssistantPortrait, evaRoot: string): AssistantPortrait {
  const { image, ...rest } = portrait
  if (image === undefined) return portrait
  if (image.startsWith('/drops/')) return portrait
  const root = path.resolve(evaRoot)
  const abs = path.resolve(root, image)
  const rel = path.relative(root, abs)
  if (image === '' || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return rest
  return { ...rest, image: abs }
}

/** The registry's agents in file order; empty when it is missing or unreadable (native load_agents). */
export function parseRegistry(text: string, evaRoot: string): Agent[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  const agents = (raw as { agents?: unknown } | null)?.agents
  if (!Array.isArray(agents)) return []
  const out: Agent[] = []
  for (const a of agents) {
    const r = AgentSchema.safeParse(a)
    if (!r.success) continue
    const { id, title, scope, avatar, model, liveVoice } = r.data
    const seed = typeof avatar === 'string' ? avatar.trim() || id : id
    out.push({
      id,
      title,
      scope: scope ?? '',
      avatar:
        typeof avatar === 'object' ? resolveImage(avatar, evaRoot) : { style: 'notionists', seed },
      ...(model ? { model } : {}),
      liveVoice: liveVoice ?? null,
    })
  }
  return out
}

const HostAgentSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  scope: z.string().optional().catch(undefined),
  /** A notionists seed; `portrait`, when there is one, is drawn instead. */
  avatar: z.string().optional().catch(undefined),
  portrait: AssistantPortraitSchema.optional().catch(undefined),
  /** Absent from hosts before it (they cannot set it either). */
  liveVoice: z.string().nullable().optional().catch(undefined),
})

/** The host's `assistant.agents` list as the registry's agents; null when it is not a list. */
export function parseHostAgents(raw: unknown): Agent[] | null {
  if (!Array.isArray(raw)) return null
  return raw.flatMap((a) => {
    const r = HostAgentSchema.safeParse(a)
    if (!r.success) return []
    const { id, title, scope, avatar, portrait, liveVoice } = r.data
    return [
      {
        id,
        title,
        scope: scope ?? '',
        avatar: portrait ?? { style: 'notionists' as const, seed: avatar?.trim() || id },
        ...(liveVoice !== undefined && { liveVoice }),
      },
    ]
  })
}

/** The session Relay lists for agent `agent`'s thread, if any (native relay::assistant_session). */
export function assistantSession(
  sessions: ReadonlyMap<string, RelaySession> | null,
  agent: string,
): RelaySession | undefined {
  if (sessions === null) return undefined
  for (const s of sessions.values()) if (s.kind === 'assistant' && s.assistant === agent) return s
  return undefined
}

/**
 * Where a thread stands by its own session alone: no session is Not started, working is Working, a
 * question or an approval is Needs you, anything else Idle (native assistants_view::Status::of).
 * omp's `ask` tool blocks while Relay still says `working` (its detail `ask`): that thread waits on
 * Isaac too. The host's status (`parseHostStatus`) also counts the work the agent owns and wins;
 * this stands in for hosts from before it.
 */
export function statusOf(session: RelaySession | undefined): AssistantStatus {
  switch (session?.status) {
    case undefined:
      return 'not-started'
    case 'working':
      return session.detail === ASK_TOOL ? 'needs-you' : 'working'
    case 'waiting':
    case 'needs_permission':
      return 'needs-you'
    case 'idle':
    case 'ended':
      return 'idle'
  }
}

/** What the host says of an agent in `assistant.agents`: its status counting the work it owns, and that work's count. */
export interface HostStatus {
  status: AssistantStatus
  background: number
}

const HOST_STATUS = {
  working: 'working',
  needs_you: 'needs-you',
  idle: 'idle',
  not_started: 'not-started',
} as const satisfies Record<string, AssistantStatus>

const HostStatusSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['working', 'needs_you', 'idle', 'not_started']),
  background: z.number().int().nonnegative(),
})

/**
 * The host's `assistant.agents` statuses by agent id; null when it is not a list. Agents from a host
 * before `background` are left out: their status counts only the thread's own turn.
 */
export function parseHostStatus(raw: unknown): Map<string, HostStatus> | null {
  if (!Array.isArray(raw)) return null
  const out = new Map<string, HostStatus>()
  for (const a of raw) {
    const r = HostStatusSchema.safeParse(a)
    if (r.success)
      out.set(r.data.id, { status: HOST_STATUS[r.data.status], background: r.data.background })
  }
  return out
}

/** What the host says of an agent's model sign-in in `assistant.agents`: its profile, how that profile is signed in, its newest unanswered failure. */
export interface HostHealth {
  profile?: string
  auth?: ProfileAuth
  failure?: TurnFailure
}

const HostHealthSchema = z.object({
  id: z.string().min(1),
  profile: OmpProfileSchema.optional().catch(undefined),
  auth: ProfileAuthSchema.optional().catch(undefined),
  failure: TurnFailureSchema.optional().catch(undefined),
})

/**
 * The host's `assistant.agents` sign-in health by agent id (only agents it says something of); null
 * when it is not a list. A field this build cannot read is dropped, never the agent.
 */
export function parseHostHealth(raw: unknown): Map<string, HostHealth> | null {
  if (!Array.isArray(raw)) return null
  const out = new Map<string, HostHealth>()
  for (const a of raw) {
    const r = HostHealthSchema.safeParse(a)
    if (!r.success) continue
    const { id, profile, auth, failure } = r.data
    if (profile === undefined && auth === undefined && failure === undefined) continue
    out.set(id, {
      ...(profile !== undefined && { profile }),
      ...(auth !== undefined && { auth }),
      ...(failure !== undefined && { failure }),
    })
  }
  return out
}

export interface Reply {
  text: string
  /** When omp wrote it, epoch ms; null when its record has no readable timestamp. */
  at: number | null
}

/**
 * The assistant messages in `tail` Isaac sees in the thread, oldest first, as the chat log keeps
 * them: those with text (turns that only called tools have none, native
 * assistants_view::last_reply), never a background turn's "(nothing to report)" and never an
 * answer to a probe line (an install or health check), up to the next user row.
 */
export function visibleReplies(tail: string): Reply[] {
  const out: Reply[] = []
  let probing = false
  for (const line of tail.split('\n')) {
    if (!line.includes('"role":"assistant"') && !line.includes('"role":"user"')) continue
    let record: {
      type?: unknown
      timestamp?: unknown
      message?: { role?: unknown; content?: unknown }
    }
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const role = record?.type === 'message' ? record.message?.role : undefined
    if (role !== 'assistant' && role !== 'user') continue
    const content = record.message!.content
    let text: string
    if (typeof content === 'string') text = content
    else if (Array.isArray(content))
      text = content
        .filter(
          (b): b is { type: 'text'; text: string } =>
            typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
        )
        .map((b) => b.text)
        .join(' ')
    else continue
    if (role === 'user') {
      probing = isProbeLine(text)
      continue
    }
    if (probing) continue
    const one = oneLine(stripComputerPlan(text), PREVIEW_CHARS)
    if (one === '' || isNothingToReport(one)) continue
    const ms = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
    out.push({ text: one, at: Number.isNaN(ms) ? null : ms })
  }
  return out
}

/** The last `TAIL_BYTES` of `file`, from the start of its first whole line; null when unreadable. */
export function readTail(file: string, bytes = TAIL_BYTES): string | null {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    return null
  }
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buf = Buffer.alloc(size - start)
    let read = 0
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, start + read)
      if (n === 0) break
      read += n
    }
    const text = buf.subarray(0, read).toString('utf8')
    if (start === 0) return text
    const cut = text.indexOf('\n')
    return cut < 0 ? '' : text.slice(cut + 1)
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

export interface AssistantsDeps {
  evaRoot: string
  /** Every sessions dir the chat list spans; assistant threads live in Eva's. */
  sessionsDirs: readonly string[]
  /** Relay's sessions by id while connected, else null. */
  relay: () => ReadonlyMap<string, RelaySession> | null
  /**
   * A thin client's registry: the agents the Mini's Relay Host lists (`assistant.agents`), null
   * until it has answered (the Eva root's file stands in meanwhile). Absent on the Mini itself.
   */
  hostAgents?: () => Agent[] | null
  /** The host's statuses (`parseHostStatus`), null until it has answered. */
  hostStatus?: () => ReadonlyMap<string, HostStatus> | null
  /** The host's sign-in health (`parseHostHealth`), null until it has answered. */
  hostHealth?: () => ReadonlyMap<string, HostHealth> | null
  /** A thin client's host Mac by name (where the sign-ins live); absent on the host's own Mac. */
  hostMac?: () => string
}

/**
 * The registry's agents with their threads. The registry is reread when its file changes; a
 * session file's last reply is reread only when the file does (native reply_of's cache).
 */
export class AssistantsService {
  private registry: { mtimeMs: number; agents: Agent[] } | null = null
  private readonly files = new Map<string, string>()
  private readonly replies = new Map<
    string,
    { mtimeMs: number; size: number; reply: Reply | null; times: number[] }
  >()

  constructor(private readonly deps: AssistantsDeps) {}

  agents(): Agent[] {
    const hosted = this.deps.hostAgents?.()
    if (hosted) return hosted
    const file = path.join(this.deps.evaRoot, REGISTRY_FILE)
    let mtimeMs: number
    try {
      mtimeMs = fs.statSync(file).mtimeMs
    } catch {
      this.registry = null
      return []
    }
    if (this.registry?.mtimeMs !== mtimeMs) {
      let text = ''
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch {
        // Unreadable reads as empty, like native.
      }
      this.registry = { mtimeMs, agents: parseRegistry(text, this.deps.evaRoot) }
    }
    return this.registry.agents
  }

  list(): Assistants {
    const sessions = this.deps.relay()
    const agents: Assistant[] = this.agents().map((agent) => {
      const session = assistantSession(sessions, agent.id)
      // The file the host reports, when it is on this Mac: a resumed omp keeps its id but writes a
      // new file, so after a reboot the id names the frozen transcript, not the one that grows.
      const file = !session
        ? null
        : session.file !== undefined && fs.existsSync(session.file)
          ? session.file
          : this.fileOf(session.id)
      const replies = file ? this.repliesOf(file) : null
      const own = statusOf(session)
      // While Relay is down its last statuses are stale: nothing reads as running.
      const host = sessions === null ? undefined : this.deps.hostStatus?.()?.get(agent.id)
      // A failure or a broken sign-in stays true while Relay is down: the next reply clears it.
      const health = this.deps.hostHealth?.()?.get(agent.id)
      return {
        id: agent.id,
        title: agent.title,
        scope: agent.scope,
        avatar: agent.avatar,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.liveVoice !== undefined && { liveVoice: agent.liveVoice }),
        status: host?.status ?? own,
        background: host?.background ?? 0,
        turn: own === 'working',
        // Relay's detail is the running tool while its own turn works (an open `ask` already reads Needs you).
        tool: own === 'working' ? (session?.detail ?? null) : null,
        file,
        reply: replies?.reply ?? null,
        replies: replies?.times ?? [],
        ...health,
      }
    })
    const hostMac = this.deps.hostMac?.()
    return { agents, relayUp: sessions !== null, ...(hostMac !== undefined && { hostMac }) }
  }

  /** The session file for omp session `id`, newest when several dirs hold one. */
  private fileOf(id: string): string | null {
    const known = this.files.get(id)
    if (known !== undefined && fs.existsSync(known)) return known
    let best: { file: string; mtimeMs: number } | null = null
    for (const dir of this.deps.sessionsDirs) {
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl') || sessionId(name) !== id) continue
        const file = path.join(dir, name)
        try {
          const mtimeMs = fs.statSync(file).mtimeMs
          if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs }
        } catch {
          // Gone between the listing and the stat.
        }
      }
    }
    if (best === null) {
      this.files.delete(id)
      return null
    }
    this.files.set(id, best.file)
    return best.file
  }

  /** The thread's newest visible reply and the times of its newest REPLY_TIMES; null when unreadable. */
  private repliesOf(file: string): { reply: Reply | null; times: number[] } | null {
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      this.replies.delete(file)
      return null
    }
    const seen = this.replies.get(file)
    if (seen && seen.mtimeMs === st.mtimeMs && seen.size === st.size) return seen
    const tail = readTail(file)
    const all = tail === null ? [] : visibleReplies(tail)
    const times = all.flatMap((r) => (r.at === null ? [] : [r.at])).slice(-REPLY_TIMES)
    const entry = { mtimeMs: st.mtimeMs, size: st.size, reply: all.at(-1) ?? null, times }
    this.replies.set(file, entry)
    return entry
  }
}
