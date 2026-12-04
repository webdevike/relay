/**
 * How much of the scheme's body color must lie over a background picture for the scheme's text to
 * read on it: the least wash (0 to MAX) at which `share` of a coarse sample of the art reaches
 * `ratio` contrast (WCAG) against the text color. Blending is per sRGB channel, as the browser
 * composites the dim layer (a body-colored layer at that opacity).
 */

const MAX = 0.9

type Rgb = [number, number, number]

function hexRgb(color: string): Rgb | null {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return null
  const n = parseInt(m[1]!, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

const channel = (v: number): number => {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

const luminance = (r: number, g: number, b: number): number =>
  0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)

/** `pixels`: RGBA bytes of the sampled art. Returns 0 when the colors are not #rrggbb. */
export function readableWash(
  pixels: Uint8ClampedArray,
  body: string,
  text: string,
  ratio = 4.5,
  share = 0.9,
): number {
  const b = hexRgb(body)
  const t = hexRgb(text)
  const n = Math.floor(pixels.length / 4)
  if (!b || !t || n === 0) return 0
  const lt = luminance(t[0], t[1], t[2])
  const readsAt = (a: number): boolean => {
    let ok = 0
    for (let i = 0; i < n; i++) {
      const o = i * 4
      const r = pixels[o]! * (1 - a) + b[0] * a
      const g = pixels[o + 1]! * (1 - a) + b[1] * a
      const bl = pixels[o + 2]! * (1 - a) + b[2] * a
      const l = luminance(r, g, bl)
      const c = l > lt ? (l + 0.05) / (lt + 0.05) : (lt + 0.05) / (l + 0.05)
      if (c >= ratio) ok++
    }
    return ok >= n * share
  }
  if (readsAt(0)) return 0
  if (!readsAt(MAX)) return MAX
  let lo = 0
  let hi = MAX
  for (let step = 0; step < 8; step++) {
    const mid = (lo + hi) / 2
    if (readsAt(mid)) hi = mid
    else lo = mid
  }
  return Math.round(hi * 100) / 100
}

/** WCAG contrast of two #rrggbb colors; null when either is not one. */
function contrast(a: string, b: string): number | null {
  const x = hexRgb(a)
  const y = hexRgb(b)
  if (!x || !y) return null
  const lx = luminance(x[0], x[1], x[2])
  const ly = luminance(y[0], y[1], y[2])
  return (Math.max(lx, ly) + 0.05) / (Math.min(lx, ly) + 0.05)
}

/** `share` of `a` mixed with `b` per sRGB channel (as CSS color-mix in srgb), #rrggbb. */
export function mixHex(a: string, b: string, share: number): string | null {
  const x = hexRgb(a)
  const y = hexRgb(b)
  if (!x || !y) return null
  const c = x.map((v, i) => Math.round(v * share + y[i]! * (1 - share)))
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

/**
 * The worst backing text may sit on over washed art: the body color pulled toward the text color
 * as far as `dimmed` still reads at `ratio` on it (the art is washed until the scheme's dimmed text
 * reads at 4.5:1, so any part of it can be that close to the text). Null when a color is not
 * #rrggbb.
 */
export function worstBacking(
  body: string,
  text: string,
  dimmed: string,
  ratio = 4.5,
): string | null {
  let worst = body
  for (let s = 0.02; s < 1; s += 0.02) {
    const b = mixHex(text, body, s)
    if (b === null) return null
    if ((contrast(dimmed, b) ?? 0) < ratio) break
    worst = b
  }
  return worst
}

/**
 * `color` pulled toward `toward` (the scheme's text) just far enough to read on every backing at
 * that backing's ratio: `share` of `color` at most, less in 5% steps. Null when a color is not
 * #rrggbb.
 */
export function readableToward(
  color: string,
  toward: string,
  backs: ReadonlyArray<readonly [back: string, ratio: number]>,
  share = 0.55,
): string | null {
  for (let s = share; s > 0; s -= 0.05) {
    const c = mixHex(color, toward, s)
    if (c === null) return null
    if (backs.every(([b, ratio]) => (contrast(c, b) ?? 0) >= ratio)) return c
  }
  return toward
}

/** The art as two coarse samples for readableWash: `sharp` as the eye meets it bare (small bright
 * or dark details count), `soft` averaged over ~30px cells, as it shows through a blur (glass,
 * the text backdrop). */
export interface ArtSample {
  sharp: Uint8ClampedArray
  soft: Uint8ClampedArray
}

/**
 * The art on `source`, shrunk to the two samples (a few thousand pixels each). The shrink runs in
 * createImageBitmap, off the main thread (both snapshots taken now, in the task that drew the
 * art); only the small samples are read back.
 */
export async function sampleArt(source: ImageBitmapSource): Promise<ArtSample | null> {
  const w = 64
  const h = 40
  const shrink = (resizeQuality: ResizeQuality) =>
    createImageBitmap(source, { resizeWidth: w, resizeHeight: h, resizeQuality })
  try {
    const bitmaps = await Promise.all([shrink('low'), shrink('high')])
    // Read back once the art is out and the switch's first frames are drawn: earlier, the read
    // waits on the GPU for them (tens of ms on the main thread).
    await new Promise<void>((resolve) =>
      setTimeout(() => requestIdleCallback(() => resolve()), 300),
    )
    const [sharp, soft] = bitmaps.map((bitmap) => {
      const g = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })
      g?.drawImage(bitmap, 0, 0)
      bitmap.close()
      return g ? g.getImageData(0, 0, w, h).data : null
    })
    return sharp && soft ? { sharp, soft } : null
  } catch {
    // A picture without CORS taints the canvas: no sample, no automatic wash.
    return null
  }
}
