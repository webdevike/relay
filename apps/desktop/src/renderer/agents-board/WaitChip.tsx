import type { MouseEvent } from 'react'
import { ActionIcon, Button, UnstyledButton } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { notifications } from '@mantine/notifications'
import { IconAlertCircle, IconAt, IconCheck } from '@tabler/icons-react'
import { PersonAvatar, stopKeys } from './CardChips'
import type { HandledTarget } from '@relay/protocol'
import { setAttentionHandled } from './agents-store'
import {
  agoLabel,
  mentionTarget,
  needsTarget,
  type CardNeeds,
  type CardWaiting,
} from './board-view'

const TOAST_ID = 'agents-handled'
const TOAST_MS = 6000

function toastFailed(message: string): void {
  notifications.show({ id: TOAST_ID, color: 'red', message })
}

async function handle(target: HandledTarget): Promise<void> {
  const error = await setAttentionHandled(target, false)
  if (error !== null) return toastFailed(`Couldn't mark it as handled: ${error}`)
  notifications.hide(TOAST_ID)
  notifications.show({
    id: TOAST_ID,
    autoClose: TOAST_MS,
    message: (
      <span className="eva-ab-toast">
        <span>Marked as handled</span>
        <Button
          variant="subtle"
          size="compact-sm"
          data-testid="agents-handled-undo"
          onClick={() => {
            notifications.hide(TOAST_ID)
            void setAttentionHandled(target, true).then((e) => {
              if (e !== null) toastFailed(`Couldn't bring it back: ${e}`)
            })
          }}
        >
          Undo
        </Button>
      </span>
    ),
  })
}

type Attention = { waiting: CardWaiting; now: number } | { needs: CardNeeds; ticketKey: string }

/** Opens the relevant discussion or ticket; the adjacent check is a separate Relay-only action. */
export function WaitChip({ attention, onOpen }: { attention: Attention; onOpen: () => void }) {
  const waiting = 'waiting' in attention ? attention.waiting : null
  const target =
    'waiting' in attention
      ? mentionTarget(attention.waiting)
      : needsTarget(attention.ticketKey, attention.needs)
  const more = waiting && waiting.count > 1 ? ` (${waiting.count} waiting)` : ''
  const label =
    'waiting' in attention
      ? `${attention.waiting.author.name}: ${attention.waiting.excerpt}${more}`
      : attention.needs.text
  return (
    <span className="eva-ab-wait" data-testid={waiting ? 'agents-wait' : 'agents-needs'}>
      <Tooltip label={label} openDelay={300} multiline maw={320}>
        <UnstyledButton
          className="eva-ab-wait-open"
          onKeyDown={stopKeys}
          onClick={(e: MouseEvent) => {
            e.stopPropagation()
            onOpen()
          }}
          data-testid="agents-wait-open"
        >
          {'waiting' in attention ? (
            <>
              <IconAt size={12} stroke={2} aria-hidden />
              <span>Waiting on you</span>
              <PersonAvatar person={attention.waiting.author} size={14} />
              <span className="eva-ab-wait-who">
                {attention.waiting.author.name.trim().split(/\s+/)[0]} ·{' '}
                {agoLabel(attention.waiting.at, attention.now)}
              </span>
            </>
          ) : (
            <>
              <IconAlertCircle size={12} stroke={2} aria-hidden />
              <span>Needs you</span>
            </>
          )}
        </UnstyledButton>
      </Tooltip>
      <Tooltip label="Mark as handled" openDelay={300}>
        <ActionIcon
          variant="subtle"
          color="gray"
          size={20}
          className="eva-ab-wait-done"
          aria-label="Mark as handled"
          data-testid="agents-wait-handled"
          onKeyDown={stopKeys}
          onClick={(e: MouseEvent) => {
            e.stopPropagation()
            void handle(target)
          }}
        >
          <IconCheck size={13} stroke={2} />
        </ActionIcon>
      </Tooltip>
    </span>
  )
}
