// What the chat pane shows of a session omp runs outside this app (a terminal, a job, herdr), read
// from its session file and driven through Relay: native chat_view.rs's past chat with the
// replies streaming in, the question card and the `Starting omp in herdr` row.
import { answerSummary, SKIPPED, type DialogAnswer } from '@evaos/chat-core/dialogs'
import { makeMessage, type ChatMessage, type Dialog } from '@evaos/chat-core/message'
import { untagged } from '@evaos/chat-core/session'
import { answerCommand, decideCommand, type RelayCommand, type RelayImage } from '../relay/commands'
import type { LiveRow, RelayApproval, RelayAsk } from '../relay/feed'

export const STARTING_TEXT = 'Starting omp in herdr'
export const MINI_STARTING_TEXT = 'Starting omp on the Mini'
export const STARTING_ROW = 'herdr-starting'
/** The id prefix of a reply shown from Relay before the session file has it (`<prefix>-<bridge id>`). */
export const STREAM_ROW = 'relay-stream'

/** A prompt sent through Relay (or waiting to be), shown until the session file has it. */
export interface SentPrompt {
  row: ChatMessage
  /** How many of the file's prompts had this text when it was sent. */
  baseline: number
  /** Still to send: a new herdr chat's prompt before its omp joined Relay (surface-tagged). */
  queued?: { text: string; images: RelayImage[] }
}

/** A question or tool approval a session is blocked on, as Relay sent it. */
export type Blocker = { kind: 'ask'; ask: RelayAsk } | { kind: 'approval'; approval: RelayApproval }

export interface RemoteView {
  /** The session file's transcript. */
  history: ChatMessage[]
  /** Rows only this app shows until the file moves on: questions answered here. */
  notes: ChatMessage[]
  dialog: Dialog | null
  prompts: readonly SentPrompt[]
  /** The row's text while herdr or the Mini starts omp, or its first prompt waits for omp to join Relay. */
  starting: string | null
  /** The session's conversation as its Relay bridge has it (`takeRows`, `updateRow`), in omp's order. */
  live: readonly LiveRow[]
}

/** How many prompts in `history` read `text`. */
export function promptCount(history: readonly ChatMessage[], text: string): number {
  const key = text.trim()
  return history.filter((m) => m.role === 'user' && m.text.trim() === key).length
}

/**
 * The further along of two versions of one bridge row: a finished one over one still streaming,
 * else the longer text while both stream, else the newer. A stale copy (a subscribe's conversation
 * the host answered after later updates, 2026-12-04) never takes a finished reply back.
 */
function further(old: LiveRow, next: LiveRow): LiveRow {
  const keep =
    old.streaming !== next.streaming
      ? old.streaming
        ? next
        : old
      : next.streaming && next.text.length < old.text.length
        ? old
        : next
  return keep.at === null ? { ...keep, at: old.at ?? next.at } : keep
}

/**
 * `live` with the rows a frame brought: a subscribe's whole conversation (`whole`), in its order,
 * followed by the rows only `live` has (appended since the host read it), or rows appended.
 */
export function takeRows(
  live: readonly LiveRow[],
  rows: readonly LiveRow[],
  whole: boolean,
): LiveRow[] {
  const known = new Map(live.map((r) => [r.id, r]))
  const came = new Map(rows.map((r) => [r.id, r]))
  const merged = rows.map((r) => {
    const old = known.get(r.id)
    return old ? further(old, r) : r
  })
  if (whole) return [...merged, ...live.filter((r) => !came.has(r.id))]
  const byId = new Map(merged.map((r) => [r.id, r]))
  return [...live.map((r) => byId.get(r.id) ?? r), ...merged.filter((r) => !known.has(r.id))]
}

/** `live` after an update of reply `id`'s text; one never announced is added at the end. */
export function updateRow(
  live: readonly LiveRow[],
  id: string,
  text: string,
  streaming: boolean,
): LiveRow[] {
  const ix = live.findIndex((r) => r.id === id)
  if (ix < 0) return [...live, { id, role: 'assistant', text, at: null, streaming }]
  const old = live[ix]!
  const out = live.slice()
  out[ix] = further(old, { ...old, text, streaming })
  return out
}

