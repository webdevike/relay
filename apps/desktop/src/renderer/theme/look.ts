import {
  THEME_BACKGROUND_KINDS as BACKGROUND_KINDS,
  THEME_EFFECTS as EFFECTS,
  THEME_LABEL_STYLES as LABEL_STYLES,
  THEME_SCENES as SCENES,
  THEME_SURFACES as SURFACE_STYLES,
} from '@evaos/contract'
import type { ColorScheme, SemanticColors } from '@relay/widget-runtime/theme'

/**
 * The shell look: what sits behind the window (background art and its effect), how the shell's
 * surfaces draw over it (solid or glass), the chat's text backdrop, label style and decorations.
 * It rides in the desktop theme config (`RelayThemeConfig.look`), so presets, Save, Save as new,
 * undo and theme.json carry it like every other theme value.
 *
 * The default look changes nothing: `lookStyle` writes no variables and `lookAttributes` no
 * attributes for it, and every shell rule that reads a `--relay-*` token falls back to the value
 * it had before the look existed.
 */

export type SceneId = (typeof SCENES)[number]
export const SCENE_LABELS: Record<SceneId, string> = {
  forest: 'Forest Glass',
  mecha: 'Mecha Hangar',
  koi: 'Koi Pond',
  dusk: 'Dusk Observatory',
}

/** Pictures that ship in the app: each scene's painted still (no motion), fitted like a photo. */
export const STILLS: { value: string; label: string; scene: SceneId }[] = [
  { value: 'still:forest', label: 'Greenhouse', scene: 'forest' },
  { value: 'still:mecha', label: 'Hangar', scene: 'mecha' },
  { value: 'still:koi', label: 'Mint pond', scene: 'koi' },
  { value: 'still:dusk', label: 'Ridge at dusk', scene: 'dusk' },
]

export type BackgroundKind = (typeof BACKGROUND_KINDS)[number]
export const BACKGROUND_FITS = ['cover', 'contain', 'center', 'tile'] as const
export type BackgroundFit = (typeof BACKGROUND_FITS)[number]
export const BACKGROUND_POSITIONS = ['center', 'top', 'bottom', 'left', 'right'] as const
export type BackgroundPosition = (typeof BACKGROUND_POSITIONS)[number]

export type EffectKind = (typeof EFFECTS)[number]
export const EFFECT_LABELS: Record<EffectKind, string> = {
  none: 'None',
  dither: 'Dither',
  ascii: 'ASCII',
  pixelate: 'Pixelate',
  crt: 'CRT',
}
export const DITHER_MODES = ['bayer', 'diffuse'] as const
export type DitherMode = (typeof DITHER_MODES)[number]
export const DITHER_PALETTES = ['accent', 'mono', 'custom'] as const
export type DitherPalette = (typeof DITHER_PALETTES)[number]

export type SurfaceStyle = (typeof SURFACE_STYLES)[number]
export type LabelStyle = (typeof LABEL_STYLES)[number]

// A type alias, not an interface, so the config still fits the IPC contract's Record<string, unknown>.
export type ShellLook = {
  background: {
    kind: BackgroundKind
    /** `still:<scene>` (a bundled picture) or the absolute path of a copy in Relay's app data. */
    image: string
    scene: SceneId
    /** Animated scenes move; off draws one frame. */
    motion: boolean
    fit: BackgroundFit
    position: BackgroundPosition
    /** Darkens (dark) or lightens (light) the whole picture, 0 to 0.9. */
    dim: number
    /** Blur on the picture itself, px. */
    blur: number
  }
  effect: {
    kind: EffectKind
    /** Pixel size for dither, pixelate and CRT, px. */
    pixel: number
    dither: { mode: DitherMode; levels: number; palette: DitherPalette; colors: string[] }
    ascii: { charset: string; cell: number; color: boolean; animate: boolean }
    crt: { scanlines: number }
  }
  surface: {
    style: SurfaceStyle
    /** Glass tint for each scheme, #rrggbb. */
    tint: Record<ColorScheme, string>
    /** How opaque glass is, 0.2 to 1. */
    opacity: number
    /** Backdrop blur behind glass, px. */
    blur: number
  }
  /** A feathered blur column behind the chat's messages and composer while a background shows. */
  chatBackdrop: { enabled: boolean; blur: number; opacity: number }
  labels: LabelStyle
  decorations: { hazardStripes: boolean; cornerBrackets: boolean }
}

export const defaultLook: ShellLook = {
  background: {
    kind: 'none',
    image: 'still:forest',
    scene: 'forest',
    motion: true,
    fit: 'cover',
    position: 'center',
    dim: 0.15,
    blur: 0,
  },
  effect: {
    kind: 'none',
    pixel: 3,
    dither: { mode: 'bayer', levels: 4, palette: 'accent', colors: ['#0b0d12', '#e9eefc'] },
    ascii: { charset: ' .:-=+*#%@', cell: 10, color: true, animate: false },
    crt: { scanlines: 0.5 },
  },
  surface: {
    style: 'solid',
    tint: { light: '#ffffff', dark: '#1a1b1e' },
    opacity: 0.6,
    blur: 18,
  },
  chatBackdrop: { enabled: true, blur: 24, opacity: 0.55 },
  labels: 'normal',
  decorations: { hazardStripes: false, cornerBrackets: false },
}

