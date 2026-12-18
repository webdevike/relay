import { invoke } from '../ipc'
import type { ColorScheme } from '@relay/widget-runtime/theme'
import { setColorScheme } from '../theme/theme-config'
import { pageFromKey, placeOf, type Place } from '@evaos/shell-core'
import { navigateTo, tabsStore } from '../tabs/tabs-store'
import { tabTitle } from '../tabs/tab-meta'
import { navHistoryStore } from '../navigation/nav-history'
import { tilingStore, toggleToolPanes } from '../tiling/tiling-store'
import type { MotionSignals } from '@relay/portrait-motion'
import { overrideSignals } from '../assistants/motion-store'
import { liveCall, stageLiveCalls, startLiveCall } from '../live-call/live-call'
import type { LiveCallEvent } from '../live-call/live-call.machine'

export interface HotkeyLogEntry {
  chord: string
  action: string
  at: number
}

export interface EvaosShellHooks {
  openTestOverlay(): void
  markDirty(label: string): string
  clearDirty(id: string): void
  dirtySaves(): number
  setAppearance(appearance: ColorScheme): void
  tabs(): {
    active: number
    list: Array<{
      id: number
      page: string
      chat: string | null
      pinned: boolean
      title: string
    }>
  }
  openPlace(page: string, newTab?: boolean, extra?: Partial<Omit<Place, 'page'>>): void
  openChat(): void
  /** Shows or hides the tool panes, like Isaac's toggle. */
  setPanel(open: boolean): void
  /** The browser scope in front ('' until the saved tabs are loaded). */
  browserScope(): string
  /** Lays signals over an agent portrait's real ones (null drops them), to reach Snoozing. */
  portraitSignals(id: string, patch: Partial<MotionSignals> | null): void
  /** The window's Back and Forward history: where Isaac is in it and each entry's title. */
  history(): { index: number; titles: string[]; fronts: Array<string | null> }
  /**
   * Live calls on the staged lane (no microphone, WebRTC or host): `start` calls an assistant and
   * the call goes live at once; `send` plays the call's events (`voice.said`, `voice.heard`, ...).
   */
  liveCall: { start(agent: string): void; send(event: LiveCallEvent): void }
}

declare global {
  interface Window {
    __evaosHotkeys?: HotkeyLogEntry[]
    __evaosShell?: EvaosShellHooks
  }
}

let overlayOpener: (() => void) | null = null
type DirtyHooks = { mark(label: string): string; clear(id: string): void; saves(): number }
let dirtyHooks: DirtyHooks | null = null

/** TestOverlay fills this so window.__evaosShell.openTestOverlay works under e2e. */
export function setTestOverlayOpener(fn: (() => void) | null): void {
  overlayOpener = fn
}

/** The dirty store fills these for markDirty and clearDirty. */
export function setDirtyHooks(h: DirtyHooks | null): void {
  dirtyHooks = h
}

let memo: Promise<boolean> | null = null

/** Exposes test hooks only when main reports EVAOS_E2E=1. */
export function initE2e(): Promise<boolean> {
  memo ??= invoke('app.info', {}).then((r) => {
    const e2e = r.ok && r.value.e2e
    if (e2e) {
      window.__evaosHotkeys ??= []
      window.__evaosShell = {
        openTestOverlay: () => overlayOpener?.(),
        markDirty: (label) => dirtyHooks?.mark(label) ?? '',
        clearDirty: (id) => dirtyHooks?.clear(id),
        dirtySaves: () => dirtyHooks?.saves() ?? 0,
        setAppearance: (a) => setColorScheme(a),
        tabs: () => {
          const t = tabsStore.getState().tabs
          return {
            active: t.active,
            list: t.list.map((x) => ({
              id: x.id,
              page: x.here.page,
              chat: x.here.chat,
              pinned: x.pinned,
              title: tabTitle(x.here),
            })),
          }
        },
        openPlace: (key, newTab, extra) => {
          const page = pageFromKey(key)
          if (page) navigateTo(placeOf(page, extra), { newTab })
        },
        openChat: () => navigateTo(placeOf('chat')),
        setPanel: (open) => toggleToolPanes(open),
        browserScope: () => tilingStore.getState().scope,
        portraitSignals: (id, patch) => overrideSignals(id, patch),
        history: () => {
          const h = navHistoryStore.getState()
          return {
            index: h.index,
            titles: h.entries.map((s) => tabTitle(s.place)),
            fronts: h.entries.map((s) => s.front),
          }
        },
        liveCall: {
          start: (agent) => {
            stageLiveCalls()
            startLiveCall(agent)
          },
          send: (event) => liveCall.send(event),
        },
      }
    }
    return e2e
  })
  return memo
}
