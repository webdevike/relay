import './activity.css'
import { useEffect, useRef, useState } from 'react'
import {
  IconBulb,
  IconChevronRight,
  IconFileText,
  IconPencil,
  IconSearch,
  IconSubtask,
  IconTerminal2,
  IconTool,
  IconWorld,
} from '@tabler/icons-react'
import type { ChatMessage } from '@evaos/chat-core/message'
import { useLookPart } from '../theme/theme-config'
import { Spinner } from './Spinner'

/**
 * Activity as a tree (Settings > Theme > Look > Activity style "Tree"): a reply's run of thinking
 * and tool calls is one summary line ("Thought process · ran 3 commands · called 2 tools") with a
 * chevron, over a tree of steps, each an outline icon, a verb and one truncated detail line. While
 * the run is live a "Thinking… 4.3s" row with the spinner ends it. The look's activity options
 * pick whether it starts folded, shows detail lines and draws the connector lines.
 */

type Kind = 'thought' | 'run' | 'read' | 'edit' | 'search' | 'web' | 'task' | 'tool'

const KINDS: Record<Kind, { label: string; Icon: typeof IconTool }> = {
  thought: { label: 'Thought', Icon: IconBulb },
  run: { label: 'Run', Icon: IconTerminal2 },
  read: { label: 'Read', Icon: IconFileText },
  edit: { label: 'Edit', Icon: IconPencil },
  search: { label: 'Search', Icon: IconSearch },
  web: { label: 'Web', Icon: IconWorld },
  task: { label: 'Task', Icon: IconSubtask },
  tool: { label: 'Tool', Icon: IconTool },
}

/** Tool names (lowercased: Claude Code capitalizes them) by the kind of step they are. */
const KIND_BY_TOOL: Record<string, Kind> = {
  bash: 'run',
  eval: 'run',
  shell: 'run',
  exec: 'run',
  read: 'read',
  edit: 'edit',
  write: 'edit',
  multiedit: 'edit',
  ast_edit: 'edit',
  apply_patch: 'edit',
  grep: 'search',
  glob: 'search',
  find: 'search',
  web_search: 'web',
  websearch: 'web',
  webfetch: 'web',
  fetch: 'web',
  browse: 'web',
  task: 'task',
  agent: 'task',
}

function kindOf(m: ChatMessage): Kind {
  if (m.role === 'thinking') return 'thought'
  return KIND_BY_TOOL[m.text.toLowerCase()] ?? 'tool'
}

