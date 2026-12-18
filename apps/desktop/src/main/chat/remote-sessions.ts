import * as fs from 'node:fs'
import * as path from 'node:path'
import { SUBAGENT_STALE_MS } from '@evaos/chat-core/artifacts'
import { sessionId } from '@evaos/chat-core/session-id'
import { OMP_CHANGE_LOG } from '@relay/protocol/omp-files'
import type { RelayFrames } from '../relay/client'

/** Bytes fetched of a chat that is neither open nor recent: its header lines, for the list. */
export const HEAD_BYTES = 16 * 1024
/** A chat written this recently is mirrored in full and tailed. */
export const RECENT_MS = 2 * 24 * 60 * 60 * 1000
/** How long `open` and `blob` wait for the host before going on with what is there. */
const WAIT_MS = 20_000
/**
 * Activity frames (Q2: no push frame for a transcript's writes). The sessions they name are tailed
 * by one `session.read` each; the host's whole list (every transcript it has, ~0.5 MB on the Mini)
 * is asked for only when one names a session the mirror does not have yet.
 */
const ACTIVITY: Record<string, true> = {
  'agents.snapshot': true,
  'agents.delta': true,
  'agent.messages': true,
  'agent.message.update': true,
}
/** Activity is gathered this long before its sessions are tailed. */
const RELIST_MS = 300
/**
 * The list asked for a session the mirror lacks waits this long after the last one: a session with
 * no omp transcript (a Claude Code run, a harness) is named again and again and is never listed.
 */
const UNLISTED_GAP_MS = 5_000
/** While a listed subagent runs, the host's list is asked for this often (its writes push no frame). */
export const SUBS_POLL_MS = 2_000
/** What a host lists of a subagent folder: transcripts and their result notes. */
const SUB_FILE = /\.(?:jsonl|md)$/
const HASH = /^[0-9a-f]{64}$/
/**
 * `session.read`s unanswered at once; the rest wait their turn. Relay Host (Bun) silently drops
 * frames once 16 MB wait to go out on a socket, and a burst of 256 KB chunks got there.
 */
export const MAX_READS = 4
/** A read unanswered this long was dropped on the way: it is asked again from where the mirror is. */
export const READ_TIMEOUT_MS = 20_000

/**
 * The omp sessions an activity frame names, a subagent's (`<parent>:<agent>`) as its parent's; null
 * for a frame that names none, or every one (`agents.snapshot`): the whole list is asked for then.
 */
function activitySessions(f: Record<string, unknown>): string[] | null {
  if (f.t === 'agents.snapshot') return null
  const named: unknown[] =
    f.t === 'agents.delta'
      ? [
          ...(Array.isArray(f.upsert)
            ? f.upsert.map((s: unknown) =>
                typeof s === 'object' && s !== null && 'id' in s ? s.id : null,
              )
            : []),
          ...(Array.isArray(f.remove) ? f.remove : []),
        ]
      : [f.sessionId]
  const ids: string[] = []
  for (const id of named) if (typeof id === 'string' && id !== '') ids.push(id.split(':')[0]!)
  return ids.length > 0 ? ids : null
}

/** `<userData>/remote-sessions`: one flat sessions dir and the blobs beside it (`<root>/blobs`). */
export function remoteSessionsDir(configDir: string): string {
  return path.join(configDir, 'remote-sessions', 'sessions')
}

interface Entry {
  dir: string
  name: string
  /** The omp profile store on the host; absent for the default `~/.omp/agent`. */
  profile?: string
  size: number
  mtime: number
  /** Bytes of the host file mirrored so far (a prefix of it). */
  have: number
  full: boolean
  /**
   * The whole-ms mtime the mirror file has (set here, or found at start); undefined once its bytes
   * change. Every host list names every chat: re-stamping all of them each time was ~6,000
   * `utimes` per list on the main thread (2026-12-04).
   */
  stamped?: number
  reading: boolean
  waiters: Array<() => void>
}

/**
 * A subagent file on the host (its transcript, or the `.md` result note once it finished), mirrored at
 * `<dir>/<parent>/<name>`. Listed ones (the host's list names recent sessions' subagent files) are
 * read up to the listed size; opened ones (a transcript asked for by path) are tailed while watched.
 */