const HEX = /^#[0-9a-fA-F]{6}$/

function pick<T extends string>(options: readonly T[], value: unknown, fallback: T): T {
  return options.includes(value as T) ? (value as T) : fallback
}
function num(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback
}
const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback
const hex = (value: unknown, fallback: string): string =>
  typeof value === 'string' && HEX.test(value) ? value : fallback
const obj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}

/** A saved look read over the default: unknown keys dropped, every value clamped to its range. */
export function parseLook(value: unknown): ShellLook {
  const d = defaultLook
  const v = obj(value)
  const bg = obj(v['background'])
  const fx = obj(v['effect'])
  const dither = obj(fx['dither'])
  const ascii = obj(fx['ascii'])
  const crt = obj(fx['crt'])
  const surface = obj(v['surface'])
  const tint = obj(surface['tint'])
  const chat = obj(v['chatBackdrop'])
  const deco = obj(v['decorations'])
  const colors = Array.isArray(dither['colors'])
    ? dither['colors'].filter((c): c is string => typeof c === 'string' && HEX.test(c)).slice(0, 8)
    : []
  const image =
    typeof bg['image'] === 'string' && bg['image'] !== '' ? bg['image'] : d.background.image
  const charset =
    typeof ascii['charset'] === 'string' && ascii['charset'].length >= 2
      ? [...ascii['charset']].slice(0, 32).join('')
      : d.effect.ascii.charset
  return {
    background: {
      kind: pick(BACKGROUND_KINDS, bg['kind'], d.background.kind),
      image,
      scene: pick(SCENES, bg['scene'], d.background.scene),
      motion: bool(bg['motion'], d.background.motion),
      fit: pick(BACKGROUND_FITS, bg['fit'], d.background.fit),
      position: pick(BACKGROUND_POSITIONS, bg['position'], d.background.position),
      dim: num(bg['dim'], 0, 0.9, d.background.dim),
      blur: num(bg['blur'], 0, 40, d.background.blur),
    },
    effect: {
      kind: pick(EFFECTS, fx['kind'], d.effect.kind),
      pixel: num(fx['pixel'], 1, 16, d.effect.pixel),
      dither: {
        mode: pick(DITHER_MODES, dither['mode'], d.effect.dither.mode),
        levels: Math.round(num(dither['levels'], 2, 8, d.effect.dither.levels)),
        palette: pick(DITHER_PALETTES, dither['palette'], d.effect.dither.palette),
        colors: colors.length >= 2 ? colors : d.effect.dither.colors,
      },
      ascii: {
        charset,
        cell: Math.round(num(ascii['cell'], 6, 24, d.effect.ascii.cell)),
        color: bool(ascii['color'], d.effect.ascii.color),
        animate: bool(ascii['animate'], d.effect.ascii.animate),
      },
      crt: { scanlines: num(crt['scanlines'], 0, 1, d.effect.crt.scanlines) },
    },
    surface: {
      style: pick(SURFACE_STYLES, surface['style'], d.surface.style),
      tint: {
        light: hex(tint['light'], d.surface.tint.light),
        dark: hex(tint['dark'], d.surface.tint.dark),
      },
      opacity: num(surface['opacity'], 0.2, 1, d.surface.opacity),
      blur: num(surface['blur'], 0, 40, d.surface.blur),
    },
    chatBackdrop: {
      enabled: bool(chat['enabled'], d.chatBackdrop.enabled),
      blur: num(chat['blur'], 0, 40, d.chatBackdrop.blur),
      opacity: num(chat['opacity'], 0, 0.9, d.chatBackdrop.opacity),
    },
    labels: pick(LABEL_STYLES, v['labels'], d.labels),
    decorations: {
      hazardStripes: bool(deco['hazardStripes'], d.decorations.hazardStripes),
      cornerBrackets: bool(deco['cornerBrackets'], d.decorations.cornerBrackets),
    },
  }
}

const mix = (color: string, amount: number): string =>
  amount >= 1 ? color : `color-mix(in srgb, ${color} ${Math.round(amount * 100)}%, transparent)`

/**
 * The look's tokens for one scope (the window's shell, or the editor's preview window). Empty for
 * the default look, so the shell keeps every value it had. The shell's CSS reads:
 * - `--relay-sidebar` (+ `-filter`): the sidebar's own panel over a background.
 * - `--relay-pane`: tool panes; `--relay-pane-app` (+ `-filter`) the pane holding the chat;
 *   `--relay-page` (+ `-filter`) a page in that pane when the pane itself is clear.
 * - `--relay-panel` / `--relay-panel-border`: floating panels (composer, cards over the composer).
 * - `--relay-row`: rows in the chat (user bubbles, worker chips); `--relay-tool-row` and
 *   `-radius` give tool calls a row of their own (its padding is in look.css).
 * - `--relay-filter`: backdrop filter for every glass surface.
 * - `--relay-chat-tint`, `--relay-chat-blur`: the chat's text backdrop.
 * - `--relay-strip` (+ `-filter`): the frost on strips that sit on the art (tab strip, footer,
 *   chat header).
 * - `--relay-hazard`: the hazard stripe pattern.
 * plus base tokens re-pointed inside the scope (`--eva-bg`, `--eva-chrome`, ...) so content that
 * painted the page color lets the art through.
 */
