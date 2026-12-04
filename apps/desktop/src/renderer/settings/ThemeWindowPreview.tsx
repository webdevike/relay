import './window-preview.css'
import '../files/files.css'
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { ActionIcon, Group, Title, Tooltip } from '@mantine/core'
import { IconArrowsMaximize, IconCheck, IconChevronRight, IconLoader2 } from '@tabler/icons-react'
import { makeMessage, type ChatMessage } from '@evaos/chat-core/message'
import { GAP } from '@evaos/shell-core'
import { EvaModal } from '../overlay'
import { AgentNotch } from '../assistants/AgentNotch'
import { useAssistants } from '../assistants/assistants-store'
import { logItems } from '../chat/ChatLog'
import { Composer } from '../chat/Composer'
import { ActivityRunRow, MessageRow, ToolRunRow } from '../chat/MessageRow'
import { MainNav } from '../sidebar/MainNav'
import { FileIcon } from '../files/FileIcon'
import { PinsRail, railFits } from '../pins/PinsRail'
import type { PinsScopeValue } from '../pins/pins-scope'
import { useLayout } from '../shell/layout-store'
import { useSettings } from './settings-store'
import { clearedLookVars, lookAttributes, lookStyle } from '../theme/look'
import { LookBackdrop } from '../theme/LookBackdrop'
import { DraftThemeScope, useLook } from '../theme/theme-config'

/**
 * A miniature of the whole Relay window drawn with the theme being edited, out of the shell's own
 * components: the sidebar's MainNav, a chat (header with the assistant's notch, chat rows, tool
 * rows or the activity tree, the composer) and tool pane cards, under the same look tokens and
 * attributes the window gets (the editor's DraftThemeScope gives them the draft). It is laid out
 * at the real window's size and zoomed to fit; Expand shows it full screen. Nothing in it takes
 * input (inert) and its test ids are dropped, so the live window's stay unique.
 */

/** Rows stamped an hour ago: history, so nothing enters with the motion level on every edit. */
const AT = Date.now() - 3_600_000

const tool = (
  id: string,
  name: string,
  input: string,
  status: 'running' | 'done' = 'done',
): ChatMessage =>
  makeMessage(id, 'tool', name, {
    at: AT,
    tool: { call: id, input, result: status === 'done' ? 'ok' : null, isError: false, status },
  })

const SAMPLE: ChatMessage[] = [
  makeMessage(
    'preview-1',
    'user',
    'Can you get the new pricing tiers into Stripe and wire checkout? Keep the free plan.',
    { at: AT },
  ),
  makeMessage('preview-2', 'thinking', 'Plans live in src/billing/plans.ts; check them first.', {
    at: AT,
  }),
  tool('preview-3', 'read', 'src/billing/plans.ts'),
  tool('preview-4', 'bash', 'pnpm stripe products list'),
  tool('preview-5', 'edit', 'src/billing/plans.ts'),
  makeMessage(
    'preview-6',
    'assistant',
    'Prices are drafted as `Starter $12`, `Team $29` and `Scale $79` per seat, and the free plan stays at $0 with the same limits.\n\nShould annual billing get a discount?',
    { at: AT },
  ),
  makeMessage('preview-7', 'user', 'Yes, two months free. Then run the checks.', { at: AT }),
  makeMessage('preview-8', 'thinking', 'Annual price is ten times the monthly one.', { at: AT }),
  tool('preview-9', 'bash', 'pnpm typecheck', 'running'),
]

/** Two pins, as the chat's right gutter shows them when there is room. */
const PREVIEW_PINS: PinsScopeValue = {
  thread: null,
  up: false,
  pins: [
    {
      id: 'preview-pin-1',
      kind: 'code',
      label: 'Checks',
      value: 'pnpm typecheck',
      pinnedBy: 'isaac',
      at: AT,
    },
    {
      id: 'preview-pin-2',
      kind: 'link',
      label: 'Stripe dashboard',
      value: 'https://dashboard.stripe.com/products',
      pinnedBy: 'isaac',
      at: AT,
    },
  ],
  file: '',
  pin: () => {},
  unpin: () => {},
  reveal: () => {},
}

