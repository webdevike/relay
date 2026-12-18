// `vault.live`: what runs on a ticket now and what it waits for, from the assistants' auto-work
// state (Eva's jobs/astra-auto-work/scripts/lib.ts State: `started[KEY]` the newest session,
// `tickets[KEY]` the scan's watch) and the tail of its live session's transcript. On the Mac with
// the Eva folder both are read from disk; on a thin client auto-work.json is the board's copy of
// the Mini's (vault/board-mirror.ts, through the host's `vault.req board`) and the transcript is
// the chat mirror's (chat/remote-sessions.ts), asked for what it gained on every read.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { VaultLive } from '@evaos/contract'
import { sessionTail } from './live-steps'

/** Bytes of a transcript's end read for its steps (a 6 MB session's last few dozen entries). */
const TAIL_BYTES = 256 * 1024
/** Sessions auto-work runs at once (lib.ts MAX_SESSIONS). */
const MAX_SESSIONS = 3
/** Kickoff states whose session is up (lib.ts Kickoff.state). */
const LIVE: Record<string, true> = { starting: true, running: true, idle: true }

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const ms = (v: unknown): number | null => {
  const t = Date.parse(str(v) ?? '')
  return Number.isFinite(t) ? t : null
}
const short = (v: unknown): string | null => str(v)?.slice(0, 400) ?? null

export interface LiveReader {
  read(key: string): VaultLive
}

/**
 * `evaRoot`: Eva's root, or the thin client's copy of the board's files. `transcript`: the
 * readable copy of a session file (its own path on the Mini, the mirror's on a thin client).
 */
export function createLiveReader(
  evaRoot: string,
  transcript: (file: string) => string | null,
): LiveReader {
  const parsed = new Map<string, { mtimeMs: number; data: Json | null }>()
  const stateOf = (file: string): Json | null => {
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      parsed.delete(file)
      return null
    }
    const hit = parsed.get(file)
    if (hit?.mtimeMs === st.mtimeMs) return hit.data
    let data: Json | null = null
    try {
      const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      data = isObj(v) ? v : null
    } catch {
      // half written: the next read sees it whole
      data = hit?.data ?? null
    }
    parsed.set(file, { mtimeMs: st.mtimeMs, data })
    return data
  }

  const agentsDir = (): string => {
    const eva = path.join(evaRoot, 'work/eva/agents')
    return fs.existsSync(eva) ? eva : path.join(evaRoot, 'work/agents')
  }

  return {
    read(key) {
      const dir = agentsDir()
      let names: string[] = []
      try {
        names = fs.readdirSync(dir).filter((n) => !n.startsWith('.'))
      } catch {
        // no assistants here
      }
      for (const agent of names) {
        const state = stateOf(path.join(dir, agent, 'auto-work.json'))
        if (state === null) continue
        const started = isObj(state.started) ? state.started : {}
        const tickets = isObj(state.tickets) ? state.tickets : {}
        const k = isObj(started[key]) ? started[key] : null
        const w = isObj(tickets[key]) ? tickets[key] : null
        if (k === null && w === null) continue
        const slots = Object.entries(started)
          .filter(([other, s]) => other !== key && isObj(s) && LIVE[str(s.state) ?? ''] === true)
          .map(([other]) => other)
        return {
          agent,
          kickoff: k && kickoffOf(k),
          watch: w && watchOf(w),
          requestedAt: requestOf(path.join(dir, agent, 'auto-work-requests', `${key}.json`)),
          slots: slots.slice(0, 20),
          maxSlots: MAX_SESSIONS,
          session: k && LIVE[str(k.state) ?? ''] === true ? sessionOf(str(k.sessionFile)) : null,
        }
      }
      return {
        agent: null,
        kickoff: null,
        watch: null,
        requestedAt: null,
        slots: [],
        maxSlots: MAX_SESSIONS,
        session: null,
      }
    },
  }

  function sessionOf(file: string | null): VaultLive['session'] {
    if (file === null) return null
    const local = transcript(file)
    if (local === null) return null
    let text: string
    try {
      const fd = fs.openSync(local, 'r')
      try {
        const size = fs.fstatSync(fd).size
        const from = Math.max(0, size - TAIL_BYTES)
        const buf = Buffer.alloc(size - from)
        fs.readSync(fd, buf, 0, buf.length, from)
        text = buf.toString('utf8')
        // A cut first line is no entry.
        if (from > 0) text = text.slice(text.indexOf('\n') + 1)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return null
    }
    return { file, open: local, steps: sessionTail(text) }
  }
}

