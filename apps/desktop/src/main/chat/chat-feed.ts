// What the renderer holds of the chat list, and the patches that keep it current. Main lists every
// chat (alerts, auto-settle and search need them all); the renderer gets only the chats that can
// show without a scroll or a search, and only what changed among them.
import type {
  ChatAgent,
  ChatCounts,
  ChatList,
  ChatListPatch,
  ChatListView,
  ChatPrefs,
  ChatRow,
} from '@evaos/contract'
import { DAY_MS } from './chat-order'

/** Settled chats a view holds before the renderer scrolls for more. */
export const ARCHIVED_PAGE = 40
/** Search results when the renderer names no limit. */
export const SEARCH_LIMIT = 200

const sameWork = (a: ChatRow['work'], b: ChatRow['work']): boolean =>
  a === b || (a !== null && b !== null && a.key === b.key && a.branch === b.branch && a.pr === b.pr)

const sameOwner = (a: ChatRow['owner'], b: ChatRow['owner']): boolean =>
  a === b || (a !== null && b !== null && a.agent === b.agent && a.closed === b.closed)

/** Every field equal; `work` and `owner` by value. */
export function sameRow(a: ChatRow, b: ChatRow): boolean {
  for (const k of Object.keys(a) as (keyof ChatRow)[]) {
    if (k === 'work') {
      if (!sameWork(a.work, b.work)) return false
    } else if (k === 'owner') {
      if (!sameOwner(a.owner, b.owner)) return false
    } else if (a[k] !== b[k]) return false
  }
  return true
}

function countsOf(rows: readonly ChatRow[]): ChatCounts {
  const agents: Record<string, number> = {}
  const archived: Record<string, number> = {}
  for (const r of rows) {
    if (r.owner !== null) continue
    agents[r.agent] = (agents[r.agent] ?? 0) + 1
    if (r.archived) archived[r.agent] = (archived[r.agent] ?? 0) + 1
  }
  return { agents, archived }
}

export interface ChatFeedDeps {
  /** Session files shown in a pane right now (always in the view). */
  paneFiles: () => Iterable<string>
  now?: () => number
}

/**
 * One renderer's window onto the list. A chat is in it while it can matter without a scroll or a
 * search: not archived (a session an assistant closed drops out a day after its last write),
 * pinned, running, waiting on Isaac, in a pane or a tab; plus the newest `archived` settled chats
 * of the chosen agent. `patch` answers the difference from what was sent last, or null.
 */
export class ChatFeed {
  private version = 0
  private sent = new Map<string, ChatRow>()
  private sentPrefs: ChatPrefs | null = null
  private sentCounts: ChatCounts | null = null
  private sentError: string | null = null
  private archived = ARCHIVED_PAGE
  private keep = new Set<string>()
  private readonly now: () => number

  constructor(private readonly deps: ChatFeedDeps) {
    this.now = deps.now ?? Date.now
  }

  /** A fresh view (the renderer's load, a scroll for more settled chats, new tabs): the base of later patches. */
  view(full: ChatList, opts: { archived?: number; keep?: readonly string[] }): ChatListView {
    if (opts.archived !== undefined) this.archived = opts.archived
    if (opts.keep !== undefined) this.keep = new Set(opts.keep)
    const rows = this.select(full)
    const counts = countsOf(full.rows)
    this.version++
    this.sent = new Map(rows.map((r) => [r.id, r]))
    this.sentPrefs = full.prefs
    this.sentCounts = counts
    this.sentError = full.error
    return {
      rows,
      prefs: full.prefs,
      error: full.error,
      version: this.version,
      counts,
      archivedLimit: this.archived,
    }
  }

  /** What changed in the view since the last view or patch; null when nothing did. */
  patch(full: ChatList): ChatListPatch | null {
    const rows = this.select(full)
    const upserts: ChatRow[] = []
    const next = new Map<string, ChatRow>()
    for (const r of rows) {
      next.set(r.id, r)
      const old = this.sent.get(r.id)
      if (!old || !sameRow(old, r)) upserts.push(r)
    }
    const removed: string[] = []
    for (const id of this.sent.keys()) if (!next.has(id)) removed.push(id)
    const prefs =
      this.sentPrefs !== null && JSON.stringify(this.sentPrefs) === JSON.stringify(full.prefs)
        ? null
        : full.prefs
    const counts = countsOf(full.rows)
    const countsChanged =
      this.sentCounts === null || JSON.stringify(this.sentCounts) !== JSON.stringify(counts)
    const errorChanged = full.error !== this.sentError
    if (upserts.length === 0 && removed.length === 0 && !prefs && !countsChanged && !errorChanged) {
      return null
    }
    const base = this.version
    this.version++
    this.sent = next
    this.sentPrefs = full.prefs
    this.sentCounts = counts
    this.sentError = full.error
    return {
      base,
      version: this.version,
      upserts,
      removed,
      prefs,
      counts: countsChanged ? counts : null,
      error: full.error,
    }
  }

  /**
   * Chats whose title holds `query` (or whose session id or file it is), newest first; with
   * `agent`, only Isaac's own chats of that agent. `more` when the limit cut some off.
   */
  search(
    full: ChatList,
    query: string,
    opts: { limit?: number; agent?: ChatAgent } = {},
  ): { rows: ChatRow[]; more: boolean } {
    const raw = query.trim()
    const q = raw.toLowerCase()
    const limit = opts.limit ?? SEARCH_LIMIT
    const out: ChatRow[] = []
    // `full.rows` is newest first already.
    for (const r of full.rows) {
      if (opts.agent !== undefined && (r.owner !== null || r.agent !== opts.agent)) continue
      if (r.id !== raw && r.file !== raw && !r.title.toLowerCase().includes(q)) continue
      if (out.length === limit) return { rows: out, more: true }
      out.push(r)
    }
    return { rows: out, more: false }
  }

  private select(full: ChatList): ChatRow[] {
    const now = this.now()
    const panes = new Set(this.deps.paneFiles())
    const agent = full.prefs.chat_agent
    const out: ChatRow[] = []
    const settled: ChatRow[] = []
    for (const r of full.rows) {
      const held =
        r.pinned ||
        r.running ||
        r.status === 'needs-approval' ||
        r.status === 'has-question' ||
        panes.has(r.file) ||
        this.keep.has(r.file)
      if (held) out.push(r)
      else if (r.archived) {
        if (r.owner === null && r.agent === agent) settled.push(r)
      } else if (!(r.owner?.closed && now - r.mtimeMs > DAY_MS)) out.push(r)
    }
    // The renderer's Settled fold shows newest return first; the page is its top.
    settled.sort((a, b) => b.returnedMs - a.returnedMs)
    for (const r of settled.slice(0, this.archived)) out.push(r)
    return out
  }
}
