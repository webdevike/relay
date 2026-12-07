import { useState } from 'react'
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react'
import { invoke } from '../../ipc'
import type { BlockerRowView } from './blockers-card'

/** Rough prototype layouts for the Blockers card body (2026-12-07 options); `rows` is the current one. */
export const BLOCKERS_VARIANTS = [
  { id: 'rows', label: 'Rows' },
  { id: 'flat', label: 'Flat list' },
  { id: 'people', label: 'By person' },
  { id: 'focus', label: 'One at a time' },
  { id: 'table', label: 'Table' },
] as const
export type BlockersVariant = (typeof BLOCKERS_VARIANTS)[number]['id']

const open = (url: string): void => void invoke('artifacts.openExternal', { url })

function Head({ row, text }: { row: BlockerRowView; text: string }) {
  return row.url ? (
    <a
      className="eva-blockers-head"
      href={row.url}
      onClick={(e) => {
        e.preventDefault()
        open(row.url!)
      }}
    >
      {text}
    </a>
  ) : (
    <span className="eva-blockers-head">{text}</span>
  )
}

/** The person to nudge, or what kind of move it is when nobody is named. */
const whoOf = (row: BlockerRowView): string => row.label.replace(/^DM /, '').replace('Do it', 'You')

export function BlockersRows({ rows }: { rows: BlockerRowView[] }) {
  return (
    <div className="eva-blockers-rows">
      {rows.map((row) => (
        <div key={row.key} className="eva-blockers-row" data-testid="blockers-row">
          <Head row={row} text={row.head} />
          {row.blockers.map((b) => (
            <div key={b} className="eva-blockers-blocker" data-testid="blockers-blocker">
              {b}
            </div>
          ))}
          <div className="eva-blockers-move" data-testid="blockers-move">
            <span className="eva-blockers-kind">{row.label}</span> {row.move}
          </div>
        </div>
      ))}
    </div>
  )
}

/** B: one line per ticket, the move is the trailing action. */
export function BlockersFlat({ rows }: { rows: BlockerRowView[] }) {
  return (
    <div className="eva-blockers-rows">
      {rows.map((row) => (
        <div key={row.key} className="eva-blockers-flat" data-testid="blockers-row">
          <Head row={row} text={row.key} />
          <span className="eva-blockers-blocker eva-blockers-grow" title={row.head}>
            {row.blockers.join(', ')}
          </span>
          <button type="button" className="eva-blockers-action" title={row.move}>
            {row.label}
          </button>
        </div>
      ))}
    </div>
  )
}

/** C: grouped by who to nudge, tickets listed under each name. */
export function BlockersPeople({ rows }: { rows: BlockerRowView[] }) {
  const groups = new Map<string, BlockerRowView[]>()
  for (const row of rows) groups.set(whoOf(row), [...(groups.get(whoOf(row)) ?? []), row])
  return (
    <div className="eva-blockers-rows">
      {[...groups].map(([who, list]) => (
        <div key={who} className="eva-blockers-row" data-testid="blockers-row">
          <div className="eva-blockers-person">{who}</div>
          {list.map((row) => (
            <div key={row.key} className="eva-blockers-indent">
              <Head row={row} text={row.head} />
              <div className="eva-blockers-blocker">{row.blockers.join(', ')}</div>
              <div className="eva-blockers-move">
                <span className="eva-blockers-kind">{row.label}</span> {row.move}
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

/** D: one ticket at a time with prev/next. */
export function BlockersFocus({ rows }: { rows: BlockerRowView[] }) {
  const [i, setI] = useState(0)
  const at = Math.min(i, rows.length - 1)
  const row = rows[at]!
  return (
    <div className="eva-blockers-row eva-blockers-focus" data-testid="blockers-row">
      <Head row={row} text={row.head} />
      {row.blockers.map((b) => (
        <div key={b} className="eva-blockers-blocker">
          Blocked by {b}
        </div>
      ))}
      <div className="eva-blockers-focus-move">
        <span className="eva-blockers-kind">{row.label}</span> {row.move}
      </div>
      <div className="eva-blockers-pager">
        <button
          type="button"
          aria-label="Previous"
          disabled={at === 0}
          onClick={() => setI(at - 1)}
        >
          <IconChevronLeft size={14} />
        </button>
        <span>
          {at + 1} of {rows.length}
        </span>
        <button
          type="button"
          aria-label="Next"
          disabled={at === rows.length - 1}
          onClick={() => setI(at + 1)}
        >
          <IconChevronRight size={14} />
        </button>
      </div>
    </div>
  )
}

/** E: ticket / blocked by / move columns. */
export function BlockersTable({ rows }: { rows: BlockerRowView[] }) {
  return (
    <div className="eva-blockers-table">
      <div className="eva-blockers-th">Ticket</div>
      <div className="eva-blockers-th">Blocked by</div>
      <div className="eva-blockers-th">Move</div>
      {rows.map((row) => (
        <div key={row.key} className="eva-blockers-tr" data-testid="blockers-row">
          <div>
            <Head row={row} text={row.key} />
            <div className="eva-blockers-blocker">{row.head.slice(row.key.length + 1)}</div>
          </div>
          <div className="eva-blockers-blocker">
            {row.blockers.map((b) => (
              <div key={b}>{b}</div>
            ))}
          </div>
          <div className="eva-blockers-move">
            <span className="eva-blockers-kind">{row.label}</span>
            <div className="eva-blockers-blocker">{row.move}</div>
          </div>
        </div>
      ))}
    </div>
  )
}

export function BlockersBody({
  variant,
  rows,
}: {
  variant: BlockersVariant
  rows: BlockerRowView[]
}) {
  switch (variant) {
    case 'flat':
      return <BlockersFlat rows={rows} />
    case 'people':
      return <BlockersPeople rows={rows} />
    case 'focus':
      return <BlockersFocus rows={rows} />
    case 'table':
      return <BlockersTable rows={rows} />
    default:
      return <BlockersRows rows={rows} />
  }
}
