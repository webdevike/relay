// Which Linear workflow state a Board column means: columns are the synced teams' Linear states
// (contract stateColumn), so a drop writes one of the states that column holds. Cards that can't
// move (no Linear issue, writes off) are refused by card-move.machine before this runs. Pure.
import { stateColumn, type AgentColumn } from '@evaos/contract'
import { COLUMN_TITLE } from './board-view'

/** One of a team's workflow states (protocol TicketTeam.states). */
export interface TeamState {
  id: string
  name: string
  type: string
  position?: number | undefined
}

export type TargetState =
  | { kind: 'state'; id: string; name: string; type: string }
  /** Several states could be meant: the status picker asks. */
  | { kind: 'ambiguous'; options: TeamState[] }
  | { kind: 'none'; message: string }

/**
 * The state a drop on `column` writes: of the team's states that column holds, the one named
 * like the column (In Progress, not Design Review), else the only one; several ask, none says so.
 * `currentStateId`: the card's state now (a move to where it already is writes nothing).
 */
export function targetState(
  column: AgentColumn,
  teamStates: readonly TeamState[],
  currentStateId: string,
): TargetState {
  const fits = teamStates.filter((s) => stateColumn(s, teamStates) === column)
  const title = COLUMN_TITLE[column].toLowerCase()
  const exact = fits.find((s) => s.name.trim().toLowerCase() === title)
  const hit = exact ?? (fits.length === 1 ? fits[0] : undefined)
  if (hit?.id === currentStateId) return { kind: 'none', message: `It's already ${hit.name}` }
  if (hit) return { kind: 'state', id: hit.id, name: hit.name, type: hit.type }
  if (fits.length > 1) return { kind: 'ambiguous', options: fits }
  return {
    kind: 'none',
    message: `No Linear state goes in ${COLUMN_TITLE[column]} for this team`,
  }
}