/** The file has this bridge row: omp's timestamp is the identity both share. */
function filedIn(history: readonly ChatMessage[]): (r: LiveRow) => boolean {
  const keys = new Set<string>()
  for (const m of history) {
    if ((m.role === 'user' || m.role === 'assistant') && m.at !== undefined)
      keys.add(`${m.role} ${m.at}`)
  }
  return (r) => r.at !== null && keys.has(`${r.role} ${r.at}`)
}

/** The rows of `live` after the last one the session file has: what only Relay knows yet. */
export function unfiled(live: readonly LiveRow[], history: readonly ChatMessage[]): LiveRow[] {
  const filed = filedIn(history)
  return live.slice(live.findLastIndex(filed) + 1)
}

/**
 * The rows a session read through Relay shows, in the transcript's own order: its file, then the
 * rows its bridge has and the file does not yet (replies streaming or just finished, and prompts
 * from here omp already took), then the question card and the prompts omp has not taken yet. A
 * reply shows once, by identity: the file's row replaces it, never sits beside it.
 */
export function remoteRows(v: RemoteView): ChatMessage[] {
  const rows = [...v.history, ...v.notes]
  const waiting = [...v.prompts]
  const last = v.history.findLast((m) => m.role === 'assistant')
  for (const r of unfiled(v.live, v.history)) {
    if (r.role === 'user') {
      // A prompt from here omp took: it shows where omp put it, ahead of its reply.
      const text = untagged(r.text).trim()
      const ix = waiting.findIndex((p) => p.row.text.trim() === text)
      if (ix >= 0) rows.push(waiting.splice(ix, 1)[0]!.row)
      continue
    }
    if (r.text === '') continue
    // A reply known only by an update has no timestamp: the file's last reply reading the same has it.
    if (r.at === null && !r.streaming && last?.text.trim() === r.text.trim()) continue
    rows.push(makeMessage(`${STREAM_ROW}-${r.id}`, 'assistant', r.text, { streaming: r.streaming }))
  }
  if (v.dialog) rows.push(makeMessage(dialogRowId(v.dialog.id), 'notice', dialogTitle(v.dialog)))
  for (const p of waiting) rows.push(p.row)
  if (v.starting !== null) rows.push(makeMessage(STARTING_ROW, 'notice', v.starting))
  return rows
}

export function dialogRowId(dialogId: string): string {
  return `dialog-${dialogId}`
}

function dialogTitle(d: Dialog): string {
  return d.kind === 'ask' ? d.questions.map((q) => q.question).join(' / ') : d.title
}

/** The card a blocked session shows: an ask's questions, or an approval to confirm. */
export function blockerDialog(b: Blocker): Dialog {
  if (b.kind === 'ask') {
    return {
      kind: 'ask',
      id: `ask:${b.ask.id}`,
      questions: b.ask.questions.map((q) => ({
        id: q.id,
        question: q.question,
        ...(q.header !== null ? { header: q.header } : {}),
        options: q.options.map((o) =>
          o.description !== null
            ? { label: o.label, description: o.description }
            : { label: o.label },
        ),
        ...(q.recommended !== null ? { recommended: q.recommended } : {}),
        multi: q.multi,
      })),
    }
  }
  const a = b.approval
  const lines = [a.command, a.reason, a.destructive ? `Destructive: ${a.destructive}` : null]
  return {
    kind: 'confirm',
    id: `approval:${a.id}`,
    title: `${a.tool} needs approval`,
    message: lines.filter((l): l is string => l !== null && l !== '').join('\n'),
  }
}

/**
 * The command that answers `b` the way the card was answered, and what its row says after: an
 * ask's picks, typed text or cancel; an approval's confirm (approve) or decline (deny). Null for an
 * answer that does not fit the card.
 */
export function answerFor(
  session: string,
  b: Blocker,
  answer: DialogAnswer,
): { cmd: RelayCommand; summary: string } | null {
  if (b.kind === 'ask') {
    if (answer.kind === 'ask') {
      return {
        cmd: answerCommand(session, b.ask.id, answer.answers),
        summary: answerSummary(answer),
      }
    }
    if (answer.kind === 'cancel') {
      return {
        cmd: { kind: 'agent.ask.cancel', sessionId: session, askId: b.ask.id },
        summary: SKIPPED,
      }
    }
    return null
  }
  const allow = answer.kind === 'confirm' && answer.confirmed
  if (answer.kind !== 'confirm' && answer.kind !== 'cancel') return null
  return {
    cmd: decideCommand(session, b.approval.id, allow),
    summary: allow ? 'Approved' : 'Denied',
  }
}