interface Sub {
  dir: string
  profile?: string
  /** The folders below the sessions dir that hold it, "/"-joined. */
  parent: string
  name: string
  size: number
  have: number
  /** The host's mtime when listed: the mirror keeps it, since chips order and age subagents by it. */
  mtime: number | null
  listed: boolean
  reading: boolean
  waiters: Array<() => void>
}

/** One `session.read` for an entry's or subagent file's next bytes; `again` re-asks after a loss. */
interface Read {
  item: Entry | Sub
  frame: Record<string, unknown>
  again: () => void
}

/**
 * Mirrors the remote Relay Host's omp transcripts into `dir` so the file-based chat stack works
 * unchanged. Every file's head is fetched for the list; recent and opened files in full, then
 * tailed by offset when activity names their session (or a re-list shows them grown). Host files
 * share one dir by name (`<stamp>_<id>.jsonl`), whatever their store or project dir. A recent
 * session's subagent folder (transcripts and result notes, as the host lists them) is mirrored
 * beside it with the host's times, so the composer's subagent chips, their transcripts and the
 * Working list read the same files as on the Mini.
 */
export class RemoteSessions {
  private readonly entries = new Map<string, Entry>()
  private readonly subs = new Map<string, Sub>()
  /** Called when a mirrored subagent file appeared or gained bytes (the chat's extras re-read their folder). */
  onSubagentChange: (() => void) | undefined
  private readonly blobWaiters = new Map<string, Array<() => void>>()
  private readonly blobsDir: string
  private relistTimer: NodeJS.Timeout | undefined
  /**
   * A `sessions.list` is unanswered (its loss timer): the next waits for its answer. Asked after every
   * bit of activity, ~0.5 MB lists queued up on a thin client's internet link ahead of the reads,
   * and a reply reached the mirror 5 to 50 s after the host wrote it (2026-12-03).
   */
  private listing: NodeJS.Timeout | undefined
  /** Another list was asked for while one was unanswered. */
  private listAgain = false
  /** When the last list was asked for (`now`). */
  private listedAt = -Infinity
  /** The mirrored transcript of each session id, the newest when a resumed omp wrote a second file. */
  private readonly byId = new Map<string, Entry>()
  /** Sessions activity named since the last tail, and whether a frame asked for the whole list. */
  private readonly active = new Set<string>()
  private activeAll = false
  private activeTimer: NodeJS.Timeout | undefined
  /** Entries activity named while their read was unanswered: tailed again once it is. */
  private readonly retail = new Set<Entry>()
  private off: (() => void) | undefined
  /** Reads sent and not yet answered, each with its loss timer (at most MAX_READS). */
  private readonly asked = new Map<Entry | Sub, NodeJS.Timeout>()
  /** Reads waiting for one of those to be answered, in order. */
  private queued: Read[] = []

  constructor(
    private readonly link: RelayFrames,
    readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.blobsDir = path.join(path.dirname(dir), 'blobs')
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(this.blobsDir, { recursive: true })
  }

  start(): void {
    this.off = this.link.onFrame((f) => this.receive(f))
    // Already connected (started late): list now; otherwise `welcome` does.
    this.sendList()
  }

  stop(): void {
    this.off?.()
    clearTimeout(this.relistTimer)
    clearTimeout(this.listing)
    clearTimeout(this.activeTimer)
    this.forgetReads()
  }

  /** Asks for the host's list after `delay`, or once the unanswered one is answered. */
  private relist(delay: number): void {
    if (this.listing !== undefined) {
      this.listAgain = true
      return
    }
    this.relistTimer ??= setTimeout(() => {
      this.relistTimer = undefined
      this.sendList()
    }, delay)
  }

  private sendList(): void {
    if (this.listing !== undefined) {
      this.listAgain = true
      return
    }
    this.listedAt = this.now()
    // Before sending: the answer may come back inside sendFrame. An answer the host dropped frees
    // the way like a read's does.
    this.listing = setTimeout(() => this.listAnswered(), READ_TIMEOUT_MS)
    if (!this.link.sendFrame({ t: 'sessions.list' })) this.listAnswered()
  }

  /** The unanswered list is answered (or lost): an activity's list waiting for it is asked for. */
  private listAnswered(): void {
    clearTimeout(this.listing)
    this.listing = undefined
    if (!this.listAgain) return
    this.listAgain = false
    this.relist(RELIST_MS)
  }

  /** Notes the sessions an activity frame names; they are tailed together a moment later. */
  private noteActivity(f: Record<string, unknown>): void {
    const ids = activitySessions(f)
    if (ids === null) this.activeAll = true
    else for (const id of ids) this.active.add(id)
    this.activeTimer ??= setTimeout(() => this.tailActive(), RELIST_MS)
  }

