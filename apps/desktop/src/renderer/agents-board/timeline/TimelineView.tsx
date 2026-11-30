import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react'
import {
  Gantt,
  WillowDark,
  type IApi,
  type IColumnConfig,
  type IScaleConfig,
  type ITask,
  type TID,
} from '@svar-ui/react-gantt'
import '@svar-ui/react-gantt/all.css'
import { Button, Checkbox, SegmentedControl, Text, UnstyledButton } from '@mantine/core'
import { useElementSize } from '@mantine/hooks'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { TERMINAL_TICKET_STATE_TYPES, type TicketBoardFacts } from '@relay/protocol'
import { PriorityGlyph } from '../CardChips'
import { ChartOverlay, DateLines } from './DateLines'
import { OrderBadge, PlanGhosts, PlanPanel, ReplanButton } from './PlanDiff'
import { usePlan, type PlanDeps, type PlanHandle } from './plan-actor'
import {
  addDays,
  barOfGantt,
  dateOfDay,
  dayOfMs,
  dragEdit,
  placeAt,
  rebaseRows,
  type PlanTicket,
} from './plan-rules'
import type { ReplanScope } from './plan.machine'
import { buildTimeline, ghostsOf, type TimelineModel, type TimelineTask } from './timeline-model'
import './timeline.css'

type Zoom = 'week' | 'month' | 'quarter'
const ZOOMS: readonly Zoom[] = ['week', 'month', 'quarter']
// cellWidth is per smallest scale unit; lengthUnit 'day' keeps drag/resize snapping to days.
// Each preset ends with an empty row of the same unit: the band where the date lines' labels sit
// (DateLines), so Today and milestone labels never cover a tick or a date of the scale above.
const LABEL_BAND = (unit: IScaleConfig['unit']): IScaleConfig => ({
  unit,
  step: 1,
  format: () => '',
})
const PRESETS: Record<Zoom, { cellWidth: number; scales: IScaleConfig[] }> = {
  week: {
    cellWidth: 70,
    scales: [
      { unit: 'month', step: 1, format: '%F %Y' },
      { unit: 'week', step: 1, format: 'Week %w' },
      LABEL_BAND('week'),
    ],
  },
  month: {
    cellWidth: 130,
    scales: [
      { unit: 'year', step: 1, format: '%Y' },
      { unit: 'month', step: 1, format: '%F' },
      LABEL_BAND('month'),
    ],
  },
  quarter: {
    cellWidth: 240,
    scales: [
      { unit: 'year', step: 1, format: '%Y' },
      {
        unit: 'quarter',
        step: 1,
        format: (d: Date) => `Q${Math.floor(d.getMonth() / 3) + 1}`,
      },
      LABEL_BAND('quarter'),
    ],
  },
}
const ZOOM_DATA = [
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'quarter', label: 'Quarter' },
]
const PANEL_DATA = [
  { value: 'grid', label: 'Rows' },
  { value: 'chart', label: 'Chart' },
]
const NO_LINKS: [] = []
const KEY_ZOOM: Partial<Record<string, Zoom>> = {
  w: 'week',
  m: 'month',
  q: 'quarter',
  '1': 'week',
  '2': 'month',
  '3': 'quarter',
}
const KEY_STEP: Partial<Record<string, number>> = { '-': 1, _: 1, '=': -1, '+': -1 }
/** A click this soon after a row reorder is the reorder's own mouseup, not an open. */
const REORDER_CLICK_MS = 400

const READ_ONLY_STATES: Partial<Record<string, true>> = {
  replanning: true,
  confirming: true,
  applying: true,
  stale: true,
  unknown: true,
  checking: true,
}

/**
 * No edits in a read-only Timeline, or while Astra re-plans, the confirm is open, rows write, the
 * draft is stale or a write's outcome is unknown (its rows must stay exactly as sent).
 */
function editsLocked(readOnly: boolean, plan: PlanHandle): boolean {
  return readOnly || READ_ONLY_STATES[String(plan.snap.value)] === true
}

/** The Gantt delegates these buttons to its real open-task/select-task events. */
function TimelineCell({ row }: { row: TimelineTask }) {
  if (row.type !== 'summary') {
    return (
      <button
        type="button"
        className="rb-timeline-ticket"
        aria-label={`Open ${row.text}`}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
        }}
      >
        {row.text}
      </button>
    )
  }
  const Chevron = row.open ? IconChevronDown : IconChevronRight
  return (
    <>
      <button
        type="button"
        data-action="open-task"
        className="rb-timeline-toggle"
        aria-expanded={row.open === true}
        aria-label={`${row.open ? 'Collapse' : 'Expand'} ${row.text}`}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
        }}
      >
        <Chevron size={14} aria-hidden />
      </button>
      <span>{row.text}</span>
    </>
  )
}

