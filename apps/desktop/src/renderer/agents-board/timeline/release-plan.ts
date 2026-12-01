/**
 * Isaac's open tickets sequenced into eCard release windows, pure. eCard ships weekly on the
 * release weekday, regression on the regression weekday before it (the Relay Host's setting,
 * Wednesday and Tuesday by default). Past releases come from GitHub `Production Deployment` runs
 * (read by the host), the next one from a meeting when one named it, later ones from the weekly
 * cadence. A window's work must be on stage before its regression day, so dev days are split at
 * regression days.
 *
 * Dates are date-only `YYYY-MM-DD` local calendar days: arithmetic runs on UTC days and the gantt
 * gets local-midnight Dates, so no time zone ever shifts a day.
 */

/** A calendar day, `YYYY-MM-DD`. */
export type Day = string

/** What the plan reads of a ticket: a host-synced board ticket or one read from Linear. */
export interface PlanTicket {
  key: string
  title: string
  state: { name: string; type: string; color: string }
  /** Linear priority: 1 Urgent ... 4 Low, 0 None. */
  priority: number
  prioritySortOrder: number
  estimate?: number | null | undefined
  milestone: { name: string; targetDate: Day | null } | null
}

export type WindowSource = 'github' | 'meeting' | 'cadence'

export const SOURCE_LABEL: Record<WindowSource, string> = {
  github: 'GitHub',
  meeting: 'standup',
  cadence: 'cadence',
}

/** A release a meeting named. */
export interface MeetingRelease {
  day: Day
  note: string
}

/** Releases named in meetings (the next one). */
export const MEETING_RELEASES: readonly MeetingRelease[] = [
  { day: '2026-12-02', note: 'Steve, eng standup Nov 30: regression tomorrow, release Wednesday' },
]

/** Office closed (company pulse Nov 18): no dev days, and a release that week is tentative. */
export const CLOSED_DAYS: ReadonlySet<Day> = new Set([
  '2026-12-24',
  '2026-12-25',
  '2026-12-31',
  '2027-01-01',
])

export interface ReleaseWindow {
  id: string
  release: Day
  /** Regression day before the release: code must be on stage when regression starts. */
  regression: Day
  source: Exclude<WindowSource, 'github'>
  /** Where the date comes from, in words. */
  note: string
  /** A holiday week: the release may be skipped. */
  tentative: boolean
  /** Dev days: working days from today (or the previous regression) up to this regression day. */
  devDays: Day[]
}

export interface PlannedTicket {
  ticket: PlanTicket
  order: number
  /** Dev days it takes. */
  size: number
  /** First and last dev day of the work. */
  start: Day
  end: Day
  /** The release it ships in; null past the planned windows. */
  windowId: string | null
  /** It starts in an earlier window and crosses that window's regression cutoff. */
  spills: boolean
}

export interface ReleasePlan {
  /** Releases that already happened (GitHub), newest first. */
  past: Day[]
  windows: ReleaseWindow[]
  tickets: PlannedTicket[]
  /** Open tickets left out of the sequence (Backlog, Parking Lot, Triage). */
  unplanned: PlanTicket[]
}

export interface ReleaseInputs {
  today: Day
  /** GitHub prod deploy days, newest first; null when the host couldn't read them. */
  history: readonly Day[] | null
  /** Weekday of the release and of regression (0 Sunday ... 6 Saturday); default Wednesday, Tuesday. */
  releaseDay?: number
  regressionDay?: number
  meetings?: readonly MeetingRelease[]
  closed?: ReadonlySet<Day>
}

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const

/** "Weekly Wednesday release, regression Tuesday". */
export function cadenceLabel(releaseDay = 3, regressionDay = 2): string {
  return `Weekly ${WEEKDAY_NAMES[releaseDay] ?? '?'} release, regression ${WEEKDAY_NAMES[regressionDay] ?? '?'}`
}

const pad = (n: number): string => String(n).padStart(2, '0')
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 86_400_000
/** Weeks planned at most; tickets past them have no window. */
const MAX_WINDOWS = 26
const MIN_WINDOWS = 6

