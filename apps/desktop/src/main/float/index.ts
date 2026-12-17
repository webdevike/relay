import { app, BrowserWindow, globalShortcut, screen, type Rectangle } from 'electron'
import * as path from 'node:path'
import type { FloatMode, FloatState } from '@evaos/contract'
import { isAppUrl } from '../app-url'
import type { MainContext } from '../context'
import { addEventTarget, emit, handle } from '../ipc/handle'
import { openAppLink } from '../notice'
import { readLastBackground } from '../theme-ipc'
import { preventActivation } from './native'

/**
 * Floating assistants: an assistant's thread popped out of the main window (the rail head's Pop
 * out) into its own panel that floats over every app and Space and never makes Relay the active
 * app (native.ts). It loads the app's own page with `?float=<id>` (renderer float/FloatApp.tsx),
 * which gets every event the shell gets (ipc/handle.ts addEventTarget) and shows the same chat.
 * It drags anywhere on any display and resizes; its place and size are kept per assistant in
 * float.json, with whether it was open, so it comes back after a restart.
 *
 * Docked, it slides into the nearest left or right edge of its display and a small tab with the
 * assistant's head stays there at its height. Resting the cursor on the tab slides it out of that
 * edge, attached to it at the same height (peek), until the cursor has been off it for a moment,
 * unless its composer has the keyboard. Its floating place is only for popping out: the peek's Pop
 * out (or dragging it off the edge) floats it again; the shortcut (Control+Option+E) docks every
 * float, or pops them all out when all are docked.
 * Isaac's pick from the prototype (work/relay-floating-assistant, 2026-12-17): head tab, Snappy;
 * docked as its own place is his fix round 1 (BRIEF.md).
 */

