import { TERMINAL_TICKET_STATE_TYPES } from '@relay/protocol'
import {
  addDays,
  barOf,
  byPriority,
  dateOfDay,
  dayOfDate,
  dayOfMs,
  ganttDates,
  milestoneOf,
  NO_PROJECT,
  type Bar,
  type Day,
  type DraftRow,
  type PlanTicket,
} from './plan-rules'

/**
 * The Timeline's rows (PLAN T7.2): project -> milestone -> open tickets by priority then order,
 * as SVAR tasks. Summary rows are computed here (start/end of their children) and are never
 * dragged. Tickets without a due date can be projected for planning or listed off the chart.
 * Milestone targets and Today use Relay's overlay (SVAR MIT ignores `markers`).
 */

/** A SVAR task (ITask-compatible). Ticket rows use the key as id. */
export interface TimelineTask {
  id: string
  text: string
  type: 'task' | 'summary'
  parent: string | 0
  start: Date
  end: Date
  progress: 0
  open?: boolean
  state?: PlanTicket['state']
  priority?: PlanTicket['priority']
  /** The bar has no Linear due date. Its displayed end is only an estimate. */
  projected?: true
  /** Ticket rows: the draft changes it. */
  draft?: true
  /** Ticket rows: places moved by the draft (positive: up). */
  delta?: number
}

export interface DateLine {
  id: string
  label: string
  kind: 'release' | 'today'
  /** The date it stands for. */
  day: Day
  /** The day whose start the line sits on (a target's line ends its day, like a bar due then). */
  at: Day
}

export interface NoDateItem {
  key: string
  title: string
  /** `Project / Milestone`. */
  group: string
}

/** One milestone (or "No milestone") of a project: its open tickets in order. */
export interface TimelineMilestone {
  id: string
  projectId: string | null
  milestoneId: string | null
  label: string
  keys: string[]
}

export interface TimelineModel {
  tasks: TimelineTask[]
  lines: DateLine[]
  noDate: NoDateItem[]
  /** Scheduled or projected bars as shown, used as the starting point of a drag. */
  bars: Record<string, Bar>
  milestones: TimelineMilestone[]
  /** The chart's range. */
  start: Date
  end: Date
}

interface MilestoneGroup {
  id: string | null
  name: string
  sortOrder: number
  targetDate: Day | null
  tickets: PlanTicket[]
}

interface ProjectGroup {
  id: string | null
  name: string
  targetDate: Day | null
  milestones: Map<string | null, MilestoneGroup>
}

function projectGroup(projects: Map<string | null, ProjectGroup>, t: PlanTicket): ProjectGroup {
  const pid = t.project?.id ?? null
  let p = projects.get(pid)
  if (!p) {
    p = {
      id: pid,
      name: t.project?.name ?? NO_PROJECT,
      targetDate: t.project?.targetDate ?? null,
      milestones: new Map(),
    }
    projects.set(pid, p)
  }
  return p
}

function milestoneGroup(p: ProjectGroup, t: PlanTicket): MilestoneGroup {
  const m = milestoneOf(t)
  let g = p.milestones.get(m.id)
  if (!g) {
    g = {
      ...m,
      sortOrder: t.milestone?.sortOrder ?? Infinity,
      targetDate: t.milestone?.targetDate ?? null,
      tickets: [],
    }
    p.milestones.set(m.id, g)
  }
  return g
}

function groupTickets(tickets: readonly PlanTicket[]): ProjectGroup[] {
  const projects = new Map<string | null, ProjectGroup>()
  for (const t of tickets) {
    if (TERMINAL_TICKET_STATE_TYPES[t.state.type]) continue
    milestoneGroup(projectGroup(projects, t), t).tickets.push(t)
  }
  return [...projects.values()].sort(
    (a, b) =>
      Number(a.id === null) - Number(b.id === null) ||
      (a.targetDate ?? '9').localeCompare(b.targetDate ?? '9') ||
      a.name.localeCompare(b.name),
  )
}

/** Where each key sits after the draft's priority/order changes (by key). */
function draftOrder(
  tickets: readonly PlanTicket[],
  rows: readonly DraftRow[],
): Map<string, number> {
  const byKey = new Map(rows.map((r) => [r.key, r]))
  const moved = tickets.map((t) => ({ ...t, ...pickOrder(byKey.get(t.key)) }))
  return new Map(moved.sort(byPriority).map((t, i) => [t.key, i]))
}

function pickOrder(r: DraftRow | undefined): Partial<PlanTicket> {
  const out: Partial<PlanTicket> = {}
  if (r?.priority !== undefined) out.priority = r.priority
  if (r?.prioritySortOrder !== undefined) out.prioritySortOrder = r.prioritySortOrder
  return out
}

function span(tasks: readonly Pick<TimelineTask, 'start' | 'end'>[]): { start: Date; end: Date } {
  return {
    start: new Date(Math.min(...tasks.map((t) => t.start.getTime()))),
    end: new Date(Math.max(...tasks.map((t) => t.end.getTime()))),
  }
}

/** The days the chart must show besides the bars: every date line and every date the draft proposes. */
function markedDays(model: TimelineModel, rows: readonly DraftRow[]): { start: Date; end: Date }[] {
  const proposed = rows.flatMap((r) => [r.dueDate, r.plannedStart])
  const days = [...model.lines.map((l) => l.at), ...proposed].filter(
    (d): d is Day => typeof d === 'string',
  )
  return days.map((d) => ganttDates({ start: d, end: d }))
}

