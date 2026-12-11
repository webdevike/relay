import './reactions.css'
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { ActionIcon } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import { IconArrowBackUp, IconMoodSmile, IconPin, IconPinFilled } from '@tabler/icons-react'
import type { ChatMessage } from '@evaos/chat-core/message'
import { pinId, pinOfText } from '@evaos/chat-core/pins'
import { untagged } from '@evaos/chat-core/session'
import { selectionTarget, type PinTarget } from '../../pins/PinHoverLayer'
import { usePinsScope } from '../../pins/pins-scope'
import {
  ISAAC_REACTOR,
  agentReactions,
  reactionExcerpt,
  reactionKeyOf,
  toggleReaction,
} from '@evaos/chat-core/reactions'
import { EvaPopover } from '../../overlay'
import { BubbleMenu } from './BubbleMenu'
import { AgentReactionBadge, ReactionBadge } from './ReactionBadge'
import { ReactionBar } from './ReactionBar'
import { ReactionScope, react, useReactions, type ReactionScopeValue } from './reactions-store'

export const RELAY_DOWN = "Reactions need Relay, and it isn't connected."

/**
 * Tapbacks and the context menu for one user or assistant bubble. Hovering shows a react button on
 * the bubble's top `corner`; it (or Isaac's reaction badge) opens the bar above the bubble. The
 * reactions sit on the bubble's bottom-right corner, side by side: each assistant's, then Isaac's
 * outermost. Right-click opens the bar and a menu at the pointer. Escape or a click elsewhere
 * closes both. Outside a ReactionScope the bubble renders as is.
 */
export function BubbleActions(props: {
  m: ChatMessage
  corner: 'start' | 'end'
  children: ReactNode
}) {
  const scope = useContext(ReactionScope)
  if (scope === null) return <>{props.children}</>
  return <Actions {...props} scope={scope} />
}

/** Open: the bar alone (from the button), or the bar with the menu at `at` (right-click). */
type Open = { menu: { x: number; y: number } | null }

