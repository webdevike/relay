import { useEffect, useState } from 'react'
import { Text } from '@mantine/core'
import { TicketsBoard, TicketsStatus, type TicketBoardFacts } from '@relay/protocol'
import { invoke, on } from '../ipc'
import { openPlace } from '../navigation/navigate'
import { openInApp } from '../navigation/open-in-app'
import { ticketPlace } from '../tickets/ticket-place'
import { useAgentsBoard } from './agents-store'
import { TimelineView } from './timeline/TimelineView'

interface TimelineTickets {
  tickets: TicketBoardFacts[]
  /** Why there is nothing to plan: no host tickets (its fallback line) or the read failed. */
  note: string | null
  canReplan: boolean
  replanInstructions: boolean
}

async function readTickets(): Promise<TimelineTickets> {
  const r = await invoke('tickets.board', {})
  if (!r.ok) {
    return { tickets: [], note: r.error.message, canReplan: false, replanInstructions: false }
  }
  if (r.value.source === 'fallback') {
    return { tickets: [], note: r.value.message, canReplan: false, replanInstructions: false }
  }
  const board = TicketsBoard.safeParse(r.value.board)
  const status = TicketsStatus.safeParse(r.value.status)
  if (!board.success || !status.success)
    return {
      tickets: [],
      note: 'The Mini’s Relay Host sent tickets this app can’t read.',
      canReplan: false,
      replanInstructions: false,
    }
  return {
    tickets: board.data.tickets,
    note: null,
    canReplan: status.data.features.replanInstructions !== false,
    replanInstructions: status.data.features.replanInstructions === true,
  }
}

/** The host's synced tickets, read again on every `tickets.changed` (the newest read wins). */
function useTimelineTickets(): TimelineTickets | null {
  const [data, setData] = useState<TimelineTickets | null>(null)
  useEffect(() => {
    let latest = 0
    const load = (): void => {
      const ask = ++latest
      void readTickets().then((d) => {
        if (ask === latest) setData(d)
      })
    }
    load()
    const off = on('tickets.changed', load)
    return () => {
      latest = -1
      off()
    }
  }, [])
  return data
}

/**
 * The Board's Timeline view over the host's synced tickets. Without host sync (fallback) it shows
 * why, and the chart only reads: no drafts, no Apply, no re-plan.
 */
export function BoardTimeline() {
  const data = useTimelineTickets()
  const source = useAgentsBoard((s) => s.board?.sources.tickets)
  if (!data)
    return (
      <div className="eva-ab-loading" data-testid="timeline-loading">
        Reading tickets
      </div>
    )
  return (
    <div className="rb-timeline-pane">
      {data.note ? (
        <Text size="xs" c="dimmed" className="rb-timeline-note" data-testid="timeline-fallback">
          {data.note}
        </Text>
      ) : null}
      <TimelineView
        tickets={data.tickets}
        onOpen={(key, keepTimeline) => {
          const place = ticketPlace(key)
          if (keepTimeline) openInApp(place)
          else openPlace(place)
        }}
        canWrite={data.note === null && source?.writes === true && Boolean(source.viewerId)}
        replanEnabled={data.canReplan}
        replanInstructions={data.replanInstructions}
        readOnly={data.note !== null}
      />
    </div>
  )
}