function TimelineBar({ data }: { data: ITask }) {
  const task = data as unknown as TimelineTask
  if (!task.state)
    return (
      <span className="rb-timeline-summary-bar" title={task.text}>
        {task.text}
      </span>
    )
  const style = { '--rb-task-color': task.state.color } as CSSProperties
  return (
    <span
      className="rb-timeline-task-bar"
      data-projected={task.projected || undefined}
      style={style}
      title={`${task.text} (${task.state.name})${task.projected ? ' · Projected, no Linear due date' : ''}`}
    >
      <PriorityGlyph level={task.priority ?? 0} />
      <span>{task.text}</span>
    </span>
  )
}

/** The draft's order badge beside a ticket row's title. */
function PlanCell({ row }: { row: Partial<TimelineTask> }) {
  return row.delta ? <OrderBadge delta={row.delta} /> : null
}

const COLUMNS = [
  { id: 'text', header: 'Project / milestone / ticket', flexgrow: 1, cell: TimelineCell },
  { id: 'plan', header: '', width: 52, cell: PlanCell },
] as unknown as IColumnConfig[]

interface Live {
  model: TimelineModel
  scopes: ReadonlyMap<string, ReplanScope>
  tickets: readonly PlanTicket[]
  plan: PlanHandle
  onOpen(key: string): void
  setScope(scope: ReplanScope | null): void
  setExpanded(id: string, open: boolean): void
  reorderedAt: number
}

/** The re-plan scope of a row: its milestone (or the project for a project row). */
function scopeOf(
  scopes: ReadonlyMap<string, ReplanScope>,
  id: string,
  parent: TID | undefined,
): ReplanScope | null {
  return scopes.get(id) ?? scopes.get(String(parent)) ?? null
}

function replanScopes(tickets: readonly PlanTicket[]): Map<string, ReplanScope> {
  const scopes = new Map<string, ReplanScope>()
  for (const t of tickets) {
    const { project, milestone, state } = t
    if (!project || TERMINAL_TICKET_STATE_TYPES[state.type]) continue
    const projectKey = `p:${project.id}`
    let projectScope = scopes.get(projectKey)
    if (!projectScope) {
      projectScope = { projectId: project.id, label: project.name }
      scopes.set(projectKey, projectScope)
    }
    if (!milestone) {
      scopes.set(`m:${project.id}:`, projectScope)
    } else {
      scopes.set(`m:${project.id}:${milestone.id}`, {
        projectId: project.id,
        milestoneId: milestone.id,
        label: `${project.name} / ${milestone.name}`,
      })
    }
  }
  return scopes
}

/** A drag or resize ended: the change goes into the draft (the bar returns to Linear's dates). */
function onDrag(a: IApi, live: Live, id: TID): void {
  const t = live.tickets.find((x) => x.key === id)
  const before = live.model.bars[String(id)]
  const task = a.getTask(id)
  if (!t || !before || !task.start || !task.end) return
  const patch = dragEdit(before, barOfGantt(task.start, task.end))
  if (Object.keys(patch).length > 0) live.plan.edit(t, patch)
}

/** A row reorder ended: priority/order from its new neighbors in the milestone. */
function onReorder(a: IApi, live: Live, id: TID): void {
  live.reorderedAt = Date.now()
  const t = live.tickets.find((x) => x.key === id)
  const parent = a.getTask(id).parent
  if (!t || parent === undefined) return
  const order = (a.getTask(parent).data ?? []).map((s) => String(s.id))
  const rest = order
    .filter((k) => k !== id)
    .map((k) => live.tickets.find((x) => x.key === k))
    .filter((x): x is PlanTicket => x !== undefined)
  live.plan.edit(t, placeAt(t, rest, order.indexOf(String(id))))
}

function onSelect(a: IApi, live: Live, id: TID, click: boolean): void {
  const task = a.getTask(id)
  live.setScope(scopeOf(live.scopes, String(id), task.parent))
  const recent = Date.now() - live.reorderedAt < REORDER_CLICK_MS
  if (click && task.type !== 'summary' && !recent) live.onOpen(String(id))
}

const isSummary = (a: IApi, id: TID | undefined): boolean =>
  id === undefined || a.getTask(id)?.type === 'summary'

