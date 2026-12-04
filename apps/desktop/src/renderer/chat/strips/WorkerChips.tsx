import './strips.css'
import { Tooltip } from '../../ui/Tooltip'
import { isActive, workerState, type ActivityItem } from '@evaos/chat-core/activity'
import { runClock } from '@evaos/chat-core/card-stack'
import { useSecond } from '../WorkCard'
import { ChipStrip, WorkerChip } from './Chip'

const SAID = {
  running: 'running',
  waiting: 'waiting on you',
  done: 'done',
  failed: 'failed',
} as const

/**
 * A chat's worker sessions (`workerRuns`: the sessions its assistant started for its own work) as
 * one sideways-scrolling row of chips under the chat header, the phone's header chip row
 * (`agents/RunningChips`; Isaac, 2026-12-03: the old horizontal chips, not badges). Running ones
 * tick each second; done ones keep a check and how long they took while they linger, failed ones
 * turn red. A plain click opens the session's transcript in place, Cmd (or Ctrl) beside the pane,
 * as a running card's Open session did. Nothing renders when there are none.
 */
export function WorkerChips({
  workers,
  onOpen,
}: {
  workers: readonly ActivityItem[]
  onOpen: (item: ActivityItem, split: boolean) => void
}) {
  const now = useSecond(workers.some(isActive))
  if (workers.length === 0) return null
  return (
    <ChipStrip
      className="eva-worker-chips"
      data-testid="worker-badges"
      role="group"
      aria-label="Workers"
    >
      {workers.map((item) => {
        const state = workerState(item)
        const clock = runClock((isActive(item) ? now : item.updatedAt) - item.startedAt)
        return (
          <Tooltip
            key={item.id}
            label={
              <div data-testid={`worker-badge-tip-${item.id}`}>
                <div>{item.title}</div>
                {item.model === undefined ? null : <div className="eva-dim">{item.model}</div>}
                {item.intent === '' ? null : <div>{item.intent}</div>}
              </div>
            }
            multiline
            maw={320}
            openDelay={400}
            position="bottom-start"
          >
            <WorkerChip
              label={item.title}
              state={state}
              clock={clock}
              data-testid={`worker-badge-${item.id}`}
              aria-label={`${item.title}, ${SAID[state]}, ${clock}`}
              onClick={(e) => onOpen(item, e.metaKey || e.ctrlKey)}
            />
          </Tooltip>
        )
      })}
    </ChipStrip>
  )
}
