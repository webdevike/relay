// A Board card's timeline (design E): one compact row per phase (Ticket, PR, Review, Merged,
// Shipped) with its bullet colored by who did most of it, each expandable in place to its events;
// the current phase solid with Now and what needs Isaac; Next dashed and muted. The host reads the
// facts (`tickets.timeline`) when the popover opens; they are kept a minute here.
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import {
  ActionIcon,
  Anchor,
  Avatar,
  Collapse,
  ScrollArea,
  Skeleton,
  Text,
  ThemeIcon,
  Timeline,
  UnstyledButton,
} from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import {
  IconAlertTriangle,
  IconBrandGithub,
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconRobot,
  IconRocket,
} from '@tabler/icons-react'
import type { AgentCard } from '@evaos/contract'
import type { CardTimeline } from '@relay/protocol'
import { invoke } from '../../ipc'
import { openLink } from '../../navigation/open-link'
import {
  age,
  derive,
  first,
  initials,
  phasePlan,
  phaseSummary,
  phaseTone,
  rel,
  span,
  stamp,
  typeOf,
  whoOf,
  type Derived,
  type Ev,
  type Phase,
} from './card-timeline-model'
import './card-timeline.css'

/** A timeline is reused this long when the popover opens again. */
const FRESH_MS = 60_000
const cache = new Map<string, { at: number; timeline: CardTimeline }>()

type View =
  | { kind: 'loading' }
  | { kind: 'ready'; timeline: CardTimeline }
  | { kind: 'error'; message: string }

/** The Linear key a card's timeline is read for; null for a card with no Linear issue. */
export function timelineKey(card: AgentCard): string | null {
  const key = card.linear?.key ?? card.key
  return /^[A-Z][A-Z0-9]*-\d+$/.test(key) ? key : null
}

function useCardTimeline(key: string): View {
  const hit = cache.get(key)
  const [view, setView] = useState<View>(
    hit ? { kind: 'ready', timeline: hit.timeline } : { kind: 'loading' },
  )
  useEffect(() => {
    const kept = cache.get(key)
    if (kept && Date.now() - kept.at < FRESH_MS) return
    let live = true
    void invoke('tickets.timeline', { key }).then((r) => {
      if (!live) return
      if (!r.ok)
        return setView((v) =>
          v.kind === 'ready' ? v : { kind: 'error', message: r.error.message },
        )
      if (r.value.source === 'fallback') return setView({ kind: 'error', message: r.value.message })
      const timeline = r.value.timeline as unknown as CardTimeline
      cache.set(key, { at: Date.now(), timeline })
      setView({ kind: 'ready', timeline })
    })
    return () => {
      live = false
    }
  }, [key])
  return view
}

const open =
  (url: string) =>
  (e: MouseEvent): void => {
    e.preventDefault()
    openLink(url)
  }

/** Who acted: Astra a violet robot, a person their initials in blue, a release green, a system gray. */
function ActorMark({ e, me, size }: { e: Ev; me: string | null; size: number }) {
  const who = whoOf(e)
  const ic = Math.round(size * 0.62)
  const mark =
    who === 'agent' ? (
      <ThemeIcon
        size={size}
        radius="xl"
        variant="light"
        color={e.kind === 'agent-wait' ? 'orange' : 'violet'}
      >
        {e.kind === 'agent-wait' ? <IconAlertTriangle size={ic} /> : <IconRobot size={ic} />}
      </ThemeIcon>
    ) : who === 'person' ? (
      <Avatar
        size={size}
        radius="xl"
        color="blue"
        variant="light"
        classNames={{ placeholder: 'eva-ct-initials' }}
      >
        {initials(e.actor)}
      </Avatar>
    ) : typeOf(e) === 'ship' ? (
      <ThemeIcon size={size} radius="xl" variant="light" color="green">
        <IconRocket size={ic} />
      </ThemeIcon>
    ) : (
      <ThemeIcon size={size} radius="xl" variant="default">
        <IconBrandGithub size={ic} />
      </ThemeIcon>
    )
  return (
    <Tooltip label={e.actor === me ? 'You' : e.actor} openDelay={300}>
      <span className="eva-ct-mark">{mark}</span>
    </Tooltip>
  )
}