/** Summaries are computed rows: never dragged or reordered; tickets reorder within their milestone. */
function wire(a: IApi, ref: MutableRefObject<Live>): void {
  a.intercept(
    'drag-task',
    (ev) => !(isSummary(a, ev.id) && (ev.left !== undefined || ev.width !== undefined)),
  )
  a.intercept('move-task', (ev) => {
    if (isSummary(a, ev.id) || ev.mode === 'child') return false
    return ev.target === undefined || a.getTask(ev.target)?.parent === a.getTask(ev.id).parent
  })
  // The store also re-derives summary dates and emits update-task without `diff` for them.
  a.on('update-task', (ev) => {
    if (!ev.inProgress && ev.diff !== undefined) onDrag(a, ref.current, ev.id)
  })
  a.on('move-task', (ev) => {
    if (!ev.inProgress) onReorder(a, ref.current, ev.id)
  })
  a.on('select-task', (ev) => onSelect(a, ref.current, ev.id, ev.toggle === false))
  a.on('open-task', (ev) => {
    const id = String(ev.id)
    ref.current.setExpanded(id, ev.mode ?? a.getTask(ev.id)?.open === true)
    ref.current.setScope(scopeOf(ref.current.scopes, id, undefined))
  })
}

export interface TimelineViewProps {
  tickets: TicketBoardFacts[]
  onOpen(key: string, keepTimeline?: boolean): void
  /** The host's plan routes (`tickets.prepare`/`commit` applyPlan, `tickets.replan`) and test seams. */
  plan?: Partial<PlanDeps>
  /** No host plan routes (fallback): no drafts, no Apply, no re-plan; the chart only reads. */
  readOnly?: boolean
  canWrite?: boolean
  replanEnabled?: boolean
  replanInstructions?: boolean
}

function zoomKeys(setZoom: (f: (z: Zoom) => Zoom) => void) {
  return (e: KeyboardEvent): void => {
    const el = e.target as HTMLElement
    if (el.closest('input, textarea, [contenteditable]') || e.metaKey || e.ctrlKey || e.altKey)
      return
    const zoom = KEY_ZOOM[e.key]
    const step = KEY_STEP[e.key]
    if (!zoom && step === undefined) return
    e.preventDefault()
    setZoom((z) => zoom ?? ZOOMS[Math.min(2, Math.max(0, ZOOMS.indexOf(z) + step!))]!)
  }
}

function NoDateList({ model, onOpen }: { model: TimelineModel; onOpen(key: string): void }) {
  if (model.noDate.length === 0) return null
  return (
    <aside className="rb-timeline-nodate" data-testid="timeline-nodate">
      <Text size="xs" fw={600} c="dimmed">
        No date ({model.noDate.length})
      </Text>
      {model.noDate.map((n) => (
        <UnstyledButton key={n.key} className="rb-nodate-item" onClick={() => onOpen(n.key)}>
          <Text size="xs" truncate>
            {n.key} {n.title}
          </Text>
          <Text size="xs" c="dimmed" truncate>
            {n.group}
          </Text>
        </UnstyledButton>
      ))}
    </aside>
  )
}