const FILE = 'float.json'
const TIMING = { dwell: 120, inMs: 160, outMs: 140, grace: 250 }
/** The head tab left at the edge while hidden: its size and its offset below the panel's top. */
const TAB = { w: 34, h: 48, top: 20 }
const SIZE = { width: 400, height: 620 }
const MIN = { width: 320, height: 380 }
/** How far off the panel the cursor may stray before a peek counts it gone. */
const SLACK = 12
/** How far a peek may be dragged sideways off its edge before it floats free. */
const DETACH = 24
const FRAME_MS = 8
const WATCH_MS = 16
/** Programmatic moves report back as `moved` a little later; those are not Isaac's drags. */
const QUIET_MS = 250
/** Tried in order; float.json `shortcut` (an Electron accelerator) goes first. */
const SHORTCUTS = ['Control+Alt+E', 'Control+Alt+Command+E']
const HEAD = /^data:image\/[a-z+]+[;,][^"<>\s]*$/

type Side = 'left' | 'right'

interface Saved {
  /** Its floating place and size. */
  bounds: Rectangle
  open: boolean
  /** Docked into an edge. */
  hidden: boolean
  /** The edge it docks into and its top there. */
  side: Side
  dockY: number
  head: string
  title: string
}

interface Stored {
  agents: Record<string, Saved>
  shortcut?: string
}

interface Float {
  agent: string
  win: BrowserWindow
  tab: BrowserWindow | null
  mode: FloatMode
  /** The edge of rest's display it docks into, and its top there. */
  side: Side
  dockY: number
  /** Where the panel sits while floating, and its size everywhere. */
  rest: Rectangle
  head: string
  title: string
  anim: NodeJS.Timeout | null
  quietUntil: number
  zoneSince: number
  outSince: number
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi)
const easeOut = (t: number): number => 1 - (1 - t) ** 3
const easeIn = (t: number): number => t * t

function readStored(raw: unknown): Stored {
  const r = (raw ?? {}) as { agents?: Record<string, Partial<Saved> | null>; shortcut?: unknown }
  const agents: Record<string, Saved> = {}
  for (const [id, s] of Object.entries(r.agents ?? {})) {
    const b = s?.bounds
    if (!s || !b || ![b.x, b.y, b.width, b.height].every((n) => Number.isFinite(n))) continue
    const bounds = { x: b.x, y: b.y, width: b.width, height: b.height }
    agents[id] = {
      bounds,
      open: s.open === true,
      hidden: s.hidden === true,
      side: s.side === 'left' || s.side === 'right' ? s.side : sideOf(bounds),
      dockY: typeof s.dockY === 'number' && Number.isFinite(s.dockY) ? s.dockY : b.y,
      head: typeof s.head === 'string' && HEAD.test(s.head) ? s.head : '',
      title: typeof s.title === 'string' ? s.title : id,
    }
  }
  return { agents, ...(typeof r.shortcut === 'string' ? { shortcut: r.shortcut } : {}) }
}

/** The side edge of its display nearest `r`. */
function sideOf(r: Rectangle): Side {
  const d = screen.getDisplayMatching(r).bounds
  return r.x + r.width / 2 >= d.x + d.width / 2 ? 'right' : 'left'
}

export function registerFloat(ctx: MainContext): void {
  const mac = process.platform === 'darwin'
  const stored = readStored(ctx.config.readJson<unknown>(FILE, {}))
  const floats = new Map<string, Float>()
  let shortcut: string | null = null
  let watch: NodeJS.Timeout | null = null
  let saveTimer: NodeJS.Timeout | null = null
  // A quit closes every window: those floats stay open for the next launch.
  let quitting = false

  const save = (): void => {
    saveTimer = null
    ctx.config.writeJson(FILE, stored)
  }
  const saveSoon = (): void => {
    saveTimer ??= setTimeout(save, 300)
  }
  const persist = (f: Float): void => {
    stored.agents[f.agent] = {
      bounds: f.rest,
      open: true,
      hidden: f.mode !== 'floating',
      side: f.side,
      dockY: f.dockY,
      head: f.head,
      title: f.title,
    }
    saveSoon()
  }
  app.on('before-quit', () => {
    quitting = true
  })
  ctx.onBeforeQuit(async () => {
    quitting = true
    if (saveTimer !== null) {
      clearTimeout(saveTimer)
      save()
    }
  })

  const stateOf = (f: Float): FloatState => ({
    agent: f.agent,
    mode: f.mode,
    side: f.side,
    shortcut,
  })
  const announce = (f: Float): void => emit(ctx, 'float.state', stateOf(f))

  /** `r` inside its display's work area, no smaller than the minimum. */
  const fit = (r: Rectangle): Rectangle => {
    const wa = screen.getDisplayMatching(r).workArea
    const width = Math.min(Math.max(r.width, MIN.width), wa.width)
    const height = Math.min(Math.max(r.height, MIN.height), wa.height)
    return {
      width,
      height,
      x: clamp(r.x, wa.x, wa.x + wa.width - width),
      y: clamp(r.y, wa.y, wa.y + wa.height - height),
    }
  }
  /** The peeking panel: against its edge of rest's display, at its docked height. */
  const dockRect = (f: Float): Rectangle => {
    const d = screen.getDisplayMatching(f.rest)
    const wa = d.workArea
    const { width, height } = f.rest
    return {
      width,
      height,
      x: f.side === 'right' ? d.bounds.x + d.bounds.width - width : d.bounds.x,
      y: Math.round(clamp(f.dockY, wa.y, wa.y + wa.height - height)),
    }
  }
  /** The panel's x once it has slid past its edge. */
  const offX = (f: Float): number => {
    const d = screen.getDisplayMatching(f.rest).bounds
    return f.side === 'right' ? d.x + d.width : d.x - f.rest.width
  }
  const tabRect = (f: Float): Rectangle => {
    const d = screen.getDisplayMatching(f.rest).bounds
    return {
      x: f.side === 'right' ? d.x + d.width - TAB.w : d.x,
      y: dockRect(f).y + TAB.top,
      width: TAB.w,
      height: TAB.h,
    }
  }
  /** A new float: right of the display the cursor is on, a step aside per float already open. */
  const firstRest = (): Rectangle => {
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const step = 24 * floats.size
    return fit({
      ...SIZE,
      x: wa.x + wa.width - SIZE.width - 24 - step,
      y: wa.y + Math.round((wa.height - SIZE.height) / 4) + step,
    })
  }

  /** Over every app, on every Space and full-screen app, never activating Relay. */
  const floatOver = (w: BrowserWindow): void => {
    w.setAlwaysOnTop(true, 'floating')
    // Without skipTransformProcessType Relay loses its Dock icon and menu bar (dictation/index.ts).
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    preventActivation(w)
    // Test instances run hidden: nothing of theirs may show on Isaac's screen (window.ts).
    if (ctx.env.hiddenWindow) {
      w.setOpacity(0)
      w.setIgnoreMouseEvents(true)
    }
  }

  const tabHtml = (f: Float): string => {
    const right = f.side === 'right'
    const edge = right ? 'right' : 'left'
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}
.t{position:absolute;top:0;bottom:0;${edge}:0;width:${TAB.w}px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:${readLastBackground(ctx.config)};border:1px solid rgb(128 128 128 / .4);border-${edge}:0;border-radius:${right ? '12px 0 0 12px' : '0 12px 12px 0'};animation:in 180ms cubic-bezier(.2,.8,.2,1)}
img{width:24px;height:24px;border-radius:50%}
@keyframes in{from{transform:translateX(${right ? '' : '-'}100%)}}
</style><div class="t">${HEAD.test(f.head) ? `<img src="${f.head}" alt="">` : ''}</div>`
  }

  /** The head tab at the edge: only a picture, the watcher below does the hit testing. */
  const showTab = (f: Float): void => {
    if (!f.tab || f.tab.isDestroyed()) {
      f.tab = new BrowserWindow({
        ...tabRect(f),
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        hiddenInMissionControl: true,
        ...(mac ? { type: 'panel' } : {}),
        webPreferences: { sandbox: true, contextIsolation: true, javascript: false },
      })
      floatOver(f.tab)
      f.tab.setIgnoreMouseEvents(true)
    } else f.tab.setBounds(tabRect(f))
    const tab = f.tab
    tab
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(tabHtml(f))}`)
      .then(() => {
        if (f.mode === 'docked' && f.tab === tab && !tab.isDestroyed()) tab.showInactive()
      })
      .catch(() => {
        // A newer load took over.
      })
  }

  const stop = (f: Float): void => {
    if (f.anim === null) return
    clearInterval(f.anim)
    f.anim = null
  }
  /**
   * Moves the panel to `to` over `ms`, fading out toward the edge it docks in (`out`) or back in
   * (`in`, never dimmer than it already is).
   */
  const slide = (
    f: Float,
    to: { x: number; y: number },
    ms: number,
    ease: (t: number) => number,
    fade: 'in' | 'out',
    done?: () => void,
  ): void => {
    stop(f)
    const [fromX = to.x, fromY = to.y] = f.win.getPosition()
    const fromOpacity = f.win.getOpacity()
    const start = Date.now()
    const step = (): void => {
      if (f.win.isDestroyed()) return stop(f)
      const t = Math.min(1, (Date.now() - start) / ms)
      const k = ease(t)
      f.quietUntil = Date.now() + QUIET_MS
      f.win.setPosition(
        Math.round(fromX + (to.x - fromX) * k),
        Math.round(fromY + (to.y - fromY) * k),
      )
      if (!ctx.env.hiddenWindow) {
        f.win.setOpacity(fade === 'in' ? Math.max(fromOpacity, Math.min(1, 0.4 + k)) : 1 - 0.6 * k)
      }
      if (t < 1) return
      stop(f)
      done?.()
    }
    f.anim = setInterval(step, FRAME_MS)
    step()
  }
  /** A tucked panel ordered back in at its edge, ready to slide to wherever it goes. */
  const showAtEdge = (f: Float): void => {
    if (f.tab && !f.tab.isDestroyed()) f.tab.hide()
    if (f.win.isVisible()) return
    const off = { ...dockRect(f), x: offX(f) }
    f.quietUntil = Date.now() + QUIET_MS
    if (!ctx.env.hiddenWindow) f.win.setOpacity(0)
    f.win.setBounds(off)
    f.win.showInactive()
    // Ordering in may pull a window back onto its screen; it starts at the edge.
    f.win.setPosition(off.x, off.y)
  }
  const setMode = (f: Float, mode: FloatMode): void => {
    f.mode = mode
    f.zoneSince = 0
    f.outSince = 0
    persist(f)
    announce(f)
    syncWatch()
  }

  /** Tucks it into its edge; a floating panel docks at the edge nearest it, at its height. */
  const dock = (f: Float): void => {
    if (f.mode === 'docked') return
    if (f.mode === 'floating') {
      f.side = sideOf(f.rest)
      f.dockY = f.rest.y
    }
    setMode(f, 'docked')
    if (!f.win.isVisible()) return showTab(f)
    slide(f, { x: offX(f), y: dockRect(f).y }, TIMING.outMs, easeIn, 'out', () => {
      if (f.mode !== 'docked') return
      // Ordering it out also hands the keyboard back to the app Isaac is in.
      f.win.hide()
      showTab(f)
    })
  }

  /** The docked panel slides out of its edge, attached to it, for as long as the cursor stays. */
  const peek = (f: Float): void => {
    setMode(f, 'peek')
    showAtEdge(f)
    const to = dockRect(f)
    slide(f, { x: to.x, y: to.y }, TIMING.inMs, easeOut, 'in')
  }

  /** Floats it again at its own place, from wherever it is. */
  const popOut = (f: Float): void => {
    if (f.mode === 'floating') {
      if (f.anim === null) f.win.showInactive()
      return
    }
    f.rest = fit(f.rest)
    setMode(f, 'floating')
    showAtEdge(f)
    slide(f, { x: f.rest.x, y: f.rest.y }, TIMING.inMs, easeOut, 'in')
  }

  /** The cursor, while any float is tucked away or peeking (cheap, and only then). */
  const tick = (): void => {
    const p = screen.getCursorScreenPoint()
    const now = Date.now()
    for (const f of floats.values()) {
      if (f.anim !== null) continue
      if (f.mode === 'docked') {
        if (!f.tab || f.tab.isDestroyed() || !f.tab.isVisible()) continue
        const t = f.tab.getBounds()
        const hot =
          p.x >= t.x - 2 && p.x <= t.x + t.width + 2 && p.y >= t.y - 2 && p.y <= t.y + t.height + 2
        if (!hot) f.zoneSince = 0
        else if (f.zoneSince === 0) f.zoneSince = now
        else if (now - f.zoneSince >= TIMING.dwell) peek(f)
      } else if (f.mode === 'peek') {
        const b = f.win.getBounds()
        const over =
          p.x >= b.x - SLACK &&
          p.x <= b.x + b.width + SLACK &&
          p.y >= b.y - SLACK &&
          p.y <= b.y + b.height + SLACK
        if (over || f.win.isFocused()) f.outSince = 0
        else if (f.outSince === 0) f.outSince = now
        else if (now - f.outSince >= TIMING.grace) dock(f)
      }
    }
  }
  function syncWatch(): void {
    const need = [...floats.values()].some((f) => f.mode !== 'floating')
    if (need && watch === null) watch = setInterval(tick, WATCH_MS)
    else if (!need && watch !== null) {
      clearInterval(watch)
      watch = null
    }
  }

  /** Every float docked, or every float popped out when all are docked. */
  const toggleAll = (): void => {
    const all = [...floats.values()]
    const out = all.some((f) => f.mode !== 'docked')
    for (const f of all) {
      if (out) dock(f)
      else popOut(f)
    }
  }
  /** The shortcut is Relay's only while a float is open; test instances never take it. */
  const syncShortcut = (): void => {
    if (ctx.env.hiddenWindow || ctx.env.e2e) return
    if (floats.size > 0 && shortcut === null) {
      for (const acc of [stored.shortcut, ...SHORTCUTS]) {
        if (!acc) continue
        try {
          if (globalShortcut.register(acc, toggleAll)) {
            shortcut = acc
            break
          }
        } catch {
          // Not an accelerator Electron knows; try the next one.
        }
      }
      for (const f of floats.values()) announce(f)
    } else if (floats.size === 0 && shortcut !== null) {
      globalShortcut.unregister(shortcut)
      shortcut = null
    }
  }

  const open = (agent: string, saved: Saved | undefined, hidden: boolean): Float => {
    const rest = saved ? fit(saved.bounds) : firstRest()
    const win = new BrowserWindow({
      ...rest,
      minWidth: MIN.width,
      minHeight: MIN.height,
      show: false,
      frame: false,
      ...(mac ? { type: 'panel' } : {}),
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      alwaysOnTop: true,
      backgroundColor: readLastBackground(ctx.config),
      title: saved?.title ?? agent,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    const f: Float = {
      agent,
      win,
      tab: null,
      mode: 'docked',
      side: saved?.side ?? sideOf(rest),
      dockY: saved?.dockY ?? rest.y,
      rest,
      head: saved?.head ?? '',
      title: saved?.title ?? agent,
      anim: null,
      quietUntil: 0,
      zoneSince: 0,
      outSince: 0,
    }
    floats.set(agent, f)
    floatOver(win)
    addEventTarget(win.webContents)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (!isAppUrl(url)) event.preventDefault()
    })
    // Isaac's drags and resizes; the app's own moves are quiet.
    win.on('moved', () => {
      if (Date.now() < f.quietUntil || f.anim !== null) return
      const b = win.getBounds()
      if (f.mode === 'floating') f.rest = b
      else if (f.mode !== 'peek') return
      else if (Math.abs(b.x - dockRect(f).x) > DETACH) {
        // Dragged off its edge: it floats where he lets go.
        f.rest = b
        setMode(f, 'floating')
      } else f.dockY = b.y
      persist(f)
    })
    win.on('resized', () => {
      if (Date.now() < f.quietUntil || f.anim !== null) return
      const b = win.getBounds()
      if (f.mode === 'floating') f.rest = b
      else if (f.mode !== 'peek') return
      else {
        f.rest = { ...f.rest, width: b.width, height: b.height }
        f.dockY = b.y
      }
      persist(f)
    })
    win.on('closed', () => {
      stop(f)
      if (f.tab && !f.tab.isDestroyed()) f.tab.destroy()
      floats.delete(agent)
      const s = stored.agents[agent]
      if (s && !quitting) {
        s.open = false
        saveSoon()
      }
      syncWatch()
      syncShortcut()
    })
    if (hidden) {
      showTab(f)
      syncWatch()
    } else win.once('ready-to-show', () => popOut(f))
    const dev = process.env.ELECTRON_RENDERER_URL
    if (dev) {
      const url = new URL(dev)
      url.searchParams.set('float', agent)
      void win.loadURL(url.href).catch(() => undefined)
    } else {
      void win
        .loadFile(path.join(__dirname, '../renderer/index.html'), { query: { float: agent } })
        .catch(() => undefined)
    }
    syncShortcut()
    return f
  }

  const need = (agent: string): Float => {
    const f = floats.get(agent)
    if (f) return f
    throw Object.assign(new Error(`${agent} has no floating panel`), { code: 'no-float' })
  }

  handle(ctx, 'float.open', ({ agent }) => {
    const f = floats.get(agent)
    if (!f) open(agent, stored.agents[agent], false)
    else popOut(f)
    return {}
  })
  handle(ctx, 'float.close', ({ agent }) => {
    floats.get(agent)?.win.destroy()
    return {}
  })
  handle(ctx, 'float.mode', ({ agent, mode }) => {
    const f = need(agent)
    if (mode === 'docked') dock(f)
    else popOut(f)
    return stateOf(f)
  })
  handle(ctx, 'float.ready', ({ agent, head, title }) => {
    const f = need(agent)
    const redraw = head !== f.head && f.mode === 'docked'
    f.head = head
    f.title = title
    f.win.setTitle(title)
    persist(f)
    if (redraw) showTab(f)
    return stateOf(f)
  })
  handle(ctx, 'float.openLink', ({ url }) => {
    openAppLink(ctx, url)
    return {}
  })

  // A display that went away or changed size: every float back on a screen.
  const refit = (): void => {
    for (const f of floats.values()) {
      f.rest = fit(f.rest)
      if (f.mode === 'docked') {
        if (f.tab && !f.tab.isDestroyed()) f.tab.setBounds(tabRect(f))
      } else if (f.anim === null) {
        f.quietUntil = Date.now() + QUIET_MS
        f.win.setBounds(f.mode === 'peek' ? dockRect(f) : f.rest)
      }
      persist(f)
    }
  }
  screen.on('display-removed', refit)
  screen.on('display-metrics-changed', refit)
  // Closing the main window ends the app; the floats go with it and come back next launch.
  ctx.win.on('closed', () => {
    quitting = true
    for (const f of floats.values()) f.win.destroy()
  })

  for (const [agent, s] of Object.entries(stored.agents)) {
    if (s.open) open(agent, s, s.hidden)
  }
}
