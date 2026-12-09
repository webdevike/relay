import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { HighlightRange, PresenceAgent, PresenceFocus, PresenceRange } from '@evaos/contract'
import { invoke, on } from '../ipc'

// Who else is in the Files editor: agents whose writes just landed in an open file (a labeled
// caret and a highlight on the lines they changed, fading AGENT_LINGER_MS after their last edit,
// like an agent's cursor on a canvas), and where Isaac's caret is, here and on his other devices
// (agents read it through `describe`).

/** How long an agent's caret and highlight stay after its last edit. */
export const AGENT_LINGER_MS = 3000
/** The fade at the end of that, matched by files.css. */
export const AGENT_FADE_MS = 600
/** Isaac's caret goes to the host at most this often. */
const CARET_THROTTLE_MS = 250

export interface AgentMark {
  agent: PresenceAgent
  /** Buffer lines the edit changed, 1-based inclusive. */
  ranges: PresenceRange[]
  caret: { line: number; column: number }
  intent?: string
  /** Set for the last AGENT_FADE_MS before the mark goes. */
  fading: boolean
  /** Bumped per edit so the editor redraws a repeated one. */
  seq: number
}

/** Lines an agent points Isaac at (files.highlight): they stay until replaced, cleared or edited away. */
export interface AgentHighlight {
  agent: PresenceAgent
  /** Buffer lines, kept in step with edits above them; `id` names one for dismissing. */
  ranges: Array<HighlightRange & { id: number }>
}

export interface EditorFocus {
  root: string
  path: string
  caret: { line: number; column: number }
  selection?: { start: { line: number; column: number }; end: { line: number; column: number } }
  selectedText?: string
}

interface PresenceState {
  /** By tab key (`root\0path`), one mark per agent name. */
  marks: Record<string, AgentMark[]>
  /** Isaac's caret in this window's editor, with when it last moved. */
  local: (EditorFocus & { at: number }) | null
  /** Isaac's caret on his other devices, newest first, as the host relays it. */
  remote: PresenceFocus[]
  /** By tab key (`root\0path`), one set per agent name. */
  highlights: Record<string, AgentHighlight[]>
}

export const presenceStore = createStore<PresenceState>(() => ({
  marks: {},
  local: null,
  remote: [],
  highlights: {},
}))

export const markKey = (root: string, path: string): string => `${root}\0${path}`

export function useMarks(root: string, path: string): AgentMark[] | undefined {
  return useStore(presenceStore, (s) => s.marks[markKey(root, path)])
}

export function useHighlights(root: string, path: string): AgentHighlight[] | undefined {
  return useStore(presenceStore, (s) => s.highlights[markKey(root, path)])
}

/** Changes the highlights of tab `key`; an empty list drops the key. */
function putHighlights(key: string, fn: (hs: AgentHighlight[]) => AgentHighlight[]): void {
  presenceStore.setState((s) => {
    const before = s.highlights[key] ?? []
    const next = fn(before)
    if (next.length === before.length && next.every((h, i) => h === before[i])) return s
    const rest = { ...s.highlights }
    if (next.length === 0) delete rest[key]
    else rest[key] = next
    return { highlights: rest }
  })
}

let rangeSeq = 0

/** `agent` points at `ranges` in a file, replacing what it pointed at there before. */
export function setHighlights(
  root: string,
  path: string,
  agent: PresenceAgent,
  ranges: readonly HighlightRange[],
): void {
  const mine: AgentHighlight = { agent, ranges: ranges.map((r) => ({ ...r, id: ++rangeSeq })) }
  putHighlights(markKey(root, path), (hs) => [
    ...hs.filter((h) => h.agent.name !== agent.name),
    mine,
  ])
}

/** Drops `agent`'s highlights on the file at absolute path `abs`, else everywhere; answers how many files lost some. */
export function clearHighlights(agent: string, abs?: string): number {
  let files = 0
  for (const [key, hs] of Object.entries(presenceStore.getState().highlights)) {
    const [root, path] = key.split('\0') as [string, string]
    if (abs !== undefined && `${root}/${path}` !== abs) continue
    if (!hs.some((h) => h.agent.name === agent)) continue
    files++
    putHighlights(key, (now) => now.filter((h) => h.agent.name !== agent))
  }
  return files
}

/** Isaac dismissed one highlighted range. */
export function dismissHighlight(root: string, path: string, id: number): void {
  putHighlights(markKey(root, path), (hs) =>
    hs
      .map((h) => ({ ...h, ranges: h.ranges.filter((r) => r.id !== id) }))
      .filter((h) => h.ranges.length > 0),
  )
}

/** One buffer change in the lines it replaced (before the edit), as Monaco reports it. */
export interface LineChange {
  startLine: number
  endLine: number
  /** Lines added minus lines removed. */
  delta: number
}