/** The Board's Timeline: project, milestone, tickets on SVAR Gantt, with the plan draft. */
export function TimelineView({
  tickets,
  onOpen,
  plan: deps,
  readOnly = false,
  canWrite = !readOnly,
  replanEnabled = true,
  replanInstructions = false,
}: TimelineViewProps) {
  const plan = usePlan(deps)
  const rows = plan.snap.context.rows
  const [today] = useState(() => dayOfMs(Date.now()))
  const [showProjected, setShowProjected] = useState(true)
  const model = useMemo(
    () => buildTimeline(tickets, today, rows, showProjected),
    [tickets, today, rows, showProjected],
  )
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const tasks = useMemo(
    () =>
      collapsed.size === 0
        ? model.tasks
        : model.tasks.map((t) => (collapsed.has(t.id) ? { ...t, open: false } : t)),
    [collapsed, model.tasks],
  )
  const scopes = useMemo(() => replanScopes(tickets), [tickets])
  const allowedScopes = useMemo(
    () => [...scopes.entries()].filter(([id]) => !id.endsWith(':')).map(([, entry]) => entry),
    [scopes],
  )
  const states = useMemo(() => {
    const byId = new Map<string, PlanTicket['state']>()
    for (const task of model.tasks) if (task.state) byId.set(task.state.id, task.state)
    return [...byId.values()]
  }, [model.tasks])
  const ghosts = useMemo(() => ghostsOf(model, rows), [model, rows])
  const deltas = useMemo(
    () => new Map(model.tasks.flatMap((t) => (t.delta ? [[t.id, t.delta] as const] : []))),
    [model],
  )
  const [zoom, setZoom] = useState<Zoom>('week')
  const [panel, setPanel] = useState<'chart' | 'grid'>('grid')
  const [scope, setScope] = useState<ReplanScope | null>(null)
  const activeScope =
    (scope &&
      allowedScopes.find(
        (entry) => entry.projectId === scope.projectId && entry.milestoneId === scope.milestoneId,
      )) ??
    null
  const [api, setApi] = useState<IApi | null>(null)
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  // Measure the pane, not the chart: switching the No date list below the chart changes its width.
  const { ref, width } = useElementSize()
  const narrow = width > 0 && width <= 650
  const openDetails = (key: string): void => {
    if (rows.length > 0 || plan.snap.matches('replanning')) onOpen(key, true)
    else onOpen(key)
  }
  const setExpanded = (id: string, open: boolean): void => {
    setCollapsed((previous) => {
      if (previous.has(id) === !open) return previous
      const next = new Set(previous)
      if (open) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const live = useRef<Live>({
    model,
    tickets,
    plan,
    scopes,
    onOpen: openDetails,
    setScope,
    setExpanded,
    reorderedAt: 0,
  })
  Object.assign(live.current, { model, tickets, plan, scopes, onOpen: openDetails })
  const init = useCallback(
    (a: IApi) => {
      wire(a, live)
      const first = live.current.model.tasks.reduce(
        (ms, t) => Math.min(ms, t.start.getTime()),
        dateOfDay(today).getTime(),
      )
      const from = dateOfDay(addDays(dayOfMs(first), -7))
      requestAnimationFrame(() => void a.exec('scroll-chart', { date: from }))
      setApi(a)
    },
    [today],
  )
  const onKey = zoomKeys(setZoom)
  const busy = editsLocked(readOnly || !canWrite, plan)
  const preset = PRESETS[zoom]
  const reconfirm = (): void =>
    plan.send({ type: 'plan.reconfirm', rows: rebaseRows(rows, tickets) })
  return (
    <div
      ref={ref}
      className="rb-timeline"
      tabIndex={0}
      onKeyDown={onKey}
      data-testid="timeline"
      data-zoom={zoom}
      data-narrow={narrow || undefined}
    >
      <div className="rb-timeline-bar">
        <SegmentedControl
          size="xs"
          aria-label="Timeline zoom"
          value={zoom}
          onChange={(v) => setZoom(v as Zoom)}
          data={ZOOM_DATA}
        />
        {narrow ? (
          <SegmentedControl
            size="xs"
            aria-label="Timeline view"
            value={panel}
            onChange={(v) => setPanel(v as 'chart' | 'grid')}
            data={PANEL_DATA}
          />
        ) : null}
        {states.length > 0 ? (
          <ul className="rb-timeline-legend" aria-label="Timeline statuses">
            {states.map((state) => (
              <li key={state.id}>
                <i style={{ backgroundColor: state.color }} aria-hidden />
                {state.name}
              </li>
            ))}
          </ul>
        ) : null}
        {api && (!narrow || panel === 'chart') ? (
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            onClick={() => void api.exec('scroll-chart', { date: dateOfDay(addDays(today, -7)) })}
          >
            Today
          </Button>
        ) : null}
        {model.noDate.length > 0 ? (
          <Checkbox
            size="xs"
            label={`Show projected dates (${model.noDate.length})`}
            title="An estimate for tickets with no Linear due date. No dates are saved without Apply."
            checked={showProjected}
            onChange={(event) => setShowProjected(event.currentTarget.checked)}
          />
        ) : null}
        <Text size="xs" c="dimmed" className="rb-timeline-hint">
          {canWrite ? 'Drag bars or rows to draft changes. ' : ''}W / M / Q or - / = to zoom
        </Text>
        {readOnly ? null : (
          <ReplanButton
            plan={plan}
            scope={activeScope}
            scopes={allowedScopes}
            enabled={replanEnabled}
            instructions={replanInstructions}
          />
        )}
      </div>
      {readOnly ? null : (
        <PlanPanel
          plan={plan}
          deltas={deltas}
          onOpen={openDetails}
          onReconfirm={reconfirm}
          canWrite={canWrite}
        />
      )}
      <div className="rb-timeline-body">
        <div className="rb-timeline-chart" ref={setHost}>
          <WillowDark fonts={false}>
            <Gantt
              tasks={tasks as unknown as ITask[]}
              links={NO_LINKS}
              columns={COLUMNS}
              taskTemplate={TimelineBar}
              init={init}
              start={model.start}
              end={model.end}
              lengthUnit="day"
              scales={preset.scales}
              cellWidth={preset.cellWidth}
              cellHeight={34}
              scaleHeight={28}
              gridWidth={440}
              readonly={busy}
              displayMode={narrow ? [panel] : ['grid', 'chart']}
            />
          </WillowDark>
          {api && host ? (
            <ChartOverlay
              api={api}
              host={host}
              layoutKey={`${zoom}:${narrow}:${panel}`}
              render={(area) => (
                <>
                  <DateLines lines={model.lines} area={area} />
                  <PlanGhosts ghosts={ghosts} area={area} />
                </>
              )}
            />
          ) : null}
        </div>
        {showProjected ? null : <NoDateList model={model} onOpen={openDetails} />}
      </div>
    </div>
  )
}
