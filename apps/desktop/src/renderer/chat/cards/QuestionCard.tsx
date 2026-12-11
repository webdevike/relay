import { useCallback, useRef, useState } from 'react'
import { ActionIcon, Button, TextInput } from '@mantine/core'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconX,
} from '@tabler/icons-react'
import {
  cardComplete,
  pickOption,
  questionCardState,
  recommendedLabel,
  stepPage,
  typeAnswer,
  type CardQuestion,
  type QuestionCardState,
  type QuestionCardStep,
} from '@evaos/chat-core/question-card'
import { Tooltip } from '../../ui/Tooltip'
import { useCardAnswer } from '../reply/reply-store'

/**
 * The question card: every question waiting on Isaac (an open ask of an assistant's thread, a
 * session's blocked `ask` or `select`) in one look. A header line (a short label, the page count and
 * arrows when there are several questions, dismiss and collapse), the question as the lead, its
 * answers as full-width rows (the recommended one marked, multi-choice where the question says so),
 * and a typed answer under them. The composer's send answers the shown page too while the card is
 * open (`useCardAnswer`). Page rules: `@evaos/chat-core/question-card`.
 */
export function QuestionCard({
  paneId,
  head,
  questions,
  free,
  note = null,
  onSend,
  dismissLabel,
  onDismiss,
  onClose,
  onSource = null,
}: {
  paneId: string
  /** The header line when a question has no header of its own: never the question itself. */
  head: string
  questions: readonly CardQuestion[]
  /** Typed answers are taken (the field, and the composer as "Other"). */
  free: boolean
  /** A quiet line under the question (what a session goes with unless Isaac says otherwise). */
  note?: string | null
  /** Every page has its answer: send it. False (or a failed promise) re-arms the card. */
  onSend: (state: QuestionCardState) => void | Promise<boolean>
  dismissLabel: string
  onDismiss: () => void
  /** Collapse: the card closes, the question stays open. */
  onClose: () => void
  /** The header's label brings the asking message into view. */
  onSource?: (() => void) | null
}) {
  const [state, setState] = useState(() => questionCardState(questions))
  const [text, setText] = useState('')
  const sent = useRef(false)
  const n = questions.length
  const q = questions[state.page]!
  const picks = state.picks[state.page] ?? []
  const typed = state.typed[state.page] ?? ''
  const recommended = recommendedLabel(q)

  const send = (s: QuestionCardState): void => {
    if (sent.current) return
    sent.current = true
    void Promise.resolve(onSend(s)).then((ok) => {
      if (ok === false) sent.current = false
    })
  }
  const apply = (step: QuestionCardStep): void => {
    if (sent.current) return
    setState(step.state)
    if (step.send) send(step.state)
  }
  const typeIn = (value: string): void => {
    if (value.trim() === '') return
    apply(typeAnswer(questions, state, value))
    setText('')
  }
  // The composer's send while this card is open: the shown page's typed answer.
  const latest = useRef(typeIn)
  latest.current = typeIn
  const fromComposer = useCallback((value: string) => latest.current(value), [])
  useCardAnswer(paneId, free ? fromComposer : null)

  const dismiss = (): void => {
    if (sent.current) return
    sent.current = true
    onDismiss()
  }

  return (
    <div className="eva-qcard" data-testid="question-card">
      <div className="eva-stack-head">
        {onSource ? (
          <button
            type="button"
            className="eva-stack-title eva-qcard-src"
            data-testid="card-stack-title"
            title="Show message"
            onClick={onSource}
          >
            {q.header ?? head}
          </button>
        ) : (
          <span className="eva-stack-title" data-testid="card-stack-title">
            {q.header ?? head}
          </span>
        )}
        {n > 1 ? (
          <>
            <span className="eva-qcard-count" data-testid="question-card-count">
              {state.page + 1} of {n}
            </span>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              aria-label="Previous question"
              disabled={state.page === 0}
              onClick={() => setState(stepPage(questions, state, -1))}
            >
              <IconChevronLeft size={14} />
            </ActionIcon>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              aria-label="Next question"
              disabled={state.page === n - 1}
              onClick={() => setState(stepPage(questions, state, 1))}
            >
              <IconChevronRight size={14} />
            </ActionIcon>
          </>
        ) : null}
        <Tooltip label={dismissLabel} position="top">
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label={dismissLabel}
            data-testid="card-stack-dismiss"
            onClick={dismiss}
          >
            <IconX size={14} />
          </ActionIcon>
        </Tooltip>
        <Tooltip label="Collapse" position="top">
          <ActionIcon
            variant="subtle"
            color="gray"
            size="sm"
            aria-label="Collapse"
            data-testid="card-stack-collapse"
            onClick={onClose}
          >
            <IconChevronDown size={16} />
          </ActionIcon>
        </Tooltip>
      </div>
      <div className="eva-stack-ask" data-kind="ask">
        <div className="eva-qcard-q">{q.question}</div>
        {note === null ? null : <div className="eva-stack-detail">{note}</div>}
        {q.options.length > 0 || typed !== '' ? (
          <div
            key={q.id}
            className="eva-stack-opts"
            role={q.multi ? 'group' : 'radiogroup'}
            aria-label={q.question}
          >
            {q.options.map((o) => {
              const on = picks.includes(o.label)
              return (
                <button
                  key={o.label}
                  type="button"
                  className="eva-stack-opt"
                  role={q.multi ? 'checkbox' : 'radio'}
                  aria-checked={on}
                  data-selected={on || undefined}
                  onClick={() => apply(pickOption(questions, state, o.label))}
                >
                  <span className="eva-stack-opt-line">
                    <span className="eva-stack-opt-label">{o.label}</span>
                    {o.label === recommended ? (
                      <span className="eva-stack-opt-rec">Recommended</span>
                    ) : null}
                    {on ? (
                      <IconCheck size={14} className="eva-stack-opt-check" aria-hidden />
                    ) : null}
                  </span>
                  {o.description ? (
                    <span className="eva-stack-opt-desc">{o.description}</span>
                  ) : null}
                </button>
              )
            })}
            {typed !== '' ? (
              <div className="eva-stack-opt" data-selected data-other>
                <span className="eva-stack-opt-line">
                  <span className="eva-stack-opt-label">{typed}</span>
                  <IconCheck size={14} className="eva-stack-opt-check" aria-hidden />
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        {free ? (
          <TextInput
            mt={10}
            size="sm"
            aria-label="Or type an answer"
            placeholder="Or type an answer"
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                typeIn(text)
              }
            }}
            rightSection={
              <ActionIcon
                size="sm"
                radius="xl"
                disabled={text.trim() === ''}
                onClick={() => typeIn(text)}
                aria-label="Send answer"
              >
                <IconArrowUp size={14} />
              </ActionIcon>
            }
          />
        ) : null}
        {n > 1 || q.multi ? (
          <div className="eva-qcard-foot">
            <Button
              size="xs"
              radius="xl"
              disabled={!cardComplete(state)}
              data-testid="question-card-send"
              onClick={() => send(state)}
            >
              {n > 1 ? `Send ${n} answers` : 'Send answer'}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