function parts(day: Day): [number, number, number] {
  const m = DAY_RE.exec(day)
  if (!m) throw new Error(`Not a date: ${day}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** The local calendar day of a timestamp. */
export function dayOfMs(ms: number): Day {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The gantt's Date for a day: its local midnight. */
export function dateOfDay(day: Day): Date {
  const [y, m, d] = parts(day)
  return new Date(y, m - 1, d)
}

export function addDays(day: Day, n: number): Day {
  const [y, m, d] = parts(day)
  const t = new Date(Date.UTC(y, m - 1, d) + n * DAY_MS)
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
}

function weekday(day: Day): number {
  const [y, m, d] = parts(day)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/** Weekly windows from today on `releaseDay`: a meeting's date replaces its week's release day. */
function releaseDays(
  today: Day,
  lastRelease: Day | null,
  meetings: readonly MeetingRelease[],
  count: number,
  releaseDay: number,
): { day: Day; meeting: MeetingRelease | null }[] {
  let rel = addDays(today, (releaseDay - weekday(today) + 7) % 7)
  // This week's release already shipped (up to two days early): the next one is next week's.
  if (lastRelease && lastRelease >= addDays(rel, -2)) rel = addDays(rel, 7)
  const out: { day: Day; meeting: MeetingRelease | null }[] = []
  for (; out.length < count; rel = addDays(rel, 7)) {
    const meeting = meetings.find((m) => m.day >= addDays(rel, -3) && m.day <= addDays(rel, 3))
    const day = meeting?.day ?? rel
    if (day >= today) out.push({ day, meeting: meeting ?? null })
  }
  return out
}

export function releaseWindows(inputs: ReleaseInputs, count: number): ReleaseWindow[] {
  const { today, history, meetings = MEETING_RELEASES, closed = CLOSED_DAYS } = inputs
  const { releaseDay = 3, regressionDay = 2 } = inputs
  // Days from regression to release: the regression weekday before the release weekday.
  const lead = (releaseDay - regressionDay + 7) % 7 || 7
  const lastRelease = history?.[0] ?? null
  const isWorkDay = (day: Day): boolean => weekday(day) % 6 !== 0 && !closed.has(day)
  let from = today
  return releaseDays(today, lastRelease, meetings, count, releaseDay).map(({ day, meeting }) => {
    const regression = addDays(day, -lead)
    const tentative = [-3, -2, -1, 0, 1, 2, 3].some((n) => closed.has(addDays(day, n)))
    const devDays: Day[] = []
    for (let d = from; d < regression; d = addDays(d, 1)) if (isWorkDay(d)) devDays.push(d)
    if (regression > from) from = regression
    const cadence = `${cadenceLabel(releaseDay, regressionDay)} (${
      lastRelease ? `GitHub prod deploys, last ${lastRelease}` : 'GitHub history not readable'
    })`
    return {
      id: `rel-${day}`,
      release: day,
      regression,
      source: meeting ? 'meeting' : 'cadence',
      note: `${meeting ? meeting.note : cadence}${tentative ? '; holiday week, may be skipped' : ''}`,
      tentative,
      devDays,
    }
  })
}

/** Linear's t-shirt estimate in dev days. */
const T_SHIRT_DAYS: Record<number, number> = { 1: 0.5, 2: 1, 3: 2, 5: 3, 8: 5 }
const STATE_RANK: Record<string, number> = { 'In Review': 0, 'Design Review': 1, 'In Progress': 2 }

/** Linear's estimate when set, else 2 dev days (1 in progress, half a day in review). */
export function sizeOf(t: PlanTicket): number {
  if (t.estimate) return T_SHIRT_DAYS[t.estimate] ?? t.estimate / 2
  if (t.state.name === 'In Review') return 0.5
  if (t.state.type === 'started') return 1
  return 2
}

export const SIZE_NOTE =
  'Sized by Linear estimate, else 2 dev days (1 in progress, half a day in review).'

/** Urgent (1) first, None (0) after Low (4). */
const priorityRank = (priority: number): number => (priority === 0 ? 5 : priority)

/** Todo and in-flight tickets only: in flight first, then milestone target, then Linear priority and order. */
export function sequence(tickets: readonly PlanTicket[]): PlanTicket[] {
  const rank = (t: PlanTicket): number =>
    STATE_RANK[t.state.name] ?? (t.state.type === 'started' ? 2 : 3)
  const target = (t: PlanTicket): string => t.milestone?.targetDate ?? '9999'
  return tickets
    .filter((t) => t.state.type === 'started' || t.state.type === 'unstarted')
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        target(a).localeCompare(target(b)) ||
        priorityRank(a.priority) - priorityRank(b.priority) ||
        a.prioritySortOrder - b.prioritySortOrder ||
        a.key.localeCompare(b.key),
    )
}

export function buildReleasePlan(
  tickets: readonly PlanTicket[],
  inputs: ReleaseInputs,
): ReleasePlan {
  const ordered = sequence(tickets)
  const total = ordered.reduce((n, t) => n + sizeOf(t), 0)
  // Enough weeks to hold every planned ticket (a week holds at most 5 dev days).
  const count = Math.min(MAX_WINDOWS, Math.max(MIN_WINDOWS, Math.ceil(total / 5) + 2))
  let windows = releaseWindows(inputs, count)
  const days = windows.flatMap((w) => w.devDays.map((d) => ({ d, w })))
  let cursor = 0
  const after = addDays(windows.at(-1)!.release, 1)
  const planned = ordered.map((ticket, order): PlannedTicket => {
    const size = sizeOf(ticket)
    const first = days[Math.floor(cursor)]
    const last = days[Math.ceil(cursor + size) - 1]
    cursor += size
    return {
      ticket,
      order,
      size,
      start: first?.d ?? after,
      end: last?.d ?? after,
      windowId: last?.w.id ?? null,
      spills: Boolean(first && last && first.w !== last.w),
    }
  })
  // Trailing weeks nothing ships in are not shown.
  const lastUsed = windows.findLastIndex((w) => planned.some((p) => p.windowId === w.id))
  windows = windows.slice(0, Math.max(lastUsed + 1, 2))
  return {
    past: [...(inputs.history ?? [])],
    windows,
    tickets: planned,
    unplanned: tickets.filter((t) => t.state.type !== 'started' && t.state.type !== 'unstarted'),
  }
}