/** A Files pane's top level, as the window's own tool pane lists it. */
const PREVIEW_FILES: [string, 'dir' | 'file'][] = [
  ['.omp', 'dir'],
  ['jobs', 'dir'],
  ['memory', 'dir'],
  ['workspaces', 'dir'],
  ['README.md', 'file'],
]

/** The chat as ChatLog lays it out (thinking and tool settings, the look's activity style), unvirtualized. */
function PreviewLog() {
  const showThinking = useSettings((s) => s.show_thinking)
  const showTools = useSettings((s) => s.show_tools)
  const { look } = useLook()
  const tree = look.activity.style === 'tree'
  const items = useMemo(
    () =>
      logItems(
        showThinking ? SAMPLE : SAMPLE.filter((m) => m.role !== 'thinking'),
        !showTools,
        tree,
      ),
    [showThinking, showTools, tree],
  )
  const last = items.at(-1)
  return (
    // A changed activity option remounts the rows: a tree reads "start folded" when it mounts.
    <div className="relay-mini-log" key={JSON.stringify(look.activity)}>
      {items.map((item) =>
        item.kind === 'tools' ? (
          <ToolRunRow key={`${item.tools[0]!.id}-tools`} tools={item.tools} />
        ) : item.kind === 'activity' ? (
          <ActivityRunRow
            key={`${item.steps[0]!.id}-activity`}
            steps={item.steps}
            live={item === last}
          />
        ) : item.kind === 'message' ? (
          <MessageRow key={item.m.id} m={item.m} />
        ) : null,
      )}
    </div>
  )
}

/**
 * Whether the chat body has the Pinned rail's gutter, as the window decides it (railFits), measured
 * in the miniature's own CSS pixels (its computed width), not its zoomed on-screen size.
 */
