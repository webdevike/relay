import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  ActionIcon,
  Button,
  Group,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from '@mantine/core'
import { useElementSize } from '@mantine/hooks'
import { notifications, type NotificationData } from '@mantine/notifications'
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  rectIntersection,
  type CollisionDetection,
  useDroppable,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import {
  IconAt,
  IconDots,
  IconEyeOff,
  IconLayoutKanban,
  IconPlus,
  IconX,
  IconRefresh,
  IconSearch,
} from '@tabler/icons-react'
import type { Place } from '@evaos/shell-core'
import { AGENT_COLUMNS, type AgentBoard, type AgentCard, type AgentColumn } from '@evaos/contract'
import { ListEmpty } from '../ui/list'
import { EvaMenu, EvaModal } from '../overlay'
import { AgentCardView, CardFace, useCardSensors } from './AgentCard'
import { CardCommentMenu } from './CardCommentMenu'
import { COLUMN_ICON } from './CardChips'
import { CompactHiddenColumns, HiddenColumns, dropId } from './HiddenColumns'
import { openAgentLink } from './agent-link'
import { useCardMove, type CardMove } from './card-move-actor'
import { openPlace } from '../navigation/navigate'
import { cardPlace } from '../tickets/ticket-place'
import { NewIssueDialog } from '../tickets/IssueActions'
import { parseOneOf, usePref } from '../ui-prefs'
import { BoardTimeline } from './BoardTimeline'
import {
  hideColumn,
  selectCard,
  selectCompactColumn,
  setBoardFilters,
  startAgentsBoard,
  syncTickets,
  useAgentsBoard,
} from './agents-store'
import {
  COLUMN_TITLE,
  byColumn,
  freshnessLabel,
  needsIsaac,
  visibleCards,
  waitingCount,
  type TicketsSource,
} from './board-view'
import './agents-board.css'

/** Re-renders every 30 s, so "5m ago" stays true between boards. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(t)
  }, [])
  return now
}

/**
 * A card opens its own target (a helper's chat, a harness pane) or, for a ticket or work item, its
 * page; the board marks it as the one last opened.
 */
function openCard(card: AgentCard): void {
  if (card.openTarget.kind === 'link') return openAgentLink(card.openTarget.open, 'here')
  const place = cardPlace(card)
  if (place === null) return
  selectCard(card.id)
  openPlace(place)
}

/** Where the board was scrolled when it was left (to a ticket's page), so coming back keeps it. */
let boardScroll: { left: number; cols: Record<string, number> } | null = null

function saveBoardScroll(el: HTMLElement): void {
  const cols: Record<string, number> = {}
  for (const col of el.querySelectorAll<HTMLElement>('section[data-column]')) {
    const cards = col.querySelector<HTMLElement>('.eva-ab-colviewport')
    if (cards && col.dataset.column) cols[col.dataset.column] = cards.scrollTop
  }
  boardScroll = { left: el.scrollLeft, cols }
}

function restoreBoardScroll(el: HTMLElement): void {
  if (boardScroll === null) return
  el.scrollLeft = boardScroll.left
  for (const [column, top] of Object.entries(boardScroll.cols)) {
    const cards = el.querySelector<HTMLElement>(
      `section[data-column="${column}"] .eva-ab-colviewport`,
    )
    if (cards) cards.scrollTop = top
  }
}

/**
 * The board's scroll survives leaving the page: kept as it scrolls (the page may be hidden before
 * it unmounts, which reads as 0), put back as it mounts and again for up to 2 s after, while the
 * pane it lands in is still taking its width and the cards are still loading (slow on a busy
 * machine). A timer, not frames: a hidden window has none. Isaac's own wheel, pointer or key
 * input ends the retries, so his scroll is never pulled back.
 */