const firstLine = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.replace(/[*_`#>]/g, '').trim())
    .find((l) => l !== '') ?? ''

/** The step's one detail line: the thought's first line, or the tool's intent, else its input. */
function detailOf(m: ChatMessage, kind: Kind): string {
  if (kind === 'thought') return firstLine(m.text)
  const said = m.detail || firstLine(m.tool?.input ?? '')
  // A tool with no kind of its own says which tool it was.
  return kind === 'tool' ? [m.text, said].filter(Boolean).join(' · ') : said
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** "Thought process · ran 3 commands · called 2 tools" for a run of steps. */
export function activitySummary(steps: ChatMessage[]): string {
  let thoughts = 0
  let commands = 0
  let tools = 0
  for (const m of steps) {
    const kind = kindOf(m)
    if (kind === 'thought') thoughts += 1
    else if (kind === 'run') commands += 1
    else tools += 1
  }
  const parts = [
    thoughts > 0 ? 'Thought process' : '',
    commands > 0 ? `ran ${plural(commands, 'command')}` : '',
    tools > 0 ? `called ${plural(tools, 'tool')}` : '',
  ].filter(Boolean)
  const text = parts.join(' · ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

const failedOf = (m: ChatMessage): boolean =>
  m.tool?.status === 'failed' || m.tool?.isError === true

/** What a running tool is doing, present tense, by tool name then by kind. */
const VERB_BY_TOOL: Record<string, string> = {
  write: 'Writing',
  ls: 'Listing',
  list: 'Listing',
  ask: 'Asking',
}
const VERB_BY_KIND: Partial<Record<Kind, string>> = {
  read: 'Reading',
  edit: 'Editing',
  search: 'Searching',
  web: 'Searching the web',
  task: 'Delegating',
}
/** Thinking takes turns between these, one every few seconds. */
const THINKING = ['Thinking', 'Pondering', 'Brewing', 'Mulling it over', 'Working it out']

/** The live row's words: the running tool ("Running pnpm build", "Reading"), else a thinking verb. */
function liveLabel(last: ChatMessage | undefined, seconds: number): string {
  if (last?.tool?.status === 'running') {
    const name = last.text.toLowerCase()
    const kind = kindOf(last)
    if (kind === 'run') return `Running ${detailOf(last, kind) || name}`
    return VERB_BY_TOOL[name] ?? VERB_BY_KIND[kind] ?? `Using ${last.text}`
  }
  return `${THINKING[Math.floor(seconds / 4) % THINKING.length]}…`
}

/** "4.3s" under a minute, then "2m 05s". */
const elapsed = (seconds: number): string =>
  seconds < 60
    ? `${seconds.toFixed(1)}s`
    : `${Math.floor(seconds / 60)}m ${String(Math.floor(seconds % 60)).padStart(2, '0')}s`

/** Seconds since the run's current step began, ticking while the live row shows. */
function useStepSeconds(stepId: string): number {
  const started = useRef({ id: stepId, at: Date.now() })
  if (started.current.id !== stepId) started.current = { id: stepId, at: Date.now() }
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 100)
    return () => window.clearInterval(timer)
  }, [])
  return Math.max(0, now - started.current.at) / 1000
}

/**
 * The live "Thinking… 4.3s" row with the look's spinner: the end of a run the reply is still in,
 * or on its own (in a `.relay-activity`) while the reply works before its first step.
 */
export function ActivityLive({ last }: { last?: ChatMessage }) {
  const seconds = useStepSeconds(last?.id ?? '')
  return (
    <div className="relay-activity-live" data-testid="activity-live">
      <Spinner label="Working" />
      <span className="relay-activity-verb">{liveLabel(last, seconds)}</span>
      <span className="relay-activity-seconds">{elapsed(seconds)}</span>
    </div>
  )
}

export function ActivityTree({
  steps,
  live = false,
  images,
}: {
  steps: ChatMessage[]
  /** The reply is still working on this run: a live "Thinking…" row ends it. */
  live?: boolean
  images?: (m: ChatMessage) => React.ReactNode
}) {
  const options = useLookPart((l) => l.activity)
  const [open, setOpen] = useState(!options.collapsed)
  const last = steps.at(-1)
  const working =
    live ||
    steps.some((m) => (m.role === 'thinking' && m.streaming) || m.tool?.status === 'running')
  // Steps that arrive after the tree mounted enter with the motion level; the first ones don't.
  const seen = useRef<Set<string> | null>(null)
  seen.current ??= new Set(steps.map((m) => m.id))
  const failed = steps.filter(failedOf).length
  return (
    <div
      className="relay-activity"
      data-testid="activity-tree"
      data-connectors={options.connectors || undefined}
    >
      <button
        type="button"
        className="relay-activity-head"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <IconChevronRight
          size={13}
          stroke={1.75}
          className="eva-chevron"
          data-open={open}
          aria-hidden
        />
        <span className="relay-activity-summary">{activitySummary(steps)}</span>
        {failed > 0 ? <span className="eva-tool-failed">{failed} failed</span> : null}
      </button>
      <div className="relay-activity-body" data-open={open || undefined}>
        <ol className="relay-activity-steps" inert={!open}>
          {steps.map((m) => {
            const kind = kindOf(m)
            const { label, Icon } = KINDS[kind]
            const detail = options.detail ? detailOf(m, kind) : ''
            return (
              <li
                key={m.id}
                className="relay-activity-step"
                data-fresh={seen.current?.has(m.id) ? undefined : true}
                data-failed={failedOf(m) || undefined}
              >
                <Icon size={14} stroke={1.6} className="relay-activity-icon" aria-hidden />
                <span className="relay-activity-text">
                  <span className="relay-activity-label">
                    {label}
                    {m.tool?.status === 'running' ? <Spinner label="Running" /> : null}
                  </span>
                  {detail !== '' ? <span className="relay-activity-detail">{detail}</span> : null}
                </span>
              </li>
            )
          })}
        </ol>
      </div>
      {working ? <ActivityLive last={last} /> : null}
      {/* Images the tools read (screenshots) show even while the run is folded. */}
      {images
        ? steps.map((m) => (m.images.length > 0 ? <div key={m.id}>{images(m)}</div> : null))
        : null}
    </div>
  )
}
