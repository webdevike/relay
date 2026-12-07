import type { BlockersFile } from '@evaos/contract'

type Row = BlockersFile['rows'][number]

/** The meetings Astra's blockers card rides along with: the team's SCRUM or standup. */
export const isStandupTitle = (title: string | null | undefined): boolean =>
  /scrum|stand-?up/i.test(title ?? '')

/** The card's own id, apart from the meeting card's, so each is dismissed on its own. */
export const blockersCardId = (recordingId: string): string => `blockers:${recordingId}`

/** "Blockers · 2": the card's one line. */
export const blockersLine = (n: number): string => `Blockers · ${n}`

export interface BlockerRowView {
  key: string
  url: string | null
  /** "waiting on ENG-7171 (Bill, In Review), ENG-6910 (Backlog)": the owner's first name when someone has it. */
  why: string
}

export function rowView(row: Row): BlockerRowView {
  const waits = row.blockers.map((b) => {
    const first = b.owner?.split(' ')[0]
    return `${b.key} (${first ? `${first}, ` : ''}${b.state})`
  })
  return {
    key: row.key,
    url: /^https?:\/\//.test(row.url) ? row.url : null,
    why: `waiting on ${waits.join(', ')}`,
  }
}

/** What the card shows: the rows, or null (no card) when there is no file or it has none. */
export function blockerRows(file: BlockersFile | null | undefined): BlockerRowView[] | null {
  if (!file || file.rows.length === 0) return null
  return file.rows.map(rowView)
}