function useBoardScroll(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!enabled || el === null) return
    const target = boardScroll
    const sticks = (): boolean => target === null || el.scrollLeft === target.left
    let tries = 0
    restoreBoardScroll(el)
    let pending = !sticks()
    const stop = (): void => {
      pending = false
      window.clearInterval(timer)
    }
    const timer = window.setInterval(() => {
      restoreBoardScroll(el)
      pending = !sticks() && ++tries < 40
      if (!pending) window.clearInterval(timer)
    }, 50)
    // Every real position is kept; one clamped while the pane still takes its width is not, nor
    // the 0 a board reads while hidden on its way out.
    const onScroll = (): void => {
      if (el.clientWidth === 0 || (pending && !sticks())) return
      stop()
      saveBoardScroll(el)
    }
    // Isaac's input ends the restore and keeps where the board is now: leaving by a click or key
    // can beat the scroll event (fired on a later frame), and the board may be hidden before it
    // unmounts, so this is the last reliable read.
    const onInput = (): void => {
      stop()
      if (el.clientWidth > 0) saveBoardScroll(el)
    }
    const input = ['wheel', 'pointerdown', 'keydown', 'click'] as const
    el.addEventListener('scroll', onScroll, { capture: true, passive: true })
    for (const kind of input) el.addEventListener(kind, onInput, { capture: true, passive: true })
    return () => {
      window.clearInterval(timer)
      el.removeEventListener('scroll', onScroll, { capture: true })
      for (const kind of input) el.removeEventListener(kind, onInput, { capture: true })
    }
  }, [enabled])
  return ref
}

function ColumnHead({
  column,
  count,
  onAdd,
  hidden = false,
}: {
  column: AgentColumn
  count: number
  onAdd?: (column: AgentColumn) => void
  hidden?: boolean
}) {
  const [menu, setMenu] = useState(false)
  const Glyph = COLUMN_ICON[column]
  return (
    <div className="eva-ab-colhead" data-column={column} data-testid={`agents-col-${column}`}>
      <Glyph size={16} stroke={1.75} className="eva-ab-colicon" aria-hidden />
      <span className="eva-ab-colname">{COLUMN_TITLE[column]}</span>
      <span className="eva-ab-count" data-testid={`agents-count-${column}`}>
        {count}
      </span>
      <span className="eva-ab-spacer" />
      {!hidden ? (
        <EvaMenu opened={menu} onChange={setMenu} position="bottom-end" width={180}>
          <EvaMenu.Target>
            <ActionIcon
              variant="subtle"
              color="gray"
              size={24}
              className="eva-ab-colmenu"
              data-open={menu || undefined}
              aria-label={`${COLUMN_TITLE[column]} column menu`}
              data-testid={`agents-colmenu-${column}`}
            >
              <IconDots size={15} stroke={1.5} />
            </ActionIcon>
          </EvaMenu.Target>
          <EvaMenu.Dropdown>
            <EvaMenu.Item
              leftSection={<IconEyeOff size={15} stroke={1.5} />}
              onClick={() => hideColumn(column)}
              data-testid={`agents-hide-${column}`}
            >
              Hide column
            </EvaMenu.Item>
          </EvaMenu.Dropdown>
        </EvaMenu>
      ) : null}
      {onAdd ? (
        <ActionIcon
          variant="subtle"
          color="gray"
          size={24}
          className="eva-ab-colmenu"
          aria-label={`Add task to ${COLUMN_TITLE[column]}`}
          data-testid={`agents-add-${column}`}
          onClick={() => onAdd(column)}
        >
          <IconPlus size={15} stroke={1.75} />
        </ActionIcon>
      ) : null}
    </div>
  )
}

function Column({
  column,
  cards,
  selected,
  now,
  onAdd,
  hidden,
  compact = false,
}: {
  column: AgentColumn
  cards: readonly AgentCard[]
  selected: string | null
  now: number
  onAdd?: (column: AgentColumn) => void
  hidden?: boolean
  compact?: boolean
}) {
  const drop = useDroppable({ id: dropId(column), data: { column } })
  return (
    <section
      ref={drop.setNodeRef}
      className="eva-ab-col"
      data-column={column}
      data-over={drop.isOver || undefined}
      aria-label={COLUMN_TITLE[column]}
    >
      <ColumnHead column={column} count={cards.length} onAdd={onAdd} hidden={hidden} />
      <ScrollArea
        className="eva-ab-colscroll"
        classNames={{ viewport: 'eva-ab-colviewport', content: 'eva-ab-cards' }}
        scrollbars="y"
        scrollbarSize={6}
        scrollHideDelay={400}
      >
        {cards.map((c) => (
          <AgentCardView
            key={c.id}
            card={c}
            now={now}
            active={c.id === selected}
            onOpen={() => openCard(c)}
          />
        ))}
        {compact && cards.length === 0 ? (
          <Text size="sm" c="dimmed" className="eva-ab-empty-column">
            No cards here.
          </Text>
        ) : null}
      </ScrollArea>
    </section>
  )
}

