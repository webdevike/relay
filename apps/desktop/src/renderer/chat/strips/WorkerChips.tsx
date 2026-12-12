import './strips.css'
import { Tooltip } from '../../ui/Tooltip'
import { isActive, workerState, type ActivityItem } from '@evaos/chat-core/activity'
import { runClock } from '@evaos/chat-core/card-stack'
import type { Subagent } from '@evaos/chat-core/message'
import { useSecond } from '../WorkCard'
import { ChipStrip, WorkerChip } from './Chip'
import { harnessOfItem, useListRows } from '../list/harness'

const SAID = {
  running: 'running',
  waiting: 'waiting on you',
  done: 'done',
  failed: 'failed',
} as const

/**
 * Everything a chat runs (`chipRuns`: its worker sessions, helpers and theirs, canvas rooms) as one
 * sideways-scrolling row of chips under the chat header, the phone's header chip row
 * (`agents/RunningChips`; Isaac, 2026-12-03 and 2026-12-04: chips, not cards above the composer).
 * Running ones tick each second; done ones keep a check and how long they took while they linger,
 * failed ones turn red. `subagents` are the chat's own running subagents the host lists no helper
 * run for: a chip each without a clock. A plain click opens the transcript in place, Cmd (or Ctrl)
 * beside the pane, as a running card's Open session did. The ones in progress come first, then the
 * finished ones (Isaac, 2026-12-09), each group oldest first; Clear done after the row, shown while
 * one has finished, clears them all through the host's dismissed set (`onClearDone`), so the
 * phone's row clears too. Nothing renders when there are none.
 */
export function WorkerChips({
  workers,
  subagents,
  onOpen,
  onOpenSubagent,
  onClearDone,
}: {
  workers: readonly ActivityItem[]
  subagents: readonly Subagent[]
  onOpen: (item: ActivityItem, split: boolean) => void
  onOpenSubagent: (subagent: Subagent, split: boolean) => void
  onClearDone: () => void
}) {
  const now = useSecond(workers.some(isActive))
  const rows = useListRows()
  if (workers.length === 0 && subagents.length === 0) return null
  const ended = workers.filter((i) => !isActive(i))
  const chip = (item: ActivityItem) => {
    const state = workerState(item)
    const clock = runClock((isActive(item) ? now : item.updatedAt) - item.startedAt)
    const harness = harnessOfItem(rows, item)
    return (
      <Tooltip
        key={item.id}
        label={
          <div data-testid={`worker-badge-tip-${item.id}`}>
            <div>{item.title}</div>
            {harness === null ? null : <div className="eva-dim">{harness}</div>}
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
          label={harness === null ? item.title : `${harness} · ${item.title}`}
          state={state}
          clock={clock}
          data-testid={`worker-badge-${item.id}`}
          aria-label={`${harness === null ? '' : `${harness}, `}${item.title}, ${SAID[state]}, ${clock}`}
          onClick={(e) => onOpen(item, e.metaKey || e.ctrlKey)}
        />
      </Tooltip>
    )
  }
  return (
    <ChipStrip
      className="eva-worker-chips"
      data-testid="worker-badges"
      role="group"
      aria-label="Running"
      end={
        ended.length === 0 ? null : (
          <button
            type="button"
            className="eva-chips-clear eva-label"
            data-testid="worker-clear-done"
            onClick={onClearDone}
          >
            Clear done
          </button>
        )
      }
    >
      {workers.filter(isActive).map(chip)}
      {subagents.map((s) => (
        <Tooltip
          key={`sub:${s.name}`}
          label={s.lastLine === '' ? s.name : s.lastLine}
          multiline
          maw={320}
          openDelay={400}
          position="bottom-start"
        >
          <WorkerChip
            label={s.name}
            state="running"
            clock={null}
            data-testid={`worker-badge-sub:${s.name}`}
            aria-label={`${s.name}, running`}
            onClick={(e) => onOpenSubagent(s, e.metaKey || e.ctrlKey)}
          />
        </Tooltip>
      ))}
      {ended.map(chip)}
    </ChipStrip>
  )
}
