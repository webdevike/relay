import type { MouseEvent } from 'react'
import { UnstyledButton } from '@mantine/core'
import { IconCircle } from '@tabler/icons-react'
import type { AgentCard } from '@evaos/contract'
import { PR_ICON, STATE_ICON, prWords } from '../agents-board/CardChips'
import { openLink } from '../navigation/open-link'
import { openTargetOf } from '../navigation/open-target'
import { Tooltip } from '../ui/Tooltip'

/** A ticket's PR and Linear chips: the board card's live facts, else the ledger's `pr:` and `linear:` links. */
export function TicketChips({
  card,
  pr: ledgerPr,
  linear: ledgerLinear,
}: {
  card: AgentCard | null
  pr: string | null
  linear: string | null
}) {
  const pr = card?.ticket?.prs[0] ?? card?.pr ?? null
  const prUrl = pr?.url ?? ledgerPr
  const state = card?.ticket?.state ?? null
  const linearUrl = card?.linear?.url ?? ledgerLinear
  const StateGlyph = state ? (STATE_ICON[state.type] ?? IconCircle) : IconCircle
  const PrGlyph = PR_ICON[pr?.state ?? 'open']
  const open = (url: string) => (e: MouseEvent) => openLink(url, { target: openTargetOf(e) })
  if (!prUrl && !linearUrl) return null
  return (
    <div className="eva-vault-chips">
      {prUrl ? (
        <Tooltip label={pr ? prWords(pr) : prUrl} openDelay={400}>
          <UnstyledButton
            className="eva-vault-chip"
            data-testid="vault-pr"
            data-pr={pr?.state ?? undefined}
            data-checks={pr?.checks ?? undefined}
            onClick={open(prUrl)}
          >
            <PrGlyph size={13} stroke={1.75} aria-hidden />
            {pr ? `#${pr.number}` : 'PR'}
            {pr?.state ? <span className="eva-vault-chip-dim">{pr.state}</span> : null}
            {pr?.checks && pr.checks !== 'none' ? (
              <span className="eva-vault-checks" data-checks={pr.checks} aria-hidden />
            ) : null}
          </UnstyledButton>
        </Tooltip>
      ) : null}
      {linearUrl ? (
        <UnstyledButton
          className="eva-vault-chip"
          data-testid="vault-linear"
          onClick={open(linearUrl)}
        >
          <StateGlyph
            size={13}
            stroke={1.75}
            style={state ? { color: state.color } : undefined}
            aria-hidden
          />
          {state?.name ?? card?.linear?.state ?? 'Linear'}
        </UnstyledButton>
      ) : null}
    </div>
  )
}
