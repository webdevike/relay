import type { BlockersFile } from '@evaos/contract'

type Row = BlockersFile['rows'][number]

/** The meetings Astra's blockers card rides along with: the team's SCRUM or standup. */
export const isStandupTitle = (title: string | null | undefined): boolean =>
  /scrum|stand-?up/i.test(title ?? '')

/** The card's own id, apart from the meeting card's, so each is dismissed on its own. */
export const blockersCardId = (recordingId: string): string => `blockers:${recordingId}`

/** "Blockers · 2": the card's one line. */
export const blockersLine = (n: number): string => `Blockers · ${n}`

/** The label in front of a row's move: Do it, Standup, DM <who>. */
export function moveLabel(move: Row['move']): string {
  if (move.kind === 'do') return 'Do it'
  if (move.kind === 'standup') return 'Standup'
  return move.who ? `DM ${move.who}` : 'DM'
}

export interface BlockerRowView {
  key: string
  head: string
  url: string | null
  /** "ENG-7171 In Progress · Todd" per blocker; the owner is left out when nobody has it. */
  blockers: string[]
  label: string
  move: string
}

export function rowView(row: Row): BlockerRowView {
  return {
    key: row.key,
    head: `${row.key} ${row.title}`,
    url: /^https?:\/\//.test(row.url) ? row.url : null,
    blockers: row.blockers.map((b) => `${b.key} ${b.state}${b.owner ? ` · ${b.owner}` : ''}`),
    label: moveLabel(row.move),
    move: row.move.text,
  }
}

/** What the card shows: the rows, or null (no card) when there is no file or it has none. */
export function blockerRows(file: BlockersFile | null | undefined): BlockerRowView[] | null {
  if (!file || file.rows.length === 0) return null
  return file.rows.map(rowView)
}
