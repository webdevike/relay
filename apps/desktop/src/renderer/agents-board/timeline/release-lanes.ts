/**
 * The Board Timeline's model, pure: one lane per eCard platform release. eCard ships weekly on the
 * release weekday; regression starts on the regression weekday before it, about 4pm ET, which is
 * the code cutoff (the Relay Host's setting, Wednesday and Tuesday by default). Past lanes are
 * GitHub `Production Deployment` runs (runs within two days are one release with its follow-ups),
 * later ones the weekly cadence. Isaac's merged PRs go to the first release whose cutoff is after
 * they landed (a storefront PR to its storefront deploy); his Todo and in-flight tickets are
 * sequenced into the dev days left before each upcoming cutoff and flagged when at risk.
 *
 * Days are `YYYY-MM-DD` calendar days, computed on UTC days so no time zone shifts one.
 */
import type { ShippedPr } from '@evaos/contract'

/** A calendar day, `YYYY-MM-DD`. */
export type Day = string

/** What the lanes read of a ticket: one read from Linear or a host-synced board ticket. */
export interface LaneTicket {
  key: string
  title: string
  url?: string | null
  state: { name: string; type: string; color: string }
  /** Linear priority: 1 Urgent ... 4 Low, 0 None. */
  priority: number
  prioritySortOrder: number
  estimate?: number | null
  project?: { name: string } | null
  milestone: { name: string; targetDate: Day | null } | null
}

export interface LaneInputs {
  today: Day
  /** Platform prod deploy days, newest first; null when GitHub isn't readable here. */
  releases: readonly Day[] | null
  /** Weekday of the release and of regression (0 Sunday ... 6 Saturday). */
  releaseDay: number
  regressionDay: number
  /** Storefront prod deploy times (ISO), oldest first. */
  storefrontDeploys: readonly string[] | null
  prs: readonly ShippedPr[] | null
  /** The first day the shipped history covers. */
  since: Day
  tickets: readonly LaneTicket[]
  closed?: ReadonlySet<Day>
}

export interface LanePr {
  repo: string
  number: number
  url: string
  title: string
  mergedAt: string
}

export interface LaneItem {
  key: string
  title: string
  /** `Shipped`, `On stage`, or the ticket's Linear state. */
  status: string
  url: string | null
  prs: LanePr[]
  note?: string
  /** Dev days it is sized at (planned tickets). */
  days?: number
  /** Why it may miss its release. */
  risk?: string
  milestone?: string
  project?: string
}

export type LaneKind = 'shipped' | 'regression' | 'next' | 'upcoming'

export interface Lane {
  /** Release day. */
  date: Day
  /** Code cutoff: regression starts this day, about 4pm ET. */
  cutoff: Day
  kind: LaneKind
  /** A holiday week: the release may be skipped. */
  tentative: boolean
  /** Dev days before the cutoff (upcoming lanes). */
  capacity: number | null
  items: LaneItem[]
}

export interface Timeline {
  today: Day
  lanes: Lane[]
  /** The next release Isaac can still make. */
  next: Lane
  /** The release in regression today, if any. */
  regression: Lane | null
  /** The office-closed weeks, Monday to Saturday. */
  holiday: [Day, Day] | null
  /** Open tickets not sequenced (Backlog, Triage). */
  parked: number
}

/** Office closed (company pulse Nov 18): no dev days, and a release that week is tentative. */
export const CLOSED_DAYS: ReadonlySet<Day> = new Set([
  '2026-12-24',
  '2026-12-25',
  '2026-12-31',
  '2027-01-01',
])

const DAY_MS = 86_400_000
/** Upcoming weeks considered at most. */
const MAX_WEEKS = 26

export const msOfDay = (day: Day): number => Date.parse(`${day}T00:00:00Z`)
export const addDays = (day: Day, n: number): Day =>
  new Date(msOfDay(day) + n * DAY_MS).toISOString().slice(0, 10)
const weekday = (day: Day): number => new Date(msOfDay(day)).getUTCDay()
/** Regression start on a cutoff day, about 4pm ET. */
export const cutoffAt = (cutoff: Day): string => `${cutoff}T21:00:00Z`

/** A PR's Linear key from its branch or title, else `repo#number`. */
const keyOf = (p: ShippedPr): string =>
  /ENG-\d+/i.exec(p.head)?.[0].toUpperCase() ??
  /ENG-\d+/i.exec(p.title)?.[0].toUpperCase() ??
  `${p.repo}#${p.number}`

/** Release days from deploy days, oldest first: a deploy within two days of a release is its follow-up. */
function releaseDays(days: readonly Day[]): Day[] {
  const out: Day[] = []
  for (const d of [...days].sort()) {
    const last = out.at(-1)
    if (!last || msOfDay(d) - msOfDay(last) > 2 * DAY_MS) out.push(d)
  }
  return out
}

/** Storefront deploys as releases: the day of the first run and the time of the last follow-up. */
function storefrontReleases(runs: readonly string[]): { date: Day; at: string }[] {
  const out: { date: Day; at: string }[] = []
  for (const at of [...runs].sort()) {
    const last = out.at(-1)
    if (last && Date.parse(at) - msOfDay(last.date) < 2.5 * DAY_MS) last.at = at
    else out.push({ date: at.slice(0, 10), at })
  }
  return out
}