  /** Tails each session activity named; one the mirror lacks (a new chat) brings the host's list. */
  private tailActive(): void {
    this.activeTimer = undefined
    let unlisted = false
    for (const id of this.active) {
      const e = this.byId.get(id)
      if (e) this.tail(e)
      else unlisted = true
    }
    this.active.clear()
    if (this.activeAll) this.relist(0)
    // An unanswered list may not have it yet; activity names a live session again soon enough.
    else if (unlisted && this.listing === undefined)
      this.relist(Math.max(0, this.listedAt + UNLISTED_GAP_MS - this.now()))
    this.activeAll = false
  }

  /** Asks for what `e` gained past the mirror's end (no list says its size yet). */
  private tail(e: Entry): void {
    if (e.reading) {
      this.retail.add(e)
      return
    }
    e.full = true
    e.reading = true
    const frame = {
      t: 'session.read',
      dir: e.dir,
      name: e.name,
      offset: e.have,
      ...(e.profile !== undefined && { profile: e.profile }),
    }
    const again = (): void => {
      if (this.entries.get(e.name) === e) this.tail(e)
    }
    if (!this.ask({ item: e, frame, again })) e.reading = false
  }

  /** Sends `r` now when fewer than MAX_READS are unanswered, else queues it; false when the link is down. */
  private ask(r: Read): boolean {
    if (this.asked.size >= MAX_READS) {
      this.queued.push(r)
      return true
    }
    // Before sending: the answer may come back inside sendFrame.
    this.asked.set(
      r.item,
      setTimeout(() => this.lost(r), READ_TIMEOUT_MS),
    )
    if (this.link.sendFrame(r.frame)) return true
    this.settle(r.item)
    return false
  }

  /** `item`'s read is answered or given up: its place goes to the next queued read. */
  private settle(item: Entry | Sub): void {
    const timer = this.asked.get(item)
    if (timer === undefined) return
    clearTimeout(timer)
    this.asked.delete(item)
    while (this.asked.size < MAX_READS && this.queued.length > 0) {
      const next = this.queued.shift()!
      // Forgotten while it waited (a new connection, or the file left the host's list).
      if (!next.item.reading) continue
      if (this.ask(next)) continue
      next.item.reading = false
      for (const done of [...next.item.waiters]) done()
    }
  }

  /** No answer came (the host dropped it): ask again from where the mirror is now. */
  private lost(r: Read): void {
    if (!this.asked.has(r.item)) return
    r.item.reading = false
    this.settle(r.item)
    r.again()
  }

  /** A new connection or stop: nothing sent before is answered any more. */
  private forgetReads(): void {
    for (const timer of this.asked.values()) clearTimeout(timer)
    this.asked.clear()
    this.queued = []
  }

  /**
   * Mirrors the subagent transcript `file` and resolves its local path (null when the host has none).
   * `file` is a host path (`.../sessions/<dir>/<session stem>/<name>.jsonl`, as the Artifacts tab
   * has it) or already a path in the mirror (as the chat's subagent chips have it).
   */
  async openSubagent(file: string): Promise<string | null> {
    const at = this.locate(file)
    if (!at) return null
    const key = `${at.parent}/${at.name}`
    let s = this.subs.get(key)
    if (!s) {
      s = { ...at, size: 0, have: 0, mtime: null, listed: false, reading: false, waiters: [] }
      this.subs.set(key, s)
      try {
        s.have = fs.statSync(this.subLocal(s)).size
      } catch {
        // not mirrored yet
      }
    }
    const sub = s
    await this.wait(sub.waiters, () => this.pullSub(sub))
    return fs.existsSync(this.subLocal(sub)) ? this.subLocal(sub) : null
  }

