import type { AnimPalette } from '../look'

/**
 * An animated scene's palette: 2 to 8 colors from the quiet end (index 0, what most of the art
 * is) to the bright end (highlights, glyph heads, the moon).
 *
 * - `theme`: the theme's own colors, the page (body) color, through the accent, to the text
 *   color. The quiet end is always the page, in a light scheme too (a light picture with darker
 *   marks), so the art reads as that theme and its text stays readable over it.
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
  terracotta: ['#0c0909', '#1d0e0c', '#813526', '#d2966f'],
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
  const stops: Rgb[] =
    palette === 'theme' && body && text
      ? [body, accent, text]
      : palette === 'theme' || palette === 'accent'
        ? [[0.04, 0.04, 0.04], accent, [0.97, 0.97, 0.97]]
        : COLOURWAYS[palette].map((c) => rgb(c)!)
  const flat = new Float32Array(24)
  along(stops, n).forEach((c, i) => flat.set(c, i * 3))
  return flat
}