/** Freshness of the synced tickets, and Refresh (asks the host to sync; rests 30 s after). */
function Freshness({ tickets, now }: { tickets: TicketsSource; now: number }) {
  const resting = useAgentsBoard((s) => s.syncRestUntil > 0)
  const host = tickets.source === 'host'
  const why = host
    ? tickets.syncAs
      ? `Syncing as ${tickets.syncAs}`
      : 'Synced from the Relay host'
    : 'Moving cards and Waiting on you need Linear sync on the host'
  const refresh = async (): Promise<void> => {
    const error = await syncTickets()
    if (error !== null) notifications.show({ color: 'red', message: `Couldn't sync: ${error}` })
  }
  return (
    <span className="eva-ab-fresh">
      {host ? (
        <Tooltip
          label={`${why}. ${resting ? 'Refresh is on cooldown.' : 'Click to sync with Linear and GitHub now.'}`}
          openDelay={300}
          multiline
          maw={320}
        >
          <UnstyledButton
            className="eva-ab-freshbtn"
            aria-label="Refresh"
            disabled={resting}
            onClick={() => void refresh()}
            data-testid="agents-refresh"
          >
            <IconRefresh size={13} stroke={2} aria-hidden />
            <span className="eva-ab-freshtext" data-testid="agents-freshness">
              {freshnessLabel(tickets, now)}
            </span>
          </UnstyledButton>
        </Tooltip>
      ) : (
        <Tooltip label={why} openDelay={300} multiline maw={320}>
          <span className="eva-ab-freshtext" data-testid="agents-freshness">
            {freshnessLabel(tickets, now)}
          </span>
        </Tooltip>
      )}
    </span>
  )
}

function BoardBar({
  tickets,
  shown,
  waiting,
  now,
  compact,
}: {
  tickets: TicketsSource
  shown: number
  waiting: number
  now: number
  compact: boolean
}) {
  const filters = useAgentsBoard((s) => s.filters)
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape' && filters.query !== '') {
      e.stopPropagation()
      setBoardFilters({ query: '' })
    }
  }
  return (
    <div className="eva-ab-bar">
      <span className="eva-ab-items" data-testid="agents-summary">
        {shown === 1 ? '1 item' : `${shown} items`}
      </span>
      {!compact ? (
        <UnstyledButton
          className="eva-ab-waittog"
          aria-pressed={filters.waitingOnly}
          data-on={filters.waitingOnly || undefined}
          onClick={() => setBoardFilters({ waitingOnly: !filters.waitingOnly })}
          data-testid="agents-waiting"
        >
          <IconAt size={13} stroke={2} aria-hidden />
          Waiting on you
          <span className="eva-ab-waitn" data-testid="agents-waiting-count">
            {waiting}
          </span>
        </UnstyledButton>
      ) : null}
      <Freshness tickets={tickets} now={now} />
      <span className="eva-ab-spacer" />
      <TextInput
        size="xs"
        placeholder="Search"
        leftSection={<IconSearch size={14} stroke={1.5} />}
        value={filters.query}
        onChange={(e) => setBoardFilters({ query: e.currentTarget.value })}
        onKeyDown={onSearchKey}
        aria-label="Search cards by key, title, session, agent or assignee"
        data-testid="agents-search"
        className="eva-ab-search"
        rightSection={
          filters.query ? (
            <ActionIcon
              variant="subtle"
              color="gray"
              size={24}
              aria-label="Clear search"
              onClick={() => setBoardFilters({ query: '' })}
            >
              <IconX size={13} />
            </ActionIcon>
          ) : null
        }
      />
    </div>
  )
}

const MOVE_TOAST = 'agents-move'

function toastAction(label: string, run: () => void) {
  return (
    <Button
      variant="subtle"
      size="compact-sm"
      data-testid={`agents-move-${label.toLowerCase()}`}
      onClick={() => {
        notifications.hide(MOVE_TOAST)
        run()
      }}
    >
      {label}
    </Button>
  )
}

/** The toast a move's outcome shows: Undo on a settled move, Retry on a failed one. */
function moveToast(move: CardMove, key: (id: string) => string): NotificationData | null {
  const view = move.view
  switch (view.kind) {
    case 'staysPut':
      return { color: 'yellow', message: view.message }
    case 'conflict':
      return { color: 'red', message: view.message }
    case 'failed':
      return {
        color: 'red',
        autoClose: false,
        message: (
          <span className="eva-ab-toast">
            <span>{view.message}</span>
            {toastAction('Retry', move.retry)}
          </span>
        ),
      }
    case 'unknown':
      return { loading: true, autoClose: false, message: 'Checking whether it moved' }
    case 'settled':
      return {
        autoClose: 8000,
        message: (
          <span className="eva-ab-toast">
            <span>
              Moved {key(view.cardId)} to {COLUMN_TITLE[view.to]}
            </span>
            {view.canUndo ? toastAction('Undo', move.undo) : null}
          </span>
        ),
      }
    default:
      return null
  }
}

