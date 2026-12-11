import type { OpenAsk } from '@evaos/contract'
import { answerText } from '@relay/protocol'
import { resolveAsk } from './asks/asks-store'
import { useWidgetActions } from './widgets/actions'

/**
 * Tap-to-answer buttons under a reply (its `[[replies: ...]]` line). A tap sends the label as
 * Isaac's reply to that bubble through the composer's send, leaving the draft alone: the sent text
 * names `question`, the bubble's question (`[answer to: "..."]`), so his bubble shows it quoted and
 * the agent reads which message it answers. Nothing is sent without a tap. Disabled where the
 * composer could not send either. Under an open `ask` of assistant `agent`'s thread, a tap also
 * closes that ask on the host.
 */
export function ReplyChips({
  replies,
  question,
  ask,
  agent,
}: {
  replies: string[]
  question: string
  ask?: OpenAsk
  agent?: string
}) {
  const { reply, canReply } = useWidgetActions()
  return (
    <div
      className="eva-reply-chips"
      role="group"
      aria-label="Suggested replies"
      data-testid="reply-chips"
    >
      {replies.map((label) => (
        <button
          key={label}
          type="button"
          className="eva-reply-chip"
          disabled={!canReply}
          onClick={() => {
            reply(answerText(label, question, true))
            if (ask !== undefined && agent !== undefined)
              void resolveAsk(agent, ask, 'answered', label)
          }}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
