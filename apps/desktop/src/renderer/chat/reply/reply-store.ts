import { createStore } from 'zustand/vanilla'
import { useStore } from 'zustand'
import { useEffect } from 'react'
import type { OpenAsk } from '@evaos/contract'

/**
 * What Isaac is replying to in a chat pane, at most one thing: a message (its preview shows in the
 * composer, its row is highlighted, and his next send names it: `[answer to: "<question>"] words`)
 * or an open question card (it sits where the preview would, over the composer; its asking row, when
 * it has one, is highlighted, and what he types in the composer answers it as "Other").
 */
export type ReplyTarget =
  | {
      kind: 'message'
      /** The row's message id. */
      id: string
      /** The 1-2 lines the composer shows: the message's question when it asks one. */
      preview: string
      /** What the sent turn's tag names: the open ask's question, else the preview. */
      question: string
      /** The open ask the row carries: answered by the send. */
      ask: OpenAsk | null
    }
  | {
      kind: 'card'
      /** The card's id (`stack-cards.ts`). */
      id: string
      /** The row that asked it, highlighted while the card is open. */
      messageId: string | null
    }

const replyStore = createStore<{ targets: Record<string, ReplyTarget> }>(() => ({ targets: {} }))

export function setReplyTarget(paneId: string, target: ReplyTarget | null): void {
  replyStore.setState((s) => {
    const { [paneId]: _gone, ...rest } = s.targets
    return { targets: target === null ? rest : { ...rest, [paneId]: target } }
  })
}

export function replyTargetOf(paneId: string): ReplyTarget | null {
  return replyStore.getState().targets[paneId] ?? null
}

declare global {
  interface Window {
    /** e2e and look checks: set a pane's reply target without the clicks that lead to it. */
    __relayReply?: { set: typeof setReplyTarget }
  }
}
window.__relayReply = { set: setReplyTarget }

export function useReplyTarget(paneId: string): ReplyTarget | null {
  return useStore(replyStore, (s) => s.targets[paneId] ?? null)
}

/** The row a pane's reply target highlights: the message, or the open card's asking row. */
export function useReplyRow(paneId: string): string | null {
  return useStore(replyStore, (s) => {
    const t = s.targets[paneId]
    return t === undefined ? null : t.kind === 'message' ? t.id : t.messageId
  })
}

const cardAnswers = new Map<string, (text: string) => void>()

/**
 * While mounted, the open card of `paneId` takes the composer's send as its typed answer ("Other");
 * `answer` null: the card takes no typed answer and the composer sends as usual.
 */
export function useCardAnswer(paneId: string, answer: ((text: string) => void) | null): void {
  useEffect(() => {
    if (answer === null) return
    cardAnswers.set(paneId, answer)
    return () => {
      if (cardAnswers.get(paneId) === answer) cardAnswers.delete(paneId)
    }
  }, [paneId, answer])
}

/** The open card's typed-answer taker for `paneId`, when one is open and takes typed answers. */
export function cardAnswerOf(paneId: string): ((text: string) => void) | null {
  return cardAnswers.get(paneId) ?? null
}
