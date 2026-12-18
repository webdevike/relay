import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { ActionIcon, Badge, HoverCard, UnstyledButton } from '@mantine/core'
import {
  IconBrandGit,
  IconBrandGithub,
  IconCheck,
  IconCircle,
  IconCopy,
  IconGitPullRequest,
  IconTicket,
} from '@tabler/icons-react'
import { shortTitle, trackingVerdicts, type AgentCard, type VaultSummary } from '@evaos/contract'
import { placeOf } from '@evaos/shell-core'
import { LinearMark } from '../chat/widgets/blocks/table'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { STATE_ICON } from '../agents-board/CardChips'
import { agoPhrase } from '../reviews/review-model'
import { agentTitle } from '../eva/names-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { openLink } from '../navigation/open-link'
import { openInApp } from '../navigation/open-in-app'
import { openTargetOf } from '../navigation/open-target'
import { EvaPopover } from '../overlay'
import { COPIED_MS, copyText } from '../pins/PinsList'
import { Tooltip } from '../ui/Tooltip'
import { STAGE_LABEL, StageStrip } from './StageStrip'
import { TicketChips } from './TicketChips'
import { nowLine } from './now-line'
import { stageBadge } from './stage-badge'
import { followFile, followSummaries, useVault } from './vault-store'
import './vault.css'

/** Tickets the rail shows before "N more". */
export const RAIL_TICKETS = 5

/**
 * The tickets assistant `agent`'s rail tracks (contract tracking.ts, the same rule for every
 * assistant): its Agents board cards that are actively worked (In Progress or In Review, agent
 * work in the last three days), as its `tracking.json` override steers them, by Linear priority
 * (urgent first, no priority last), then most recently active first. Time is the board's own, so
 * the list changes with the board.
 */
export function useAssistantTickets(agent: string | null): AgentCard[] {
  const board = useAgentsBoard((s) => s.board)
  return useMemo(() => {
    if (agent === null || board === null) return []
    const title = agentTitle(agent)
    const names = new Set([agent.toLowerCase(), ...(title ? [title.toLowerCase()] : [])])
    const override = board.tracking[agent]?.override ?? null
    return trackingVerdicts(board.cards, names, board.updatedAt, override).flatMap((v) =>
      v.shown && v.card ? [v.card] : [],
    )
  }, [agent, board])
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

/** Keeps a ticket's ledger text read (and reread on every change) for its hover card's Now line. */
function FollowLedger({ path }: { path: string }) {
  useMountEffect(() => followFile(path))
  return null
}

const ICON = { size: 13, stroke: 1.5 } as const

/** A ledger field that is a link (`linear: In Progress` is not). */
export const webUrl = (s: string | null | undefined): string | null =>
  s && /^https?:\/\//i.test(s) ? s : null

/** The PR's host, for its icon and words: eCard's Gitea, GitHub, else any. */
export function prHost(url: string): { name: string; Icon: typeof IconBrandGit } {
  const host = URL.canParse(url) ? new URL(url).hostname : ''
  if (host === 'git.dev.platform.ecardsystems.com') return { name: 'Gitea', Icon: IconBrandGit }
  if (host === 'github.com') return { name: 'GitHub', Icon: IconBrandGithub }
  return { name: 'its host', Icon: IconGitPullRequest }
}

/**
 * A row's quick links: the PR (the ledger's `pr:`, on Gitea for eCard), the Linear ticket, and
 * Copy, which copies only the Linear URL. An unknown link keeps its slot, empty, so rows align.
 * The rail's rows and the ticket detail's header share them.
 */
export function QuickLinks({
  ticketKey,
  pr,
  linear,
}: {
  ticketKey: string
  pr: string | null
  linear: string | null
}) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const open = (url: string) => (e: MouseEvent) => openLink(url, { target: openTargetOf(e) })
  const host = pr === null ? null : prHost(pr)
  return (
    <div className="eva-vault-links" data-copied={copied || undefined}>
      {pr !== null && host !== null ? (
        <Tooltip label={`Open the PR on ${host.name}`} openDelay={300} position="top">
          <ActionIcon
            variant="subtle"
            color="gray"
            size="xs"
            aria-label={`Open ${ticketKey}'s PR on ${host.name}`}
            data-testid={`ticket-pr-${ticketKey}`}
            onClick={open(pr)}
          >
            <host.Icon {...ICON} />
          </ActionIcon>
        </Tooltip>
      ) : (
        <span className="eva-vault-link-slot" aria-hidden />
      )}
      {linear !== null ? (
        <>
          <Tooltip label="Open in Linear" openDelay={300} position="top">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="xs"
              aria-label={`Open ${ticketKey} in Linear`}
              data-testid={`ticket-linear-${ticketKey}`}
              onClick={open(linear)}
            >
              <LinearMark size={12} />
            </ActionIcon>
          </Tooltip>
          <Tooltip
            label={copied ? 'Copied' : 'Copy the Linear link'}
            openDelay={300}
            position="top"
          >
            <ActionIcon
              variant="subtle"
              color="gray"
              size="xs"
              aria-label={copied ? 'Copied' : `Copy ${ticketKey}'s Linear link`}
              data-testid={`ticket-copy-${ticketKey}`}
              onClick={() =>
                void copyText(linear).then((ok) => {
                  if (!ok) return
                  setCopied(true)
                  clearTimeout(timer.current)
                  timer.current = window.setTimeout(() => setCopied(false), COPIED_MS)
                })
              }
            >
              {copied ? <IconCheck {...ICON} /> : <IconCopy {...ICON} />}
            </ActionIcon>
          </Tooltip>
        </>
      ) : (
        <>
          <span className="eva-vault-link-slot" aria-hidden />
          <span className="eva-vault-link-slot" aria-hidden />
        </>
      )}
    </div>
  )
}

