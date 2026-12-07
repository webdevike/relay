import './meeting-cards.css'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { MEETING_STAGE_LABEL, meetingCardsFor, meetingClock } from '@relay/protocol'
import { placeOf } from '@evaos/shell-core'
import type { BlockersFile, Recording } from '@evaos/contract'
import { AgentFace } from '../../browser/AgentCaption'
import { agentOf, useAssistants } from '../../assistants/assistants-store'
import { clockLabel } from '../../context/format'
import {
  recordingTitle,
  useMeetings,
  useMeetingsSurface,
  useTicker,
} from '../../meetings/meetings-store'
import { invoke } from '../../ipc'
import { navigateTo } from '../../tabs/tabs-store'
import { openMeetingTab } from '../../tiling/tiling-store'
import { useDismissedIds } from '../status-card/dismissed-cards'
import { StatusCard } from '../status-card/StatusCard'
import {
  blockerRows,
  blockersCardId,
  blockersLine,
  isStandupTitle,
  type BlockerRowView,
} from './blockers-card'

const BLOCKERS_POLL_MS = 30_000

/** Astra's blockers file, read once the SCRUM is live and again every 30 s (the scan rewrites it). */
function useBlockers(active: boolean): BlockersFile | null {
  const [file, setFile] = useState<BlockersFile | null>(null)
  useEffect(() => {
    if (!active) return
    let gone = false
    const load = (): void => {
      void invoke('eva.blockers', {}).then((r) => {
        if (!gone) setFile(r.ok ? r.value : null)
      })
    }
    load()
    const timer = setInterval(load, BLOCKERS_POLL_MS)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [active])
  return file
}

function BlockersCard({ id, rows }: { id: string; rows: BlockerRowView[] }) {
  const [open, setOpen] = useState(true)
  const line = blockersLine(rows.length)
  return (
    <StatusCard
      id={id}
      testId="blockers-card"
      label={open ? 'Hide the blockers' : 'Show the blockers'}
      line={line}
      lineTitle={line}
      open={open}
      onOpenChange={setOpen}
      details={
        <div className="eva-blockers-rows">
          {rows.map((row) => (
            <div key={row.key} className="eva-blockers-row" data-testid="blockers-row">
              {row.url ? (
                <a
                  className="eva-blockers-head"
                  href={row.url}
                  onClick={(e) => {
                    e.preventDefault()
                    void invoke('artifacts.openExternal', { url: row.url! })
                  }}
                >
                  {row.key}
                </a>
              ) : (
                <span className="eva-blockers-head">{row.key}</span>
              )}
              <span className="eva-blockers-why" data-testid="blockers-why">
                {row.why}
              </span>
              {row.blocker &&
                (row.blocker.url ? (
                  <a
                    className="eva-blockers-ref"
                    href={row.blocker.url}
                    onClick={(e) => {
                      e.preventDefault()
                      void invoke('artifacts.openExternal', { url: row.blocker!.url! })
                    }}
                  >
                    {row.blocker.key}
                  </a>
                ) : (
                  <span className="eva-blockers-ref">{row.blocker.key}</span>
                ))}
            </div>
          ))}
        </div>
      }
    />
  )
}

/** A meeting card's id: the live card and the ended one are different cards. */
export const meetingCardId = (r: Pick<Recording, 'id'>, live: boolean): string =>
  live ? `meeting:${r.id}` : `meeting-ended:${r.id}`

/** "Meeting ended · 42 min · Developer Sync". */
export function endedLine(r: Pick<Recording, 'title' | 'app' | 'startedAt' | 'endedAt'>): string {
  const min = Math.max(1, Math.round(((r.endedAt ?? r.startedAt) - r.startedAt) / 60_000))
  return `Meeting ended · ${min} min · ${recordingTitle(r)}`
}

/** The ended card's quiet end: what the host is doing with it, else when it ended. */
export function endedMeta(r: Pick<Recording, 'stage' | 'startedAt' | 'endedAt'>, now: number) {
  return r.stage === 'done' || r.stage === 'failed'
    ? clockLabel(r.endedAt ?? r.startedAt, now)
    : MEETING_STAGE_LABEL[r.stage]
}

/**
 * The meetings routed to assistant `agent`, one row each above its composer: "Meeting in progress"
 * with the elapsed time while the call runs (a click opens it beside the chat), then "Meeting
 * ended" with Summary once the notes are written, until Isaac dismisses it or 12 hours pass.
 */
export function MeetingCards({ agent }: { agent: string }) {
  useMeetingsSurface()
  const recordings = useMeetings((s) => s.recordings)
  const name = useAssistants((s) => agentOf(s, agent)?.title ?? agent)
  const anyLive = recordings.some((r) => r.assistant === agent && r.stage === 'recording')
  const now = useTicker(anyLive)
  const dismissed = useDismissedIds()
  const cards = useMemo(
    () =>
      meetingCardsFor(recordings, agent, now).filter(
        (c) => !dismissed.includes(meetingCardId(c.recording, c.live)),
      ),
    [recordings, agent, now, dismissed],
  )
  const standup =
    agent === 'astra' && cards.some((c) => c.live && isStandupTitle(recordingTitle(c.recording)))
  const blockers = useBlockers(standup)
  const rows = useMemo(() => (standup ? blockerRows(blockers) : null), [standup, blockers])
  if (cards.length === 0) return null
  const face = <AgentFace agent={{ id: agent, name }} size="s" />
  return (
    <div className="eva-meeting-cards" data-testid="meeting-cards">
      {cards.map(({ recording: r, live }) => {
        const title = recordingTitle(r)
        if (live) {
          const line = `Meeting in progress · ${title}`
          return (
            <Fragment key={r.id}>
              <StatusCard
                id={meetingCardId(r, true)}
                testId="meeting-card"
                label="Open the meeting"
                lead={face}
                line={
                  <>
                    <span className="eva-meeting-dot" role="img" aria-label="Live" />
                    Meeting in progress <span className="eva-meeting-title">· {title}</span>
                  </>
                }
                lineTitle={line}
                meta={<span data-testid="meeting-elapsed">{meetingClock(now - r.startedAt)}</span>}
                dismissible={false}
                onOpen={() => openMeetingTab(r.id)}
              />
              {rows && agent === 'astra' && isStandupTitle(title) ? (
                <BlockersCard id={blockersCardId(r.id)} rows={rows} />
              ) : null}
            </Fragment>
          )
        }
        const line = endedLine(r)
        return (
          <StatusCard
            key={r.id}
            id={meetingCardId(r, false)}
            testId="meeting-ended"
            label="Open the meeting"
            lead={face}
            line={line}
            lineTitle={line}
            data={{ 'data-stage': r.stage }}
            onOpen={() => openMeetingTab(r.id)}
            actions={
              r.stage === 'done' ? (
                <button
                  type="button"
                  className="eva-agent-btn eva-agent-btn-quiet eva-meeting-summary"
                  data-testid="meeting-summary"
                  onClick={() => navigateTo(placeOf('meetings', { meeting: r.id }))}
                >
                  Summary
                </button>
              ) : undefined
            }
            meta={endedMeta(r, now)}
          />
        )
      })}
    </div>
  )
}
