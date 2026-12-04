// The Activity header after the board prototype: "Activity", Subscribe/Unsubscribe (the host
// gate's `subscribe` write, shown only when the gate is open) and the ticket's people as an avatar
// stack; then the "created the issue" event that opens the activity.
import { useState } from 'react'
import { UnstyledButton } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { notifications } from '@mantine/notifications'
import type { TicketDetail } from '@relay/protocol'
import { PersonAvatar } from '../agents-board/CardChips'
import { agoPhrase } from '../reviews/review-model'
import { MutationNotice } from './Composer'
import type { Person } from './activity-model'
import type { TicketData } from './ticket-data'
import { useTicketMutation } from './use-mutation'

/** How many of the ticket's people the header stacks before "+n". */
const STACK = 4

function SubscribeToggle({ data, detail }: { data: TicketData; detail: TicketDetail }) {
  const [on, setOn] = useState<boolean | null>(null)
  const subscribed = on ?? detail.subscribed
  const write = useTicketMutation(data.me.linearViewerId, () => {
    notifications.show({
      message: subscribed ? `Subscribed to ${detail.key}.` : `Unsubscribed from ${detail.key}.`,
    })
    data.refresh()
  })
  const busy = write.view.kind === 'preparing' || write.view.kind === 'committing'
  const flip = (): void => {
    const next = !subscribed
    setOn(next)
    write.run({ kind: 'subscribe', issueId: detail.id, on: next })
  }
  return (
    <>
      <UnstyledButton
        className="eva-tk-subscribe"
        onClick={flip}
        disabled={busy}
        aria-pressed={subscribed}
        data-testid="ticket-subscribe"
      >
        {subscribed ? 'Unsubscribe' : 'Subscribe'}
      </UnstyledButton>
      <MutationNotice
        view={write.view}
        onRetry={write.retry}
        onDismiss={() => {
          setOn(null)
          write.cancel()
        }}
      />
    </>
  )
}

function People({ people }: { people: readonly Person[] }) {
  if (people.length === 0) return null
  const more = people.length - STACK
  return (
    <Tooltip label={people.map((p) => p.name).join(', ')} openDelay={300} multiline maw={280}>
      <span className="eva-tk-stack" data-testid="ticket-people">
        {people.slice(0, STACK).map((p) => (
          <PersonAvatar
            key={p.id ?? p.name}
            person={{ name: p.name, avatarUrl: p.avatarUrl ?? null }}
            size={20}
          />
        ))}
        {more > 0 ? <span className="eva-tk-stack-more">+{more}</span> : null}
      </span>
    </Tooltip>
  )
}

export function ActivityHead({
  data,
  detail,
  people,
}: {
  data: TicketData
  detail: TicketDetail
  people: readonly Person[]
}) {
  return (
    <div className="eva-tk-acthead">
      <h3 className="eva-tk-activity-head">Activity</h3>
      <span className="eva-tk-spacer" />
      {data.writeMode === 'gate' ? <SubscribeToggle data={data} detail={detail} /> : null}
      <People people={people} />
    </div>
  )
}

/** "<creator> created the issue · <when>": the first event of the activity. */
export function CreatedEvent({ detail, now }: { detail: TicketDetail; now: number }) {
  const who = detail.creator
  return (
    <div className="eva-tk-ev" data-testid="ticket-created">
      {who ? <PersonAvatar person={who} size={16} /> : null}
      <span>
        <b>{who?.name ?? 'Someone'}</b> created the issue
      </span>
      <span className="eva-tk-dim">· {agoPhrase(detail.createdAt, now)}</span>
    </div>
  )
}
