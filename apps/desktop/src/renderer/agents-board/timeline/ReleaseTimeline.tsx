import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Anchor, Badge, Button, CloseButton, Group, Paper, Stack, Text } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import {
  IconAlertTriangle,
  IconArrowsHorizontal,
  IconCheck,
  IconCircleDashed,
  IconExternalLink,
  IconEye,
  IconFocusCentered,
  IconGitMerge,
  IconLayoutKanban,
  IconPalette,
  IconProgress,
  type Icon,
} from '@tabler/icons-react'
import { cutoffAt, msOfDay, type Lane, type LaneItem, type Timeline } from './release-lanes'
import './timeline.css'

const DAY = 864e5
const fmt = (t: number, o: Intl.DateTimeFormatOptions): string =>
  new Date(t).toLocaleDateString('en-US', { timeZone: 'UTC', ...o })
const short = (d: string): string => fmt(msOfDay(d), { month: 'short', day: 'numeric' })
const long = (d: string): string =>
  fmt(msOfDay(d), { weekday: 'short', month: 'short', day: 'numeric' })
const ROW = 28
const GAP = 4
const HEAD = 46
const AXIS = 44
const LINEAR_KEY = /^[A-Z][A-Z0-9]*-\d+$/

const STATUS: Record<string, { icon: Icon; color: string }> = {
  Shipped: { icon: IconCheck, color: 'var(--mantine-color-green-text)' },
  'On stage': { icon: IconGitMerge, color: 'var(--mantine-color-violet-text)' },
  'In Review': { icon: IconEye, color: 'var(--mantine-color-green-text)' },
  'Design Review': { icon: IconPalette, color: 'var(--mantine-color-indigo-text)' },
  'In Progress': { icon: IconProgress, color: 'var(--mantine-color-yellow-text)' },
  Todo: { icon: IconCircleDashed, color: 'var(--mantine-color-dimmed)' },
}
const statusOf = (item: LaneItem) => STATUS[item.status] ?? STATUS.Todo!

/** The visible time range: `origin` is the time at x=0, `ppd` pixels per day. */
interface View {
  origin: number
  ppd: number
}
const clampPpd = (p: number): number => Math.min(240, Math.max(1.5, p))

interface Selection {
  item: LaneItem
  lane: Lane
  /** Where the clicked chip is, in the frame: its left and its top and bottom edges. */
  x: number
  top: number
  bottom: number
}

function laneWord(l: Lane): string {
  const risk = l.items.filter((i) => i.risk).length
  if (l.kind === 'shipped') return `${l.items.length} shipped`
  if (l.kind === 'regression') return `In regression, ${l.items.length} on stage`
  return `${l.items.length} planned${risk ? `, ${risk} at risk` : ''}${l.tentative ? ', tentative' : ''}`
}

let measure: CanvasRenderingContext2D | null = null
/** A label's width in the axis's month font. */
function monthWidth(text: string): number {
  measure ??= document.createElement('canvas').getContext('2d')
  if (!measure) return text.length * 7
  measure.font = `500 12px ${getComputedStyle(document.body).fontFamily}`
  return measure.measureText(text).width
}

const TODAY_LABEL_W = 46