  private locate(
    file: string,
  ): Omit<Sub, 'size' | 'have' | 'mtime' | 'listed' | 'reading' | 'waiters'> | null {
    const own = path.relative(this.dir, file)
    if (!own.startsWith('..') && !path.isAbsolute(own)) {
      const parts = own.split(path.sep)
      const top = this.entries.get(`${parts[0]}.jsonl`)
      if (!top || parts.length < 2) return null
      return {
        dir: top.dir,
        ...(top.profile !== undefined && { profile: top.profile }),
        parent: parts.slice(0, -1).join('/'),
        name: parts[parts.length - 1]!,
      }
    }
    const m =
      /\/(?:profiles\/([^/]+)\/)?agent\/sessions\/(.+)$/.exec(file) ??
      /\/sessions\/(.+)$/.exec(file)
    const tail = m?.[m.length - 1]
    if (!tail) return null
    const parts = tail.split('/')
    // <dir>/<session stem>[/<subagent stem>...]/<name>.jsonl
    if (parts.length < 3 || !parts[parts.length - 1]!.endsWith('.jsonl')) return null
    const profile = m && m.length === 3 ? m[1] : undefined
    return {
      dir: parts[0]!,
      ...(profile !== undefined && { profile }),
      parent: parts.slice(1, -1).join('/'),
      name: parts[parts.length - 1]!,
    }
  }

  private subLocal(s: Sub): string {
    return path.join(this.dir, ...s.parent.split('/'), s.name)
  }

  /** Asks for the bytes `s` lacks; false when nothing is asked. */
  private pullSub(s: Sub): boolean {
    if (s.reading) return true
    s.reading = true
    const sent = this.ask({
      item: s,
      frame: {
        t: 'session.read',
        dir: s.dir,
        parent: s.parent,
        name: s.name,
        offset: s.have,
        ...(s.profile !== undefined && { profile: s.profile }),
      },
      again: () => {
        if (this.subs.get(`${s.parent}/${s.name}`) === s) this.pullSub(s)
      },
    })
    if (!sent) s.reading = false
    return sent
  }

  private subChunk(f: Record<string, unknown>): void {
    const name = typeof f.name === 'string' ? f.name : ''
    const s =
      typeof f.parent === 'string'
        ? this.subs.get(`${f.parent}/${name}`)
        : // A host older than subagent reads answers without `parent`: it has no such file.
          [...this.subs.values()].find((x) => x.reading && x.name === name && x.dir === f.dir)
    if (!s) return
    if (f.parent === undefined || typeof f.data !== 'string' || typeof f.size !== 'number') {
      s.reading = false
      this.settle(s)
      for (const done of [...s.waiters]) done()
      return
    }
    if (f.offset !== s.have) return
    s.reading = false
    this.settle(s)
    const bytes = Buffer.from(f.data, 'base64')
    const created = !fs.existsSync(this.subLocal(s))
    if (bytes.length > 0 || created) {
      fs.mkdirSync(path.dirname(this.subLocal(s)), { recursive: true })
      fs.appendFileSync(this.subLocal(s), bytes)
    }
    s.have += bytes.length
    s.size = f.size
    const more = s.have < s.size && bytes.length > 0
    if (!more && (bytes.length > 0 || created) && s.mtime !== null) {
      try {
        fs.utimesSync(this.subLocal(s), new Date(), new Date(s.mtime))
      } catch {
        // the next list writes it
      }
    }
    if (bytes.length > 0 || created) this.onSubagentChange?.()
    if (more) this.pullSub(s)
    else for (const done of [...s.waiters]) done()
  }

  /**
   * The mirror's copy of the host transcript `file` (its host path or name), asked for what it
   * gained since (a live view reads it again soon); null when the host lists no such session.
   */
  follow(file: string): string | null {
    const e = this.entries.get(path.basename(file))
    if (!e) return null
    this.tail(e)
    return this.local(e)
  }

  /** Mirrors `file` in full; resolves once it is (or the host does not answer). */
  open(file: string): Promise<void> {
    const e = this.entries.get(path.basename(file))
    if (!e || (e.full && e.have >= e.size)) return Promise.resolve()
    e.full = true
    return this.wait(e.waiters, () => this.pull(e))
  }

  /** Fetches the image blob `hash` into the mirror's blobs dir when it is not there yet. */
  blob(hash: string): Promise<void> {
    if (!HASH.test(hash) || fs.existsSync(path.join(this.blobsDir, hash))) return Promise.resolve()
    const waiters = this.blobWaiters.get(hash) ?? []
    const first = waiters.length === 0
    this.blobWaiters.set(hash, waiters)
    return this.wait(waiters, () => !first || this.link.sendFrame({ t: 'blob.read', hash }))
  }

