import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { motionOff, onMotionGate, pageHidden } from '../assistants/motion-gate'
import type { ColorScheme, SemanticColors } from '@relay/widget-runtime/theme'
import { ANIM_SCENES, animSettings } from './anim'
import { playAnim } from './anim/player'
import { EffectRenderer } from './effects'
import { imageUrl, quietText, type ShellLook } from './look'
import { readableWash, sampleArt } from './readable'

/**
 * The look's background layer: a bundled picture, his own picture or an animated scene, fitted,
 * blurred and dimmed, optionally through the WebGL effect. Behind the whole window (`fixed`) or
 * filling the theme editor's preview window. Cheap by construction: a picture draws once; a scene
 * or animated glyphs redraw on a throttled clock (30 fps, 20 with an effect) and stop while the
 * window is hidden or motion is off. The scheme's text must read on this art (theme/readable.ts):
 * dark art under a light scheme, or light art under a dark one, is washed toward the body color,
 * up to ART_WASH on the art itself; the glass, text backdrop and scrims over it take the rest
 * (`--relay-need`), so the picture still shows around the words.
 */

const images = new Map<string, Promise<HTMLImageElement | null>>()
const renderers = new WeakMap<HTMLCanvasElement, EffectRenderer>()
/** A shader scene's own WebGL canvas under an effect, one per effect canvas (as its renderer). */
const animSources = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>()
function animSource(el: HTMLCanvasElement): HTMLCanvasElement {
  let source = animSources.get(el)
  if (!source) {
    source = document.createElement('canvas')
    animSources.set(el, source)
  }
  return source
}
/**
 * The most the art's own dim washes it toward the body color, per scheme. Low, so the picture
 * keeps its colour and depth (a dark painting under a light scheme stays a painting, not fog):
 * the words get what they need from the frosted surfaces under them instead.
 */
const ART_WASH: Record<ColorScheme, number> = { light: 0.2, dark: 0.35 }
/** The most the surfaces over the art (glass panels, the feathered text backdrop) add to its
 * wash, per scheme: frosted light glass over dark art, as a light desktop over a dark wallpaper.
 * Past it the art washes itself. */
const NEED_MAX: Record<ColorScheme, number> = { light: 0.88, dark: 0.7 }
/** The wash the scheme's dimmed text needs on the art (readable.ts): bare, and seen through a blur. */
type Wash = { sharp: number; soft: number }
/** Before an art's first measure: as much as readableWash ever asks. */
const WORST: Wash = { sharp: 0.9, soft: 0.9 }
/** Measured washes by art, scheme colors and size, kept across launches (the newest 64). */
const WASHES_KEY = 'relay.look-washes'
const washes = new Map<string, Wash>(
  (() => {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(WASHES_KEY) ?? '[]')
      return Array.isArray(raw) ? (raw as [string, Wash][]) : []
    } catch {
      return []
    }
  })(),
)
function rememberWash(key: string, wash: Wash): void {
  washes.delete(key)
  washes.set(key, wash)
  for (const old of [...washes.keys()].slice(0, Math.max(0, washes.size - 64))) washes.delete(old)
  localStorage.setItem(WASHES_KEY, JSON.stringify([...washes]))
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  let p = images.get(url)
  if (!p) {
    p = new Promise((resolve) => {
      const img = new Image()
      // relay-media answers with CORS, so the effect and the wash may read the pixels; bundled
      // pictures come from the app itself.
      if (url.startsWith('relay-media:')) img.crossOrigin = 'anonymous'
      img.src = url
      // Decoded off the main thread before it draws (a 2560px JPEG decoded in drawImage would take
      // the frame the look lands in).
      img.decode().then(
        () => resolve(img),
        () => {
          images.delete(url)
          resolve(null)
        },
      )
    })
    images.set(url, p)
  }
  return p
}

/** The picture for an image background (bundled, by day under a light scheme, or his own). */
function usePicture(look: ShellLook, scheme: ColorScheme): HTMLImageElement | null {
  const { kind, image } = look.background
  const [loaded, setLoaded] = useState<{ url: string; img: HTMLImageElement | null } | null>(null)
  const url = kind === 'image' ? imageUrl(image, scheme) : null
  useEffect(() => {
    if (!url) return
    let live = true
    void loadImage(url).then((img) => live && setLoaded({ url, img }))
    return () => {
      live = false
    }
  }, [url])
  return url && loaded?.url === url ? loaded.img : null
}

