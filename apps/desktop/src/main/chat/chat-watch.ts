import * as fs from 'node:fs'
import * as path from 'node:path'
import { watchTrees, type TreeWatch } from '../tree-watch'
import { RECENTLY_ACTIVE_MS } from '@evaos/chat-core/chat-groups'

export interface ChatWatchOptions {
  /** Sessions dirs to watch (the chat list spans several omp stores). */
  dirs: readonly string[]
  debounceMs?: number
  /** Stat poll period for recently active or live files (the belt under fs events). */
  pollMs?: number
  /** A file written within this window is polled. */
  recentMs?: number
  /**
   * Stat poll period for sessions active within `warmMs`: their files (an idle one resuming) and
   * their subagent folders.
   */
  warmPollMs?: number
  warmMs?: number
  /** Whole-directory sweep period: a rare safety net for anything fs events and polls missed. */
  sweepMs?: number
  /** Session files this app runs an omp for (polled whatever their age). */
  liveFiles?: () => ReadonlySet<string>
  now?: () => number
}

export interface Stamp {
  mtimeMs: number
  size: number
}

const SUBAGENT_EXT = /\.(jsonl|md)$/
/** Stats in flight at once during a sweep; the rest wait, so a sweep never floods libuv's pool. */
const SWEEP_BATCH = 64

/**
 * Which path a raw fs event stands for: a top-level session `.jsonl`, or the subagent folder
 * when a `.jsonl`/`.md` changes one level down. Everything else is not a chat change.
 */
export function classify(dir: string, p: string): string | null {
  const rel = path.relative(dir, p)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  if (parts.length === 1) return parts[0]!.endsWith('.jsonl') ? p : null
  if (parts.length === 2 && SUBAGENT_EXT.test(parts[1]!)) return path.join(dir, parts[0]!)
  return null
}

async function stampOf(f: string): Promise<Stamp | null> {
  try {
    const st = await fs.promises.lstat(f)
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null
  } catch {
    return null
  }
}

async function dirMtime(dir: string): Promise<number | null> {
  try {
    const st = await fs.promises.stat(dir)
    return st.isDirectory() ? st.mtimeMs : null
  } catch {
    return null
  }
}

/**
 * Debounced batches of changed session paths, and the index of every session file (path to mtime
 * and size) the chat list reads instead of the disk. Fs events (one FSEvents stream per dir) are
 * the first line. omp holds its session file open for writing and FSEvents stays silent for those
 * appends until close, so a cheap poll stats live or recently written files often, sessions active
 * within the last hours (and their subagent folders) each second, and a rare sweep re-reads the
 * dirs for anything older. All fs work is async: none of it blocks the main thread, which every
 * keypress passes through.
 */
export class ChatWatch {
  private readonly debounceMs: number
  private readonly pollMs: number
  private readonly recentMs: number
  private readonly warmPollMs: number
  private readonly warmMs: number
  private readonly sweepMs: number
  private readonly now: () => number
  private readonly cbs = new Set<(files: string[]) => void>()
  private readonly pending = new Set<string>()
  private readonly stamps = new Map<string, Stamp>()
  private readonly folders = new Map<string, number>()
  private watcher: TreeWatch | null = null
  private timers: NodeJS.Timeout[] = []
  private flushTimer: NodeJS.Timeout | null = null
  private closed = false
  private indexed: Promise<void> | null = null
  private dirsReadable = false
  /** One poll of each kind at a time: a slow disk never stacks them. */
  private readonly busy: Record<'poll' | 'warm' | 'sweep', boolean> = {
    poll: false,
    warm: false,
    sweep: false,
  }

  constructor(private readonly o: ChatWatchOptions) {
    this.debounceMs = o.debounceMs ?? 100
    this.pollMs = o.pollMs ?? 250
    this.recentMs = o.recentMs ?? RECENTLY_ACTIVE_MS
    this.warmPollMs = o.warmPollMs ?? 1000
    this.warmMs = o.warmMs ?? 6 * 3600_000
    this.sweepMs = o.sweepMs ?? 30_000
    this.now = o.now ?? Date.now
  }

  onChange(cb: (files: string[]) => void): () => void {
    this.cbs.add(cb)
    return () => {
      this.cbs.delete(cb)
    }
  }

  /** Resolves once the first index of every dir is in (immediately after that). */
  ready(): Promise<void> {
    return this.indexed ?? Promise.resolve()
  }

  /** Every session file directly in the dirs, with its last seen mtime and size. */
  files(): ReadonlyMap<string, Stamp> {
    return this.stamps
  }

  /** Whether any of the dirs could be read at the last sweep. */
  readable(): boolean {
    return this.dirsReadable
  }

  start(): void {
    if (this.watcher || this.closed) return
    this.watcher = watchTrees(
      this.o.dirs,
      (p) => {
        for (const dir of this.o.dirs) {
          const target = classify(dir, p)
          if (target === null) continue
          // A session file: its stamp follows (an add or a removal shows in the index at once).
          if (target === p) void this.check(p, true)
          else this.mark(target)
          return
        }
      },
      { depth: 1, label: 'chat-watch' },
    )
    this.indexed = this.sweep(false)
    const every = (ms: number, fn: () => Promise<void>, key: 'poll' | 'warm' | 'sweep'): void => {
      const t = setInterval(() => {
        if (this.busy[key] || this.closed) return
        this.busy[key] = true
        void fn().finally(() => (this.busy[key] = false))
      }, ms)
      t.unref?.()
      this.timers.push(t)
    }
    every(this.pollMs, () => this.pollHot(), 'poll')
    every(this.warmPollMs, () => this.pollWarm(), 'warm')
    every(this.sweepMs, () => this.sweep(true), 'sweep')
  }

