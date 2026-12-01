import { useMemo, useState, type CSSProperties } from 'react'
import { Gantt, WillowDark, type IApi, type IColumnConfig, type ITask } from '@svar-ui/react-gantt'
import '@svar-ui/react-gantt/all.css'
import { Text } from '@mantine/core'
import { PriorityGlyph } from '../CardChips'
import { ChartOverlay, DateLines, type DateLine } from './DateLines'
import {
  addDays,
  buildReleasePlan,
  cadenceLabel,
  dateOfDay,
  dayOfMs,
  SIZE_NOTE,
  SOURCE_LABEL,
  type Day,
  type PlannedTicket,
  type PlanTicket,
  type ReleaseWindow,
} from './release-plan'
import './timeline.css'

const fmt = (day: Day): string =>
  dateOfDay(day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
const short = (day: Day): string =>
  dateOfDay(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

interface Row {
  id: string
  text: string
  type: 'summary' | 'task'
  parent: string | 0
  open?: boolean
  start: Date
  end: Date
  progress: 0
  /** Ticket rows only. */
  ticket?: PlanTicket
  spills?: boolean
  /** Release rows: a holiday week, and where the date comes from. */
  tentative?: boolean
  note?: string
}

function rowsOf(windows: readonly ReleaseWindow[], tickets: readonly PlannedTicket[]): Row[] {
  const rows: Row[] = []
  const group = (id: string, text: string, items: PlannedTicket[], w?: ReleaseWindow): void => {
    if (items.length === 0) return
    rows.push({
      id,
      text,
      type: 'summary',
      parent: 0,
      open: true,
      start: dateOfDay(items[0]!.start),
      end: dateOfDay(addDays(items.at(-1)!.end, 1)),
      progress: 0,
      tentative: w?.tentative ?? false,
      note: w?.note ?? 'Past the planned weeks',
    })
    for (const p of items)
      rows.push({
        id: p.ticket.key,
        text: `${p.ticket.key} ${p.ticket.title}`,
        type: 'task',
        parent: id,
        start: dateOfDay(p.start),
        end: dateOfDay(addDays(p.end, 1)),
        progress: 0,
        ticket: p.ticket,
        spills: p.spills,
      })
  }
  for (const w of windows) {
    const items = tickets.filter((p) => p.windowId === w.id)
    const source = w.tentative ? 'holiday, tentative' : SOURCE_LABEL[w.source]
    group(w.id, `Release ${fmt(w.release)} · ${items.length} · ${source}`, items, w)
  }
  const later = tickets.filter((p) => p.windowId === null)
  group('later', `Later · ${later.length}`, later)
  return rows
}

const COLUMNS = (onOpen: (key: string) => void): IColumnConfig[] =>
  [
    {
      id: 'text',
      header: 'Release / ticket, in order',
      flexgrow: 1,
      cell: ({ row }: { row: Row }) =>
        row.type === 'summary' ? (
          <span
            className="rb-release-group"
            data-tentative={row.tentative || undefined}
            title={row.note}
          >
            {row.text}
          </span>
        ) : (
          <button type="button" className="rb-timeline-ticket" onClick={() => onOpen(row.id)}>
            {row.text}
          </button>
        ),
    },
  ] as unknown as IColumnConfig[]

/**
 * The Board's Timeline: Isaac's Todo and in-flight tickets in order, grouped by the release each
 * ships in. Release windows are shaded (holiday weeks hatched), the regression day before each
 * release is a stripe, and every release day is a line labeled with where its date comes from.
 */
export function ReleaseTimeline({
  tickets,
  history,
  releaseDay,
  regressionDay,
  sourceNote,
  onOpen,
}: {
  tickets: readonly PlanTicket[]
  /** GitHub prod deploy days, newest first; null when the host couldn't read them. */
  history: readonly Day[] | null
  /** Weekday of the release and of regression (0 Sunday ... 6 Saturday), the host's setting. */
  releaseDay: number
  regressionDay: number
  /** Where the tickets come from and what couldn't be read. */
  sourceNote: string
  onOpen(key: string): void
}) {
  const [today] = useState(() => dayOfMs(Date.now()))
  const [api, setApi] = useState<IApi | null>(null)
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const plan = useMemo(
    () => buildReleasePlan(tickets, { today, history, releaseDay, regressionDay }),
    [tickets, today, history, releaseDay, regressionDay],
  )
  const rows = useMemo(() => rowsOf(plan.windows, plan.tickets), [plan])
  const columns = useMemo(() => COLUMNS(onOpen), [onOpen])
  const start = addDays(today, -14)
  const end = addDays(plan.windows.at(-1)!.release, 7)
  const next = plan.windows[0]!
  const first = plan.windows.find((w) => plan.tickets.some((p) => p.windowId === w.id))
  const lines: DateLine[] = [
    ...plan.past
      .filter((d) => d >= start)
      .map((d): DateLine => ({
        id: `past-${d}`,
        label: `Released ${short(d)} · GitHub`,
        kind: 'released',
        at: d,
      })),
    { id: 'today', label: 'Today', kind: 'today', at: today },
    ...plan.windows.map((w): DateLine => ({
      id: w.id,
      label: `Release ${short(w.release)} · ${w.tentative ? 'tentative' : SOURCE_LABEL[w.source]}`,
      kind: 'release',
      at: w.release,
    })),
  ]
  return (
    <div className="rb-release" data-testid="timeline">
      <div className="rb-release-summary">
        <Text size="sm">
          <b>{plan.tickets.length}</b> planned (Todo and in flight), {plan.unplanned.length} in
          Backlog not planned · last release{' '}
          {plan.past[0] ? `${fmt(plan.past[0])} (GitHub)` : 'unknown (GitHub not read)'} · next{' '}
          {fmt(next.release)} ({SOURCE_LABEL[next.source]})
          {first ? ` · your next ship: ${fmt(first.release)}` : ''}
        </Text>
        <Text size="xs" c="dimmed">
          {cadenceLabel(releaseDay, regressionDay)}: code must be on stage when regression starts.{' '}
          {SIZE_NOTE} {sourceNote}
        </Text>
      </div>
      <div className="rb-timeline-chart" ref={setHost}>
        <WillowDark fonts={false}>
          <Gantt
            tasks={rows as unknown as ITask[]}
            links={[]}
            columns={columns}
            taskTemplate={({ data }: { data: ITask }) => {
              const row = data as unknown as Row
              if (!row.ticket) return <span className="rb-timeline-summary-bar">{row.text}</span>
              return (
                <span
                  className="rb-timeline-task-bar"
                  data-spills={row.spills || undefined}
                  title={
                    row.spills
                      ? 'Starts in an earlier window and crosses its regression cutoff'
                      : undefined
                  }
                  style={{ '--rb-task-color': row.ticket.state.color } as CSSProperties}
                >
                  <PriorityGlyph level={row.ticket.priority} />
                  <span>{row.text}</span>
                </span>
              )
            }}
            init={(a: IApi) => {
              setApi(a)
              requestAnimationFrame(
                () => void a.exec('scroll-chart', { date: dateOfDay(addDays(today, -2)) }),
              )
            }}
            start={dateOfDay(start)}
            end={dateOfDay(end)}
            lengthUnit="day"
            scales={[
              { unit: 'month', step: 1, format: '%F %Y' },
              { unit: 'day', step: 1, format: '%j' },
              // An empty band under the dates, where the line labels sit.
              { unit: 'day', step: 1, format: () => '' },
            ]}
            cellWidth={46}
            cellHeight={30}
            scaleHeight={26}
            gridWidth={360}
            readonly
          />
        </WillowDark>
        {api && host ? (
          <ChartOverlay
            api={api}
            host={host}
            layoutKey={`${rows.length}`}
            render={(area) => (
              <>
                {plan.windows.map((w, i) => {
                  const from = i === 0 ? today : plan.windows[i - 1]!.regression
                  return (
                    <div
                      key={w.id}
                      className="rb-release-band"
                      data-odd={i % 2 || undefined}
                      data-tentative={w.tentative || undefined}
                      style={{
                        left: area.xOf(from),
                        width: Math.max(0, area.xOf(w.regression) - area.xOf(from)),
                      }}
                    />
                  )
                })}
                {plan.windows.map((w) => (
                  <div
                    key={`reg-${w.id}`}
                    className="rb-release-regression"
                    style={{
                      left: area.xOf(w.regression),
                      width: area.xOf(w.release) - area.xOf(w.regression),
                    }}
                  />
                ))}
                <DateLines lines={lines} area={area} />
              </>
            )}
          />
        ) : null}
      </div>
    </div>
  )
}
