import './live-call.css'
import { ActionIcon, UnstyledButton } from '@mantine/core'
import { useSelector } from '@xstate/react'
import {
  IconMicrophone,
  IconMicrophoneOff,
  IconPhone,
  IconPhoneOff,
  IconX,
} from '@tabler/icons-react'
import { meetingClock } from '@relay/protocol'
import { placeOf, type Place } from '@evaos/shell-core'
import { AgentFace } from '../browser/AgentCaption'
import { agentOf, useAssistants } from '../assistants/assistants-store'
import { useTicker } from '../meetings/meetings-store'
import { jumpToEnd } from '../chat/log-jump'
import { StatusCard } from '../chat/status-card/StatusCard'
import type { ClickMods } from '../navigation/open-target'
import { Tooltip } from '../ui/Tooltip'
import {
  closeLiveCall,
  endLiveCall,
  liveCall,
  muteLiveCall,
  startLiveCall,
  type LiveCallSnapshot,
} from './live-call'

/** Where the call stands, as the bar says it. */
export type CallPhase =
  'connecting' | 'listening' | 'thinking' | 'speaking' | 'reconnecting' | 'ending' | 'failed'

const PHASE_LABEL: Record<CallPhase, string> = {
  connecting: 'Connecting…',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  reconnecting: 'Reconnecting…',
  ending: 'Ending…',
  failed: 'Call ended',
}

/** The call's phase; null with no call. */
export function callPhase(s: LiveCallSnapshot): CallPhase | null {
  if (s.matches('idle')) return null
  if (s.matches('failed')) return 'failed'
  if (s.matches({ calling: { session: 'ending' } })) return 'ending'
  if (!s.matches({ calling: { session: 'live' } })) return 'connecting'
  if (s.matches({ calling: { session: { live: { link: 'reconnecting' } } } })) return 'reconnecting'
  if (s.matches({ calling: { session: { live: { voice: 'speaking' } } } })) return 'speaking'
  if (s.matches({ calling: { session: { live: { assistant: 'thinking' } } } })) return 'thinking'
  return 'listening'
}

const selectAgent = (s: LiveCallSnapshot): string | null =>
  s.matches('idle') ? null : s.context.agent
const selectCallId = (s: LiveCallSnapshot): string => s.context.callId
const selectLine = (s: LiveCallSnapshot): string => s.context.line
const selectMuted = (s: LiveCallSnapshot): boolean => s.context.muted
const selectStartedAt = (s: LiveCallSnapshot): number => s.context.startedAt
const selectError = (s: LiveCallSnapshot): string | null => s.context.error

/** An assistant's name as the app shows it. */
function useAgentName(agent: string | null): string {
  return useAssistants((s) => (agent === null ? '' : (agentOf(s, agent)?.title ?? agent)))
}

/**
 * The live call as a slim bar above the composer of the thread being talked to, so the thread
 * stays in view while replies and widgets land: the assistant's face, where the call stands and
 * the latest caption line (Isaac's words as "You: ...", or the assistant's), the time, Mute and
 * End. A click on the bar shows the newest rows of the thread, where the call's words are written
 * down. A call that ended on an error stays to say why until it is closed.
 */
export function CallBar({ agent, paneId }: { agent: string; paneId: string }) {
  const callAgent = useSelector(liveCall, selectAgent)
  const phase = useSelector(liveCall, callPhase)
  if (callAgent !== agent || phase === null) return null
  return (
    <div className="eva-live-call">
      <CallCard
        agent={agent}
        phase={phase}
        testId="live-call-bar"
        label={(name) => `Call with ${name}: show the conversation`}
        onOpen={() => jumpToEnd(paneId)}
      />
    </div>
  )
}

/**
 * The call as one status card: the assistant's face (ringed while it speaks), where the call
 * stands with the latest caption, the time, Mute and End (Close once it ended on an error). The
 * bar above the composer and the floating card off the thread (CallFloat) are both this card.
 */
