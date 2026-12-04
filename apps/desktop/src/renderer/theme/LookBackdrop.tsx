import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SemanticColors } from '@relay/widget-runtime/theme'
import { EffectRenderer } from './effects'
import { imageUrl, type ShellLook } from './look'
import { createScene, paintStill } from './scenes'
import { readableWash, sampleArt } from './readable'

/**
 * The look's background layer: a bundled still, his own picture or an animated scene, fitted,
 * blurred and dimmed, optionally through the WebGL effect. Behind the whole window (`fixed`) or
 * filling the theme editor's preview window. Cheap by construction: a picture draws once; a scene
 * or animated glyphs redraw on a throttled clock (30 fps, 20 with an effect) and stop while the
 * window is hidden or motion is off. The scheme's text must read on this art (theme/readable.ts):
 * dark art under a light scheme, or light art under a dark one, is washed toward the body color,
 * up to ART_WASH on the art itself; the glass, text backdrop and scrims over it take the rest
 * (`--relay-need`), so the picture still shows around the words.
 */

type Source = HTMLCanvasElement | HTMLImageElement

const STILL_W = 2400
const STILL_H = 1500
const stills = new Map<string, HTMLCanvasElement>()
const images = new Map<string, Promise<HTMLImageElement | null>>()
const renderers = new WeakMap<HTMLCanvasElement, EffectRenderer>()
/** The most the art's own dim washes it toward the body color: past it the picture is gone. */
const ART_WASH = 0.55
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
      // relay-media answers with CORS, so the effect may read the pixels.
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => {
        images.delete(url)
        resolve(null)
      }
      img.src = url
    })
    images.set(url, p)
  }
  return p
}

/** The picture for an image background: a painted still (cached) or his own file once loaded. */
function usePicture(look: ShellLook): Source | null {
  const { kind, image } = look.background
  const [loaded, setLoaded] = useState<{ url: string; img: HTMLImageElement | null } | null>(null)
  const url = kind === 'image' ? imageUrl(image) : null
  useEffect(() => {
    if (!url) return
    let live = true
    void loadImage(url).then((img) => live && setLoaded({ url, img }))
    return () => {
      live = false
    }
  }, [url])
  if (kind !== 'image') return null
  if (url) return loaded?.url === url ? loaded.img : null
  const scene = image.slice('still:'.length)
  let still = stills.get(scene)
  if (!still && (scene === 'forest' || scene === 'mecha' || scene === 'koi' || scene === 'dusk')) {
    still = paintStill(scene, STILL_W, STILL_H, 1)
    stills.set(scene, still)
  }
  return still ?? null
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
  img: Source,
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
  colors,
  accent,
  fixed = false,
}: {
  look: ShellLook
  colors: SemanticColors
  accent: string
  fixed?: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const size = useSettledSize(host)
  const picture = usePicture(look)
  const withEffect = look.effect.kind !== 'none'
  const bg = look.background
  // Plain values for the drawing effect's dependencies: a look edit makes new objects every time.
  const lookKey = JSON.stringify([
    bg.kind,
    bg.scene,
    bg.motion,
    bg.fit,
    bg.position,
    bg.blur,
    look.effect,
    look.motion.level === 'off',
  ])

  useEffect(() => {
    const el = canvas.current
    if (!el || !size || (bg.kind === 'image' && !picture)) return
    // The art builds after the frame that applies the look (a cold scene paints its static layer
    // and first frame, which would otherwise land in the same frame as the theme switch).
    const begin = (): (() => void) | undefined => {
      // Effects work at CSS-pixel resolution (they are pixel art anyway); plain art at up to 2x.
      const dpr = withEffect ? 1 : Math.min(window.devicePixelRatio || 1, 2)
      const W = Math.round(size.w * dpr)
      const H = Math.round(size.h * dpr)
      el.width = W
      el.height = H
      const compose = withEffect ? document.createElement('canvas') : el
      compose.width = W
      compose.height = H
      const cg = compose.getContext('2d')
      if (!cg) return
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
      const fxColors = { accent, text: colors.text, body: colors.body }
      const scene = bg.kind === 'scene' ? createScene(bg.scene, size.w, size.h, dpr) : null
      if (picture) {
        cg.fillStyle = colors.body
        cg.fillRect(0, 0, W, H)
        if (bg.blur > 0) cg.filter = `blur(${bg.blur * dpr}px)`
        drawFitted(cg, picture, W, H, dpr, look)
        cg.filter = 'none'
      }
      const t0 = performance.now()
      let last = t0
      const frame = (): void => {
        const now = performance.now()
        const t = (now - t0) / 1000
        const dt = Math.min(0.05, (now - last) / 1000)
        last = now
        scene?.draw(cg, t, dt)
        renderer?.render(compose, look, fxColors, t)
      }
      frame()
      setDrawn(true)
      // Sampled from what shows (after the effect), unless this art's wash is known already.
      if (!washes.has(washKey)) {
        void sampleArt(el).then((art) => {
          // Measured against the quietest text (dimmed: labels, status, placeholders); the body
          // text, stronger, then reads with room to spare.
          const w: Wash = art
            ? {
                sharp: readableWash(art.sharp, colors.body, colors.dimmed),
                soft: readableWash(art.soft, colors.body, colors.dimmed),
              }
            : { sharp: 0, soft: 0 }
          rememberWash(washKey, w)
          if (!cancelled) setMeasured({ key: washKey, art: artKey, wash: w })
        })
      }
      const animated =
        // Settings > Theme > Respect reduced motion and the system setting (theme/motion.ts), and
        // the look's own Motion off.
        document.documentElement.dataset['evaMotion'] !== 'off' &&
        look.motion.level !== 'off' &&
        ((scene !== null && bg.motion) ||
          (renderer !== null && look.effect.kind === 'ascii' && look.effect.ascii.animate))
      if (!animated) return
      const interval = 1000 / (renderer ? 20 : 30)
      let timer = 0
      let raf = 0
      const schedule = (): void => {
        if (timer || raf || document.hidden) return
        timer = window.setTimeout(() => {
          timer = 0
          raf = requestAnimationFrame(() => {
            raf = 0
            if (document.hidden) return
            frame()
            schedule()
          })
        }, interval)
      }
      const onVisible = (): void => {
        // Back from hidden: no catch-up jump in the animation.
        last = performance.now()
        schedule()
      }
      document.addEventListener('visibilitychange', onVisible)
      schedule()
      return () => {
        document.removeEventListener('visibilitychange', onVisible)
        window.clearTimeout(timer)
        cancelAnimationFrame(raf)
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
  }, [size, picture, withEffect, lookKey, accent, colors.body, colors.text, colors.dimmed, washKey])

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
        key={withEffect ? 'effect' : 'plain'}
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
