// The ticket's pull requests as one card under the summary, after the board prototype: each row is
// the PR's glyph, #number, title, its state pill, a dot for its checks (and one for conflicts) and
// a chevron; a row opens the PR's page. Facts come from the host's PR facts, else the card's.
import { UnstyledButton } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { IconChevronRight } from '@tabler/icons-react'
import type { AgentCard } from '@evaos/contract'
import type { Place } from '@evaos/shell-core'
import { PR_ICON } from '../agents-board/CardChips'
import type { TicketPr } from '../agents-board/ticket-prs'
import { prSignalsOf, prStatusOf } from './pr-status'
import type { TicketData } from './ticket-data'
import { ticketPlace, type TicketRef } from './ticket-place'

function PrRow({
  at,
  pr,
  data,
  card,
  go,
}: {
  at: TicketRef
  pr: TicketPr
  data: TicketData
  card: AgentCard | null
  go: (p: Place) => void
}) {
  const signals = prSignalsOf(pr, data.detail?.prFacts ?? [], card)
  const status = prStatusOf(signals)
  const state = signals.state
  const Glyph = PR_ICON[state ?? 'open']
  return (
    <UnstyledButton
      className="eva-tk-prl-row"
      data-pr={state ?? undefined}
      onClick={() => go(ticketPlace(at.id, { item: at.kind === 'item', pr }))}
      data-testid={`ticket-prlist-${pr.repo.split('/')[1]}-${pr.number}`}
    >
      <Glyph size={16} stroke={1.75} className="eva-tk-prglyph" aria-hidden />
      <span className="eva-tk-dim eva-tk-prl-n">#{pr.number}</span>
      <span className="eva-tk-rel-t" title={pr.title ?? pr.repo}>
        {pr.title ?? pr.repo}
      </span>
      {state ? (
        <span className="eva-tk-prl-state" data-pr={state}>
          {status.state}
        </span>
      ) : null}
      {signals.checks && signals.checks !== 'none' ? (
        <Tooltip label={status.checks} openDelay={300}>
          <i
            role="img"
            aria-label={status.checks}
            className="eva-tk-dot eva-tk-prl-ci"
            data-ci={signals.checks}
          />
        </Tooltip>
      ) : null}
      {signals.mergeState === 'DIRTY' ? (
        <Tooltip label={status.conflicts ?? 'Conflicts'} openDelay={300}>
          <i
            role="img"
            aria-label="Conflicts"
            className="eva-tk-dot eva-tk-prl-ci"
            data-ci="conflict"
          />
        </Tooltip>
      ) : null}
      <IconChevronRight size={14} stroke={1.75} className="eva-tk-dim" aria-hidden />
    </UnstyledButton>
  )
}

export function PrList({
  at,
  prs,
  data,
  card,
  go,
}: {
  at: TicketRef
  prs: readonly TicketPr[]
  data: TicketData
  card: AgentCard | null
  go: (p: Place) => void
}) {
  if (prs.length === 0) return null
  return (
    <section className="eva-tk-prl" data-testid="ticket-prlist">
      <div className="eva-tk-prl-h">Pull requests</div>
      {prs.map((p) => (
        <PrRow key={`${p.repo}#${p.number}`} at={at} pr={p} data={data} card={card} go={go} />
      ))}
    </section>
  )
}