function Axis({ view, width, today }: { view: View; width: number; today: number }) {
  const x = (t: number): number => ((t - view.origin) / DAY) * view.ppd
  const t0 = view.origin
  const t1 = view.origin + (width / view.ppd) * DAY
  const ticks: { x: number; label: string; major?: boolean }[] = []
  const months: { x: number; label: string }[] = []
  const start = new Date(t0)
  start.setUTCHours(0, 0, 0, 0)
  for (let t = start.getTime() - DAY * 40; t < t1 + DAY; t += DAY) {
    const d = new Date(t)
    if (d.getUTCDate() === 1)
      months.push({ x: x(t), label: fmt(t, { month: 'long', year: 'numeric' }) })
    if (t < t0 - DAY) continue
    if (view.ppd >= 26)
      ticks.push({
        x: x(t),
        label: `${fmt(t, { weekday: 'narrow' })} ${d.getUTCDate()}`,
        major: d.getUTCDay() === 1,
      })
    else if (view.ppd >= 5) {
      if (d.getUTCDay() === 1)
        ticks.push({ x: x(t), label: fmt(t, { month: 'short', day: 'numeric' }), major: true })
    } else if (d.getUTCDate() === 1)
      ticks.push({ x: x(t), label: fmt(t, { month: 'short' }), major: true })
  }
  // A month label sticks to the left edge while its month is on screen, and steps aside for the
  // Today label (right of it, else left of it).
  const tx = x(today)
  const monthLabels = months
    .map((m, i) => {
      const end = months[i + 1]?.x ?? Infinity
      const w = monthWidth(m.label)
      let left = Math.min(Math.max(m.x, 8), end - w - 16) + 4
      if (left < tx + TODAY_LABEL_W + 6 && left + w > tx - 6) {
        const right = tx + TODAY_LABEL_W + 8
        left = right + w < end - 8 ? right : tx - w - 8
      }
      return { ...m, left }
    })
    .filter((m) => m.left < width)
  return (
    <div className="rb-tl-axis" style={{ height: AXIS }}>
      {view.ppd >= 5 &&
        monthLabels.map((m) => (
          <span key={m.label} className="rb-tl-month" style={{ left: m.left }}>
            {m.label}
          </span>
        ))}
      {ticks.map((t) => (
        <span
          key={t.x}
          className="rb-tl-tick"
          data-major={t.major || undefined}
          style={{ left: t.x }}
        >
          <span>{t.label}</span>
        </span>
      ))}
      <div className="rb-tl-today" style={{ left: tx, top: 0, height: AXIS }}>
        <span>Today</span>
      </div>
    </div>
  )
}

function Chip({
  item,
  lane,
  style,
  onOpen,
  selected,
}: {
  item: LaneItem
  lane: Lane
  style: CSSProperties & { width: number }
  onOpen: (e: ReactMouseEvent<HTMLButtonElement>) => void
  selected: boolean
}) {
  const s = statusOf(item)
  const w = style.width
  return (
    <button
      type="button"
      className="rb-tl-chip"
      data-kind={lane.kind}
      data-risk={item.risk ? true : undefined}
      data-selected={selected || undefined}
      style={style}
      onClick={onOpen}
      onPointerDown={(e) => e.stopPropagation()}
      title={`${item.key} ${item.title}`}
      aria-label={`${item.key} ${item.title}`}
    >
      {w > 100 && <s.icon size={14} color={s.color} className="rb-tl-chip-icon" />}
      <span className="rb-tl-chip-key">{item.key}</span>
      <span className="rb-tl-chip-title">{item.title}</span>
      {item.risk && w > 90 && <IconAlertTriangle size={14} className="rb-tl-chip-risk" />}
    </button>
  )
}