interface Build {
  model: TimelineModel
  today: Day
  rows: readonly DraftRow[]
  showProjected: boolean
}

/** Same duration rule as the prototype: estimate x 1.5 days, minimum two; default 3 points. */
function projectBar(t: PlanTicket, cursor: Day, today: Day): Bar {
  // Bound the planning horizon per ticket, even if a team's estimate scale is very large.
  const days = Math.min(365, Math.max(2, Math.round((t.estimate ?? 3) * 1.5)))
  const started =
    t.state.type === 'started' && t.startedAt !== null ? dayOfMs(t.startedAt) : null
  const start = t.plannedStart ?? started ?? cursor
  const expected = addDays(start, days - 1)
  const through = started && expected <= today ? addDays(today, 1) : expected
  return { start, end: through }
}

/** One milestone: known dates stay fixed; available projected time starts at Today. */
function addMilestone(
  b: Build,
  p: ProjectGroup,
  m: MilestoneGroup,
  groupStart: Day | null,
): TimelineTask[] {
  const sorted = [...m.tickets].sort(byPriority)
  const after = draftOrder(sorted, b.rows)
  const parent = `m:${p.id ?? ''}:${m.id ?? ''}`
  const out: TimelineTask[] = []
  let previousDue: Day | null = null
  let cursor = b.today
  sorted.forEach((t, i) => {
    const known = barOf(t, { previousDue, groupStart, today: b.today })
    if (!known) {
      b.model.noDate.push({ key: t.key, title: t.title, group: `${p.name} / ${m.name}` })
      if (!b.showProjected) return
    } else previousDue = known.end
    const bar = known ?? projectBar(t, cursor, b.today)
    if (bar.end >= cursor) cursor = addDays(bar.end, 1)
    b.model.bars[t.key] = bar
    const delta = i - (after.get(t.key) ?? i)
    out.push({
      id: t.key,
      text: `${t.key} ${t.title}`,
      type: 'task',
      parent,
      ...ganttDates(bar),
      progress: 0,
      state: t.state,
      priority: t.priority,
      ...(!known ? { projected: true as const } : {}),
      ...(b.rows.some((r) => r.key === t.key) ? { draft: true as const } : {}),
      ...(delta !== 0 ? { delta } : {}),
    })
  })
  b.model.milestones.push({
    id: parent,
    projectId: p.id,
    milestoneId: m.id,
    label: `${p.name} / ${m.name}`,
    keys: sorted.map((t) => t.key),
  })
  return out
}

function addProject(b: Build, p: ProjectGroup): void {
  const pid = `p:${p.id ?? ''}`
  const milestones = [...p.milestones.values()].sort((x, y) => x.sortOrder - y.sortOrder)
  const rows: TimelineTask[] = []
  let groupStart: Day | null = null
  for (const m of milestones) {
    const kids = addMilestone(b, p, m, groupStart)
    if (m.targetDate) {
      groupStart = m.targetDate
      b.model.lines.push({
        id: `m:${p.id ?? ''}:${m.id ?? ''}`,
        label: m.name,
        kind: 'release',
        day: m.targetDate,
        at: addDays(m.targetDate, 1),
      })
    }
    if (kids.length === 0) continue
    const text = m.targetDate ? `${m.name} (${m.targetDate})` : m.name
    const summary = { id: kids[0]!.parent as string, text, parent: pid, ...span(kids) }
    rows.push({ ...summary, type: 'summary', progress: 0, open: true }, ...kids)
  }
  if (rows.length === 0) return
  const head = { id: pid, text: p.name, parent: 0 as const, ...span(rows) }
  b.model.tasks.push({ ...head, type: 'summary', progress: 0, open: true }, ...rows)
}

/** The Timeline for `tickets` (done and canceled ones left out), with the draft's markers. */
export function buildTimeline(
  tickets: readonly PlanTicket[],
  today: Day,
  rows: readonly DraftRow[] = [],
  showProjected = true,
): TimelineModel {
  const model: TimelineModel = {
    tasks: [],
    lines: [{ id: 'today', label: 'Today', kind: 'today', day: today, at: today }],
    noDate: [],
    bars: {},
    milestones: [],
    start: dateOfDay(addDays(today, -14)),
    end: dateOfDay(addDays(today, 60)),
  }
  const b: Build = { model, today, rows, showProjected }
  for (const p of groupTickets(tickets)) addProject(b, p)
  const all = [...model.tasks, { start: model.start, end: model.end }, ...markedDays(model, rows)]
  const { start, end } = span(all)
  model.start = dateOfDay(addDays(dayOfDate(start), -7))
  model.end = dateOfDay(addDays(dayOfDate(end), 14))
  return model
}

/** A ghost bar: where a draft row puts a dated ticket. */
export interface GhostBar {
  key: string
  bar: Bar
  error?: string
}

/** Ghost bars for draft rows that move a shown ticket's dates; a cleared due date has none. */
export function ghostsOf(model: TimelineModel, rows: readonly DraftRow[]): GhostBar[] {
  const out: GhostBar[] = []
  for (const r of rows) {
    const shown = model.bars[r.key]
    if (!shown || r.dueDate === null) continue
    const end = r.dueDate ?? shown.end
    const start = r.plannedStart ?? shown.start
    if (start === shown.start && end === shown.end) continue
    out.push({ key: r.key, bar: { start: start > end ? end : start, end }, error: r.error })
  }
  return out
}