  /** Resolves when a waiter is called, after WAIT_MS, or at once when `ask` sent nothing. */
  private wait(waiters: Array<() => void>, ask: () => boolean): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const done = (): void => {
      clearTimeout(timer)
      const at = waiters.indexOf(done)
      if (at >= 0) waiters.splice(at, 1)
      resolve()
    }
    const timer = setTimeout(done, WAIT_MS)
    waiters.push(done)
    if (!ask()) done()
    return promise
  }

  private receive(f: Record<string, unknown>): void {
    if (f.t === 'welcome') {
      // A new connection: reads and the list in flight on the old one are gone.
      this.forgetReads()
      for (const e of this.entries.values()) e.reading = false
      for (const s of this.subs.values()) s.reading = false
      this.retail.clear()
      clearTimeout(this.listing)
      clearTimeout(this.relistTimer)
      this.listing = this.relistTimer = undefined
      this.listAgain = false
      this.sendList()
    } else if (typeof f.t === 'string' && ACTIVITY[f.t] === true) {
      this.noteActivity(f)
    } else if (f.t === 'sessions.list' && Array.isArray(f.files)) {
      this.listAnswered()
      this.list(f.files as Array<Record<string, unknown>>)
    } else if (f.t === 'session.chunk') {
      // A host older than subagent reads answers a subagent read without `parent`.
      const sub =
        f.parent !== undefined ||
        [...this.subs.values()].some((s) => s.reading && s.name === f.name)
      if (sub) this.subChunk(f)
      else this.chunk(f)
    } else if (f.t === 'blob.data' && typeof f.hash === 'string' && HASH.test(f.hash)) {
      if (typeof f.data === 'string') {
        fs.writeFileSync(path.join(this.blobsDir, f.hash), Buffer.from(f.data, 'base64'))
      }
      for (const done of [...(this.blobWaiters.get(f.hash) ?? [])]) done()
      this.blobWaiters.delete(f.hash)
    }
  }

  private list(files: Array<Record<string, unknown>>): void {
    const seen = new Set<string>()
    let running = false
    for (const f of files) {
      const { dir, name, size, mtime, profile } = f
      if (typeof dir !== 'string' || typeof name !== 'string') continue
      if (typeof size !== 'number' || typeof mtime !== 'number') continue
      if (name !== path.basename(name) || !name.endsWith('.jsonl') || seen.has(name)) continue
      seen.add(name)
      let e = this.entries.get(name)
      if (!e) {
        e = { dir, name, size, mtime, have: 0, full: false, reading: false, waiters: [] }
        this.entries.set(name, e)
        // Restarted app: the mirrored prefix stays, read on from its end.
        try {
          const st = fs.statSync(this.local(e))
          e.have = st.size
          e.stamped = Math.floor(st.mtimeMs)
        } catch {
          // not mirrored yet
        }
      }
      if (typeof profile === 'string') e.profile = profile
      else delete e.profile
      e.dir = dir
      e.size = size
      e.mtime = mtime
      if (this.now() - mtime < RECENT_MS) e.full = true
      this.pull(e)
      if (Array.isArray(f.subs) && this.listSubs(e, f.subs as Array<Record<string, unknown>>)) {
        running = true
      }
    }
    for (const [name, e] of this.entries) {
      if (seen.has(name)) continue
      this.entries.delete(name)
      this.retail.delete(e)
      e.reading = false
      this.settle(e)
      fs.rmSync(this.local(e), { force: true })
      const folder = name.replace(/\.jsonl$/, '')
      fs.rmSync(path.join(this.dir, folder), { recursive: true, force: true })
      for (const [key, s] of this.subs) {
        if (s.parent.split('/')[0] !== folder) continue
        this.subs.delete(key)
        s.reading = false
        this.settle(s)
      }
    }
    this.byId.clear()
    for (const e of this.entries.values()) {
      const id = sessionId(e.name)
      const known = this.byId.get(id)
      if (!known || e.mtime > known.mtime) this.byId.set(id, e)
    }
    // Watched subagent transcripts grow with their chat: ask for what they gained.
    for (const s of this.subs.values()) if (!s.listed) this.pullSub(s)
    // A running subagent writes without a frame the host pushes: ask again soon.
    if (running) this.relist(SUBS_POLL_MS)
  }

  /**
   * Mirrors the subagent files the host listed for `e` up to their listed size; true while one of
   * them runs (a transcript with no result note yet, written lately).
   */
  private listSubs(e: Entry, subs: Array<Record<string, unknown>>): boolean {
    const parent = e.name.replace(/\.jsonl$/, '')
    const transcripts = new Map<string, number>()
    const notes = new Set<string>()
    for (const { name, size, mtime } of subs) {
      if (typeof name !== 'string' || typeof size !== 'number' || typeof mtime !== 'number')
        continue
      // Older hosts list omp's change journal too: it is no subagent, and never ends.
      if (name !== path.basename(name) || !SUB_FILE.test(name) || name === OMP_CHANGE_LOG) continue
      if (name.endsWith('.md')) notes.add(name.slice(0, -'.md'.length))
      else transcripts.set(name.slice(0, -'.jsonl'.length), mtime)
      const key = `${parent}/${name}`
      let s = this.subs.get(key)
      if (!s) {
        s = {
          dir: e.dir,
          ...(e.profile !== undefined && { profile: e.profile }),
          parent,
          name,
          size,
          have: 0,
          mtime,
          listed: true,
          reading: false,
          waiters: [],
        }
        this.subs.set(key, s)
        try {
          s.have = fs.statSync(this.subLocal(s)).size
        } catch {
          // not mirrored yet
        }
      }
      s.listed = true
      s.size = size
      s.mtime = mtime
      if (s.have > size) {
        // Rewritten on the host: start over.
        fs.rmSync(this.subLocal(s), { force: true })
        s.have = 0
      }
      if (s.have < size || !fs.existsSync(this.subLocal(s))) this.pullSub(s)
    }
    const now = this.now()
    return [...transcripts].some(
      ([stem, mtime]) => !notes.has(stem) && now - mtime < SUBAGENT_STALE_MS,
    )
  }

  /** Asks for the next bytes `e` lacks; false when nothing is asked. */
  private pull(e: Entry): boolean {
    if (e.reading) return true
    if (e.size < e.have) {
      // Truncated or rewritten on the host: start over.
      fs.rmSync(this.local(e), { force: true })
      e.have = 0
      e.stamped = undefined
    }
    // A head is a few whole lines; once read it stays as is until the file is opened or recent.
    const want = e.full ? e.size : e.have > 0 ? e.have : Math.min(e.size, HEAD_BYTES)
    if (e.have >= want) {
      if (e.have === 0 && e.stamped === undefined) fs.closeSync(fs.openSync(this.local(e), 'a'))
      this.touch(e)
      for (const done of [...e.waiters]) done()
      return false
    }
    const ask: Record<string, unknown> = {
      t: 'session.read',
      dir: e.dir,
      name: e.name,
      offset: e.have,
      ...(!e.full && { limit: want - e.have }),
      ...(e.profile !== undefined && { profile: e.profile }),
    }
    e.reading = true
    const again = (): void => {
      if (this.entries.get(e.name) === e) this.pull(e)
    }
    if (this.ask({ item: e, frame: ask, again })) return true
    e.reading = false
    return false
  }

  private chunk(f: Record<string, unknown>): void {
    const e = typeof f.name === 'string' ? this.entries.get(f.name) : undefined
    if (!e || f.offset !== e.have || typeof f.size !== 'number') return
    e.reading = false
    this.settle(e)
    if (typeof f.data !== 'string') {
      // Gone on the host since the list; the next list drops it.
      this.retail.delete(e)
      for (const done of [...e.waiters]) done()
      return
    }
    let bytes = Buffer.from(f.data, 'base64')
    if (!e.full) {
      // A head stops at its last full line so the scanner never reads half a record; a first
      // line longer than the head means the whole file.
      const end = bytes.lastIndexOf(0x0a) + 1
      if (end === 0) e.full = true
      else bytes = bytes.subarray(0, end)
    }
    if (bytes.length > 0) {
      fs.appendFileSync(this.local(e), bytes)
      e.stamped = undefined
    }
    // Past the size the host last listed: a tail found it written just now (the list's mtime is older).
    if (e.have + bytes.length > e.size) e.mtime = Math.max(e.mtime, this.now())
    e.have += bytes.length
    e.size = f.size
    if (!this.pull(e) && this.retail.delete(e)) this.tail(e)
  }

  /** The host's mtime on the mirror, so the list orders and dates chats as the host has them. */
  private touch(e: Entry): void {
    const mtime = Math.floor(e.mtime)
    if (e.stamped === mtime) return
    try {
      fs.utimesSync(this.local(e), new Date(), new Date(mtime))
      e.stamped = mtime
    } catch {
      // the next list writes it
    }
  }

  private local(e: Entry): string {
    return path.join(this.dir, e.name)
  }
}