/**
 * Keeps the highlighted lines of tab `key` on the code they point at after a buffer edit: lines
 * below a change move with it. A change touching a range drops it when Isaac made it (`byIsaac`);
 * one the app made (an agent's write, a disk reload, which replaces every line) leaves it be.
 * `changes` are in the buffer's lines before the edit.
 */
export function editHighlights(
  key: string,
  changes: readonly LineChange[],
  byIsaac: boolean,
): void {
  if (!presenceStore.getState().highlights[key]) return
  // Bottom up, so each change's lines are still the ones it names.
  const order = [...changes].sort((a, b) => b.startLine - a.startLine)
  putHighlights(key, (hs) =>
    hs
      .map((h) => {
        let moved = false
        const ranges = h.ranges.flatMap((r) => {
          let { startLine, endLine } = r
          for (const c of order) {
            if (c.endLine < startLine) {
              startLine += c.delta
              endLine += c.delta
            } else if (c.startLine <= endLine && byIsaac) {
              return []
            }
          }
          if (startLine === r.startLine && endLine === r.endLine) return [r]
          moved = true
          return [{ ...r, startLine: Math.max(1, startLine), endLine: Math.max(1, endLine) }]
        })
        return moved || ranges.length !== h.ranges.length ? { ...h, ranges } : h
      })
      .filter((h) => h.ranges.length > 0),
  )
}

let seq = 0
const timers = new Map<string, number[]>()

/** Shows `agent`'s edit in the tab: its caret and changed lines, gone AGENT_LINGER_MS after its last edit. */
export function markEdit(
  root: string,
  path: string,
  mark: Omit<AgentMark, 'fading' | 'seq'>,
): void {
  const key = markKey(root, path)
  const id = `${key}\0${mark.agent.name}`
  for (const t of timers.get(id) ?? []) window.clearTimeout(t)
  const next: AgentMark = { ...mark, fading: false, seq: ++seq }
  const put = (fn: (marks: AgentMark[]) => AgentMark[]): void =>
    presenceStore.setState((s) => {
      const marks = fn(s.marks[key] ?? [])
      const rest = { ...s.marks }
      if (marks.length === 0) delete rest[key]
      else rest[key] = marks
      return { marks: rest }
    })
  const others = (marks: AgentMark[]): AgentMark[] =>
    marks.filter((m) => m.agent.name !== mark.agent.name)
  put((marks) => [...others(marks), next])
  timers.set(id, [
    window.setTimeout(
      () => put((marks) => marks.map((m) => (m.seq === next.seq ? { ...m, fading: true } : m))),
      AGENT_LINGER_MS - AGENT_FADE_MS,
    ),
    window.setTimeout(() => {
      timers.delete(id)
      put(others)
    }, AGENT_LINGER_MS),
  ])
}

let caretTimer: number | undefined
let pendingFocus: EditorFocus | null = null

/** Isaac's caret moved (or left every file: null); the host hears it at most every CARET_THROTTLE_MS. */
export function setLocalFocus(focus: EditorFocus | null): void {
  presenceStore.setState({ local: focus === null ? null : { ...focus, at: Date.now() } })
  pendingFocus = focus
  if (caretTimer !== undefined) return
  void invoke('files.presence.caret', { focus })
  caretTimer = window.setTimeout(() => {
    caretTimer = undefined
    if (pendingFocus !== focus) void invoke('files.presence.caret', { focus: pendingFocus })
  }, CARET_THROTTLE_MS)
}

/**
 * Where Isaac is working in a file, for `describe`: the newest of this window's caret and his
 * other devices' (from the host). `file` is absolute; `device` is null for this window.
 */
export function editorFocus(): {
  file: string
  line: number
  column: number
  selection: EditorFocus['selection'] | null
  selectedText: string | null
  device: string | null
  at: number
} | null {
  const { local, remote } = presenceStore.getState()
  const other = remote[0]
  if (local && (!other || local.at >= other.at)) {
    return {
      file: `${local.root}/${local.path}`,
      line: local.caret.line,
      column: local.caret.column,
      selection: local.selection ?? null,
      selectedText: local.selectedText ?? null,
      device: null,
      at: local.at,
    }
  }
  if (!other) return null
  return {
    file: other.path,
    line: other.caret.line,
    column: other.caret.column,
    selection: other.selection ?? null,
    selectedText: other.selectedText ?? null,
    device: other.deviceName || other.device,
    at: other.at,
  }
}

/** Follows Isaac's caret on his other devices; returns the unsubscribe. */
export function startPresence(): () => void {
  return on('files.presence.focus', ({ focus }) => presenceStore.setState({ remote: focus }))
}

/** Test seam. */
export function resetPresenceForTests(): void {
  for (const ids of timers.values()) for (const t of ids) window.clearTimeout(t)
  timers.clear()
  window.clearTimeout(caretTimer)
  caretTimer = undefined
  pendingFocus = null
  presenceStore.setState({ marks: {}, local: null, remote: [], highlights: {} })
}
