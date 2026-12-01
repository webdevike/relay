import { useEffect, useState } from 'react'
import { Text } from '@mantine/core'
import { DEFAULT_RELEASE_CADENCE, type TimelineFacts } from '@evaos/contract'
import { TERMINAL_TICKET_STATE_TYPES, TicketsBoard, type TicketBoardFacts } from '@relay/protocol'
import { invoke, on } from '../ipc'
import { openInApp } from '../navigation/open-in-app'
import { ticketPlace } from '../tickets/ticket-place'
import { useAgentsBoard } from './agents-store'
import { ReleaseTimeline } from './timeline/ReleaseTimeline'

interface HostTickets {
  tickets: TicketBoardFacts[]
  /** Why there are none: no host tickets (its fallback line) or the read failed. */
  note: string | null
}

async function readHostTickets(): Promise<HostTickets> {
  const r = await invoke('tickets.board', {})
  if (!r.ok) return { tickets: [], note: r.error.message }
  if (r.value.source === 'fallback') return { tickets: [], note: r.value.message }
  const board = TicketsBoard.safeParse(r.value.board)
  if (!board.success)
    return { tickets: [], note: 'The Mini’s Relay Host sent tickets this app can’t read.' }
  return { tickets: board.data.tickets, note: null }
}

/** The host's synced tickets, read again on every `tickets.changed` (the newest read wins). */
function useHostTickets(): HostTickets | null {
  const [data, setData] = useState<HostTickets | null>(null)
  useEffect(() => {
    let latest = 0
    const load = (): void => {
      const ask = ++latest
      void readHostTickets().then((d) => {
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

/** eCard's release days and cadence, from the Relay Host. */
function useTimelineFacts(): TimelineFacts | null {
  const [facts, setFacts] = useState<TimelineFacts | null>(null)
  useEffect(() => {
    let live = true
    void invoke('timeline.facts', {}).then((r) => {
      if (live)
        setFacts(
          r.ok ? r.value : { releases: null, ...DEFAULT_RELEASE_CADENCE, notes: [r.error.message] },
        )
    })
    return () => {
      live = false
    }
  }, [])
  return facts
}

const openTicket = (key: string): void => openInApp(ticketPlace(key))

/**
 * The Board's Timeline: Isaac's open tickets by release window, on every Mac from the Relay Host:
 * his open Linear issues (the host syncs all of them) and eCard's release days and cadence.
 */
export function BoardTimeline() {
  const host = useHostTickets()
  const facts = useTimelineFacts()
  const viewerId = useAgentsBoard((s) => s.board?.sources.tickets?.viewerId ?? null)
  if (!host || !facts)
    return (
      <div className="eva-ab-loading" data-testid="timeline-loading">
        Reading tickets
      </div>
    )
  const tickets = host.tickets.filter(
    (t) => (!viewerId || t.assignee?.id === viewerId) && !TERMINAL_TICKET_STATE_TYPES[t.state.type],
  )
  const sourceNote = [
    `Your ${tickets.length} open Linear issues, synced by the Relay Host.`,
    ...facts.notes.map((n) => `${n}.`),
  ].join(' ')
  return (
    <div className="rb-timeline-pane">
      {host.note ? (
        <Text size="xs" c="dimmed" className="rb-timeline-note" data-testid="timeline-fallback">
          {host.note}
        </Text>
      ) : null}
      <ReleaseTimeline
        tickets={tickets}
        history={facts.releases}
        releaseDay={facts.releaseDay}
        regressionDay={facts.regressionDay}
        sourceNote={sourceNote}
        onOpen={openTicket}
      />
    </div>
  )
}