function When({ iso, now }: { iso: string; now: number }) {
  return (
    <Tooltip label={stamp(iso)} openDelay={300}>
      <span className="eva-ct-when">{rel(iso, now)}</span>
    </Tooltip>
  )
}

/** A phase's events, the latest six with the rest behind one "N earlier" toggle. */
function PhaseEvents({ evs, me, now }: { evs: Ev[]; me: string | null; now: number }) {
  const [all, setAll] = useState(false)
  const hidden = all ? 0 : Math.max(0, evs.length - 6)
  return (
    <div className="eva-ct-evs">
      {evs.length > 6 ? (
        <UnstyledButton className="eva-ct-more" onClick={() => setAll((a) => !a)}>
          {all ? 'Show less' : `${hidden} earlier`}
        </UnstyledButton>
      ) : null}
      {evs.slice(hidden).map((e, i) => (
        <div key={i} className="eva-ct-ev" title={e.detail}>
          <ActorMark e={e} me={me} size={16} />
          <span className="eva-ct-text">
            {e.url ? (
              <Anchor href={e.url} onClick={open(e.url)} c="inherit" underline="hover" inherit>
                {e.text}
              </Anchor>
            ) : (
              e.text
            )}
          </span>
          <When iso={e.at} now={now} />
        </div>
      ))}
    </div>
  )
}

