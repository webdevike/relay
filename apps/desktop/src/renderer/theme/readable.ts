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

/** The art on `source`, shrunk to a coarse sample (a few thousand pixels) for readableWash. */
export function sampleArt(source: CanvasImageSource): Uint8ClampedArray | null {
  const c = document.createElement('canvas')
  c.width = 64
  c.height = 40
  const g = c.getContext('2d', { willReadFrequently: true })
  if (!g) return null
  try {
    g.drawImage(source, 0, 0, c.width, c.height)
    return g.getImageData(0, 0, c.width, c.height).data
  } catch {
    // A picture without CORS taints the canvas: no sample, no automatic wash.
    return null
  }
}