function Popover({
  sel,
  frameHeight,
  onClose,
  onOpenTicket,
  onOpenLink,
}: {
  sel: Selection
  frameHeight: number
  onClose: () => void
  onOpenTicket: (key: string) => void
  onOpenLink: (url: string) => void
}) {
  const { item, lane } = sel
  const s = statusOf(item)
  const ref = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(sel.bottom + 6)
  // Below the chip when it fits, else above it.
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0
    const below = sel.bottom + 6
    setTop(below + h <= frameHeight - 8 ? below : Math.max(8, sel.top - 6 - h))
  }, [sel, frameHeight])
  const when =
    lane.kind === 'shipped'
      ? `Shipped in the ${short(lane.date)} release`
      : lane.kind === 'regression'
        ? `On stage for the ${short(lane.date)} release (regression today)`
        : `Planned for the ${short(lane.date)} release${lane.tentative ? ' (tentative holiday week)' : ''}, code cutoff ${long(lane.cutoff)}`
  return (
    <Paper
      ref={ref}
      className="rb-tl-pop"
      withBorder
      p="sm"
      style={{ left: sel.x, top }}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      data-testid="timeline-popover"
    >
      <Group justify="space-between" wrap="nowrap" gap="xs" mb={4}>
        <Group gap={6} wrap="nowrap">
          <Text size="sm" c="dimmed" fw={500}>
            {item.key}
          </Text>
          <Badge
            size="sm"
            variant="light"
            color="gray"
            leftSection={<s.icon size={12} color={s.color} />}
          >
            {item.status}
          </Badge>
        </Group>
        <CloseButton size="sm" onClick={onClose} aria-label="Close" />
      </Group>
      <Text size="sm" fw={500} lh={1.4}>
        {item.title}
      </Text>
      <Text size="xs" c="dimmed" mt={6} lh={1.5}>
        {when}
        {item.days != null ? `. Sized at ${item.days} dev day${item.days === 1 ? '' : 's'}` : ''}
        {item.note ? `. ${item.note}` : ''}
      </Text>
      {item.milestone || item.project ? (
        <Text size="xs" c="dimmed" lh={1.5}>
          {[item.project, item.milestone].filter(Boolean).join(', ')}
        </Text>
      ) : null}
      {item.risk ? (
        <Group gap={6} mt={8} wrap="nowrap" align="flex-start">
          <IconAlertTriangle size={14} className="rb-tl-pop-risk-icon" />
          <Text size="xs" c="orange" lh={1.5}>
            {item.risk}
          </Text>
        </Group>
      ) : null}
      {item.prs.length > 0 ? (
        <Stack gap={2} mt={8}>
          {item.prs.map((p) => (
            <Anchor
              key={p.url}
              component="button"
              type="button"
              size="xs"
              c="dimmed"
              className="rb-tl-pop-link"
              onClick={() => onOpenLink(p.url)}
            >
              <IconGitMerge size={12} /> {p.repo} #{p.number}, merged{' '}
              {fmt(Date.parse(p.mergedAt), { month: 'short', day: 'numeric' })}
            </Anchor>
          ))}
        </Stack>
      ) : null}
      {LINEAR_KEY.test(item.key) || item.url ? (
        <Group gap="md" mt={8}>
          {LINEAR_KEY.test(item.key) ? (
            <Anchor
              component="button"
              type="button"
              size="xs"
              className="rb-tl-pop-link"
              onClick={() => onOpenTicket(item.key)}
              data-testid="timeline-open-ticket"
            >
              <IconLayoutKanban size={12} /> Open ticket
            </Anchor>
          ) : null}
          {item.url ? (
            <Anchor
              component="button"
              type="button"
              size="xs"
              className="rb-tl-pop-link"
              onClick={() => onOpenLink(item.url!)}
            >
              <IconExternalLink size={12} /> Open in Linear
            </Anchor>
          ) : null}
        </Group>
      ) : null}
    </Paper>
  )
}

/**
 * The Board's Timeline, release first: how many days until the next release Isaac can still make,
 * past releases with the work of his that shipped in each, and upcoming releases with his tickets
 * sequenced into them, the next one emphasized with its code cutoff and at-risk flags. Zooms at
 * the cursor (pinch, Ctrl or Cmd + wheel); Shift + wheel, a sideways swipe or a drag pans; the
 * wheel scrolls tall lanes.
 */
