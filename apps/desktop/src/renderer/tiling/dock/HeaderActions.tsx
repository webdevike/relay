import { ActionIcon, Kbd } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import { IconArrowsMinimize, IconChevronDown, IconPlus, IconX } from '@tabler/icons-react'
import type { IDockviewHeaderActionsProps, IWatermarkPanelProps } from 'dockview-react'
import { appTabOf } from '@evaos/shell-core'
import { HistoryButtons } from '../../navigation/HistoryButtons'
import { useLayout } from '../../shell/layout-store'
import { closePaneById, useTiling, zoomPane, type PaneView } from '../tiling-store'
import { openWebPage, webTabOf } from '../web-tabs'
import { AddMenu, PaneLauncher } from './AddMenu'
import { keyLabel } from '@evaos/shell-core'

function tip(label: string, chord?: string) {
  return (
    <span className="eva-tip">
      {label}
      {chord ? <Kbd size="xs">{keyLabel(chord)}</Kbd> : null}
    </span>
  )
}

function usePane(id: string): PaneView | null {
  return useTiling((s) => s.panes.find((p) => p.id === id) ?? null)
}

/**
 * Before the tabs: room for the window's traffic lights when this pane sits top-left with the
 * sidebar away, then, in the lead pane, the window's one Back and Forward (navigation/).
 */
export function PrefixActions({ group }: IDockviewHeaderActionsProps) {
  const pane = usePane(group.id)
  const sidebar = useLayout((s) => s.state)
  const lead = useTiling((s) => s.lead === group.id)
  const topLeft = pane?.rect !== null && pane?.rect?.x === 0 && pane.rect.y === 0
  if (!pane) return null
  const room = sidebar !== 'open' && topLeft
  const history = pane.app && lead
  // Nothing to show: no element, so the strip's gap doesn't push the tabs in (dock.css).
  if (!history && !room) return null
  return (
    <div className="eva-dock-prefix" data-lead-in={room || undefined}>
      {history ? <HistoryButtons /> : null}
    </div>
  )
}

/**
 * Right after the last tab of every pane: its one + menu. A pane of pages reads like a browser
 * strip: + opens a new page there in one click (Cmd+T), and the add menu sits behind a chevron.
 */
export function LeftActions({ group }: IDockviewHeaderActionsProps) {
  const pane = usePane(group.id)
  const lead = useTiling((s) => s.lead === group.id)
  if (!pane) return null
  const testid = lead ? 'tab-new' : `pane-add-${group.id}`
  if (pane.app || webTabOf(pane.active) === null) {
    return <AddMenu pane={group.id} app={pane.app} testid={testid} />
  }
  return (
    <div className="eva-dock-newtab">
      <Tooltip label={tip('New tab', '⌘T')} position="bottom" openDelay={400}>
        <ActionIcon
          variant="subtle"
          size={28}
          className="eva-tabbar-btn"
          aria-label="New tab"
          data-testid={`page-new-tab-${group.id}`}
          onClick={() => {
            openWebPage({ pane: group.id }).catch((e: unknown) => {
              console.warn('Could not open a page', e)
            })
          }}
        >
          <IconPlus size={16} stroke={1.5} />
        </ActionIcon>
      </Tooltip>
      <AddMenu
        pane={group.id}
        app={false}
        testid={testid}
        trigger={<IconChevronDown size={14} stroke={1.5} />}
      />
    </div>
  )
}

/**
 * The end of a strip: restore while maximized, and close for a pane holding a tool tab. A pane of
 * app tabs alone shows restore only, like the tab bar did.
 */
export function RightActions({ group }: IDockviewHeaderActionsProps) {
  const pane = usePane(group.id)
  const zoomed = useTiling((s) => s.zoom === group.id)
  if (!pane) return null
  const id = group.id
  const restore = zoomed ? (
    <Tooltip label={tip('Restore panes', '⌥⌘↩')} position="bottom" openDelay={400}>
      <ActionIcon
        variant="subtle"
        className="eva-header-btn"
        aria-label="Restore panes"
        aria-pressed
        data-testid={`pane-zoom-${id}`}
        onClick={() => zoomPane(id, false)}
      >
        <IconArrowsMinimize size={16} stroke={1.5} />
      </ActionIcon>
    </Tooltip>
  ) : null
  if (pane.views.length > 0 && pane.views.every((v) => appTabOf(v) !== null)) {
    return <div className="eva-dock-actions">{restore}</div>
  }
  return (
    <div className="eva-dock-actions">
      {restore}
      <Tooltip label={tip('Close pane', '⌥⌘W')} position="bottom-end" openDelay={400}>
        <ActionIcon
          variant="subtle"
          className="eva-header-btn"
          aria-label="Close pane"
          data-testid={`pane-close-${id}`}
          onClick={() => closePaneById(id)}
        >
          <IconX size={16} stroke={1.5} />
        </ActionIcon>
      </Tooltip>
    </div>
  )
}

/**
 * An empty pane (the panel toggle opens one when there is no tool tab) lists what it can open;
 * with no pane at all, the shell background.
 */
export function Watermark({ group }: IWatermarkPanelProps) {
  if (group) return <PaneLauncher pane={group.id} />
  return <div className="eva-dock-watermark" aria-hidden />
}