/**
 * One toast per move outcome. A refused or conflicting move is dismissed once it's said (its
 * column already rolled back); a settled move's Undo window closing doesn't toast again.
 */
function useMoveToasts(move: CardMove, keyOf: (id: string) => string): void {
  const latest = useRef({ move, keyOf })
  latest.current = { move, keyOf }
  const said = useRef('')
  const { view } = move
  useEffect(() => {
    const { move: m, keyOf: key } = latest.current
    const sig = 'cardId' in view ? `${view.kind}:${view.cardId}` : view.kind
    if (sig === said.current) return
    said.current = sig
    const toast = moveToast(m, key)
    if (toast === null) return
    notifications.hide(MOVE_TOAST)
    notifications.show({ id: MOVE_TOAST, ...toast })
    if (view.kind === 'staysPut' || view.kind === 'conflict') m.cancel()
  }, [view])
}

/** A Done or Canceled move asks first; an ambiguous column asks which status. */
function MoveDialogs({ move, cards }: { move: CardMove; cards: readonly AgentCard[] }) {
  const { view } = move
  const keyOf = (id: string): string => {
    const c = cards.find((x) => x.id === id)
    return c?.key ?? c?.title ?? 'the card'
  }
  useMoveToasts(move, keyOf)
  const confirming = view.kind === 'confirming' ? view : null
  const picking = view.kind === 'pickState' ? view : null
  return (
    <>
      <EvaModal
        opened={confirming !== null}
        onClose={move.cancel}
        title={confirming ? `Move ${keyOf(confirming.cardId)} to ${confirming.stateName}?` : ''}
        testid="agents-move-confirm"
      >
        <Stack gap="md">
          <Text size="sm">This changes its status in Linear.</Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={move.cancel}>
              Cancel
            </Button>
            <Button onClick={move.confirm} data-testid="agents-move-confirm-ok">
              Move
            </Button>
          </Group>
        </Stack>
      </EvaModal>
      <EvaModal
        opened={picking !== null}
        onClose={move.cancel}
        title={picking ? `Which status for ${keyOf(picking.cardId)}?` : ''}
        testid="agents-move-pick"
      >
        <Stack gap="xs">
          {picking?.options.map((o) => (
            <Button
              key={o.id}
              variant="default"
              justify="flex-start"
              onClick={() => move.pick(o.id)}
            >
              {o.name}
            </Button>
          ))}
        </Stack>
      </EvaModal>
    </>
  )
}

/** Prefer the column actually under the pointer, including a small hidden row or narrow tab. */
const collide: CollisionDetection = (args) => {
  const hits = pointerWithin(args)
  return hits.length > 0 ? hits : rectIntersection(args)
}

function CompactColumn({
  column,
  count,
  active,
}: {
  column: AgentColumn
  count: number
  active: boolean
}) {
  const Glyph = COLUMN_ICON[column]
  const drop = useDroppable({
    id: active ? `tab:${column}` : dropId(column),
    data: { column },
    disabled: active,
  })
  return (
    <UnstyledButton
      ref={drop.setNodeRef}
      className="eva-ab-waittog"
      data-column={column}
      data-on={active || undefined}
      data-over={drop.isOver || undefined}
      aria-pressed={active}
      onClick={() => selectCompactColumn(column)}
      data-testid={`agents-compact-${column}`}
    >
      <Glyph size={14} stroke={1.75} className="eva-ab-colicon" aria-hidden />
      {COLUMN_TITLE[column]} <span className="eva-ab-waitn">{count}</span>
    </UnstyledButton>
  )
}