export function lookStyle(
  look: ShellLook,
  scheme: ColorScheme,
  colors: SemanticColors,
): Record<string, string> {
  const vars: Record<string, string> = {}
  if (look.decorations.hazardStripes) {
    vars['--relay-hazard'] =
      `repeating-linear-gradient(-45deg, var(--mantine-primary-color-filled) 0 12px, #111 12px 24px)`
  }
  const backdrop = look.background.kind !== 'none'
  const glass = look.surface.style === 'glass'
  if (!backdrop && !glass) return vars
  const tint = glass ? look.surface.tint[scheme] : colors.body
  const opacity = glass ? look.surface.opacity : 1
  const panel = mix(tint, opacity)
  const strong = mix(tint, Math.min(1, opacity + 0.18))
  // Rows (bubbles, tool rows, chips): in dark, a darker translucent pill of the glass tint; in
  // light, the glass leaning toward the text color. Either way they read on their own glass.
  const row = !glass
    ? colors.muted
    : scheme === 'dark'
      ? mix(`color-mix(in srgb, #000 35%, ${tint})`, Math.min(1, opacity + 0.1))
      : `color-mix(in srgb, ${colors.text} 8%, ${panel})`
  const filter =
    glass && look.surface.blur > 0 ? `blur(${look.surface.blur}px) saturate(1.3)` : 'none'
  const border = glass
    ? `color-mix(in srgb, ${colors.text} ${scheme === 'dark' ? 16 : 12}%, transparent)`
    : colors.border
  Object.assign(vars, {
    '--relay-pane': panel,
    '--relay-panel': strong,
    '--relay-panel-border': border,
    '--relay-row': row,
    '--relay-tool-row': row,
    '--relay-tool-radius': 'var(--eva-radius)',
    '--relay-filter': filter,
    '--eva-bg': 'transparent',
    '--eva-c-background': 'transparent',
    '--eva-surface': strong,
    '--eva-border': border,
    '--eva-c-border': border,
  })
  if (backdrop) {
    // The art shows around the panels and straight behind the chat, under its text backdrop.
    Object.assign(vars, {
      '--eva-chrome': 'transparent',
      '--relay-sidebar': panel,
      '--relay-sidebar-filter': filter,
      '--relay-pane-app': 'transparent',
      '--relay-page': panel,
      '--relay-page-filter': filter,
      // The tab strip, the footer and the chat header sit straight on the art.
      '--relay-strip': mix(colors.body, 0.55),
      '--relay-strip-filter': 'blur(12px) saturate(1.2)',
    })
    if (look.chatBackdrop.enabled) {
      vars['--relay-chat-tint'] = mix(colors.body, look.chatBackdrop.opacity)
      vars['--relay-chat-blur'] = `blur(${look.chatBackdrop.blur}px)`
    }
  } else {
    vars['--relay-pane-app'] = panel
    vars['--relay-pane-app-filter'] = filter
  }
  return vars
}

/** The look's attributes on its scope, for rules no token can express (decorations, labels). */
export function lookAttributes(look: ShellLook): Record<string, string | undefined> {
  const backdrop = look.background.kind !== 'none'
  return {
    'data-look-backdrop': backdrop ? look.background.kind : undefined,
    'data-look-surface': look.surface.style === 'glass' ? 'glass' : undefined,
    'data-look-chat-backdrop': backdrop && look.chatBackdrop.enabled ? 'on' : undefined,
    'data-look-labels': look.labels === 'mono' ? 'mono' : undefined,
    'data-look-hazard': look.decorations.hazardStripes ? 'on' : undefined,
    'data-look-brackets': look.decorations.cornerBrackets ? 'on' : undefined,
  }
}

/** Variables `applyLook` set on each element, so a change clears only its own (the shell root
 * also carries the layout's widths). */
const applied = new WeakMap<HTMLElement, string[]>()

/** Writes a look onto an element imperatively (the shell root): sets ours, clears the stale ones. */
export function applyLook(
  el: HTMLElement,
  look: ShellLook,
  scheme: ColorScheme,
  colors: SemanticColors,
): void {
  const vars = lookStyle(look, scheme, colors)
  for (const name of applied.get(el) ?? []) {
    if (!(name in vars)) el.style.removeProperty(name)
  }
  for (const [name, value] of Object.entries(vars)) el.style.setProperty(name, value)
  applied.set(el, Object.keys(vars))
  for (const [name, value] of Object.entries(lookAttributes(look))) {
    if (value === undefined) el.removeAttribute(name)
    else el.setAttribute(name, value)
  }
}

/** The picture the look shows, as a URL an <img> loads (local copies through relay-media). */
export function imageUrl(image: string): string | null {
  if (image.startsWith('still:')) return null
  return `relay-media://media/?src=${encodeURIComponent(image)}`
}
