import type { AnimSettings } from '../look'
import { animPalette, type AnimColors } from './palette'
import { AnimRenderer } from './renderer'
import type { AnimLive, AnimScene, AnimState, AnimUniforms } from './types'

declare global {
  interface Window {
    /**
     * e2e only: set to an array to collect each animated background frame's draw cost (ms: the
     * draw plus a 1-pixel readPixels that waits for the GPU, less the same for one pixel).
     */
    __evaosBackdropProfile?: number[]
  }
}

const DITHER_MODES = { bayer: 0, blue: 1, ign: 2 } as const
/** The chat column when the scope has no chat to measure, CSS px. */
const COLUMN_FALLBACK = 720
/** Air either side of the column before the motion comes back, CSS px. */
const COLUMN_AIR = 20

/** One renderer per canvas for its life: a canvas keeps the WebGL context it first made. */
const renderers = new WeakMap<HTMLCanvasElement, AnimRenderer>()
/** Each canvas's running scene: its time and CPU state go on across redraws of the same scene. */
const running = new WeakMap<
  HTMLCanvasElement,
  { scene: AnimScene; t: number; live: AnimLive | null }
>()

/**
 * The chat column behind the backdrop, in its CSS px: the widest visible chat pane's centre, and
 * half its message column (--eva-chat-column-w, at most the pane) plus air. No chat in the scope
 * (the editor's preview, a settings page): the middle of the window.
 */
function chatColumn(
  host: HTMLElement,
  w: number,
): { x: number; half: number; chat: HTMLElement | null } {
  const scope = host.parentElement
  let chat: HTMLElement | null = null
  for (const el of scope?.querySelectorAll<HTMLElement>('.eva-chat') ?? []) {
    if (el.offsetWidth > (chat?.offsetWidth ?? 0)) chat = el
  }
  const column = parseFloat(
    scope ? getComputedStyle(chat ?? scope).getPropertyValue('--eva-chat-column-w') : '',
  )
  const width = Number.isFinite(column) && column > 0 ? column : COLUMN_FALLBACK
  const box = host.getBoundingClientRect()
  if (!chat || box.width === 0) return { x: w / 2, half: width / 2 + COLUMN_AIR, chat }
  // Rects are on-screen px; the preview window is zoomed, so scale back to the backdrop's own.
  const s = w / box.width
  const rect = chat.getBoundingClientRect()
  return {
    x: (rect.left + rect.width / 2 - box.left) * s,
    half: Math.min(width, rect.width * s) / 2 + COLUMN_AIR,
    chat,
  }
}

export interface AnimPlayer {
  /**
   * Steps the scene by `dt` s of wall time (0: a still) and draws it. False (nothing drawn, the
   * clock held) while a cold scene's shader still compiles.
   */
  frame(dt: number): boolean
  dispose(): void
}

/**
 * Plays a shader scene on `canvas` (sized already: `k` buffer px per CSS px of the `w` x `h`
 * backdrop). `live`: frames follow (the pointer and the chat column are tracked); otherwise one
 * still. Null when WebGL is unavailable.
 */
export function playAnim({
  canvas,
  host,
  scene,
  settings,
  colors,
  w,
  h,
  k,
  live,
}: {
  canvas: HTMLCanvasElement
  host: HTMLElement
  scene: AnimScene
  settings: AnimSettings
  colors: AnimColors
  w: number
  h: number
  k: number
  live: boolean
}): AnimPlayer | null {
  let renderer = renderers.get(canvas)
  if (!renderer) {
    try {
      renderer = new AnimRenderer(canvas)
    } catch {
      return null
    }
    renderers.set(canvas, renderer)
  }
  const column = chatColumn(host, w)
  const st: AnimState = {
    t: 0,
    dt: 0,
    w,
    h,
    dpr: k,
    colX: column.x,
    colHalf: column.half,
    params: settings,
  }
  let run = running.get(canvas)
  if (run?.scene === scene) st.t = run.t
  else {
    run = { scene, t: 0, live: scene.live?.(st) ?? null }
    running.set(canvas, run)
  }
  const state = run
  const u: AnimUniforms = {
    u_res: new Float32Array([canvas.width, canvas.height]),
    u_time: st.t,
    u_dpr: k,
    u_pixel: settings.size * k,
    u_cell: settings.size * k,
    u_density: settings.density,
    u_levels: settings.levels,
    u_pal: animPalette(settings.palette, settings.levels, colors),
    u_dmode: DITHER_MODES[settings.dither],
    u_glyphs: scene.charset ? [...scene.charset].length : 1,
    u_col: new Float32Array([column.x * k, column.half * k]),
    u_calm: settings.calm,
    u_rip: new Float32Array(24),
    u_obj: new Float32Array(32),
    u_obj2: new Float32Array(32),
  }

  const cleanup: (() => void)[] = []
  if (live && column.chat) {
    // The column moves with the panes (a sidebar folding) while the backdrop keeps its size.
    const chat = column.chat
    const ro = new ResizeObserver(() => {
      const c = chatColumn(host, w)
      st.colX = c.x
      st.colHalf = c.half
      u.u_col[0] = c.x * k
      u.u_col[1] = c.half * k
    })
    ro.observe(chat)
    cleanup.push(() => ro.disconnect())
  }
  const pointer = state.live?.pointer
  if (live && pointer) {
    const onMove = (e: PointerEvent): void => {
      const box = host.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) return
      const x = ((e.clientX - box.left) * w) / box.width
      const y = ((e.clientY - box.top) * h) / box.height
      if (x < 0 || y < 0 || x > w || y > h) return
      pointer(st, x, y)
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    cleanup.push(() => window.removeEventListener('pointermove', onMove))
  }

  return {
    frame(dt) {
      if (!renderer.ready(scene)) return false
      st.dt = dt * settings.speed
      st.t += st.dt
      state.t = st.t
      if (st.dt > 0) state.live?.step?.(st)
      state.live?.uniforms(st, u)
      u.u_time = st.t
      const profile = window.__evaosBackdropProfile
      if (Array.isArray(profile)) profile.push(renderer.timed(scene, u))
      else renderer.draw(scene, u)
      return true
    },
    dispose() {
      for (const c of cleanup) c()
    },
  }
}