function Board({
  cards,
  selected,
  now,
  move,
  compact,
  waiting,
  waitingCards,
  onAdd,
}: {
  cards: readonly AgentCard[]
  selected: string | null
  now: number
  move: CardMove
  compact: boolean
  waiting: number
  waitingCards: readonly AgentCard[]
  onAdd?: (column: AgentColumn) => void
}) {
  const hidden = useAgentsBoard((s) => s.hidden)
  const compactColumn = useAgentsBoard((s) => s.compactColumn)
  const scroll = useBoardScroll(!compact)
  const [dragging, setDragging] = useState<AgentCard | null>(null)
  const sensors = useCardSensors()
  const cols = byColumn(cards, move.columnOf)
  const visible = AGENT_COLUMNS.filter((c) => !hidden.includes(c))
  const onDragStart = ({ active }: DragStartEvent): void => {
    setDragging((active.data.current as { card: AgentCard } | undefined)?.card ?? null)
  }
  const onDragEnd = ({ active, over }: DragEndEvent): void => {
    setDragging(null)
    const card = (active.data.current as { card: AgentCard } | undefined)?.card
    const to = (over?.data.current as { column: AgentColumn } | undefined)?.column
    if (!card || !to || to === (move.columnOf(card.id) ?? card.column)) return
    move.drop(card, to)
  }
  return (
    <CardCommentMenu>
      <DndContext
        sensors={sensors}
        collisionDetection={collide}
        accessibility={{
          screenReaderInstructions: {
            draggable: 'Press Enter or Space to open this card. Drag it to a column to move it.',
          },
        }}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => {
          setDragging(null)
        }}
      >
        {compact ? (
          <div className="eva-ab-compact-tabs" role="group" aria-label="Board columns">
            <UnstyledButton
              className="eva-ab-waittog"
              aria-pressed={compactColumn === null}
              data-on={compactColumn === null || undefined}
              data-testid="agents-waiting"
              onClick={() => selectCompactColumn(null)}
            >
              <IconAt size={13} stroke={2} aria-hidden />
              Waiting on you
              <span className="eva-ab-waitn" data-testid="agents-waiting-count">
                {waiting}
              </span>
            </UnstyledButton>
            {visible.map((column) => (
              <CompactColumn
                key={column}
                column={column}
                count={cols[column].length}
                active={column === compactColumn}
              />
            ))}
            <CompactHiddenColumns columns={hidden} cards={cols} active={compactColumn} />
          </div>
        ) : null}
        <ScrollArea
          className="eva-ab-board-frame"
          classNames={{ content: 'eva-ab-board' }}
          scrollbars={compact ? false : 'x'}
          scrollbarSize={6}
          scrollHideDelay={400}
          viewportRef={compact ? undefined : scroll}
          viewportProps={{ 'data-testid': 'agents-board' } as React.ComponentProps<'div'>}
        >
          {compact ? (
            compactColumn === null ? (
              <section className="eva-ab-compact-waiting eva-ab-cards" aria-label="Waiting on you">
                {waitingCards.map((card) => (
                  <AgentCardView
                    key={card.id}
                    card={card}
                    now={now}
                    active={card.id === selected}
                    onOpen={() => openCard(card)}
                  />
                ))}
                {waitingCards.length === 0 ? (
                  <Text size="sm" c="dimmed" className="eva-ab-empty-column">
                    Nothing is waiting on you.
                  </Text>
                ) : null}
              </section>
            ) : (
              <Column
                key={compactColumn}
                column={compactColumn}
                cards={cols[compactColumn]}
                selected={selected}
                now={now}
                onAdd={onAdd}
                hidden={hidden.includes(compactColumn)}
                compact
              />
            )
          ) : (
            <>
              {visible.map((col) => (
                <Column
                  key={col}
                  column={col}
                  cards={cols[col]}
                  selected={selected}
                  now={now}
                  onAdd={onAdd}
                />
              ))}
              <HiddenColumns columns={hidden} cards={cols} onOpen={openCard} />
            </>
          )}
        </ScrollArea>
        <DragOverlay dropAnimation={null}>
          {dragging ? (
            <div className="eva-ab-card" data-overlay inert>
              <CardFace card={dragging} now={now} onOpen={() => undefined} />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </CardCommentMenu>
  )
}

type BoardView = 'board' | 'timeline'
const VIEW_PREF = 'agents.view'
const parseView = parseOneOf<BoardView>(['board', 'timeline'])

/** Title and the view switch (`agents.view`, kept in layout.json). */
function PageHead({
  view,
  onView,
  onAdd,
}: {
  view: BoardView
  onView(view: BoardView): void
  onAdd?: () => void
}) {
  return (
    <header className="eva-ab-head">
      <h1 className="eva-ab-title" data-page-title>
        {view === 'timeline' ? 'Timeline' : 'Board'}
      </h1>
      <SegmentedControl
        size="xs"
        value={view}
        onChange={(v) => onView(v as BoardView)}
        className="eva-ab-viewsw"
        aria-label="View"
        data-testid="agents-view"
        data={[
          { value: 'board', label: <span data-testid="agents-view-board">Board</span> },
          { value: 'timeline', label: <span data-testid="agents-view-timeline">Timeline</span> },
        ]}
      />
      {onAdd ? (
        <UnstyledButton className="eva-ab-new" onClick={onAdd}>
          <IconPlus size={14} stroke={2} aria-hidden />
          New task
        </UnstyledButton>
      ) : null}
    </header>
  )
}

/** No board yet (reading, or main couldn't), or a board with nothing on it. */
function NoCards({ board, error }: { board: AgentBoard | null; error: string | null }) {
  if (board !== null)
    return (
      <ListEmpty
        data-testid="agents-empty"
        icon={<IconLayoutKanban size={24} stroke={1.5} />}
        title="Nothing on the board yet"
      >
        Your Linear tickets, work items and running helpers show up here.
      </ListEmpty>
    )
  if (error)
    return (
      <ListEmpty role="alert" data-testid="agents-error" title="Could not read the board">
        {error}
      </ListEmpty>
    )
  return (
    <div className="eva-ab-loading" data-testid="agents-loading">
      Reading tickets, sessions and helpers
    </div>
  )
}

/** The columns view: toolbar, then the columns or why there are none. */
function BoardContent({
  move,
  compact,
  onAdd,
}: {
  move: CardMove
  compact: boolean
  onAdd?: (column: AgentColumn) => void
}) {
  const board = useAgentsBoard((s) => s.board)
  const error = useAgentsBoard((s) => s.error)
  const selected = useAgentsBoard((s) => s.selected)
  const filters = useAgentsBoard((s) => s.filters)
  const handled = useAgentsBoard((s) => s.handled)
  const now = useNow()
  const all = board?.cards ?? []
  const shown = visibleCards(all, compact ? { ...filters, waitingOnly: false } : filters, handled)
  const waiting = waitingCount(all, handled)
  return (
    <>
      {board ? (
        <BoardBar
          tickets={board.sources.tickets}
          shown={shown.length}
          waiting={waiting}
          now={now}
          compact={compact}
        />
      ) : null}
      {board && all.length > 0 ? (
        <Board
          cards={shown}
          selected={selected}
          now={now}
          move={move}
          compact={compact}
          waiting={waiting}
          waitingCards={compact ? shown.filter((c) => needsIsaac(c, handled)) : []}
          onAdd={onAdd}
        />
      ) : (
        <NoCards board={board} error={error} />
      )}
    </>
  )
}

/**
 * The Board page: everything the agents work on and Isaac's synced Linear tickets, as Linear's
 * board. A ticket or work item opens its page (`ticket:`); a run opens its own target. Dragging a
 * ticket to another column moves it in Linear (through the host's write gate). The Timeline view
 * plans the same synced tickets by date.
 */
export function AgentBoardPage(_props: { place: Place }) {
  useEffect(() => startAgentsBoard(), [])
  const cards = useAgentsBoard((s) => s.board?.cards)
  const source = useAgentsBoard((s) => s.board?.sources.tickets)
  const canAdd = source?.writes === true && source.issueActions === true
  const [newIssue, setNewIssue] = useState<AgentColumn | 'any' | null>(null)
  const { ref, width } = useElementSize()
  const compact = width > 0 && width <= 650
  const move = useCardMove()
  const [view, setView] = usePref<BoardView>(VIEW_PREF, 'board', parseView)

  return (
    <div className="eva-ab" ref={ref} data-testid="page-board" data-compact={compact || undefined}>
      <div className="eva-ab-main">
        <PageHead
          view={view}
          onView={setView}
          onAdd={canAdd ? () => setNewIssue('any') : undefined}
        />
        {view === 'timeline' ? (
          <BoardTimeline />
        ) : (
          <BoardContent move={move} compact={compact} onAdd={canAdd ? setNewIssue : undefined} />
        )}
      </div>
      <MoveDialogs move={move} cards={cards ?? []} />
      {canAdd && newIssue !== null ? (
        <NewIssueDialog
          opened
          onClose={() => setNewIssue(null)}
          column={newIssue === 'any' ? undefined : newIssue}
        />
      ) : null}
    </div>
  )
}