/**
 * A row's status after its key, from the same Linear data the tracking rule reads: the host's
 * synced state (Linear's glyph in its own color), else this Mac's Linear read (the glyph in the
 * board's column color), else the ledger stage, dimmed.
 */
export function RowStatus({ card, stage }: { card: AgentCard; stage: string | null }) {
  const synced = card.ticket?.state ?? null
  const name = synced?.name ?? card.linear?.state ?? null
  if (name === null) {
    return stage ? (
      <span className="eva-vault-status" data-ledger data-testid={`ticket-status-${card.key}`}>
        {stage}
      </span>
    ) : null
  }
  const Glyph = STATE_ICON[synced?.type ?? card.linear?.stateType ?? ''] ?? IconCircle
  return (
    <span
      className="eva-vault-status"
      data-column={synced ? undefined : card.column}
      style={synced ? { color: synced.color } : undefined}
      data-testid={`ticket-status-${card.key}`}
    >
      <Glyph size={12} stroke={1.75} aria-hidden />
      <span className="eva-vault-status-name">{name}</span>
    </span>
  )
}

/**
 * One ticket in the rail: its key and Linear status with the stage dots under it, and quick links
 * (PR, Linear, copy the Linear link) on the right. Hovering the row shows the preview to its right
 * (title, stage, strip, PR and Linear); a click on the row opens the ticket's detail view beside
 * the chat.
 */
function TicketKey({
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
  const pr = webUrl(summary?.pr) ?? card.ticket?.prs[0]?.url ?? card.pr?.url ?? null
  const linear = webUrl(summary?.linear) ?? card.linear?.url ?? null
  const ledger = useVault((s) => {
    const f = summary === null ? undefined : s.files[summary.ledger]
    return f?.kind === 'text' ? f.text : null
  })
  const now = nowLine(ledger, summary)
  const badge = strip ? stageBadge(summary) : null
  return (
    <HoverCard
      position="right-start"
      offset={20}
      width={260}
      openDelay={350}
      closeDelay={120}
      withinPortal
    >
      <HoverCard.Target>
        <div className="eva-vault-row" data-testid={`ticket-row-${card.key}`}>
          <UnstyledButton
            className="eva-vault-ticket"
            data-testid={`ticket-key-${card.key}`}
            aria-label={`Open ${card.key}: ${card.title}`}
            onClick={(e) => {
              openInApp(placeOf(`vault:${card.key}`), openTargetOf(e))
              onOpened?.()
            }}
          >
            <span className="eva-vault-ticket-line">
              <span className="eva-vault-ticket-key">{card.key}</span>
              <RowStatus card={card} stage={stage} />
            </span>
            {strip ? <StageStrip summary={summary} live={card.running} /> : null}
          </UnstyledButton>
          <QuickLinks ticketKey={card.key} pr={pr} linear={linear} />
          {summary === null ? null : <FollowLedger key={summary.ledger} path={summary.ledger} />}
        </div>
      </HoverCard.Target>
      <HoverCard.Dropdown className="eva-vault-preview" data-testid={`ticket-preview-${card.key}`}>
        <div className="eva-vault-preview-head">
          <span className="eva-vault-key">{card.key}</span>
          {badge ? (
            <Badge
              ml="auto"
              size="xs"
              variant="light"
              color={badge.color}
              data-testid={`ticket-stage-badge-${card.key}`}
            >
              {badge.label}
            </Badge>
          ) : stage ? (
            <span className="eva-vault-preview-stage">{stage}</span>
          ) : null}
        </div>
        <div className="eva-vault-preview-title">{shortTitle(card.title)}</div>
        {now === null ? null : (
          <div className="eva-vault-preview-now" data-testid={`ticket-now-${card.key}`}>
            <span className="eva-vault-preview-now-text" title={now.text}>
              Now: {now.text}
            </span>
            {now.at === null ? null : (
              <span className="eva-vault-preview-now-at">{agoPhrase(now.at, Date.now())}</span>
            )}
          </div>
        )}
        {strip ? <StageStrip summary={summary} live={card.running} /> : null}
        <TicketChips card={card} pr={summary?.pr ?? null} linear={summary?.linear ?? null} />
      </HoverCard.Dropdown>
    </HoverCard>
  )
}

/** The rail's "Currently tracking" panel: one row per ticket; a click opens its detail view beside the chat. */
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
    <section className="eva-vault-rail" aria-label="Currently tracking" data-testid="ticket-rail">
      <FollowSummaries key={keys.join(',')} keys={keys} />
      <div className="eva-vault-rail-title">Currently tracking</div>
      <div className="eva-vault-tickets">
        {shown.map((c) => (
          <TicketKey key={c.id} card={c} summary={summaries[c.key] ?? null} onOpened={onOpened} />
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

/** The chat header's ticket count: where the rail does not fit, it opens the same keys in a popover. */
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
