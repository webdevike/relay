import { useEffect, useMemo, useState } from 'react'
import { Text } from '@mantine/core'
import { DEFAULT_RELEASE_CADENCE, type TimelineFacts } from '@evaos/contract'
import { TERMINAL_TICKET_STATE_TYPES, TicketsBoard, type TicketBoardFacts } from '@relay/protocol'
import { invoke, on } from '../ipc'
import { openInApp } from '../navigation/open-in-app'
import { openLink } from '../navigation/open-link'
import { ticketPlace } from '../tickets/ticket-place'
import { useAgentsBoard } from './agents-store'
import { ReleaseTimeline } from './timeline/ReleaseTimeline'
import { buildTimeline, type LaneInputs } from './timeline/release-lanes'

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

const pad = (n: number): string => String(n).padStart(2, '0')
const localDay = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** eCard's release days and cadence from the Relay Host, and Isaac's shipped work. */
function useTimelineFacts(): TimelineFacts | null {
  const [facts, setFacts] = useState<TimelineFacts | null>(null)
  useEffect(() => {
    let live = true
    void invoke('timeline.facts', {}).then((r) => {
      if (!live) return
      setFacts(
        r.ok
          ? r.value
          : {
              releases: null,
              ...DEFAULT_RELEASE_CADENCE,
              since: localDay(new Date(Date.now() - 49 * 86_400_000)),
              storefrontDeploys: null,
              prs: null,
              notes: [r.error.message],
            },
      )
    })
    return () => {
      live = false
    }
  }, [])
  return facts
}

interface TimelineData {
  inputs: LaneInputs
  /** Where the data comes from and what couldn't be read. */
  sourceNote: string
  /** Why the host has no tickets. */
  hostNote: string | null
}

/**
 * Everything the Timeline shows, from one place: Isaac's open Linear issues (the Relay Host syncs
 * all of them), eCard's release days and cadence (the host) and his shipped work
 * (`timeline.facts`).
 */
function useTimelineData(): TimelineData | null {
  const host = useHostTickets()
  const facts = useTimelineFacts()
  const viewerId = useAgentsBoard((s) => s.board?.sources.tickets?.viewerId ?? null)
  const [today] = useState(() => localDay(new Date()))
  return useMemo(() => {
    if (!host || !facts) return null
    const tickets = host.tickets.filter(
      (t) =>
        (!viewerId || t.assignee?.id === viewerId) && !TERMINAL_TICKET_STATE_TYPES[t.state.type],
    )
    const sourceNote = [
      `Your ${tickets.length} open Linear issues, synced by the Relay Host.`,
      ...facts.notes.map((n) => `${n}.`),
    ].join(' ')
    return {
      inputs: {
        today,
        releases: facts.releases,
        releaseDay: facts.releaseDay,
        regressionDay: facts.regressionDay,
        storefrontDeploys: facts.storefrontDeploys,
        prs: facts.prs,
        since: facts.since,
        tickets,
      },
      sourceNote,
      hostNote: host.note,
    }
  }, [host, facts, viewerId, today])
}

const openTicket = (key: string): void => openInApp(ticketPlace(key))

/** The Board's Timeline: Isaac's work by release, shipped and upcoming. */
export function BoardTimeline() {
  const data = useTimelineData()
  const timeline = useMemo(() => (data ? buildTimeline(data.inputs) : null), [data])
  if (!data || !timeline)
    return (
      <div className="eva-ab-loading" data-testid="timeline-loading">
        Reading tickets
      </div>
    )
  return (
    <div className="rb-timeline-pane">
      {data.hostNote ? (
        <Text size="xs" c="dimmed" className="rb-timeline-note" data-testid="timeline-fallback">
          {data.hostNote}
        </Text>
      ) : null}
      <ReleaseTimeline
        timeline={timeline}
        sourceNote={data.sourceNote}
        onOpenTicket={openTicket}
        onOpenLink={openLink}
      />
    </div>
  )
}
