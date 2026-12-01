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
import { Button, Text, Textarea } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconMessageForward } from '@tabler/icons-react'
import type { AgentCard } from '@evaos/contract'
import { placeOf } from '@evaos/shell-core'
import { assistantTitle, sendToAssistant } from '../assistants/assistant-send'
import { openPlace } from '../navigation/navigate'
import { EvaMenu, EvaPopover } from '../overlay'
import { COMMENT_AGENT, cardCommentMessage } from './card-comment'

type OpenCardMenu = (card: AgentCard, x: number, y: number) => void

interface CardComments {
  openMenu: OpenCardMenu
  /** The card whose comment popover is open, if any. */
  composing: string | null
  close: () => void
}

const CardMenu = createContext<CardComments | null>(null)

/** Opens the card menu at a viewport point; null outside the Board (the drag overlay). */
export function useCardMenu(): OpenCardMenu | null {
  return useContext(CardMenu)?.openMenu ?? null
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
 * Wraps a Board card so its comment composer opens as a popover beside it, following the card as
 * the board scrolls. Outside the Board (the drag overlay) it is just the card.
 */
export function CardCommentAnchor({ card, children }: { card: AgentCard; children: ReactElement }) {
  const ctx = useContext(CardMenu)
  if (!ctx) return children
  const opened = ctx.composing === card.id
  return (
    <EvaPopover
      opened={opened}
      onChange={(o) => {
        if (!o) ctx.close()
      }}
      position="right-start"
      width={340}
      trapFocus
    >
      <EvaPopover.Target>{children}</EvaPopover.Target>
      <EvaPopover.Dropdown data-testid="card-comment-popover">
        {opened ? <CommentComposer card={card} onClose={ctx.close} /> : null}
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
  const [composing, setComposing] = useState<string | null>(null)
  const value = useMemo<CardComments>(
    () => ({
      openMenu: (card, x, y) => setMenu({ card, x, y }),
      composing,
      close: () => setComposing(null),
    }),
    [composing],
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
                setComposing(menu?.card.id ?? null)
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