export function ReleaseTimeline({
  timeline,
  sourceNote,
  onOpenTicket,
  onOpenLink,
}: {
  timeline: Timeline
  /** Where the data comes from and what couldn't be read. */
  sourceNote: string
  onOpenTicket: (key: string) => void
  onOpenLink: (url: string) => void
}) {
  const { lanes, next, regression, holiday } = timeline
  const today = msOfDay(timeline.today) + DAY / 2
  const frame = useRef<HTMLDivElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 1200, height: 600 })
  const [view, setView] = useState<View>({ origin: msOfDay(lanes[0]!.date) - 7 * DAY, ppd: 14 })
  const viewRef = useRef(view)
  viewRef.current = view
  const [sel, setSel] = useState<Selection | null>(null)

  const fitRange = (a: number, b: number): void => {
    const w = wrap.current?.clientWidth ?? size.width
    setView({ origin: a, ppd: clampPpd(w / ((b - a) / DAY)) })
  }
  useLayoutEffect(() => {
    const el = wrap.current!
    const read = (): void => setSize({ width: el.clientWidth, height: el.clientHeight })
    const ro = new ResizeObserver(read)
    ro.observe(el)
    read()
    fitRange(msOfDay(lanes[0]!.date) - 7 * DAY, today + 38 * DAY)
    return () => ro.disconnect()
    // The first fit only; later data keeps the view where Isaac put it.
  }, [])

  // Zoom anchored at the pointer: the date under the cursor stays under the cursor. Shift + wheel
  // and sideways swipes pan the time axis; a plain vertical wheel scrolls the lanes natively.
  useEffect(() => {
    const el = wrap.current!
    let pending: View | null = null
    let raf = 0
    const commit = (v: View): void => {
      pending = v
      viewRef.current = v
      if (!raf)
        raf = requestAnimationFrame(() => {
          raf = 0
          if (pending) setView(pending)
        })
    }
    const onWheel = (e: WheelEvent): void => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1
      const v = viewRef.current
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const px = e.clientX - el.getBoundingClientRect().left
        const t = v.origin + (px / v.ppd) * DAY
        const ppd = clampPpd(
          v.ppd * Math.exp(-e.deltaY * unit * (e.ctrlKey && !e.metaKey ? 0.01 : 0.004)),
        )
        commit({ ppd, origin: t - (px / ppd) * DAY })
        return
      }
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY)
      if (!e.shiftKey && !sideways) return
      e.preventDefault()
      const d = (sideways ? e.deltaX : e.deltaY) * unit
      commit({ ...v, origin: v.origin + (d / v.ppd) * DAY })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      cancelAnimationFrame(raf)
    }
  }, [])

  // Drag the background to pan: sideways moves time, up and down scrolls the lanes.
  const drag = useRef<{ x: number; y: number; origin: number; scroll: number } | null>(null)
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      origin: view.origin,
      scroll: e.currentTarget.scrollTop,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    setSel(null)
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d) return
    e.currentTarget.scrollTop = d.scroll - (e.clientY - d.y)
    setView((v) => ({ ...v, origin: d.origin - ((e.clientX - d.x) / v.ppd) * DAY }))
  }
  useEffect(() => {
    const k = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSel(null)
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [])

  const width = size.width
  const x = (t: number): number => ((t - view.origin) / DAY) * view.ppd
  const maxRows = useMemo(() => Math.max(0, ...lanes.map((l) => l.items.length)), [lanes])
  const bodyH = Math.max(HEAD + maxRows * (ROW + GAP) + 24, size.height - AXIS)
  const cutoffX = x(Date.parse(cutoffAt(next.cutoff)))
  const daysTill = Math.round((msOfDay(next.date) - msOfDay(timeline.today)) / DAY)
  const nextRisk = next.items.filter((i) => i.risk).length

  return (
    <div className="rb-tl" data-testid="timeline">
      <header className="rb-tl-head">
        <Text className="rb-tl-hero" data-testid="timeline-hero">
          {daysTill} day{daysTill === 1 ? '' : 's'} till the {short(next.date)} release
        </Text>
        <Text c="dimmed" size="sm" lh={1.5} mt={6}>
          Code on stage by {long(next.cutoff)}, when regression starts (about 4pm ET).{' '}
          {next.items.length} of your tickets could go out
          {nextRisk ? `, ${nextRisk} at risk of missing the cutoff` : ''}.
          {regression
            ? ` The ${short(regression.date)} release is in regression today with ${regression.items.length} of yours on stage.`
            : ''}
        </Text>
        <Group gap="xs" mt="md">
          <Button
            size="xs"
            variant="default"
            leftSection={<IconFocusCentered size={14} />}
            onClick={() => fitRange(msOfDay(next.date) - 21 * DAY, msOfDay(next.date) + 14 * DAY)}
          >
            Next release
          </Button>
          <Button
            size="xs"
            variant="default"
            leftSection={<IconArrowsHorizontal size={14} />}
            onClick={() =>
              fitRange(msOfDay(lanes[0]!.date) - 8 * DAY, msOfDay(lanes.at(-1)!.date) + 2 * DAY)
            }
          >
            Fit all
          </Button>
          <Text size="xs" c="dimmed" ml="xs">
            Pinch or Ctrl+scroll to zoom at the cursor, Shift+scroll or drag to pan
          </Text>
        </Group>
      </header>

      <div className="rb-tl-frame" ref={frame}>
        <div
          ref={wrap}
          className="rb-tl-chart"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => (drag.current = null)}
          onPointerCancel={() => (drag.current = null)}
        >
          <Axis view={view} width={width} today={today} />
          <div className="rb-tl-body" style={{ height: bodyH }}>
            {holiday ? (
              <div
                className="rb-tl-holiday"
                style={{
                  left: x(msOfDay(holiday[0])),
                  width: x(msOfDay(holiday[1])) - x(msOfDay(holiday[0])),
                }}
              >
                {x(msOfDay(holiday[1])) - x(msOfDay(holiday[0])) > 90 && (
                  <span>Holiday weeks, tentative</span>
                )}
              </div>
            ) : null}
            {lanes.map((l, i) => {
              const a = x(i ? msOfDay(lanes[i - 1]!.date) : msOfDay(l.date) - 7 * DAY)
              const b = x(msOfDay(l.date))
              if (b < -40 || a > width + 40) return null
              const w = b - a
              const inner = Math.max(w - 8, 14)
              return (
                <div key={l.date}>
                  <div
                    className="rb-tl-win"
                    data-kind={l.kind}
                    data-tentative={l.tentative || undefined}
                    style={{ left: a, width: w, height: bodyH }}
                  >
                    {w > 54 && (
                      <div className="rb-tl-win-head">
                        <span className="rb-tl-win-date">
                          {w > 120
                            ? `${fmt(msOfDay(l.date), { weekday: 'short' })} ${short(l.date)} release`
                            : short(l.date)}
                        </span>
                        {w > 120 && <span className="rb-tl-win-sub">{laneWord(l)}</span>}
                      </div>
                    )}
                  </div>
                  <div
                    className="rb-tl-rel"
                    data-kind={l.kind}
                    style={{ left: b, height: bodyH }}
                  />
                  {l.items.map((it, j) => (
                    <Chip
                      key={`${it.key}-${j}`}
                      item={it}
                      lane={l}
                      selected={sel?.item === it}
                      style={{
                        left: a + 4,
                        top: HEAD + j * (ROW + GAP),
                        width: inner,
                        height: ROW,
                        opacity: l.tentative ? 0.85 : undefined,
                      }}
                      onOpen={(e) => {
                        if (sel?.item === it) return setSel(null)
                        const r = frame.current!.getBoundingClientRect()
                        const c = e.currentTarget.getBoundingClientRect()
                        setSel({
                          item: it,
                          lane: l,
                          x: Math.max(8, Math.min(e.clientX - r.left, r.width - 340)),
                          top: c.top - r.top,
                          bottom: c.bottom - r.top,
                        })
                      }}
                    />
                  ))}
                </div>
              )
            })}
            <Tooltip label={`Code cutoff for the ${short(next.date)} release`} position="top">
              <div className="rb-tl-cutoff" style={{ left: cutoffX, height: bodyH }} />
            </Tooltip>
            <div className="rb-tl-today" style={{ left: x(today), top: 0, height: bodyH }} />
          </div>
        </div>
        {sel ? (
          <Popover
            sel={sel}
            frameHeight={frame.current?.clientHeight ?? size.height}
            onClose={() => setSel(null)}
            onOpenTicket={onOpenTicket}
            onOpenLink={onOpenLink}
          />
        ) : null}
      </div>
      <Text size="xs" c="dimmed" className="rb-tl-foot">
        Shipped work is your merged PRs mapped to GitHub Production Deployment runs. Upcoming work
        sequences your Todo and in-flight tickets at their Linear estimate, else 2 dev days each (1
        in progress, half a day in review); {timeline.parked} backlog tickets are not scheduled.{' '}
        {sourceNote}
      </Text>
    </div>
  )
}
