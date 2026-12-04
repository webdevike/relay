import './strips.css'
import { Tooltip } from '@mantine/core'
import { isActive, workerState, type ActivityItem } from '@evaos/chat-core/activity'
import { runClock } from '@evaos/chat-core/card-stack'
import { useSecond } from '../WorkCard'
import { WorkerChip } from './Chip'

const SAID = {
  running: 'running',
  waiting: 'waiting on you',
  done: 'done',
  failed: 'failed',
} as const

/**
 * A chat's worker sessions (`workerRuns`: the sessions its assistant started for its own work) as
 * badges above the composer, every one in view at once (Isaac, 2026-12-03: back to badges from the
 * running cards). Running ones tick each second. A plain click opens the session's transcript in
 * place, Cmd (or Ctrl) beside the pane, as a running card's Open session did. Nothing renders when
 * there are none.
 */
export function WorkerBadges({
  workers,
  onOpen,
}: {
  workers: readonly ActivityItem[]
  onOpen: (item: ActivityItem, split: boolean) => void
}) {
  const now = useSecond(workers.some(isActive))
  if (workers.length === 0) return null
  return (
    <div
      className="eva-chips eva-worker-badges"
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
            position="top-start"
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
    </div>
  )
}