function useRailFitsUnzoomed(ref: RefObject<HTMLDivElement | null>): boolean {
  const [ok, setOk] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (): void => {
      const style = getComputedStyle(el)
      const column = parseFloat(style.getPropertyValue('--eva-chat-column-w'))
      setOk(railFits(parseFloat(style.width), Number.isFinite(column) ? column : 780))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return ok
}

function MiniWindow({ zoom, width, height }: { zoom: number; width: number; height: number }) {
  const { look, scheme, colors, accent } = useLook()
  const agent = useAssistants((s) => s.data?.agents[0] ?? null)
  const root = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const rail = useRailFitsUnzoomed(body)
  // The real components carry test ids; the live window's must stay the only ones.
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const strip = (): void => {
      for (const node of el.querySelectorAll('[data-testid]')) node.removeAttribute('data-testid')
    }
    strip()
    const watch = new MutationObserver(strip)
    watch.observe(el, { subtree: true, childList: true, attributeFilter: ['data-testid'] })
    return () => watch.disconnect()
  }, [])
  // The sidebar at Isaac's width, open (the window's own folds it only when space runs out).
  const sidebar = useLayout((s) => s.sidebarWidth)
  const style = {
    ...clearedLookVars(scheme, colors),
    ...lookStyle(look, scheme, colors),
    zoom,
    width,
    height,
    '--eva-sidebar-w': `${sidebar}px`,
    '--eva-sidebar-inner-w': `${Math.max(sidebar - GAP, 0)}px`,
    '--eva-main-left': '0px',
  } as CSSProperties
  return (
    <div
      ref={root}
      className="eva-shell relay-mini"
      style={style}
      {...lookAttributes(look)}
      data-sidebar-state="open"
      data-preview="theme-window"
      inert
      aria-hidden
    >
      {look.background.kind === 'none' ? null : (
        <LookBackdrop look={look} colors={colors} accent={accent} />
      )}
      <div className="eva-shell-body">
        <aside className="eva-sidebar" data-sidebar-level="root">
          <div className="eva-sidebar-inner">
            <div className="eva-sb-track" data-level="root">
              <div className="eva-sb-slot">
                <nav aria-label="Main" className="eva-sb-nav">
                  <MainNav preview />
                </nav>
              </div>
            </div>
          </div>
        </aside>
        <div className="eva-tiling dockview-theme-relay relay-mini-panes">
          <div className="dv-groupview relay-mini-main" data-pane-kind="app">
            <div className="dv-tabs-and-actions-container relay-mini-tabs">
              <span className="eva-tab" data-active="true">
                <span className="eva-label eva-tab-title">{agent?.title ?? 'Nova'}</span>
              </span>
            </div>
            <div className="dv-content-container">
              <div className="eva-app-panel" data-app-kind="chat">
                <section className="eva-chat">
                  <div className="eva-chat-header">
                    <h2 className="eva-heading eva-chat-title">{agent?.title ?? 'Nova'}</h2>
                    {agent ? <AgentNotch id={agent.id} /> : null}
                  </div>
                  {agent ? <div className="eva-chat-notch-room" aria-hidden /> : null}
                  <div className="eva-chips">
                    <span className="eva-chip">
                      <IconLoader2 size={12} stroke={2} />
                      Astra · building products
                    </span>
                    <span className="eva-chip" data-state="done">
                      <IconCheck size={12} stroke={2} />
                      Scout · mapped billing
                    </span>
                  </div>
                  <div className="eva-chat-body" ref={body}>
                    <div className="eva-log">
                      <PreviewLog />
                    </div>
                    {rail ? <PinsRail scope={PREVIEW_PINS} /> : null}
                  </div>
                  <Composer paneId="theme-window-preview" disabled={false} />
                </section>
              </div>
            </div>
          </div>
          <div className="relay-mini-side">
            <div className="dv-groupview" data-pane-kind="tool">
              <div className="dv-tabs-and-actions-container relay-mini-pane-head">
                <span className="eva-tab" data-active="true">
                  <span className="eva-label eva-tab-title">Files</span>
                </span>
              </div>
              <div className="dv-content-container">
                <div className="eva-files">
                  <div className="eva-files-tree relay-mini-files">
                    {PREVIEW_FILES.map(([name, kind]) => (
                      <div className="eva-files-row" key={name}>
                        <span className="eva-files-twist">
                          {kind === 'dir' ? <IconChevronRight size={14} stroke={1.75} /> : null}
                        </span>
                        <FileIcon name={name} kind={kind} expanded={false} />
                        <span className="eva-files-name">{name}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="eva-footer" />
    </div>
  )
}

/** The window's size now (the miniature is drawn at it), following resizes. */
function useWindowSize(): { width: number; height: number } {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  useLayoutEffect(() => {
    const onResize = (): void => setSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return size
}

/** The miniature at the width it has (`fill`: and the height), never above the real size. */
function MiniFrame({ fill = false }: { fill?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const { width, height } = useWindowSize()
  const [zoom, setZoom] = useState(0.5)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = (): void => {
      const byWidth = el.clientWidth / width
      setZoom(Math.min(1, fill ? Math.min(byWidth, el.clientHeight / height) : byWidth))
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [fill, width, height])
  return (
    <div
      ref={ref}
      className="relay-mini-frame"
      data-fill={fill || undefined}
      data-testid={fill ? undefined : 'theme-window-preview'}
      style={fill ? undefined : { aspectRatio: `${width} / ${height}` }}
    >
      <MiniWindow zoom={zoom} width={width} height={height} />
    </div>
  )
}

export function ThemeWindowPreview() {
  const [expanded, setExpanded] = useState(false)
  return (
    <section className="relay-mini-section">
      <Group justify="space-between" wrap="nowrap">
        <Title order={2}>Window</Title>
        <Tooltip label="Expand preview">
          <ActionIcon
            variant="subtle"
            aria-label="Expand preview"
            data-testid="theme-window-expand"
            onClick={() => setExpanded(true)}
          >
            <IconArrowsMaximize size={16} />
          </ActionIcon>
        </Tooltip>
      </Group>
      <MiniFrame />
      <EvaModal
        opened={expanded}
        onClose={() => setExpanded(false)}
        title="Window preview"
        fullScreen
        testid="theme-window-modal"
      >
        {/* The modal renders outside the editor's draft scope: it brings its own. */}
        <DraftThemeScope>
          <MiniFrame fill />
        </DraftThemeScope>
      </EvaModal>
    </section>
  )
}
