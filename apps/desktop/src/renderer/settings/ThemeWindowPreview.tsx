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
import { ActionIcon, Group, Title } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import {
  IconArrowsMaximize,
  IconChevronLeft,
  IconChevronRight,
  IconEyeOff,
  IconFiles,
  IconFold,
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconStack2,
  IconTextScan2,
  IconX,
} from '@tabler/icons-react'
import { GAP } from '@evaos/shell-core'
import { EvaModal } from '../overlay'
import { AgentNotch } from '../assistants/AgentNotch'
import { AssistantRail } from '../assistants/AssistantRail'
import { AgentPortrait } from '../assistants/AgentPortrait'
import { useAssistants } from '../assistants/assistants-store'
import { logItems } from '../chat/ChatLog'
import { Composer } from '../chat/Composer'
import { ActivityRunRow, MessageRow, ToolRunRow } from '../chat/MessageRow'
import { CardStack } from '../chat/stack/CardStack'
import { WorkerChips } from '../chat/strips/WorkerChips'
import { HistoryButtons } from '../navigation/HistoryButtons'
import { MainNav } from '../sidebar/MainNav'
import { FileIcon } from '../files/FileIcon'
import { PinsRail, railFits } from '../pins/PinsRail'
import { ASK_CARD, PREVIEW_PINS, SAMPLE, WORKERS, waitingOn } from './window-preview-scene'
import { useLayout } from '../shell/layout-store'
import { useSettings } from './settings-store'
import { clearedLookVars, lookAttributes, lookStyle } from '../theme/look'
import { LookBackdrop } from '../theme/LookBackdrop'
import { DraftThemeScope, useLook } from '../theme/theme-config'
import { UsageMeter } from '../usage/UsageMeter'

/**
 * A miniature of the whole Relay window drawn with the theme being edited, out of the shell's own
 * components: the sidebar's MainNav, a chat (header with the assistant's notch, chat rows, tool
 * rows or the activity tree, the composer) and tool pane cards, under the same look tokens and
 * attributes the window gets (the editor's DraftThemeScope gives them the draft). It is laid out
 * at the real window's size and zoomed to fit; Expand shows it full screen. Nothing in it takes
 * input (inert) and its test ids are dropped, so the live window's stay unique.
 */

const noop = (): void => {}

/** The cards on the composer: the one open ask, folded to its tab. */
const ASK_CARDS = [ASK_CARD]

/** A Files pane's top level, as the window's own tool pane lists it. */
const PREVIEW_FILES: [string, 'dir' | 'file'][] = [
  ['.omp', 'dir'],
  ['jobs', 'dir'],
  ['memory', 'dir'],
  ['workspaces', 'dir'],
  ['README.md', 'file'],
]

