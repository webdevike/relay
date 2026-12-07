import type { AnimPalette } from '../look'

/**
 * An animated scene's palette: 2 to 8 colors from the quiet end (index 0, what most of the art
 * is) to the bright end (highlights, glyph heads, the moon).
 * - `theme`: the theme's own colors, the page (body) color, through the accent, to the text
 *   color. The quiet end is always the page, in a light scheme too (a light picture with darker
 *   marks), so the art reads as that theme and its text stays readable over it. A light scheme
 *   steps from the page through its own border hue before the accent: a pale page soaked in the
 *   accent reads as that accent's pastel (an orange theme's pond turns to sand), while the
 *   border is the page's own deeper tone (the Koi Pond's jade), so the accent stays for the marks.
 * - `accent`: near black, through the accent, to near white (the effect pass's dither ramp).
 * - The rest: Clonk's colourway ramps, darkest first.
 */

type Rgb = [number, number, number]

export const ANIM_PALETTE_LABELS: Record<AnimPalette, string> = {
  theme: 'Theme colors',
  accent: 'Theme accent',
  mono: 'Mono',
  golden: 'Golden hour',
  aegean: 'Aegean',
  terracotta: 'Terracotta',
  laurel: 'Laurel',
}

const COLOURWAYS: Record<Exclude<AnimPalette, 'theme' | 'accent'>, string[]> = {
  mono: ['#080809', '#1a1a1c', '#606062', '#bebebf'],
  golden: ['#07080f', '#17101b', '#723771', '#a86f72', '#c9948d'],
  aegean: ['#07080f', '#0a1331', '#2a5c83', '#97bac6'],
  terracotta: ['#0c0909', '#3a1a12', '#b5532e', '#e8a070'],
  laurel: ['#090908', '#0f1811', '#2d6d3d', '#adc09e'],
}

const HEX = /^#[0-9a-fA-F]{6}$/

function rgb(hex: string): Rgb | null {
  if (!HEX.test(hex)) return null
  const n = parseInt(hex.slice(1), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

/** `n` colors evenly along the stops, interpolated per sRGB channel. */
function along(stops: Rgb[], n: number): Rgb[] {
  return Array.from({ length: n }, (_, i) => {
    const x = (i / (n - 1)) * (stops.length - 1)
    const k = Math.min(stops.length - 2, Math.floor(x))
    const f = x - k
    const a = stops[k]!
    const b = stops[k + 1]!
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
  })
}

export interface AnimColors {
  body: string
  text: string
  accent: string
  border: string
}

/** WCAG relative luminance of a 0..1 sRGB color. */
function luminance(c: Rgb): number {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
}

/** The palette as the shader's u_pal[8] (unused slots zero). */
export function animPalette(
  palette: AnimPalette,
  levels: number,
  colors: AnimColors,
): Float32Array {
  const n = Math.max(2, Math.min(8, Math.round(levels)))
  const accent = rgb(colors.accent) ?? [0.5, 0.5, 0.5]
  const body = rgb(colors.body)
  const text = rgb(colors.text)
  const border = rgb(colors.border)
  const light = body !== null && text !== null && luminance(body) > luminance(text)
  const stops: Rgb[] =
    palette === 'theme' && body && text
      ? light && border
        ? [body, border, accent, text]
        : [body, accent, text]
      : palette === 'theme' || palette === 'accent'
        ? [[0.04, 0.04, 0.04], accent, [0.97, 0.97, 0.97]]
        : COLOURWAYS[palette].map((c) => rgb(c)!)
  const flat = new Float32Array(24)
  along(stops, n).forEach((c, i) => flat.set(c, i * 3))
  return flat
}