function PhaseTitle(props: {
  phase: Phase
  evs: Ev[]
  c: CardTimeline
  open: boolean
  toggle: () => void
  now: boolean
}) {
  const { phase, evs, c, open: expanded, toggle, now } = props
  return (
    <UnstyledButton
      className="eva-ct-row"
      data-now={now || undefined}
      onClick={toggle}
      aria-expanded={expanded}
      data-testid={`card-timeline-phase-${phase.id}`}
    >
      <span className="eva-ct-label">{phase.label}</span>
      <span className="eva-ct-sum">{phaseSummary(phase.id, evs, c)}</span>
      <span className="eva-ct-side">
        <span className="eva-ct-when">{span(evs)}</span>
        <span className="eva-ct-count">
          {evs.length}
          {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
        </span>
      </span>
    </UnstyledButton>
  )
}

function NowLines({ c, d, now }: { c: CardTimeline; d: Derived; now: number }) {
  const facts = [
    c.assignee && c.assignee !== c.me ? first(c.assignee) : '',
    `${age(c.since, now)} in state`,
    d.move,
  ].filter(Boolean)
  return (
    <div className="eva-ct-nowblock">
      <div className="eva-ct-state">
        <span className="eva-ct-dot" style={{ background: c.stateColor }} aria-hidden />
        <b>Now</b>
        <span>{c.state}</span>
        <span className="eva-ct-when">{facts.join(', ')}</span>
      </div>
      {d.waiting.map((w, i) => (
        <div key={i} className="eva-ct-line" data-tone={w.tone}>
          <w.icon size={14} />
          <span>{w.text}</span>
        </div>
      ))}
    </div>
  )
}

function PhaseItem(props: {
  phase: Phase
  evs: Ev[]
  c: CardTimeline
  now: number
  current?: Derived
}) {
  const { phase, evs, c, now, current } = props
  const [expanded, setExpanded] = useState(current !== undefined)
  const tone = phaseTone(evs)
  const Glyph = phase.icon
  const bullet = current ? (
    <ThemeIcon
      className="eva-ct-now-bullet"
      size={22}
      radius="xl"
      variant={tone === 'gray' ? 'white' : 'filled'}
      color={tone}
    >
      <Glyph size={13} />
    </ThemeIcon>
  ) : (
    <ThemeIcon size={22} radius="xl" variant={tone === 'gray' ? 'default' : 'light'} color={tone}>
      <Glyph size={13} />
    </ThemeIcon>
  )
  return (
    <Timeline.Item
      bullet={bullet}
      {...(current ? { lineVariant: 'dashed' as const } : {})}
      title={
        <PhaseTitle
          phase={phase}
          evs={evs}
          c={c}
          open={expanded}
          toggle={() => setExpanded((o) => !o)}
          now={current !== undefined}
        />
      }
    >
      <Collapse expanded={expanded}>
        <PhaseEvents evs={evs} me={c.me} now={now} />
      </Collapse>
      {current ? <NowLines c={c} d={current} now={now} /> : null}
    </Timeline.Item>
  )
}

function NextItem({
  icon: Glyph,
  text,
  tone,
}: {
  icon: Phase['icon']
  text: string
  tone?: string
}) {
  return (
    <Timeline.Item
      lineVariant="dashed"
      className="eva-ct-next"
      bullet={
        <span className="eva-ct-hollow">
          <Glyph size={12} />
        </span>
      }
      title={
        <div className="eva-ct-nextrow" data-tone={tone}>
          <span className="eva-ct-clamp" title={text}>
            {text}
          </span>
        </div>
      }
    />
  )
}

/** Design E: done phases, the current one open with Now, then Next and the phases still ahead. */
export function CardTimelineBody({ c, now }: { c: CardTimeline; now: number }) {
  const d = derive(c, now)
  const plan = phasePlan(c)
  return (
    <Timeline
      bulletSize={22}
      lineWidth={1}
      classNames={{
        item: 'eva-ct-item',
        itemBullet: 'eva-ct-bullet',
        itemTitle: 'eva-ct-title',
        itemBody: 'eva-ct-itembody',
      }}
    >
      {plan.done.map(({ phase, evs }) => (
        <PhaseItem key={phase.id} phase={phase} evs={evs} c={c} now={now} />
      ))}
      {plan.now ? (
        <PhaseItem phase={plan.now.phase} evs={plan.now.evs} c={c} now={now} current={d} />
      ) : null}
      {d.next.slice(0, 3).map((n, i) => (
        <NextItem key={`n${i}`} icon={n.icon} text={n.text} {...(n.tone ? { tone: n.tone } : {})} />
      ))}
      {plan.ahead ? <NextItem icon={plan.ahead.icon} text={plan.ahead.text} /> : null}
    </Timeline>
  )
}

function Frame({
  card,
  url,
  children,
}: {
  card: AgentCard
  url: string | null
  children: ReactNode
}) {
  return (
    <div className="eva-ct" data-testid="card-timeline">
      <div className="eva-ct-head">
        <div className="eva-ct-headtext">
          <Text size="sm" fw={600} lh={1.3} lineClamp={2}>
            {card.title}
          </Text>
          <Text size="xs" c="dimmed" lh={1.4}>
            {card.key}
          </Text>
        </div>
        {url ? (
          <Tooltip label="Open in Linear" openDelay={400}>
            <ActionIcon
              component="a"
              href={url}
              onClick={open(url)}
              variant="subtle"
              color="gray"
              size="sm"
              aria-label="Open in Linear"
            >
              <IconExternalLink size={14} />
            </ActionIcon>
          </Tooltip>
        ) : null}
      </div>
      <ScrollArea.Autosize mah="min(640px, 70vh)" classNames={{ content: 'eva-ct-scroll' }}>
        <div className="eva-ct-body">{children}</div>
      </ScrollArea.Autosize>
    </div>
  )
}

/** The popover's content for one card: its timeline once the host answers. */
export function CardTimelinePanel({
  card,
  timelineKey: key,
}: {
  card: AgentCard
  timelineKey: string
}) {
  const view = useCardTimeline(key)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  const url = view.kind === 'ready' ? view.timeline.url : (card.linear?.url ?? null)
  return (
    <Frame card={card} url={url}>
      {view.kind === 'loading' ? (
        <div className="eva-ct-loading" aria-busy>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} height={18} radius="sm" />
          ))}
        </div>
      ) : view.kind === 'error' ? (
        <Text size="xs" c="dimmed" role="alert" data-testid="card-timeline-error">
          {view.message}
        </Text>
      ) : (
        <>
          <CardTimelineBody c={view.timeline} now={now} />
          {view.timeline.notes.map((n, i) => (
            <Text key={i} size="xs" c="dimmed" className="eva-ct-note">
              {n}
            </Text>
          ))}
        </>
      )}
    </Frame>
  )
}