function Actions({
  m,
  corner,
  children,
  scope,
}: {
  m: ChatMessage
  corner: 'start' | 'end'
  children: ReactNode
  scope: ReactionScopeValue
}) {
  const key = reactionKeyOf(m)
  const thread = scope.thread
  const reactable = thread !== null && key !== null
  const up = useReactions((s) => s.up)
  const bubble = useReactions((s) =>
    thread !== null && key !== null ? s.threads[thread]?.[key] : undefined,
  )
  const current = bubble?.[ISAAC_REACTOR]?.emoji ?? null
  const agents = agentReactions(bubble)
  const [open, setOpen] = useState<Open | null>(null)
  const content = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const cornerRef = useRef<HTMLDivElement>(null)
  const reactionsRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const canBar = reactable && up
  // Pins: this bubble's whole message, or the text selected in it, into the chat's pin rail.
  const pins = usePinsScope()
  const canPin = pins !== null && pins.up && key !== null
  const menuSelection = useRef<PinTarget | null>(null)
  const messagePin = useMemo(() => {
    const note = pinOfText(untagged(m.text), { kind: 'message' })
    return note === null ? null : { note, id: pinId('message', note.value) }
  }, [m.text])
  const pinnedNow = messagePin !== null && pins?.pins.some((p) => p.id === messagePin.id) === true
  const togglePinMessage = (): void => {
    if (pins === null || messagePin === null || key === null) return
    if (pinnedNow) pins.unpin(messagePin.id)
    else pins.pin({ ...messagePin.note, source: key })
    close()
  }
  const pinSelected = (): void => {
    if (pins !== null && menuSelection.current !== null) pins.pin(menuSelection.current.note)
  }
  const barOpen = open !== null && canBar
  // A bubble still streaming in has nothing settled to reply to yet.
  const canReply = !m.streaming

  const close = (): void => {
    // Focus inside the bar goes back to the button that opened it.
    const restore = barRef.current?.contains(document.activeElement) ?? false
    setOpen(null)
    if (restore) trigger.current?.focus()
  }

  // Both overlays ignore Mantine's own outside click (each would count the other as outside).
  useEffect(() => {
    if (open === null) return
    const down = (e: PointerEvent): void => {
      const t = e.target
      if (!(t instanceof Node)) return
      for (const el of [cornerRef.current, reactionsRef.current, barRef.current, menuRef.current])
        if (el?.contains(t)) return
      setOpen(null)
    }
    document.addEventListener('pointerdown', down, true)
    return () => document.removeEventListener('pointerdown', down, true)
  }, [open])

  const pick = (emoji: string): void => {
    if (thread === null || key === null) return
    const next = toggleReaction(current, emoji)
    void react(thread, key, next, reactionExcerpt(m.text))
    close()
  }

  const onContextMenu = (e: MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    // Text selected in this bubble when the menu opened is what Pin selection pins.
    const picked = canPin ? selectionTarget(window.getSelection()) : null
    menuSelection.current = picked !== null && picked.note.source === key ? picked : null
    // The context-menu key has no pointer: the menu opens under the bubble.
    const r = e.currentTarget.getBoundingClientRect()
    const keyboard = e.clientX === 0 && e.clientY === 0
    setOpen({ menu: keyboard ? { x: r.left, y: r.bottom } : { x: e.clientX, y: e.clientY } })
  }

  const copy = (text: string): void => void navigator.clipboard.writeText(text).catch(() => {})
  const toggleBar = (): void => (open === null ? setOpen({ menu: null }) : close())

  return (
    <EvaPopover
      opened={barOpen}
      onChange={(o) => {
        if (!o) close()
      }}
      position={corner === 'start' ? 'top-start' : 'top-end'}
      offset={8}
      withRoles={false}
      closeOnClickOutside={false}
      // From the button the bar takes focus; with the menu open, the menu does.
      trapFocus={open?.menu === null}
      returnFocus={false}
    >
      <EvaPopover.Target>
        <div
          className="eva-bubble-wrap"
          data-corner={corner}
          data-open={open !== null ? 'true' : undefined}
          data-reacted={bubble !== undefined ? 'true' : undefined}
          data-testid={`bubble-${m.id}`}
          data-pin-source={key ?? undefined}
          onContextMenu={onContextMenu}
        >
          <div ref={content} className="eva-bubble-content">
            {children}
          </div>
          {(current === null && reactable) || canPin || canReply ? (
            <div ref={cornerRef} className="eva-react-corner" data-corner={corner}>
              {canReply ? (
                <Tooltip label="Reply" openDelay={300} disabled={barOpen}>
                  <ActionIcon
                    variant="default"
                    radius="xl"
                    size="sm"
                    className="eva-react-btn"
                    data-testid={`reply-btn-${m.id}`}
                    aria-label="Reply"
                    onClick={() => scope.replyTo(m)}
                  >
                    <IconArrowBackUp size={15} stroke={1.5} />
                  </ActionIcon>
                </Tooltip>
              ) : null}
              {current === null && reactable ? (
                <Tooltip label={up ? 'React' : RELAY_DOWN} openDelay={300} disabled={barOpen}>
                  <ActionIcon
                    ref={trigger}
                    variant="default"
                    radius="xl"
                    size="sm"
                    className="eva-react-btn"
                    data-testid={`react-btn-${m.id}`}
                    aria-label={up ? 'React' : RELAY_DOWN}
                    aria-haspopup="dialog"
                    aria-expanded={barOpen}
                    // Not `disabled`: the tooltip still says why.
                    data-disabled={up ? undefined : true}
                    aria-disabled={!up}
                    onClick={() => {
                      if (up) toggleBar()
                    }}
                  >
                    <IconMoodSmile size={15} stroke={1.5} />
                  </ActionIcon>
                </Tooltip>
              ) : null}
              {canPin ? (
                <Tooltip
                  label={pinnedNow ? 'Unpin message' : 'Pin message'}
                  openDelay={300}
                  disabled={barOpen}
                >
                  <ActionIcon
                    variant="default"
                    radius="xl"
                    size="sm"
                    className="eva-react-btn"
                    data-pinned={pinnedNow ? 'true' : undefined}
                    data-testid={`pin-btn-${m.id}`}
                    aria-label={pinnedNow ? 'Unpin message' : 'Pin message'}
                    aria-pressed={pinnedNow}
                    onClick={togglePinMessage}
                  >
                    {pinnedNow ? <IconPinFilled size={14} /> : <IconPin size={15} stroke={1.5} />}
                  </ActionIcon>
                </Tooltip>
              ) : null}
            </div>
          ) : null}
          {bubble !== undefined ? (
            <div
              ref={reactionsRef}
              className="eva-reactions"
              data-corner={corner}
              data-testid={`reactions-${m.id}`}
            >
              {agents.map(({ agent, reaction }) => (
                <AgentReactionBadge
                  key={agent}
                  agent={agent}
                  emoji={reaction.emoji}
                  testId={`reaction-badge-${m.id}-${agent}`}
                />
              ))}
              {current !== null ? (
                <ReactionBadge
                  ref={trigger}
                  emoji={current}
                  testId={`reaction-badge-${m.id}`}
                  expanded={barOpen}
                  onOpen={canBar ? toggleBar : undefined}
                />
              ) : null}
            </div>
          ) : null}
          <BubbleMenu
            at={open?.menu ?? null}
            onClose={close}
            dropdownRef={menuRef}
            actions={{
              reply: () => scope.replyTo(m),
              // The reply as it reads (innerText keeps its line breaks), else its markdown.
              copy: () => {
                const shown = content.current?.innerText ?? content.current?.textContent
                copy(m.role === 'assistant' && shown ? shown : m.text)
              },
              copyMarkdown: m.role === 'assistant' ? () => copy(m.text) : undefined,
              selectText: () => {
                if (content.current) window.getSelection()?.selectAllChildren(content.current)
              },
              ...(canPin
                ? {
                    pinMessage: { pinned: pinnedNow, run: togglePinMessage },
                    ...(menuSelection.current === null
                      ? {}
                      : { pinSelection: () => pinSelected() }),
                  }
                : {}),
            }}
          />
        </div>
      </EvaPopover.Target>
      <EvaPopover.Dropdown
        ref={barRef}
        className="eva-reaction-pop"
        role="dialog"
        aria-label="Reactions"
      >
        <ReactionBar current={current} onPick={pick} />
      </EvaPopover.Dropdown>
    </EvaPopover>
  )
}
