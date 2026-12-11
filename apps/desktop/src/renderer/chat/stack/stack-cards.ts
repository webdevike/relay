/**
 * The questions of a chat waiting on Isaac, in order, from the chat's own data (2026-12-04): the
 * question the session is blocked on (its live dialog), then the assistant thread's open asks
 * oldest first. Each is a badge over the composer (`CardStack.tsx`); one opened is the composer's
 * reply target, drawn as the question card. What runs for the chat (worker sessions, subagents,
 * terminals, canvas rooms) is the chip row under the header (chat/strips/WorkerChips). Pure.
 */
import type { OpenAsk } from '@evaos/contract'
import type { Dialog } from '@evaos/chat-core/message'

/** The session's question or approval, answered through `chat.answerUi`. */
export interface DialogCard {
  kind: 'dialog'
  id: string
  title: string
  dialog: Dialog
}

/** An open ask of the assistant's thread. */
export interface AskCard {
  kind: 'ask'
  id: string
  title: string
  ask: OpenAsk
}

export type StackCard = DialogCard | AskCard

export interface StackSources {
  /** The session's live dialog (a dead one gets no card). */
  dialog: Dialog | null
  /** The thread's open asks. */
  asks: readonly OpenAsk[]
}

/** The id a session dialog's card gets. */
export const dialogCardId = (dialogId: string): string => `dialog:${dialogId}`

/** A dialog's title: the question asked, or the request's title. */
export function dialogTitle(d: Dialog): string {
  return d.kind === 'ask' ? (d.questions[0]?.question ?? '') : d.title
}

/**
 * An "ask" card the thread lists for the session's live dialog: a session blocked on omp's ask shows
 * its dialog as `ask:<askId>` (main/chat/remote.ts `blockerDialog`), so the card is not doubled.
 */
export function mirrorsDialog(ask: OpenAsk, dialog: Dialog | null): boolean {
  return (
    dialog !== null &&
    ask.source === 'ask' &&
    ask.askId !== undefined &&
    dialog.id === `ask:${ask.askId}`
  )
}

/** What a session ask does when Isaac does not answer; null when it names no default among its answers. */
export function defaultNote(ask: OpenAsk): string | null {
  return ask.default !== undefined && ask.replies.includes(ask.default)
    ? `Going with ${ask.default} unless you say otherwise.`
    : null
}

/** Words only, lowercase: how a label is told apart from the question it was cut from. */
const wordsOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/**
 * An ask card's header line: its label when that says something the question does not (the
 * reply's `[[ask-label]]`, a session's asker), else `fallback`; the question itself leads the card,
 * never twice.
 */
export function askHead(ask: OpenAsk, fallback: string): string {
  const label = wordsOf(ask.label.replace(/…$/, ''))
  return label === '' || wordsOf(ask.question).includes(label) ? fallback : ask.label
}

export function stackCards(src: StackSources): StackCard[] {
  const cards: StackCard[] = []
  if (src.dialog !== null) {
    cards.push({
      kind: 'dialog',
      id: dialogCardId(src.dialog.id),
      title: dialogTitle(src.dialog),
      dialog: src.dialog,
    })
  }
  for (const ask of [...src.asks].sort((a, b) => a.at - b.at)) {
    if (mirrorsDialog(ask, src.dialog)) continue
    cards.push({ kind: 'ask', id: `ask:${ask.id}`, title: ask.label, ask })
  }
  return cards
}
