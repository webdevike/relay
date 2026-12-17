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
 * Hidden, it slides into the nearest left or right edge of its display and a small tab with the
 * assistant's head stays there at its height. Resting the cursor on the tab slides it back out
 * (peek) until the cursor has been off it for a moment, unless its composer has the keyboard. The
 * header's pin keeps a peek out; the shortcut (Control+Option+E) toggles every float in and out.
 * Isaac's pick from the prototype (work/relay-floating-assistant, 2026-12-17): head tab, Snappy.
 */

const FILE = 'float.json'
const TIMING = { dwell: 120, inMs: 160, outMs: 140, grace: 250 }
/** The head tab left at the edge while hidden: its size and its offset below the panel's top. */
const TAB = { w: 34, h: 48, top: 20 }
const SIZE = { width: 400, height: 620 }
const MIN = { width: 320, height: 380 }
/** How far off the panel the cursor may stray before a peek counts it gone. */
const SLACK = 12
const FRAME_MS = 8
const WATCH_MS = 16
/** Programmatic moves report back as `moved` a little later; those are not Isaac's drags. */
const QUIET_MS = 250
/** Tried in order; float.json `shortcut` (an Electron accelerator) goes first. */
const SHORTCUTS = ['Control+Alt+E', 'Control+Alt+Command+E']
const HEAD = /^data:image\/[a-z+]+[;,][^"<>\s]*$/

type Side = 'left' | 'right'

interface Saved {
  bounds: Rectangle
  open: boolean
  hidden: boolean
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
  side: Side
  /** Where the panel sits while out: its remembered place and size. */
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
    agents[id] = {
      bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
      open: s.open === true,
      hidden: s.hidden === true,
      head: typeof s.head === 'string' && HEAD.test(s.head) ? s.head : '',
      title: typeof s.title === 'string' ? s.title : id,
    }
  }
  return { agents, ...(typeof r.shortcut === 'string' ? { shortcut: r.shortcut } : {}) }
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
      hidden: f.mode !== 'pinned',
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
  const sideOf = (r: Rectangle): Side => {
    const d = screen.getDisplayMatching(r).bounds
    return r.x + r.width / 2 >= d.x + d.width / 2 ? 'right' : 'left'
  }
  /** The panel's x once it has slid past its edge. */
  const offX = (f: Float): number => {
    const d = screen.getDisplayMatching(f.rest).bounds
    return f.side === 'right' ? d.x + d.width : d.x - f.rest.width
  }
  const tabRect = (f: Float): Rectangle => {
    const d = screen.getDisplayMatching(f.rest)
    const wa = d.workArea
    return {
      x: f.side === 'right' ? d.bounds.x + d.bounds.width - TAB.w : d.bounds.x,
      y: Math.round(clamp(f.rest.y + TAB.top, wa.y, wa.y + wa.height - TAB.h)),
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
        if (f.mode === 'hidden' && f.tab === tab && !tab.isDestroyed()) tab.showInactive()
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
  /** Moves the panel sideways to `to` over `ms`, fading toward the edge it hides in. */
  const slide = (
    f: Float,
    to: number,
    ms: number,
    ease: (t: number) => number,
    reveal: boolean,
    done?: () => void,
  ): void => {
    stop(f)
    const from = f.win.getPosition()[0] ?? to
    const y = f.rest.y
    const start = Date.now()
    const step = (): void => {
      if (f.win.isDestroyed()) return stop(f)
      const t = Math.min(1, (Date.now() - start) / ms)
      const k = ease(t)
      f.quietUntil = Date.now() + QUIET_MS
      f.win.setPosition(Math.round(from + (to - from) * k), y)
      if (!ctx.env.hiddenWindow) f.win.setOpacity(reveal ? Math.min(1, 0.4 + k) : 1 - 0.6 * k)
      if (t < 1) return
      stop(f)
      done?.()
    }
    f.anim = setInterval(step, FRAME_MS)
    step()
  }

  const hide = (f: Float): void => {
    if (f.mode === 'hidden') return
    f.mode = 'hidden'
    f.zoneSince = 0
    f.side = sideOf(f.rest)
    persist(f)
    announce(f)
    syncWatch()
    if (!f.win.isVisible()) return showTab(f)
    slide(f, offX(f), TIMING.outMs, easeIn, false, () => {
      if (f.mode !== 'hidden') return
      // Ordering it out also hands the keyboard back to the app Isaac is in.
      f.win.hide()
      showTab(f)
    })
  }

  const reveal = (f: Float, mode: 'pinned' | 'peek'): void => {
    const was = f.mode
    f.mode = mode
    f.zoneSince = 0
    f.outSince = 0
    persist(f)
    announce(f)
    syncWatch()
    if (was !== 'hidden' && f.anim === null) return
    if (f.tab && !f.tab.isDestroyed()) f.tab.hide()
    if (!f.win.isVisible()) {
      f.quietUntil = Date.now() + QUIET_MS
      if (!ctx.env.hiddenWindow) f.win.setOpacity(0)
      f.win.setBounds({ ...f.rest, x: offX(f) })
      f.win.showInactive()
      // Ordering in may pull a window back onto its screen; it starts at the edge.
      f.win.setPosition(offX(f), f.rest.y)
    }
    slide(f, f.rest.x, TIMING.inMs, easeOut, true)
  }

  /** The cursor, while any float is tucked away or peeking (cheap, and only then). */
  const tick = (): void => {
    const p = screen.getCursorScreenPoint()
    const now = Date.now()
    for (const f of floats.values()) {
      if (f.anim !== null) continue
      if (f.mode === 'hidden') {
        if (!f.tab || f.tab.isDestroyed() || !f.tab.isVisible()) continue
        const t = f.tab.getBounds()
        const hot =
          p.x >= t.x - 2 && p.x <= t.x + t.width + 2 && p.y >= t.y - 2 && p.y <= t.y + t.height + 2
        if (!hot) f.zoneSince = 0
        else if (f.zoneSince === 0) f.zoneSince = now
        else if (now - f.zoneSince >= TIMING.dwell) reveal(f, 'peek')
      } else if (f.mode === 'peek') {
        const b = f.win.getBounds()
        const over =
          p.x >= b.x - SLACK &&
          p.x <= b.x + b.width + SLACK &&
          p.y >= b.y - SLACK &&
          p.y <= b.y + b.height + SLACK
        if (over || f.win.isFocused()) f.outSince = 0
        else if (f.outSince === 0) f.outSince = now
        else if (now - f.outSince >= TIMING.grace) hide(f)
      }
    }
  }
  function syncWatch(): void {
    const need = [...floats.values()].some((f) => f.mode !== 'pinned')
    if (need && watch === null) watch = setInterval(tick, WATCH_MS)
    else if (!need && watch !== null) {
      clearInterval(watch)
      watch = null
    }
  }

  /** Every float out, or every float in when any is out. */
  const toggleAll = (): void => {
    const all = [...floats.values()]
    const out = all.some((f) => f.mode !== 'hidden')
    for (const f of all) {
      if (out) hide(f)
      else reveal(f, 'pinned')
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
      mode: 'hidden',
      side: sideOf(rest),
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
    const keep = (): void => {
      if (Date.now() < f.quietUntil || f.mode === 'hidden' || f.anim !== null) return
      f.rest = win.getBounds()
      persist(f)
    }
    win.on('moved', keep)
    win.on('resized', keep)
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
    } else win.once('ready-to-show', () => reveal(f, 'pinned'))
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
    else if (f.mode !== 'pinned') reveal(f, 'pinned')
    else f.win.showInactive()
    return {}
  })
  handle(ctx, 'float.close', ({ agent }) => {
    floats.get(agent)?.win.destroy()
    return {}
  })
  handle(ctx, 'float.mode', ({ agent, mode }) => {
    const f = need(agent)
    if (mode === 'hidden') hide(f)
    else reveal(f, 'pinned')
    return stateOf(f)
  })
  handle(ctx, 'float.ready', ({ agent, head, title }) => {
    const f = need(agent)
    const redraw = head !== f.head && f.mode === 'hidden'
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
      if (f.mode === 'hidden') {
        if (f.tab && !f.tab.isDestroyed()) f.tab.setBounds(tabRect(f))
      } else if (f.anim === null) {
        f.quietUntil = Date.now() + QUIET_MS
        f.win.setBounds(f.rest)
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