/** The host's size, settled: a resize redraws (and repaints a scene's static layer) once it rests. */
function useSettledSize(ref: React.RefObject<HTMLElement | null>): { w: number; h: number } | null {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let timer = 0
    const read = (): void => {
      const w = Math.round(el.clientWidth)
      const h = Math.round(el.clientHeight)
      setSize((s) => (s && s.w === w && s.h === h ? s : w > 0 && h > 0 ? { w, h } : null))
    }
    read()
    const ro = new ResizeObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(read, 150)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      window.clearTimeout(timer)
    }
  }, [ref])
  return size
}

function drawFitted(
  g: CanvasRenderingContext2D,
  img: HTMLImageElement,
  W: number,
  H: number,
  dpr: number,
  look: ShellLook,
): void {
  const { fit, position } = look.background
  const iw = img.width
  const ih = img.height
  if (fit === 'tile') {
    const pattern = g.createPattern(img, 'repeat')
    if (!pattern) return
    pattern.setTransform(new DOMMatrix().scale(dpr, dpr))
    g.fillStyle = pattern
    g.fillRect(0, 0, W, H)
    return
  }
  const scale =
    fit === 'cover' ? Math.max(W / iw, H / ih) : fit === 'contain' ? Math.min(W / iw, H / ih) : dpr
  const dw = iw * scale
  const dh = ih * scale
  const x = position === 'left' ? 0 : position === 'right' ? W - dw : (W - dw) / 2
  const y = position === 'top' ? 0 : position === 'bottom' ? H - dh : (H - dh) / 2
  g.drawImage(img, x, y, dw, dh)
}

