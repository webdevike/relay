import { useEffect, useMemo, useState } from 'react'
import { UnstyledButton } from '@mantine/core'
import {
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarRightCollapse,
  IconPictureInPictureOn,
  IconX,
} from '@tabler/icons-react'
import { placeOf } from '@evaos/shell-core'
import type { AssistantPortrait, FloatState } from '@evaos/contract'
import { invoke, on } from '../ipc'
import { ChatRuntime, ChatView } from '../chat/ChatPane'
import { startReactions } from '../chat/reactions/reactions-store'
import { startDismissedCards } from '../chat/status-card/dismissed-cards'
import { AgentPage } from '../assistants/AgentPage'
import { agentOf, startAssistants, useAssistants } from '../assistants/assistants-store'
import { startCanvasLive } from '../canvas/live/live-store'
import { startCanvasRuns } from '../canvas/agent/runs-store'
import { setNavigator } from '../navigation/navigate'
import { addressOfPlace, formatAddress } from '../navigation/tab-address'
import { portraitData } from '../ui/portrait-data'
import { Tooltip } from '../ui/Tooltip'
import { openInMain } from './float-mode'
import '../context/context.css'
import './float.css'

/** `Control+Alt+E` as the Mac writes it, ⌃⌥E. */
function keysOf(accelerator: string): string {
  const glyphs: Record<string, string> = {
    Control: '⌃',
    Alt: '⌥',
    Option: '⌥',
    Shift: '⇧',
    Command: '⌘',
    Cmd: '⌘',
    CommandOrControl: '⌘',
  }
  return accelerator
    .split('+')
    .map((k) => glyphs[k] ?? k)
    .join('')
}

/**
 * A floating assistant's window (main/float): the assistant's thread as the main window shows it,
 * with the panel's own controls at the end of its header (pop a peek out of its edge, dock into the
 * edge, close). The header drags the window. Its own chat pane id keeps it apart from the main window's
 * panes, and anything that opens a place goes to the main window.
 */
export function FloatApp({ agent }: { agent: string }) {
  const paneId = `float-${agent.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 32)
  const place = useMemo(() => placeOf(`agent:${agent}`), [agent])
  const loaded = useAssistants((s) => s.data !== null)
  const a = useAssistants((s) => agentOf(s, agent))
  const [state, setState] = useState<FloatState | null>(null)

  useEffect(() => {
    const stops = [
      startAssistants(),
      startReactions(),
      startDismissedCards(),
      startCanvasLive(),
      startCanvasRuns(),
      on('float.state', (s) => {
        if (s.agent === agent) setState(s)
      }),
    ]
    setNavigator((p) => {
      const address = addressOfPlace(p)
      if (address !== null) openInMain(formatAddress(address))
    })
    return () => {
      setNavigator(null)
      for (const stop of stops) stop()
    }
  }, [agent])

  // The edge tab shows the assistant's head; main keeps it with the window's title.
  const title = a?.title ?? agent
  // Its key: the list is replaced on every change, the face rarely.
  const face = a ? JSON.stringify(a.avatar ?? { style: 'notionists', seed: agent }) : null
  useEffect(() => {
    document.title = title
    if (face === null) return
    // The tab's window loads only data: images, so a photo goes over as one.
    void portraitData(JSON.parse(face) as AssistantPortrait, 48).then((head) =>
      invoke('float.ready', { agent, head, title }).then((r) => {
        if (r.ok) setState(r.value)
      }),
    )
  }, [agent, face, title])

  const controls = <FloatControls agent={agent} paneId={paneId} state={state} />
  return (
    <div className="eva-float" data-testid={`float-${agent}`}>
      <ChatRuntime />
      {!loaded ? null : a?.file ? (
        <ChatView paneId={paneId} place={place} tab={0} lead={false} floatBar={controls} />
      ) : (
        // Not started yet: the start card, as the main window shows it.
        <section className="eva-chat">
          <div className="eva-chat-header">
            <h2 className="eva-heading eva-chat-title">{title}</h2>
            {controls}
          </div>
          <div className="eva-float-start">
            <AgentPage place={place} />
          </div>
        </section>
      )}
    </div>
  )
}

function FloatControls({
  agent,
  paneId,
  state,
}: {
  agent: string
  paneId: string
  state: FloatState | null
}) {
  const side = state?.side ?? 'right'
  const hideLabel = `Hide into the ${side} edge${state?.shortcut ? ` (${keysOf(state.shortcut)})` : ''}`
  return (
    <div className="eva-float-controls">
      {state?.mode === 'peek' ? (
        <Tooltip label="Pop out" position="bottom" openDelay={400}>
          <UnstyledButton
            className="eva-header-btn eva-ctx-btn"
            data-testid="float-popout"
            aria-label="Pop out"
            onClick={() => void invoke('float.mode', { agent, mode: 'floating' })}
          >
            <IconPictureInPictureOn size={15} stroke={1.5} aria-hidden />
          </UnstyledButton>
        </Tooltip>
      ) : null}
      <Tooltip label={hideLabel} position="bottom" openDelay={400}>
        <UnstyledButton
          className="eva-header-btn eva-ctx-btn"
          data-testid="float-hide"
          aria-label={hideLabel}
          onClick={() => void invoke('float.mode', { agent, mode: 'docked' })}
        >
          {side === 'left' ? (
            <IconLayoutSidebarLeftCollapse size={15} stroke={1.5} aria-hidden />
          ) : (
            <IconLayoutSidebarRightCollapse size={15} stroke={1.5} aria-hidden />
          )}
        </UnstyledButton>
      </Tooltip>
      <Tooltip label="Close the pop-out" position="bottom" openDelay={400}>
        <UnstyledButton
          className="eva-header-btn eva-ctx-btn"
          data-testid="float-close"
          aria-label="Close the pop-out"
          onClick={() => {
            // Main forgets the pane before the window goes.
            void invoke('chat.drop', { paneId }).finally(() => invoke('float.close', { agent }))
          }}
        >
          <IconX size={15} stroke={1.5} aria-hidden />
        </UnstyledButton>
      </Tooltip>
    </div>
  )
}
