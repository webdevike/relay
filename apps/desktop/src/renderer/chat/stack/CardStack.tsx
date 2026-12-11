import './stack.css'
import { useEffect, useRef } from 'react'
import type { OpenAsk } from '@evaos/contract'
import { DISMISS_PRIORITY, useDismissable } from '../../hotkeys/dismiss'
import { jumpToAsk } from '../log-jump'
import { setReplyTarget, useReplyTarget } from '../reply/reply-store'
import { AskBody, DialogBody } from './CardBodies'
import type { StackCard } from './stack-cards'

export interface CardStackProps {
  paneId: string
  /** The chat's questions in order (stack-cards.ts). */
  cards: readonly StackCard[]
  onAnswerAsk: (ask: OpenAsk, reply: string) => void
  onDismissAsk: (ask: OpenAsk) => void
}

/** How many questions a card asks (a session's `ask` may hold several). */
const pagesOf = (card: StackCard): number =>
  card.kind === 'dialog' && card.dialog.kind === 'ask' ? card.dialog.questions.length : 1

/**
 * What waits on Isaac, over the composer: a row of badges, one per question (the session's live
 * question, the thread's open asks, `[[replies]]` and ask cards alike). A badge brings its asking
 * message into view and opens its question card as the composer's reply target: the card grows up
 * out of the composer, where a message's reply preview would sit (never both), and its message is
 * highlighted. The badge again, the card's collapse or Esc closes it; the question stays open. A new
 * question from the session opens on its own.
 */
export function CardStack({ paneId, cards, onAnswerAsk, onDismissAsk }: CardStackProps) {
  const target = useReplyTarget(paneId)
  const open = target?.kind === 'card' ? (cards.find((c) => c.id === target.id) ?? null) : null
  // A card that left (answered here or elsewhere, dismissed) stops being the reply target.
  const gone = target?.kind === 'card' && open === null
  useEffect(() => {
    if (gone) setReplyTarget(paneId, null)
  }, [gone, paneId])

  // The session is blocked on a new question: open its card.
  const live = cards[0]?.kind === 'dialog' ? cards[0].id : null
  const seen = useRef<string | null>(null)
  useEffect(() => {
    if (live !== null && live !== seen.current)
      setReplyTarget(paneId, { kind: 'card', id: live, messageId: null })
    seen.current = live
  }, [paneId, live])

  const close = (): void => setReplyTarget(paneId, null)
  // Esc closes the card, after a focused composer (which cancels the reply itself) had its turn.
  useDismissable(DISMISS_PRIORITY.cardStack, close, open !== null)

  const show = (card: StackCard): void => {
    if (open?.id === card.id) return close()
    const row = card.kind === 'ask' ? jumpToAsk(paneId, card.ask) : null
    setReplyTarget(paneId, { kind: 'card', id: card.id, messageId: row })
  }

  return (
    <>
      {cards.length > 0 ? (
        <div
          className="eva-askbar"
          role="group"
          aria-label="Waiting on you"
          data-testid="ask-badges"
        >
          {cards.map((c) => (
            <button
              key={c.id}
              type="button"
              className="eva-ask-badge"
              data-testid="ask-badge"
              data-card-id={c.id}
              data-on={c.id === open?.id || undefined}
              aria-pressed={c.id === open?.id}
              title={c.title}
              onClick={() => show(c)}
            >
              <i className="eva-ask-dot" aria-hidden />
              <span className="eva-ask-label">{c.title}</span>
              {pagesOf(c) > 1 ? <span className="eva-ask-n">· {pagesOf(c)}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {open !== null ? (
        <div
          className="eva-stack"
          data-testid="card-stack"
          data-state="expanded"
          data-front={open.id}
          data-kind={open.kind}
        >
          <div className="eva-stack-card">
            <div className="eva-stack-body">
              {open.kind === 'dialog' ? (
                <DialogBody key={open.id} paneId={paneId} card={open} onClose={close} />
              ) : (
                <AskBody
                  key={open.id}
                  paneId={paneId}
                  card={open}
                  onAnswer={(reply) => {
                    onAnswerAsk(open.ask, reply)
                    close()
                  }}
                  onDismiss={() => {
                    onDismissAsk(open.ask)
                    close()
                  }}
                  onClose={close}
                  onSource={() => void jumpToAsk(paneId, open.ask)}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
