// An assistant's thread is one conversation across its contexts: the Relay Host starts a fresh omp
// session at each rollover (jobs/eva-rollover) or restart and keeps the ones before in the thread's
// record, `<relay>/assistants/<id>.json` (`history`, oldest first, and the live `sessionFile`), or for
// a managed lane (the host's own omp child, transcripts under `<relay>/omp-sessions/<id>/<launch>/`)
// `<id>.lane.json`. A chat pane on the live file shows the earlier contexts above it, as the phone does.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'
import { parseSession, type ParsedSession } from '@evaos/chat-core/session'
import type { ChatMessage } from '@evaos/chat-core/message'

/**
 * Rows of earlier contexts a thread shows at most: whole contexts, newest first (a busy day is
 * 1,000 to 2,000 rows), so the pane opens and rereads fast. The newest earlier context always shows.
 */
export const EARLIER_ROWS = 5000

const ThreadRecord = z.object({
  history: z.array(z.string()).default([]),
  sessionFile: z.string().optional(),
})

interface Parsed {
  mtimeMs: number
  size: number
  messages: ChatMessage[]
}

function real(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

export class ThreadHistory {
  private readonly parsed = new Map<string, Parsed>()
  /** The last answer per live file, kept while its contexts are unchanged (rows compare by identity). */
  private readonly answers = new Map<
    string,
    { key: string; files: string[]; rows: ChatMessage[] }
  >()

  /**
   * `relayDir`: the Relay Host's config dir (`~/.config/relay`), null when this Mac has none.
   * `mirrored`: a remote host's managed threads from its mirror (live file first key, earlier launches
   * oldest first), null when there is none.
   */
  constructor(
    private readonly relayDir: string | null,
    private readonly maxRows = EARLIER_ROWS,
    public mirrored: (() => Map<string, string[]>) | null = null,
  ) {}

  /** `file` parsed, with its thread's earlier contexts first when it is an assistant's live session. */
  read(file: string): ParsedSession {
    const parsed = parseSession(fs.readFileSync(file, 'utf8'))
    const earlier = this.earlier(file)
    if (earlier.length === 0) return parsed
    // Ids are omp's entry ids, unique within a file: a clash across files keeps the live row.
    const live = new Set(parsed.messages.map((m) => m.id))
    const kept = earlier.some((m) => live.has(m.id))
      ? earlier.filter((m) => !live.has(m.id))
      : earlier
    return { ...parsed, messages: [...kept, ...parsed.messages] }
  }

  /** The earlier contexts' rows of the thread whose live session is `file`, oldest first; empty for any other file. */
  earlier(file: string): ChatMessage[] {
    const live = real(file)
    const threads = this.threads()
    // A thread that rolled over since leaves its old live file's answer behind.
    for (const shown of [...this.answers.keys()])
      if (!threads.has(shown)) this.answers.delete(shown)
    const history = threads.get(live)
    if (history === undefined) {
      this.evict()
      return []
    }
    const contexts: Array<{ file: string; parsed: Parsed }> = []
    // Every context read, the one past the budget too: kept parsed, so the next read stays cheap.
    const read: string[] = []
    let rows = 0
    for (const f of [...history].reverse()) {
      if (real(f) === live) continue
      const p = this.parse(f)
      if (p === null) continue
      read.push(f)
      if (contexts.length > 0 && rows + p.messages.length > this.maxRows) break
      contexts.unshift({ file: f, parsed: p })
      rows += p.messages.length
    }
    const key = contexts.map((c) => `${c.file}\0${c.parsed.mtimeMs}\0${c.parsed.size}`).join('\n')
    const cached = this.answers.get(live)
    if (cached?.key === key) {
      cached.files = read
      return cached.rows
    }
    const seen = new Set<string>()
    const out: ChatMessage[] = []
    for (const c of contexts)
      for (const m of c.parsed.messages) {
        if (seen.has(m.id)) continue
        seen.add(m.id)
        out.push(m)
      }
    this.answers.set(live, { key, files: read, rows: out })
    this.evict()
    return out
  }

  /**
   * Each assistant thread's earlier contexts (`history`, oldest first) by its live session's real path.
   * A managed lane (`<id>.lane.json` exists) is read from its lane record, whatever a herdr-era
   * `<id>.json` beside it still says; a remote host's managed launches come from the mirror.
   */
  private threads(): Map<string, string[]> {
    const out = new Map<string, string[]>()
    for (const r of this.records().values())
      if (r.sessionFile !== undefined && (!r.managed || r.sessionFile.endsWith('.jsonl')))
        out.set(real(r.sessionFile), r.history)
    for (const [live, history] of this.mirrored?.() ?? []) out.set(real(live), history)
    return out
  }

  /** The thread records on this Mac by assistant id: the lane record for a managed lane, else the herdr-era record. */
  private records(): Map<string, { sessionFile?: string; history: string[]; managed: boolean }> {
    const out = new Map<string, { sessionFile?: string; history: string[]; managed: boolean }>()
    if (this.relayDir === null) return out
    const dir = path.join(this.relayDir, 'assistants')
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      return out
    }
    const read = (name: string): z.infer<typeof ThreadRecord> | null => {
      let raw: unknown
      try {
        raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      } catch {
        return null
      }
      const r = ThreadRecord.safeParse(raw)
      return r.success ? r.data : null
    }
    for (const name of names) {
      // `<id>.lane.json` is a managed lane (the host runs it as its own child); it wins over `<id>.json`.
      const lane = /^([a-z0-9][a-z0-9-]*)\.lane\.json$/.exec(name)
      if (lane === null) continue
      const data = read(name)
      if (data !== null)
        out.set(lane[1] as string, {
          ...(data.sessionFile !== undefined && { sessionFile: data.sessionFile }),
          history: data.history,
          managed: true,
        })
    }
    for (const name of names) {
      // `<id>.json` only: `<id>.asks.json` beside it holds the thread's open asks.
      if (!/^[a-z0-9][a-z0-9_-]*\.json$/.test(name)) continue
      const id = name.slice(0, -'.json'.length)
      if (out.has(id)) continue
      const data = read(name)
      if (data !== null)
        out.set(id, {
          ...(data.sessionFile !== undefined && { sessionFile: data.sessionFile }),
          history: data.history,
          managed: false,
        })
    }
    return out
  }

  /**
   * The real path of `file` when it is a transcript a managed lane's record names (`sessionFile` or
   * `history`) and sits under `<relay config>/omp-sessions`: the one read-only allowlist for a managed
   * assistant's live thread and earlier launches. Null for anything else; it never makes a pane or a resume.
   */
  managedTranscript(file: string): string | null {
    const target = this.insideManaged(file)
    if (target === null || !target.endsWith('.jsonl')) return null
    for (const allowed of this.managedFiles()) if (allowed === target) return target
    return null
  }

  /** The real path of a subagent transcript below the launch folder of an allowlisted managed transcript; else null. */
  managedSubagent(file: string): string | null {
    const target = this.insideManaged(file)
    if (target === null || !target.endsWith('.jsonl')) return null
    for (const allowed of this.managedFiles()) {
      const rel = path.relative(path.dirname(allowed), target)
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && rel.split(path.sep).length >= 2) return target
    }
    return null
  }

  /** The real path of the regular file `file` when it lies under the omp-sessions root; else null. */
  private insideManaged(file: string): string | null {
    if (this.relayDir === null) return null
    try {
      const root = fs.realpathSync(path.join(this.relayDir, 'omp-sessions'))
      const target = fs.realpathSync(file)
      const rel = path.relative(root, target)
      if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.statSync(target).isFile()) return null
      return target
    } catch {
      return null
    }
  }

  /** The live transcript of each managed lane (its record's `sessionFile`) that exists under the omp-sessions root: what a pane on it watches. */
  managedLive(): string[] {
    const out: string[] = []
    for (const r of this.records().values()) {
      if (!r.managed || r.sessionFile === undefined) continue
      const inside = this.insideManaged(r.sessionFile)
      if (inside !== null && inside.endsWith('.jsonl')) out.push(inside)
    }
    return out
  }

  /**
   * Real paths of every transcript a thread record names that lies under the omp-sessions root: the lane
   * record, the herdr-era record (after a backout its history holds the managed era) and each returned
   * tombstone (`<id>.lane.returned-<iso>.json`). Read-only: never a pane's live file, never a resume source.
   */
  private managedFiles(): string[] {
    const out: string[] = []
    const named = (r: { sessionFile?: string; history: string[] }): void => {
      for (const file of [...r.history, ...(r.sessionFile === undefined ? [] : [r.sessionFile])]) {
        const inside = this.insideManaged(file)
        if (inside !== null) out.push(inside)
      }
    }
    for (const r of this.records().values()) named(r)
    for (const r of this.returned()) named(r)
    return out
  }

  /** The returned lane records (`<id>.lane.returned-<iso>.json`, a backout's tombstones) on this Mac, as thread records. */
  private returned(): Array<{ sessionFile?: string; history: string[] }> {
    if (this.relayDir === null) return []
    const dir = path.join(this.relayDir, 'assistants')
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      return []
    }
    const out: Array<{ sessionFile?: string; history: string[] }> = []
    for (const name of names) {
      if (!/^[a-z0-9][a-z0-9-]*\.lane\.returned-.+\.json$/.test(name)) continue
      try {
        const r = ThreadRecord.safeParse(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
        if (r.success)
          out.push({
            history: r.data.history,
            ...(r.data.sessionFile !== undefined && { sessionFile: r.data.sessionFile }),
          })
      } catch {
        // unreadable tombstone: names nothing
      }
    }
    return out
  }

  /** A context's rows, read again only when its file changed; null when it is gone or unreadable. */
  private parse(file: string): Parsed | null {
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch {
      return null
    }
    const cached = this.parsed.get(file)
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached
    let messages: ChatMessage[]
    try {
      messages = parseSession(fs.readFileSync(file, 'utf8')).messages
    } catch {
      return null
    }
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, messages }
    this.parsed.set(file, entry)
    return entry
  }

  /** Forgets the rows of contexts no thread shows any more. */
  private evict(): void {
    const shown = new Set([...this.answers.values()].flatMap((a) => a.files))
    for (const f of [...this.parsed.keys()]) if (!shown.has(f)) this.parsed.delete(f)
  }
}
