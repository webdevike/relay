import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { Scroller } from '@mantine/core'
import {
  IconAlertCircle,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconHandStop,
  IconSubtask,
} from '@tabler/icons-react'
import type { WorkerState } from '@evaos/chat-core/activity'
import { useLookPart } from '../../theme/theme-config'
import { Spinner } from '../Spinner'

/*
 * Run chips, presentational only (strips.css styles them). Everything a chat runs (worker sessions,
 * helpers, canvas rooms) shows as `WorkerChip`s in a sideways row under the chat header
 * (chat/strips/WorkerChips); the card stack (chat/stack) holds only what waits on Isaac. The
 * `relay` design system's kit still draws these components, and the tool panel's subagent tab uses
 * the state icon.
 */

export type SubagentState = 'running' | 'done' | 'failed'

/** Spinner while running (Relay's ring, or the look's dot grid); a check when done, alert if failed. */
export function SubagentStateIcon({ state }: { state: SubagentState }) {
  const dots = useLookPart((l) => l.motion.spinner === 'dots')
  if (state === 'running')
    return dots ? <Spinner label="Running" /> : <span className="eva-spinner" aria-hidden="true" />
  if (state === 'failed') return <IconAlertCircle size={12} aria-hidden="true" />
  return <IconCheck size={12} aria-hidden="true" />
}

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** The run's name. */
  label: ReactNode
  state: SubagentState
  /** After the name, muted (the session's time left). */
  children?: ReactNode
  ref?: Ref<HTMLButtonElement> | undefined
  'data-testid'?: string | undefined
}

/**
 * One worker session, round like the phone's header chips: a spinner and its clock ticking while it
 * runs; a hand while it waits on Isaac; a check and how long it took once done (muted), red when it
 * failed.
 */
export function WorkerChip({
  label,
  state,
  clock,
  className,
  ...rest
}: Omit<ChipProps, 'state' | 'children'> & {
  state: WorkerState
  /** Elapsed while it runs, how long it took once it ended; null when unknown. */
  clock: string | null
}) {
  return (
    <button
      type="button"
      {...rest}
      className={className ? `eva-chip eva-label ${className}` : 'eva-chip eva-label'}
      data-kind="worker"
      data-state={state}
    >
      {state === 'waiting' ? (
        <IconHandStop size={12} aria-hidden="true" />
      ) : (
        <SubagentStateIcon state={state} />
      )}
      <span className="eva-chip-name">{label}</span>
      {clock === null ? null : <span className="eva-chip-clock">{clock}</span>}
    </button>
  )
}

/** One subagent session of the chat: a round chip with its state and the helper icon. */
export function SessionChip({ label, state, className, children, ...rest }: ChipProps) {
  return (
    <button
      type="button"
      {...rest}
      className={className ? `eva-chip eva-label ${className}` : 'eva-chip eva-label'}
      data-state={state}
    >
      <SubagentStateIcon state={state} />
      <IconSubtask size={12} stroke={1.5} aria-hidden="true" />
      <span className="eva-chip-name">{label}</span>
      {children}
    </button>
  )
}

/**
 * A row of chips (the worker chips under the chat header): they scroll sideways under edge fades;
 * `end` (Clear done) stays pinned after them, never scrolled away.
 */
export function ChipStrip({
  children,
  end,
  className,
  'data-testid': testid,
  'aria-label': label,
  role,
}: {
  children: ReactNode
  end?: ReactNode
  className?: string | undefined
  'data-testid'?: string | undefined
  'aria-label'?: string | undefined
  role?: string | undefined
}) {
  return (
    <div
      className={className ? `eva-chips ${className}` : 'eva-chips'}
      data-testid={testid}
      role={role}
      aria-label={label}
    >
      <Scroller
        className="eva-chips-scroller"
        classNames={{ content: 'eva-chips-content' }}
        edgeGradientColor="var(--eva-c-background)"
        controlSize={28}
        scrollAmount={160}
        startControlIcon={<IconChevronLeft size={14} stroke={1.5} />}
        endControlIcon={<IconChevronRight size={14} stroke={1.5} />}
      >
        {children}
      </Scroller>
      {end}
    </div>
  )
}
