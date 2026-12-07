import type { BlockersFile } from '@evaos/contract'

type Row = BlockersFile['rows'][number]

/** The meetings Astra's blockers card rides along with: the team's SCRUM or standup. */
export const isStandupTitle = (title: string | null | undefined): boolean =>
  /scrum|stand-?up/i.test(title ?? '')

/** The card's own id, apart from the meeting card's, so each is dismissed on its own. */
export const blockersCardId = (recordingId: string): string => `blockers:${recordingId}`

/** "Blockers · 2": the card's one line. */
export const blockersLine = (n: number): string => `Blockers · ${n}`

const httpUrl = (u: string): string | null => (/^https?:\/\//.test(u) ? u : null)

export interface BlockerRowView {
  key: string
  url: string | null
  /** Why it is blocked, a short plain phrase written by the scan: "Needs Bill's device revocation to land". */
  why: string
  /** The blocking ticket the phrase is about (the first open one), shown as a quiet link after it. */
  blocker: { key: string; url: string | null } | null
}

export function rowView(row: Row): BlockerRowView {
  const b = row.blockers[0]
  return {
    key: row.key,
    url: httpUrl(row.url),
    why: row.why,
    // Linear issue urls end in /issue/<KEY>[/slug]: the blocker's is the row's with its key swapped in.
    blocker: b
      ? { key: b.key, url: httpUrl(row.url.replace(/\/issue\/[^/]+.*$/, `/issue/${b.key}`)) }
      : null,
  }
}

/** What the card shows: the rows, or null (no card) when there is no file or it has none. */
export function blockerRows(file: BlockersFile | null | undefined): BlockerRowView[] | null {
  if (!file || file.rows.length === 0) return null
  return file.rows.map(rowView)
}