export function LookBackdrop({
  look,
  scheme,
  colors,
  accent,
  fixed = false,
}: {
  look: ShellLook
  scheme: ColorScheme
  colors: SemanticColors
  accent: string
  fixed?: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const size = useSettledSize(host)
  const picture = usePicture(look, scheme)
  const withEffect = look.effect.kind !== 'none'
  // The app's motion setting and the system's reduced motion (assistants/motion-gate).
  const motionAllowed = useSyncExternalStore(onMotionGate, () => !motionOff())
  const bg = look.background
  const animScene = bg.kind === 'scene' ? ANIM_SCENES[bg.scene] : null
  // Plain values for the drawing effect's dependencies: a look edit makes new objects every time.
  const lookKey = JSON.stringify([
    bg.kind,
    bg.scene,
    bg.motion,
    bg.fit,
    bg.position,
    bg.blur,
    bg.anim,
    look.effect,
    look.motion.level === 'off',
  ])
  // The wash this art needs for this scheme's text, at about this size: measured once (kept across
  // launches), then known at once when the look comes back. Until an art's first measure lands
  // (a few hundred ms) the art shows washed for the worst case, then eases to its own.
  // The surfaces over the art (glass, the text backdrop) are tinted with the glass tint: the soft
  // wash is measured toward it as well as toward the body (whichever needs more).
  const surface = look.surface.style === 'glass' ? look.surface.tint[scheme] : colors.body
  // The quietest words the look draws over its art (look.ts quietText).
  const quiet = quietText(look, scheme, colors)
  const artKey = [lookKey, bg.image, scheme, colors.body, colors.border, quiet, surface].join('|')
  const washKey = `${artKey}|${size ? `${Math.round(size.w / 200)}x${Math.round(size.h / 200)}` : ''}`
  const [measured, setMeasured] = useState<{ key: string; art: string; wash: Wash } | null>(null)
  const [drawn, setDrawn] = useState(false)
  const wash =
    washes.get(washKey) ??
    (measured !== null && (measured.key === washKey || measured.art === artKey)
      ? measured.wash
      : WORST)
  // Words straight on the art (text layout, no text backdrop) take the whole wash from the art;
  // otherwise the art stops at ART_WASH and the blurred surfaces over it (glass, the text
  // backdrop) make up the rest of what the art needs seen through a blur (--relay-need), up to
  // NEED_MAX: past it a surface reads as a lit (or dark) slab on the art, so very dark art under
  // a light scheme (or light under dark) washes further itself.
  const bare = look.layout.chat === 'text' && !look.chatBackdrop.enabled
  const dim = Math.max(
    bg.dim,
    bare ? wash.sharp : Math.min(wash.sharp, ART_WASH[scheme]),
    1 - (1 - wash.soft) / (1 - NEED_MAX[scheme]),
  )
  const need = wash.soft > dim ? 1 - (1 - wash.soft) / (1 - dim) : 0
  // On the scope this backdrop draws behind (its parent: the shell root, or the preview window,
  // which must not take the window's). Zero, not removed, when it goes.
  useLayoutEffect(() => {
    const scope = host.current?.parentElement
    if (!scope) return
    scope.style.setProperty('--relay-need', need.toFixed(2))
    return () => scope.style.setProperty('--relay-need', '0')
  }, [need])

  useEffect(() => {
    const el = canvas.current
    const hostEl = host.current
    if (!el || !hostEl || !size || (bg.kind === 'image' && !picture)) return
    // The art builds after the frame that applies the look (a cold scene compiles its shader and
    // draws its first frame, which would otherwise land in the same frame as the theme switch).
    const begin = (): (() => void) | undefined => {
      // Effects work at CSS-pixel resolution (they are pixel art anyway); plain art at up to 2x; a
      // low-res shader scene at one buffer pixel per art pixel, upscaled pixelated by the browser.
      const anim = animScene ? animSettings(animScene, bg.anim) : null
      const lowres = !withEffect && anim !== null && animScene?.lowres === true
      const dpr = withEffect
        ? 1
        : lowres
          ? 1 / anim.size
          : Math.min(window.devicePixelRatio || 1, 2)
      const W = lowres ? Math.ceil(size.w * dpr) : Math.round(size.w * dpr)
      const H = lowres ? Math.ceil(size.h * dpr) : Math.round(size.h * dpr)
      el.width = W
      el.height = H
      el.style.imageRendering = lowres ? 'pixelated' : ''
      // What the effect reads: a 2D compose canvas, or a shader scene's own WebGL canvas.
      const compose = !withEffect
        ? el
        : animScene
          ? animSource(el)
          : document.createElement('canvas')
      compose.width = W
      compose.height = H
      const cg = animScene ? null : compose.getContext('2d')
      if (!animScene && !cg) return
      let renderer: EffectRenderer | null = null
      if (withEffect) {
        // One renderer per canvas for its life: a canvas keeps the WebGL context it first made.
        renderer = renderers.get(el) ?? null
        if (!renderer) {
          try {
            renderer = new EffectRenderer(el)
            renderers.set(el, renderer)
          } catch {
            renderer = null
          }
        }
      }
      const fxColors = { accent, text: colors.text, body: colors.body, border: colors.border }
      // Settings > Theme > Respect reduced motion, the system setting and the look's own Motion off.
      const motion = motionAllowed && look.motion.level !== 'off'
      const animLive = anim !== null && motion && bg.motion && anim.speed > 0
      const player =
        animScene && anim
          ? playAnim({
              canvas: compose,
              host: hostEl,
              scene: animScene,
              settings: anim,
              colors: fxColors,
              w: size.w,
              h: size.h,
              k: dpr,
              live: animLive,
            })
          : null
      // No WebGL for the shader scene: the backdrop's plain body color stays.
      if (animScene && !player) return
      if (picture && cg) {
        cg.fillStyle = colors.body
        cg.fillRect(0, 0, W, H)
        if (bg.blur > 0) cg.filter = `blur(${bg.blur * dpr}px)`
        drawFitted(cg, picture, W, H, dpr, look)
        cg.filter = 'none'
      }
      const t0 = performance.now()
      let last = t0
      const frame = (): boolean => {
        const now = performance.now()
        const t = (now - t0) / 1000
        const dt = Math.min(0.05, (now - last) / 1000)
        last = now
        // A cold shader scene draws nothing until its compile is done (renderer.ts `ready`).
        if (player && !player.frame(dt)) return false
        renderer?.render(compose, look, fxColors, t)
        return true
      }
      let shown = false
      // The art fades in with its first drawn frame, then is sampled from what shows (after the
      // effect), unless this art's wash is known already.
      const show = (): void => {
        shown = true
        setDrawn(true)
        if (washes.has(washKey)) return
        void sampleArt(el).then((art) => {
          // Measured against the quietest text (labels, status, placeholders); the body text,
          // stronger, then reads with room to spare.
          const w: Wash = art
            ? {
                // Bare words (Text, no backdrop) may sit on any small detail: 95% of the art.
                sharp: readableWash(art.sharp, colors.body, quiet, 4.8, 0.95),
                // Surfaces blur the art, so nearly all of it (98%) must read: the words can sit
                // anywhere on them. 4.8:1 leaves room for what the coarse sample smooths over.
                soft: Math.max(
                  readableWash(art.soft, colors.body, quiet, 4.8, 0.98),
                  readableWash(art.soft, surface, quiet, 4.8, 0.98),
                ),
              }
            : { sharp: 0, soft: 0 }
          rememberWash(washKey, w)
          if (!cancelled) setMeasured({ key: washKey, art: artKey, wash: w })
        })
      }
      if (frame()) show()
      const animated =
        motion &&
        ((player !== null && animLive) ||
          (renderer !== null && look.effect.kind === 'ascii' && look.effect.ascii.animate))
      if (!animated && shown) return () => player?.dispose()
      // Paced on rAF: a frame lands on a vsync, so it draws once at least the interval (less a few
      // ms of vsync jitter) has passed, at 30 fps (20 with an effect) on any refresh rate. Paused
      // while the page cannot be seen (hidden or minimized window). A still runs the loop only
      // until its first frame is drawn.
      const interval = 1000 / (renderer ? 20 : 30) - 4
      let raf = 0
      let drewAt = performance.now()
      const tick = (now: number): void => {
        raf = 0
        if (pageHidden()) return
        if (!shown || now - drewAt >= interval) {
          drewAt = now
          if (frame() && !shown) show()
          if (shown && !animated) return
        }
        raf = requestAnimationFrame(tick)
      }
      const resume = (): void => {
        if (raf || pageHidden()) return
        // Back from hidden: no catch-up jump in the animation.
        last = performance.now()
        raf = requestAnimationFrame(tick)
      }
      const offGate = onMotionGate(resume)
      resume()
      return () => {
        offGate()
        cancelAnimationFrame(raf)
        player?.dispose()
      }
    }
    let stop: (() => void) | undefined
    let cancelled = false
    const idle = window.requestIdleCallback(() => (stop = begin()), { timeout: 150 })
    return () => {
      cancelled = true
      window.cancelIdleCallback(idle)
      stop?.()
    }
    // lookKey stands for the look's drawing values.
  }, [
    size,
    picture,
    withEffect,
    lookKey,
    accent,
    colors.body,
    colors.text,
    colors.border,
    quiet,
    surface,
    washKey,
    motionAllowed,
  ])

  // A scene's blur is CSS (a picture's is baked in when drawn); the slight scale hides the soft edge.
  const cssBlur = bg.kind === 'scene' && bg.blur > 0
  return (
    <div
      ref={host}
      className="relay-backdrop"
      data-fixed={fixed || undefined}
      // The art fades in with its first frame (it shows washed for the worst case until measured).
      data-ready={drawn || undefined}
      data-testid="look-backdrop"
      style={{ background: colors.body }}
      aria-hidden
    >
      <canvas
        key={withEffect ? 'effect' : animScene ? 'anim' : 'plain'}
        ref={canvas}
        className="relay-backdrop-art"
        style={cssBlur ? { filter: `blur(${bg.blur}px)`, transform: 'scale(1.04)' } : undefined}
      />
      {dim > 0 ? (
        <div
          className="relay-backdrop-dim"
          data-wash={`${wash.sharp} ${wash.soft}`}
          style={{ background: colors.body, opacity: dim }}
        />
      ) : null}
    </div>
  )
}
