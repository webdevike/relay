import { useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import { Tooltip } from '../ui/Tooltip'
import { IconLoader2 } from '@tabler/icons-react'
import { MouseSensor, TouchSensor, useDraggable, useSensor, useSensors } from '@dnd-kit/core'
import type { AgentCard } from '@evaos/contract'
import type { Place } from '@evaos/shell-core'
import { openPlace } from '../navigation/navigate'
import { ListPill } from '../ui/list'
import { cardPlace, waitingPlace } from '../tickets/ticket-place'
import { CardChips, CardKeyRow, PILL_TONE, StatusCircle } from './CardChips'
import { WaitChip } from './WaitChip'
import { useAgentsBoard } from './agents-store'
import { CardCommentAnchor, useCardMenu } from './CardCommentMenu'
import { footLabel, needsOf, waitingOf } from './board-view'

/** The drag sensor's start distance: a press that moves less is a click. */
const DRAG_DISTANCE = 5

/**
 * A mouse press must move before a card is picked up. Touch scrolls normally until a short hold,
 * and dnd-kit swallows the click after either drag so it never opens the card.
 */
export function useCardSensors() {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: DRAG_DISTANCE } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 240, tolerance: 6 } }),
  )
}

/**
 * The agent's stage pill (`Asking you`, `Stuck`, `QA bounced`, `Pre-review`, `Waiting on Noah`),
 * spinning while it runs, with what its agent facts say on hover; as the board always had it.
 */
function StagePill({ card }: { card: AgentCard }) {
  return (
    <Tooltip label={card.reason} openDelay={400} multiline maw={320} disabled={!card.reason}>
      <span className="eva-ab-stage" data-testid="agents-card-pill">
        <ListPill
          tone={PILL_TONE[card.pill.tone]}
          icon={
            card.running ? (
              <IconLoader2 size={12} className="eva-list-spin" aria-hidden />
            ) : undefined
          }
        >
          {card.pill.label}
        </ListPill>
      </span>
    </Tooltip>
  )
}

/**
 * What a card looks like, also under the pointer while it is dragged. The waiting chip opens the
 * comment (or the PR it is on) and a PR chip that PR's page; a card without a page opens itself.
 * Agent work keeps its stage pill; a synced Linear issue with none shows its state in the circle.
 */
export function CardFace({
  card,
  now,
  onOpen,
}: {
  card: AgentCard
  now: number
  onOpen: () => void
}) {
  const handled = useAgentsBoard((s) => s.handled)
  const waiting = waitingOf(card, handled)
  const needs = waiting ? null : needsOf(card, handled)
  const foot = footLabel(card, now)
  const openAt = (place: Place | null): void => (place ? openPlace(place) : onOpen())
  return (
    <>
      <CardKeyRow card={card} now={now} />
      <div className="eva-ab-r2">
        <StatusCircle card={card} />
        <span className="eva-ab-cardtitle">{card.title}</span>
      </div>
      {waiting ? (
        <div className="eva-ab-chips">
          <WaitChip
            attention={{ waiting, now }}
            onOpen={() => openAt(waitingPlace(card, waiting))}
          />
        </div>
      ) : needs && card.key ? (
        <div className="eva-ab-chips">
          <WaitChip
            attention={{ needs, ticketKey: card.key }}
            onOpen={() => openAt(cardPlace(card, { pr: needs.action.pr }))}
          />
        </div>
      ) : null}
      <CardChips
        card={card}
        lead={
          <>
            {card.kind === 'ticket' ? null : <StagePill card={card} />}
            {card.ticket ? (
              <span className="eva-ab-chip eva-ab-narrow-status">
                <i
                  className="eva-ab-dot"
                  style={{ background: card.ticket.state.color }}
                  aria-hidden
                />
                <span className="eva-ab-chip-t">{card.ticket.state.name}</span>
              </span>
            ) : null}
          </>
        }
        onOpenPr={(pr) => openAt(cardPlace(card, { pr }))}
      />
      {foot ? <div className="eva-ab-foot">{foot}</div> : null}
    </>
  )
}

/**
 * One board card (after Linear's): key, parent and whose it is; status circle and title; the
 * waiting chip; stage pill, PRs, sub-issues and session; when it was created.
 * Picked up by a press that moves (a card that can't move says why instead); a click opens it.
 * Right-click, Shift+F10 or the context-menu key opens its menu.
 */
export function AgentCardView({
  card,
  now,
  active,
  onOpen,
}: {
  card: AgentCard
  now: number
  active: boolean
  onOpen: () => void
}) {
  const blocked = card.dragBlock !== null
  const drag = useDraggable({ id: card.id, data: { card }, disabled: blocked })
  // A press that moves on a card that can't move: say why, until the pointer leaves.
  const [why, setWhy] = useState(false)
  const press = useRef<{ x: number; y: number } | null>(null)
  const blockedDrag = useRef(false)
  const menu = useCardMenu()
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget) return
    if (menu && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu')) {
      e.preventDefault()
      // Mantine's menu closes on any keydown outside it, this one too as it bubbles: open next task.
      const r = e.currentTarget.getBoundingClientRect()
      setTimeout(() => menu(card, r.left, r.bottom), 0)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onOpen()
    }
  }
  const onContextMenu = (e: MouseEvent<HTMLDivElement>): void => {
    if (!menu) return
    e.preventDefault()
    menu(card, e.clientX, e.clientY)
  }
  const onMove = (e: PointerEvent): void => {
    const p = press.current
    if (!blocked || p === null) return
    if (Math.hypot(e.clientX - p.x, e.clientY - p.y) >= DRAG_DISTANCE) {
      blockedDrag.current = true
      setWhy(true)
    }
  }
  return (
    <CardCommentAnchor card={card}>
      <Tooltip label={card.dragBlock ?? ''} opened={why && blocked} multiline maw={280}>
        <div
          ref={drag.setNodeRef}
          {...drag.attributes}
          role="button"
          tabIndex={0}
          aria-roledescription={blocked ? undefined : 'draggable card'}
          // Can't be dragged, but still opens: not a disabled control.
          aria-disabled={undefined}
          className="eva-ab-card"
          data-active={active || undefined}
          data-dragging={drag.isDragging || undefined}
          data-drag-block={blocked || undefined}
          data-testid={`agents-card-${card.key}`}
          onClick={(event) => {
            if (event.detail === 0 || !blockedDrag.current) onOpen()
          }}
          onKeyDown={onKey}
          onContextMenu={onContextMenu}
          onMouseDown={(event) => {
            if (!(event.target as Element).closest('button, a'))
              drag.listeners?.onMouseDown?.(event)
          }}
          onTouchStart={(event) => {
            if (!(event.target as Element).closest('button, a'))
              drag.listeners?.onTouchStart?.(event)
          }}
          onPointerDown={(e) => {
            if ((e.target as Element).closest('button, a')) return
            blockedDrag.current = false
            setWhy(false)
            press.current = { x: e.clientX, y: e.clientY }
          }}
          onPointerMove={onMove}
          onPointerUp={() => {
            press.current = null
          }}
          onPointerLeave={() => {
            press.current = null
            setWhy(false)
          }}
        >
          <CardFace card={card} now={now} onOpen={onOpen} />
        </div>
      </Tooltip>
    </CardCommentAnchor>
  )
}