/** The chat as ChatLog lays it out (thinking and tool settings, the look's activity style), unvirtualized. */
function PreviewLog({ agent, height }: { agent: string | undefined; height: number }) {
  const showThinking = useSettings((s) => s.show_thinking)
  const showTools = useSettings((s) => s.show_tools)
  const { look } = useLook()
  const tree = look.activity.style === 'tree'
  const log = useRef<HTMLDivElement>(null)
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
  // A log taller than its room shows its newest rows, as a scrolled-down chat does.
  useLayoutEffect(() => {
    const el = log.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items, height])
  return (
    // A changed activity option remounts the rows: a tree reads "start folded" when it mounts.
    <div className="relay-mini-log" key={JSON.stringify(look.activity)} ref={log}>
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
          <MessageRow key={item.m.id} m={item.m} waiting={waitingOn(item.m.id)} agent={agent} />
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

/**
 * The Files tool at its narrow width, in the panel's own structure (files/FilesPanel: rail, then
 * the body with the floating sidebar over an empty editor) so the look's Files rules apply as in
 * the window. Its head and rail buttons are FilesPanel's private parts, so they are drawn here from
 * the same classes.
 */
function PreviewFiles() {
  return (
    <div className="eva-files">
      <nav className="eva-files-rail" aria-label="Files views">
        <ActionIcon variant="subtle" color="gray" className="eva-files-rail-btn" data-active>
          <IconFiles size={18} stroke={1.5} />
        </ActionIcon>
        <ActionIcon variant="subtle" color="gray" className="eva-files-rail-btn">
          <IconSearch size={18} stroke={1.5} />
        </ActionIcon>
        <ActionIcon variant="subtle" color="gray" className="eva-files-rail-btn">
          <IconTextScan2 size={18} stroke={1.5} />
        </ActionIcon>
      </nav>
      <div className="eva-files-body" data-narrow>
        <aside className="eva-files-side" style={{ width: 240 }}>
          <div className="eva-files-side-head">
            <span className="eva-files-root">
              <FileIcon name="eva-root" kind="dir" expanded />
              <span className="eva-files-name">eva-root</span>
            </span>
            <ActionIcon variant="subtle" color="gray" size="sm">
              <IconEyeOff size={14} stroke={1.5} />
            </ActionIcon>
            <ActionIcon variant="subtle" color="gray" size="sm">
              <IconRefresh size={14} stroke={1.5} />
            </ActionIcon>
            <ActionIcon variant="subtle" color="gray" size="sm">
              <IconFold size={14} stroke={1.5} />
            </ActionIcon>
          </div>
          <div className="eva-files-tree">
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
        </aside>
        <main className="eva-files-main" />
      </div>
    </div>
  )
}

function MiniWindow({ zoom, width, height }: { zoom: number; width: number; height: number }) {
  const { look, scheme, colors, accent, primary } = useLook()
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
    ...lookStyle(look, scheme, colors, accent, primary),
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
        <LookBackdrop look={look} scheme={scheme} colors={colors} accent={accent} />
      )}
      <div className="eva-shell-body">
        <AssistantRail preview />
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
              <div className="eva-dock-prefix">
                <HistoryButtons />
              </div>
              <div className="dv-scrollable">
                <div className="dv-tabs-container">
                  <div className="dv-tab dv-active-tab">
                    <div className="eva-tab" data-active="true">
                      <AgentPortrait id={agent?.id ?? 'nova'} className="eva-tab-portrait" />
                      <span className="eva-label eva-tab-title">{agent?.title ?? 'Nova'}</span>
                      <button
                        type="button"
                        className="eva-tab-close"
                        tabIndex={-1}
                        aria-label="Close tab"
                      >
                        <IconX size={14} stroke={1.5} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              <ActionIcon
                variant="subtle"
                size={28}
                className="eva-tabbar-btn"
                aria-label="New tab"
              >
                <IconPlus size={16} stroke={1.5} />
              </ActionIcon>
            </div>
            <div className="dv-content-container">
              <div className="eva-app-panel" data-app-kind="chat">
                <section className="eva-chat">
                  {/* The live header's parts (chat/ChatPane.tsx), drawn without its handlers and
                      test ids: sidebar toggle, back crumb, the notch, Artifacts, tool panes. */}
                  <div className="eva-chat-header">
                    <ActionIcon variant="subtle" size="var(--eva-kit-control-sm)" tabIndex={-1}>
                      <IconLayoutSidebar size="calc(var(--eva-font-size) * .875)" stroke={1.5} />
                    </ActionIcon>
                    <h2 className="eva-heading eva-chat-title">
                      <span className="eva-as-crumb">
                        <button type="button" className="eva-as-crumb-back" tabIndex={-1}>
                          <IconChevronLeft stroke={2} aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="eva-as-crumb-here eva-as-crumb-link"
                          tabIndex={-1}
                        >
                          {agent?.title ?? 'Nova'}
                        </button>
                      </span>
                    </h2>
                    {agent ? <AgentNotch id={agent.id} /> : null}
                    <span className="eva-header-btn eva-ctx-btn">
                      <IconStack2 size={15} stroke={1.5} aria-hidden />
                    </span>
                    <ActionIcon
                      variant="subtle"
                      className="eva-header-btn eva-chat-panel-toggle"
                      tabIndex={-1}
                    >
                      <IconLayoutSidebarRight size={16} stroke={1.5} />
                    </ActionIcon>
                  </div>
                  {agent ? <div className="eva-chat-notch-room" aria-hidden /> : null}
                  <WorkerChips
                    workers={WORKERS}
                    subagents={[]}
                    onOpen={noop}
                    onOpenSubagent={noop}
                    onClearDone={noop}
                  />
                  <div className="eva-chat-body" ref={body}>
                    <div className="eva-log">
                      <PreviewLog agent={agent?.id} height={height} />
                    </div>
                    {rail ? <PinsRail scope={PREVIEW_PINS} /> : null}
                  </div>
                  <CardStack
                    paneId="theme-window-preview"
                    cards={ASK_CARDS}
                    onAnswerAsk={noop}
                    onDismissAsk={noop}
                  />
                  <Composer paneId="theme-window-preview" disabled={false} />
                </section>
              </div>
            </div>
          </div>
          <div className="relay-mini-side">
            <div className="dv-groupview" data-pane-kind="tool">
              <div className="dv-tabs-and-actions-container relay-mini-pane-head">
                <div className="dv-scrollable">
                  <div className="dv-tabs-container">
                    <div className="dv-tab dv-active-tab">
                      <div className="eva-pane-tab" data-active data-pane-tab>
                        <IconFiles size={14} stroke={1.5} />
                        <span className="eva-pane-tab-title">Files</span>
                        <button
                          type="button"
                          className="eva-pane-tab-close"
                          tabIndex={-1}
                          aria-label="Close Files"
                        >
                          <IconX size={12} stroke={1.5} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <div className="dv-content-container">
                <PreviewFiles />
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* The live footer's usage rings and labels (inert here), on the look's footer scrim. */}
      <div className="eva-footer">
        <UsageMeter />
      </div>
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