export function CallCard({
  agent,
  phase,
  testId,
  label,
  onOpen,
}: {
  agent: string
  phase: CallPhase
  testId: string
  /** What a click on the card does, as its accessible name. */
  label: (name: string) => string
  onOpen: () => void
}) {
  const callId = useSelector(liveCall, selectCallId)
  const line = useSelector(liveCall, selectLine)
  const muted = useSelector(liveCall, selectMuted)
  const startedAt = useSelector(liveCall, selectStartedAt)
  const error = useSelector(liveCall, selectError)
  const name = useAgentName(agent)
  const ended = phase === 'failed'
  const now = useTicker(!ended)
  const caption = ended ? (error ?? '') : line
  const state = PHASE_LABEL[phase]
  return (
    <StatusCard
      id={`live-call:${callId}`}
      testId={testId}
      label={label(name)}
      data={{ 'data-phase': phase, 'data-muted': muted || undefined }}
      lead={
        <span className="eva-live-call-face">
          <AgentFace agent={{ id: agent, name }} size="s" />
        </span>
      }
      line={
        <>
          <span className="eva-live-call-state">{state}</span>
          {caption !== '' ? <span className="eva-live-call-caption"> · {caption}</span> : null}
        </>
      }
      lineTitle={caption !== '' ? caption : state}
      meta={
        ended ? undefined : (
          <span data-testid="live-call-clock">
            {meetingClock(Math.max(0, now - startedAt))}
            {muted ? ' · muted' : ''}
          </span>
        )
      }
      dismissible={false}
      onOpen={onOpen}
      actions={
        ended ? (
          <Tooltip label="Close" position="top" openDelay={400}>
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              aria-label="Close"
              data-testid="live-call-close"
              onClick={closeLiveCall}
            >
              <IconX size={14} stroke={1.75} />
            </ActionIcon>
          </Tooltip>
        ) : (
          <>
            <Tooltip label={muted ? 'Unmute' : 'Mute'} position="top" openDelay={400}>
              <ActionIcon
                variant={muted ? 'filled' : 'subtle'}
                color="gray"
                size="sm"
                aria-label={muted ? 'Unmute' : 'Mute'}
                aria-pressed={muted}
                data-testid="live-call-mute"
                disabled={phase === 'ending'}
                onClick={() => muteLiveCall(!muted)}
              >
                {muted ? (
                  <IconMicrophoneOff size={14} stroke={1.75} />
                ) : (
                  <IconMicrophone size={14} stroke={1.75} />
                )}
              </ActionIcon>
            </Tooltip>
            <Tooltip label="End call" position="top" openDelay={400}>
              <ActionIcon
                variant="filled"
                color="red"
                size="sm"
                aria-label="End call"
                data-testid="live-call-end"
                disabled={phase === 'ending'}
                onClick={endLiveCall}
              >
                <IconPhoneOff size={14} stroke={1.75} />
              </ActionIcon>
            </Tooltip>
          </>
        )
      }
    />
  )
}

/**
 * The chat header's Call button on an assistant's thread: a live call with it. While a call is
 * up (this assistant's or another's) it says so and starts nothing: one call at a time.
 */
export function CallButton({ agent }: { agent: string }) {
  const callAgent = useSelector(liveCall, selectAgent)
  const phase = useSelector(liveCall, callPhase)
  const name = useAgentName(agent)
  const otherName = useAgentName(callAgent)
  const busy = phase !== null && phase !== 'failed'
  const label = busy ? `On a call with ${callAgent === agent ? name : otherName}` : `Call ${name}`
  return (
    <Tooltip label={label} position="bottom" openDelay={400}>
      <UnstyledButton
        className="eva-header-btn eva-ctx-btn"
        data-testid="call-button"
        data-busy={busy ? 'true' : undefined}
        aria-label={label}
        disabled={busy}
        onClick={() => startLiveCall(agent)}
      >
        <IconPhone size={15} stroke={1.5} aria-hidden />
      </UnstyledButton>
    </Tooltip>
  )
}

/**
 * The sidebar footer's way back to a running call, so a call is never out of sight when its
 * thread is not open: a click opens the thread with its bar.
 */
export function CallFooterButton({
  onOpenPlace,
}: {
  onOpenPlace: (place: Place, e: ClickMods) => void
}) {
  const agent = useSelector(liveCall, selectAgent)
  const phase = useSelector(liveCall, callPhase)
  const name = useAgentName(agent)
  if (agent === null || phase === null) return null
  const label = phase === 'failed' ? `Call with ${name} ended` : `On a call with ${name}`
  return (
    <Tooltip label={label} position="top" withinPortal>
      <ActionIcon
        variant="light"
        color={phase === 'failed' ? 'red' : 'teal'}
        className="eva-sb-icon"
        data-testid="live-call-footer"
        aria-label={label}
        onClick={(e) => onOpenPlace(placeOf(`agent:${agent}`), e)}
      >
        <IconPhone size={16} stroke={1.5} />
      </ActionIcon>
    </Tooltip>
  )
}
