import { useMemo, useState } from 'react'
import { ActionIcon } from '@mantine/core'
import { IconChevronDown } from '@tabler/icons-react'
import type { DialogResponse } from '@evaos/contract'
import {
  askQuestions,
  dialogAnswerOf,
  dialogQuestions,
  pageAnswer,
} from '@evaos/chat-core/question-card'
import { invoke } from '../../ipc'
import { Tooltip } from '../../ui/Tooltip'
import { ExtensionUiCard } from '../cards/ExtensionUiCard'
import { QuestionCard } from '../cards/QuestionCard'
import { askHead, defaultNote, type AskCard, type DialogCard } from './stack-cards'

/** A question card's header line when nothing shorter names it. */
const WAITING = 'Waiting on you'

/** An open ask of the thread as the question card: its answers, or a typed one. */
export function AskBody({
  paneId,
  card,
  onAnswer,
  onDismiss,
  onClose,
  onSource,
}: {
  paneId: string
  card: AskCard
  onAnswer: (reply: string) => void
  onDismiss: () => void
  onClose: () => void
  onSource: () => void
}) {
  const questions = useMemo(() => askQuestions(card.ask), [card.ask])
  return (
    <QuestionCard
      paneId={paneId}
      head={askHead(card.ask, WAITING)}
      questions={questions}
      free
      note={defaultNote(card.ask)}
      onSend={(s) => onAnswer(pageAnswer(s, 0))}
      dismissLabel="Dismiss this question"
      onDismiss={onDismiss}
      onClose={onClose}
      onSource={card.ask.messageId === undefined && card.ask.source !== 'replies' ? null : onSource}
    />
  )
}

/**
 * The session's question or approval, answered through omp; a refused answer says why under it.
 * Once answered the session drops the dialog, and its card with it.
 */
export function DialogBody({
  paneId,
  card,
  onClose,
}: {
  paneId: string
  card: DialogCard
  onClose: () => void
}) {
  const [failed, setFailed] = useState<string | null>(null)
  const dialog = card.dialog
  const answer = async (response: DialogResponse): Promise<boolean> => {
    setFailed(null)
    const r = await invoke('chat.answerUi', { paneId, id: dialog.id, response })
    if (!r.ok) {
      setFailed(r.error.message)
      return false
    }
    if (!r.value.sent) {
      setFailed('This question is no longer waiting for an answer.')
      return false
    }
    return true
  }
  const questions = useMemo(
    () => (dialog.kind === 'select' || dialog.kind === 'ask' ? dialogQuestions(dialog) : []),
    [dialog],
  )
  return (
    <div className="eva-stack-dialog">
      {dialog.kind === 'select' || dialog.kind === 'ask' ? (
        <QuestionCard
          key={dialog.id}
          paneId={paneId}
          head={WAITING}
          questions={questions}
          free={dialog.kind === 'ask'}
          onSend={(s) => answer(dialogAnswerOf(dialog, questions, s))}
          dismissLabel="Skip this question"
          onDismiss={() => void answer({ kind: 'cancel' })}
          onClose={onClose}
        />
      ) : (
        <>
          <div className="eva-stack-head">
            <span className="eva-stack-title" data-testid="card-stack-title">
              {card.title}
            </span>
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
          <div className="eva-stack-ext">
            <ExtensionUiCard key={dialog.id} dialog={dialog} titled onAnswer={answer} />
          </div>
        </>
      )}
      {failed ? (
        <div className="eva-error-banner" role="alert">
          {failed}
        </div>
      ) : null}
    </div>
  )
}
