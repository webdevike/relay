import { useMemo, useState } from 'react'
import { UnstyledButton } from '@mantine/core'
import { IconTicket } from '@tabler/icons-react'
import type { AgentCard, VaultSummary } from '@evaos/contract'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { agentTitle } from '../eva/names-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { EvaPopover } from '../overlay'
import { openTab } from '../tiling/tiling-store'
import { Tooltip } from '../ui/Tooltip'
import { STAGE_LABEL, StageStrip } from './StageStrip'
import { followSummaries, useVault } from './vault-store'
import './vault.css'

/** Cards the rail shows before "N more". */
export const RAIL_TICKETS = 5

const TICKET_KEY = /^[A-Z][A-Z0-9]*-\d+$/

/**
 * The tickets assistant `agent` is on, as the Agents board places them (derive.ts): its cards
 * with a ticket key, not done and not stale, most recently active first.
 */
export function useAssistantTickets(agent: string | null): AgentCard[] {
  const cards = useAgentsBoard((s) => s.board?.cards)
  return useMemo(() => {
    if (agent === null || cards === undefined) return []
    const names = new Set([agent.toLowerCase(), agentTitle(agent)?.toLowerCase()])
    return cards
      .filter(
        (c) =>
          c.agent !== null &&
          names.has(c.agent.toLowerCase()) &&
          TICKET_KEY.test(c.key) &&
          c.column !== 'done' &&
          !c.stale,
      )
      .sort((a, b) => (b.activityAt ?? 0) - (a.activityAt ?? 0))
  }, [agent, cards])
}

/** Keeps the Agents board current while an assistant's thread shows its rail. */
export function FollowBoard() {
  useMountEffect(startAgentsBoard)
  return null
}

function FollowSummaries({ keys }: { keys: readonly string[] }) {
  useMountEffect(() => followSummaries(keys))
  return null
}

function TicketCard({
  card,
  summary,
  onOpened,
}: {
  card: AgentCard
  summary: VaultSummary | null
  onOpened: (() => void) | undefined
}) {
  const stage = summary?.current ? STAGE_LABEL[summary.current] : card.stage
  // A ticket from before the build stages (no check ever ran, no stage named) has no strip.
  const strip =
    summary !== null &&
    (summary.current !== null || summary.stages.some((s) => s.status !== 'none'))
  return (
    <UnstyledButton
      className="eva-vault-card"
      data-testid={`ticket-card-${card.key}`}
      aria-label={`Open ${card.key} ${card.title}`}
      onClick={() => {
        openTab({ kind: 'vault', key: card.key })
        onOpened?.()
      }}
    >
      <span className="eva-vault-card-head">
        <span className="eva-vault-card-key">{card.key}</span>
        {stage ? <span className="eva-vault-card-stage">{stage}</span> : null}
      </span>
      <span className="eva-vault-card-title">{card.title}</span>
      {strip ? <StageStrip summary={summary} live={card.running} /> : null}
    </UnstyledButton>
  )
}

/** The rail's Tickets section: one small card per ticket; a click opens its vault beside the chat. */
export function TicketCards({
  cards,
  onOpened,
}: {
  cards: readonly AgentCard[]
  onOpened?: () => void
}) {
  const [all, setAll] = useState(false)
  const summaries = useVault((s) => s.summaries)
  const keys = cards.map((c) => c.key)
  const shown = all ? cards : cards.slice(0, RAIL_TICKETS)
  const more = cards.length - RAIL_TICKETS
  return (
    <section className="eva-vault-rail" aria-label="Tickets" data-testid="ticket-rail">
      <FollowSummaries key={keys.join(',')} keys={keys} />
      <div className="eva-pins-title">Tickets</div>
      <div className="eva-vault-cards">
        {shown.map((c) => (
          <TicketCard key={c.id} card={c} summary={summaries[c.key] ?? null} onOpened={onOpened} />
        ))}
      </div>
      {more > 0 ? (
        <UnstyledButton
          className="eva-vault-more"
          data-testid="ticket-rail-more"
          onClick={() => setAll(!all)}
        >
          {all ? 'Show fewer' : `${more} more`}
        </UnstyledButton>
      ) : null}
    </section>
  )
}

/** The chat header's ticket count: where the rail does not fit, it opens the same cards in a popover. */
export function TicketsButton({ cards }: { cards: readonly AgentCard[] }) {
  const [open, setOpen] = useState(false)
  return (
    <EvaPopover
      opened={open}
      onChange={setOpen}
      position="bottom-end"
      width={280}
      testid="tickets-button-target"
    >
      <EvaPopover.Target>
        <Tooltip label="Tickets" position="bottom" openDelay={400} disabled={open}>
          <UnstyledButton
            className="eva-header-btn eva-ctx-btn eva-pins-btn"
            data-testid="tickets-button"
            data-open={open ? 'true' : undefined}
            aria-label={`Tickets, ${cards.length}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <IconTicket size={15} stroke={1.5} aria-hidden />
            <span className="eva-pins-count">{cards.length}</span>
          </UnstyledButton>
        </Tooltip>
      </EvaPopover.Target>
      <EvaPopover.Dropdown>
        <div className="eva-pins-pop" data-testid="tickets-popover">
          <TicketCards cards={cards} onOpened={() => setOpen(false)} />
        </div>
      </EvaPopover.Dropdown>
    </EvaPopover>
  )
}
