import {
  createContext,
  useContext,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { ActionIcon, Button, Text, Textarea } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { notifications } from '@mantine/notifications'
import { IconMessageForward, IconTimeline } from '@tabler/icons-react'
import type { AgentCard } from '@evaos/contract'
import { placeOf } from '@evaos/shell-core'
import { assistantTitle, sendToAssistant } from '../assistants/assistant-send'
import { openPlace } from '../navigation/navigate'
import { EvaMenu, EvaPopover } from '../overlay'
import { COMMENT_AGENT, cardCommentMessage } from './card-comment'
import { CardTimelinePanel, timelineKey } from './card-timeline/CardTimeline'

type OpenCardMenu = (card: AgentCard, x: number, y: number) => void

/** What opens beside a card: Isaac's comment to Astra, or the card's timeline. */
type CardPopover = { card: string; kind: 'comment' | 'timeline' }

interface CardComments {
  openMenu: OpenCardMenu
  /** The card popover that is open, if any (one at a time). */
  popover: CardPopover | null
  /** Opens the card's timeline, or closes it when it is the open one. */
  toggleTimeline: (card: string) => void
  close: () => void
}

const CardMenu = createContext<CardComments | null>(null)

/** Opens the card menu at a viewport point; null outside the Board (the drag overlay). */
export function useCardMenu(): OpenCardMenu | null {
  return useContext(CardMenu)?.openMenu ?? null
}

/**
 * The card's timeline button (cards with a Linear issue, on the Board only): opens the timeline
 * popover beside the card, or closes it. It never opens or drags the card.
 */
export function CardTimelineButton({ card }: { card: AgentCard }) {
  const ctx = useContext(CardMenu)
  if (!ctx || timelineKey(card) === null) return null
  const open = ctx.popover?.kind === 'timeline' && ctx.popover.card === card.id
  return (
    <Tooltip label="Timeline" openDelay={400} disabled={open}>
      <ActionIcon
        size={20}
        variant={open ? 'light' : 'subtle'}
        color="gray"
        aria-label="Timeline"
        aria-expanded={open}
        data-testid={`agents-card-timeline-${card.key}`}
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          ctx.toggleTimeline(card.id)
        }}
      >
        <IconTimeline size={15} stroke={1.75} />
      </ActionIcon>
    </Tooltip>
  )
}

/** The comment Isaac writes on a card for Astra. Enter sends, Shift+Enter starts a new line. */
function CommentComposer({ card, onClose }: { card: AgentCard; onClose: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const who = assistantTitle(COMMENT_AGENT)
  const empty = text.trim() === ''
  const send = async (): Promise<void> => {
    if (busy || empty) return
    setBusy(true)
    setError(null)
    const failed = await sendToAssistant(COMMENT_AGENT, cardCommentMessage(card, text))
    setBusy(false)
    // Kept in the field when it did not go out, so nothing he wrote is lost.
    if (failed !== null) return setError(failed)
    onClose()
    openPlace(placeOf(`agent:${COMMENT_AGENT}`))
    notifications.show({ message: `Sent to ${who}`, autoClose: 2500 })
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    void send()
  }
  return (
    <>
      <Text size="sm" fw={600}>{`Comment to ${who}`}</Text>
      <Text size="xs" c="dimmed" lineClamp={2} className="eva-ab-comment-card">
        {card.key ? `${card.key} ${card.title}` : card.title}
      </Text>
      <Textarea
        data-autofocus
        data-testid="card-comment-text"
        aria-label={`Comment to ${who}`}
        placeholder={`${who} gets the card's ticket and PR links with it`}
        autosize
        minRows={3}
        maxRows={8}
        value={text}
        onChange={(e) => setText(e.currentTarget.value)}
        onKeyDown={onKey}
      />
      {error ? (
        <Text
          role="alert"
          size="sm"
          className="eva-ab-comment-error"
          data-testid="card-comment-error"
        >
          {error}
        </Text>
      ) : null}
      <div className="eva-ab-comment-actions">
        <Button size="xs" variant="default" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="xs"
          loading={busy}
          disabled={empty}
          data-testid="card-comment-send"
          onClick={() => void send()}
        >
          Send
        </Button>
      </div>
    </>
  )
}

/**
 * Wraps a Board card so its comment composer or its timeline opens as a popover beside it,
 * following the card as the board scrolls (flipping and shifting to stay on screen). Outside the
 * Board (the drag overlay) it is just the card.
 */
export function CardCommentAnchor({ card, children }: { card: AgentCard; children: ReactElement }) {
  const ctx = useContext(CardMenu)
  if (!ctx) return children
  const kind = ctx.popover?.card === card.id ? ctx.popover.kind : null
  const key = kind === 'timeline' ? timelineKey(card) : null
  return (
    <EvaPopover
      opened={kind !== null}
      onChange={(o) => {
        if (!o) ctx.close()
      }}
      position="right-start"
      width={kind === 'timeline' ? 360 : 340}
      middlewares={{ flip: true, shift: { padding: 8 } }}
      trapFocus={kind === 'comment'}
    >
      <EvaPopover.Target>{children}</EvaPopover.Target>
      <EvaPopover.Dropdown
        data-testid={kind === 'timeline' ? 'card-timeline-popover' : 'card-comment-popover'}
        {...(kind === 'timeline' ? { p: 0 } : {})}
      >
        {kind === 'comment' ? <CommentComposer card={card} onClose={ctx.close} /> : null}
        {key !== null ? <CardTimelinePanel card={card} timelineKey={key} /> : null}
      </EvaPopover.Dropdown>
    </EvaPopover>
  )
}

/**
 * The Board cards' right-click menu (also Shift+F10 or the context-menu key on a focused card):
 * "Comment to Astra" opens a composer popover at the card whose words go to Astra's thread as
 * Isaac's turn, headed by the card's key, title and links; then her chat opens for him to carry on.
 */
export function CardCommentMenu({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState<{ card: AgentCard; x: number; y: number } | null>(null)
  const [popover, setPopover] = useState<CardPopover | null>(null)
  const value = useMemo<CardComments>(
    () => ({
      openMenu: (card, x, y) => setMenu({ card, x, y }),
      popover,
      toggleTimeline: (card) =>
        setPopover((p) =>
          p?.kind === 'timeline' && p.card === card ? null : { card, kind: 'timeline' },
        ),
      close: () => setPopover(null),
    }),
    [popover],
  )
  const who = assistantTitle(COMMENT_AGENT)
  return (
    <CardMenu.Provider value={value}>
      {children}
      {/* Portalled to the body: a transformed ancestor would shift the fixed anchor off the pointer. */}
      {createPortal(
        <EvaMenu
          opened={menu !== null}
          onChange={(o) => {
            if (!o) setMenu(null)
          }}
          width={220}
          position="bottom-start"
          offset={0}
        >
          <EvaMenu.Target>
            <span
              className="eva-ab-menu-anchor"
              style={{ left: menu?.x ?? 0, top: menu?.y ?? 0 }}
              aria-hidden
            />
          </EvaMenu.Target>
          <EvaMenu.Dropdown data-testid="card-menu">
            <EvaMenu.Item
              data-testid="card-menu-comment"
              leftSection={<IconMessageForward size={16} stroke={1.5} />}
              onClick={() => {
                const card = menu?.card.id
                setPopover(card === undefined ? null : { card, kind: 'comment' })
                setMenu(null)
              }}
            >
              {`Comment to ${who}…`}
            </EvaMenu.Item>
          </EvaMenu.Dropdown>
        </EvaMenu>,
        document.body,
      )}
    </CardMenu.Provider>
  )
}
