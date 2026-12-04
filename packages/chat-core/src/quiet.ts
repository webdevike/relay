import type { ChatMessage } from './message'

/** Eva's whole reply to a background line that needs nothing from Isaac (response format v2). */
export const NOTHING_TO_REPORT = '(nothing to report)'

export function isNothingToReport(text: string): boolean {
  return text.trim() === NOTHING_TO_REPORT
}

const BACKGROUND_LINE = /^\[From .+?'s background jobs\]/
/** A health or install check: a job line the sender tagged `[probe] ` (`eva-thread.ts --agent <id> "[probe] …"`). */
const PROBE_LINE = /^\[From [^\]\n]*'s background jobs\] \[probe\] /

/** Whether `text` is a probe line: it and the agent's answer stay in the transcript for the checker, never in the chat. */
export function isProbeLine(text: string): boolean {
  return PROBE_LINE.test(text)
}

/** Rows a probe turn may hold besides its line: everything the agent produced answering it. */
const PROBE_ANSWER: Partial<Record<string, true>> = { assistant: true, thinking: true, tool: true }

/**
 * `list` without its probe turns: each probe line (a `user` row on Desktop, a `status` row from the
 * host) and the agent's rows answering it, up to the next `user` or `status` row. Other rows inside
 * (a guest card, a notice) stay. Returns `list` itself when it holds no probe.
 */
export function dropProbeTurns<T extends { role: string; text: string }>(list: T[]): T[] {
  let probing = false
  let dropped = false
  const out: T[] = []
  for (const m of list) {
    if (m.role === 'user' || m.role === 'status') probing = isProbeLine(m.text)
    if (probing && (m.role === 'user' || m.role === 'status' || PROBE_ANSWER[m.role])) {
      dropped = true
      continue
    }
    out.push(m)
  }
  return dropped ? out : list
}

/** Roles that are noise in a turn whose only reply is silent; anything else (guest, notice, canvas) is real content. */
const NOISE_ROLES: Partial<Record<ChatMessage['role'], true>> = {
  user: true,
  assistant: true,
  thinking: true,
  tool: true,
}

/**
 * `list` without its quiet replies. A turn (a user row and everything up to the next one) whose
 * only replies are `(nothing to report)` and that holds nothing but its prompt, thinking and tools
 * is background noise, so all of it goes; a background line that got no turn of its own (queued
 * behind another, answered once) goes with the turn that answers it. In any other turn (a real
 * reply, or a guest assistant, notice or canvas row) only the silent reply is dropped. Probe turns
 * (`dropProbeTurns`) go first, whole.
 */
export function dropQuietTurns(all: ChatMessage[]): ChatMessage[] {
  const list = dropProbeTurns(all)
  const out: ChatMessage[] = []
  let turn: ChatMessage[] = []
  /** Reply-less background lines waiting for the turn that answers them. */
  let held: ChatMessage[] = []
  const flush = (last: boolean): void => {
    const replies = turn.filter((m) => m.role === 'assistant')
    if (replies.length === 0) {
      if (!last && turn.length === 1 && BACKGROUND_LINE.test(turn[0]!.text)) held.push(...turn)
      else out.push(...held.splice(0), ...turn)
    } else if (
      replies.every((m) => isNothingToReport(m.text)) &&
      turn.every((m) => NOISE_ROLES[m.role])
    ) {
      held = []
    } else {
      out.push(
        ...held.splice(0),
        ...turn.filter((m) => !(m.role === 'assistant' && isNothingToReport(m.text))),
      )
    }
    turn = []
  }
  for (const m of list) {
    if (m.role === 'user') flush(false)
    turn.push(m)
  }
  flush(true)
  out.push(...held)
  return out.length === list.length ? list : out
}