export function buildTimeline(inputs: LaneInputs): Timeline {
  const { today, since, releaseDay, regressionDay, closed = CLOSED_DAYS } = inputs
  // Days from regression to release: the regression weekday before the release weekday.
  const lead = (releaseDay - regressionDay + 7) % 7 || 7
  const lane = (date: Day, kind: LaneKind): Lane => ({
    date,
    cutoff: addDays(date, -lead),
    kind,
    tentative: [-3, -2, -1, 0, 1, 2, 3].some((n) => closed.has(addDays(date, n))),
    capacity: null,
    items: [],
  })

  // Past releases from GitHub, then the weekly cadence.
  const lanes = releaseDays(inputs.releases ?? [])
    .filter((d) => d >= since)
    .map((d) => lane(d, 'shipped'))
  const from = lanes.length ? addDays(lanes.at(-1)!.date, 1) : since
  let rel = addDays(from, (releaseDay - weekday(from) + 7) % 7)
  for (; rel <= addDays(today, MAX_WEEKS * 7); rel = addDays(rel, 7)) {
    const kind = rel < today ? 'shipped' : addDays(rel, -lead) <= today ? 'regression' : 'upcoming'
    lanes.push(lane(rel, kind))
  }
  const next = lanes.find((l) => l.kind === 'upcoming')!
  next.kind = 'next'

  // Shipped and on stage: each landed PR goes to the first release whose cutoff is after it landed.
  const prs = inputs.prs ?? []
  const byHead = new Map(prs.map((p) => [`${p.repo}:${p.head}`, p]))
  const landedAt = (p: ShippedPr, depth = 0): string => {
    if (p.base === 'develop' || p.base === 'main' || depth > 5) return p.mergedAt
    const trunk = byHead.get(`${p.repo}:${p.base}`)
    const at = trunk ? landedAt(trunk, depth + 1) : p.mergedAt
    return at > p.mergedAt ? at : p.mergedAt
  }
  const laneFor = (at: string): Lane | undefined => lanes.find((l) => cutoffAt(l.cutoff) > at)
  const storefront = storefrontReleases(inputs.storefrontDeploys ?? [])
  const items = new Map<string, LaneItem>()
  for (const p of [...prs].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))) {
    const at = landedAt(p)
    let target: Lane | undefined
    let note: string | undefined
    const dep = p.repo === 'node-storefront-service' ? storefront.find((d) => d.at > at) : undefined
    if (dep) {
      target = lanes.find((l) => l.date >= dep.date)
      note = `Storefront deploy ${dep.date}`
    } else target = laneFor(at)
    if (!target) continue
    const key = keyOf(p)
    const k = `${target.date}|${key}`
    let it = items.get(k)
    if (!it) {
      it = {
        key,
        title: p.title
          .replace(/^\w+(\([^)]*\))?:\s*/, '')
          .replace(/^(refs?\s+)?\[?ENG-\d+\]?:?\s*/i, ''),
        status: target.kind === 'shipped' ? 'Shipped' : 'On stage',
        url: null,
        prs: [],
        note,
      }
      items.set(k, it)
      target.items.push(it)
    }
    it.prs.push({
      repo: p.repo,
      number: p.number,
      url: p.url,
      title: p.title,
      mergedAt: p.mergedAt,
    })
  }

  // Upcoming: Todo and in-flight tickets, in flight first, sequenced into each window's dev days.
  const planned = (t: LaneTicket): boolean =>
    t.state.type === 'started' || t.state.type === 'unstarted'
  const priorityRank = (p: number): number => (p === 0 ? 5 : p)
  const open = inputs.tickets
    .filter(planned)
    .sort(
      (a, b) =>
        Number(a.state.type === 'unstarted') - Number(b.state.type === 'unstarted') ||
        (a.milestone?.targetDate ?? '9999').localeCompare(b.milestone?.targetDate ?? '9999') ||
        priorityRank(a.priority) - priorityRank(b.priority) ||
        a.prioritySortOrder - b.prioritySortOrder,
    )
  const costOf = (t: LaneTicket): number =>
    t.estimate ?? (t.state.name === 'In Review' ? 0.5 : t.state.type === 'unstarted' ? 2 : 1)
  const devDays = (a: Day, b: Day): number => {
    let n = 0
    for (let d = a; d < b; d = addDays(d, 1)) if (weekday(d) % 6 !== 0 && !closed.has(d)) n++
    return n
  }
  const future = lanes.filter((l) => l.kind === 'next' || l.kind === 'upcoming')
  let start = today
  for (const l of future) {
    l.capacity = devDays(start, l.cutoff)
    start = l.cutoff
  }
  let used = 0
  let li = 0
  let room = future[0]!.capacity!
  for (const t of open) {
    const cost = costOf(t)
    while (used + cost > room + 1e-9 && li < future.length - 1) room += future[++li]!.capacity!
    used += cost
    const l = future[li]!
    const it: LaneItem = {
      key: t.key,
      title: t.title,
      status: t.state.name,
      url: t.url ?? null,
      prs: [],
      days: cost,
      milestone: t.milestone?.name,
      project: t.project?.name,
    }
    const target = t.milestone?.targetDate
    if (target && l.date > target)
      it.risk = `Lands after the ${t.milestone!.name} target (${target})`
    else if (room - used < 1) it.risk = `Less than a day of slack before the ${l.cutoff} cutoff`
    l.items.push(it)
  }

  // Upcoming weeks past the last one with work (and one more) are not shown.
  const lastUsed = Math.max(
    future.findLastIndex((l) => l.items.length > 0),
    0,
  )
  const keep = lanes.filter((l) => l.kind !== 'upcoming' || future.indexOf(l) <= lastUsed + 1)
  const closedDays = [...closed].sort()
  const holiday: [Day, Day] | null = closedDays.length
    ? [
        addDays(closedDays[0]!, -((weekday(closedDays[0]!) + 6) % 7)),
        addDays(closedDays.at(-1)!, 6 - weekday(closedDays.at(-1)!)),
      ]
    : null
  return {
    today,
    lanes: keep,
    next,
    regression: keep.find((l) => l.kind === 'regression') ?? null,
    holiday,
    parked: inputs.tickets.length - open.length,
  }
}