  async close(): Promise<void> {
    this.closed = true
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    clearTimeout(this.flushTimer ?? undefined)
    this.flushTimer = null
    this.pending.clear()
    this.cbs.clear()
    this.watcher?.close()
    this.watcher = null
  }

  private mark(file: string): void {
    if (this.closed) return
    this.pending.add(file)
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      if (this.closed || this.pending.size === 0) return
      const files = [...this.pending]
      this.pending.clear()
      for (const cb of [...this.cbs]) {
        try {
          cb(files)
        } catch (e) {
          console.error('[chat-watch] listener failed:', (e as Error).message)
        }
      }
    }, this.debounceMs)
  }

  /** Re-stats `f`; reports it when it changed, appeared or went away (or always, for an fs event). */
  private async check(f: string, event = false): Promise<void> {
    const st = await stampOf(f)
    if (this.closed) return
    const prev = this.stamps.get(f)
    if (!st) {
      if (prev) this.stamps.delete(f)
      if (prev || event) this.mark(f)
      return
    }
    this.stamps.set(f, st)
    if (event || !prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) this.mark(f)
  }

  /**
   * A session's subagent folder changes (`.md` written, transcript added) bump its own mtime. FSEvents
   * can miss those, and the session file itself is quiet while its subagents work, so the folder is
   * polled too: a chip must not wait for the next unrelated change to read done.
   */
  private async checkFolder(f: string): Promise<void> {
    const dir = f.replace(/\.jsonl$/, '')
    if (dir === f) return
    const mtimeMs = await dirMtime(dir)
    if (this.closed) return
    const prev = this.folders.get(dir)
    if (mtimeMs === null) {
      if (prev !== undefined) {
        this.folders.delete(dir)
        this.mark(dir)
      }
      return
    }
    this.folders.set(dir, mtimeMs)
    // First sight is the baseline; only a later change is news.
    if (prev !== undefined && prev !== mtimeMs) this.mark(dir)
  }

  /** Live files and files written within `recentMs`: a handful, stat'd often. */
  private async pollHot(): Promise<void> {
    const t = this.now()
    const live = this.o.liveFiles?.() ?? null
    const hot: string[] = []
    for (const [f, st] of this.stamps) if (t - st.mtimeMs < this.recentMs) hot.push(f)
    if (live)
      for (const f of live)
        if (!this.stamps.has(f) || t - this.stamps.get(f)!.mtimeMs >= this.recentMs) hot.push(f)
    await Promise.all(hot.map((f) => this.check(f)))
  }

  /**
   * Sessions active within `warmMs`: the file of one past `recentMs` (an idle session resuming is
   * news within a second, not at the next sweep) and its subagent folder (subagents may still run).
   */
  private async pollWarm(): Promise<void> {
    const t = this.now()
    const work: Promise<void>[] = []
    for (const [f, st] of this.stamps) {
      const dir = f.slice(0, -'.jsonl'.length)
      const folder = this.folders.get(dir)
      const age = t - st.mtimeMs
      if (age < this.warmMs || (folder !== undefined && t - folder < this.warmMs)) {
        work.push(this.checkFolder(f))
        // A recent file is pollHot's.
        if (age >= this.recentMs) work.push(this.check(f))
      }
    }
    await Promise.all(work)
  }

  /**
   * Lists every dir and stats every session file and its folder, a batch at a time. The first one
   * builds the index quietly; later ones report adds, removals and changes the rest missed.
   */
  private async sweep(report: boolean): Promise<void> {
    const present: string[] = []
    let readable = false
    for (const dir of this.o.dirs) {
      try {
        for (const n of await fs.promises.readdir(dir)) {
          if (n.endsWith('.jsonl')) present.push(path.join(dir, n))
        }
        readable = true
      } catch {
        // a missing store: nothing to watch yet
      }
    }
    if (this.closed) return
    this.dirsReadable = readable
    const seen = new Set(present)
    for (const f of this.stamps.keys()) if (!seen.has(f)) present.push(f)
    for (let i = 0; i < present.length; i += SWEEP_BATCH) {
      await Promise.all(
        present.slice(i, i + SWEEP_BATCH).map(async (f) => {
          if (report) {
            await Promise.all([this.check(f), this.checkFolder(f)])
            return
          }
          const [st, folder] = await Promise.all([stampOf(f), dirMtime(f.replace(/\.jsonl$/, ''))])
          // An fs event may have filled it in meanwhile; the newer read wins.
          if (st && !this.stamps.has(f)) this.stamps.set(f, st)
          if (folder !== null) this.folders.set(f.replace(/\.jsonl$/, ''), folder)
        }),
      )
      if (this.closed) return
    }
  }
}