function kickoffOf(k: Json): NonNullable<VaultLive['kickoff']> {
  return {
    state: str(k.state)?.slice(0, 40) ?? 'unknown',
    phase: str(k.phase)?.slice(0, 40) ?? null,
    at: ms(k.at),
    endedAt: ms(k.endedAt),
    note: short(k.note),
    retries: Array.isArray(k.retries) ? k.retries.length : 0,
    escalatedAt: ms(k.escalatedAt),
    sessionFile: str(k.sessionFile),
  }
}

/** The handed work's kind and a short why (lib.ts Handoff). */
function handoffOf(h: Json): NonNullable<NonNullable<VaultLive['watch']>['handoff']> | null {
  const at = ms(h.at)
  if (at === null) return null
  const consumed = str(h.consumedAt) !== null
  const b = isObj(h.babysit) ? h.babysit : null
  if (b?.kind === 'ci') {
    const failing = Array.isArray(b.failing) ? b.failing.filter(isObj) : []
    const names = failing.map((f) => str(f.name)).filter((n) => n !== null)
    return { kind: 'ci', at, consumed, detail: short(names.join(', ')) }
  }
  if (b?.kind === 'sync') return { kind: 'sync', at, consumed, detail: short(b.base) }
  if (isObj(h.selfReview)) return { kind: 'review', at, consumed, detail: null }
  if (isObj(h.selfQa)) {
    const failures = Array.isArray(h.selfQa.failures) ? h.selfQa.failures.length : 0
    return { kind: 'qa', at, consumed, detail: failures > 0 ? String(failures) : null }
  }
  if (isObj(h.moved)) return { kind: 'moved', at, consumed, detail: null }
  const items = Array.isArray(h.items) ? h.items.length : 0
  if (items > 0) return { kind: 'comments', at, consumed, detail: String(items) }
  return { kind: 'other', at, consumed, detail: short(h.stale) }
}

function watchOf(w: Json): NonNullable<VaultLive['watch']> {
  const ready = isObj(w.ready) ? w.ready : null
  const qaLoops = isObj(w.selfQa) ? Object.entries(w.selfQa).filter(([, l]) => isObj(l)) : []
  // The newest loop: dev after pre-ready.
  const [qaStage, qa] = (qaLoops as Array<[string, Json]>)
    .sort((a, b) => (ms(a[1].startedAt) ?? 0) - (ms(b[1].startedAt) ?? 0))
    .at(-1) ?? [null, null]
  const babysit = isObj(w.babysit) ? w.babysit : null
  const needs = babysit && isObj(babysit.needs) ? short(babysit.needs.question) : null
  return {
    phase: str(w.phase)?.slice(0, 40) ?? 'unwatched',
    pr: str(w.pr),
    review: ready && {
      rounds: typeof ready.rounds === 'number' ? Math.max(0, Math.floor(ready.rounds)) : 0,
      startedAt: ms(ready.reviewStartedAt),
      handed: str(ready.handedHead) !== null && ready.handedHead === ready.reviewHead,
      outcome: str(ready.outcome)?.slice(0, 40) ?? null,
      note: short(ready.note),
    },
    qa:
      qa && qaStage
        ? {
            stage: qaStage.slice(0, 40),
            runs: typeof qa.runs === 'number' ? Math.max(0, Math.floor(qa.runs)) : 0,
            startedAt: ms(qa.runStartedAt),
            handed: str(qa.handedTarget) !== null && qa.handedTarget === qa.target,
            outcome: str(qa.outcome)?.slice(0, 40) ?? null,
            note: short(qa.note),
          }
        : null,
    handoff: isObj(w.handoff) ? handoffOf(w.handoff) : null,
    needs,
    go: isObj(w.go),
    mergedAt: ms(w.mergedNotifiedAt),
    qaHandoffAt: ms(w.qaSessionAt),
  }
}

/** A start Astra asked for (`auto-work-requests/<KEY>.json`): when; null when none waits. */
function requestOf(file: string): number | null {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return (isObj(v) ? ms(v.at) : null) ?? fs.statSync(file).mtimeMs
  } catch {
    return null
  }
}
