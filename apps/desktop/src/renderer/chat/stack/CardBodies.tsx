import { useState } from 'react'
import { ActionIcon, Button, Textarea, TextInput } from '@mantine/core'
import { IconArrowRight, IconArrowUp } from '@tabler/icons-react'
import type { DialogResponse } from '@evaos/contract'
import { invoke } from '../../ipc'
import { ExtensionUiCard } from '../cards/ExtensionUiCard'
import { QuestionCard } from '../cards/QuestionCard'
import type { AskCard, DialogCard } from './stack-cards'

/**
 * An open ask: what it asks, then its answers (two side by side, more as a list, or a typed answer
 * when it offers none), and a typed answer under the options.
 */
export function AskBody({ card, onAnswer }: { card: AskCard; onAnswer: (reply: string) => void }) {
  const [text, setText] = useState('')
  const replies = card.ask.replies
  const submit = (): void => {
    if (text.trim() !== '') onAnswer(text.trim())
  }
  return (
    <div className="eva-stack-ask" data-kind="ask">
      {card.detail === null ? null : <div className="eva-stack-detail">{card.detail}</div>}
      {replies.length === 2 ? (
        <div className="eva-stack-yn">
          <Button fullWidth onClick={() => onAnswer(replies[0]!)}>
            {replies[0]}
          </Button>
          <Button fullWidth variant="default" onClick={() => onAnswer(replies[1]!)}>
            {replies[1]}
          </Button>
        </div>
      ) : replies.length > 0 ? (
        <div className="eva-stack-opts">
          {replies.map((r) => (
            <button key={r} type="button" className="eva-stack-opt" onClick={() => onAnswer(r)}>
              <span className="eva-stack-opt-label">{r}</span>
            </button>
          ))}
        </div>
      ) : null}
      {replies.length === 0 ? (
        <div>
          <Textarea
            autosize
            minRows={2}
            maxRows={4}
            aria-label="Your answer"
            placeholder="Type your answer"
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
          />
          <Button
            mt={8}
            fullWidth
            disabled={text.trim() === ''}
            onClick={submit}
            rightSection={<IconArrowRight size={16} />}
          >
            Send answer
          </Button>
        </div>
      ) : (
        <TextInput
          mt={10}
          size="sm"
          aria-label="Or type an answer"
          placeholder="Or type an answer"
          value={text}
          onChange={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit()
          }}
          rightSection={
            <ActionIcon
              size="sm"
              radius="xl"
              disabled={text.trim() === ''}
              onClick={submit}
              aria-label="Send answer"
            >
              <IconArrowUp size={14} />
            </ActionIcon>
          }
        />
      )}
    </div>
  )
}

/** The session's question or approval, answered through omp; a refused answer says why under it. */
export function DialogBody({
  paneId,
  card,
  onAnswering,
}: {
  paneId: string
  card: DialogCard
  /** Right before the answer goes out. */
  onAnswering: () => void
}) {
  const [failed, setFailed] = useState<string | null>(null)
  const dialog = card.dialog
  const answer = async (response: DialogResponse): Promise<boolean> => {
    setFailed(null)
    onAnswering()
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
  return (
    <div className="eva-stack-dialog">
      {dialog.kind === 'select' || dialog.kind === 'ask' ? (
        <QuestionCard key={dialog.id} dialog={dialog} titled onAnswer={answer} />
      ) : (
        <ExtensionUiCard key={dialog.id} dialog={dialog} titled onAnswer={answer} />
      )}
      {failed ? (
        <div className="eva-error-banner" role="alert">
          {failed}
        </div>
      ) : null}
    </div>
  )
}
