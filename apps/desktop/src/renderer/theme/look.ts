import {
  THEME_ACTIVITY_STYLES as ACTIVITY_STYLES,
  THEME_ANIM_DITHERS as ANIM_DITHERS,
  THEME_ANIM_PALETTES as ANIM_PALETTES,
  THEME_BACKGROUND_KINDS as BACKGROUND_KINDS,
  THEME_CHAT_LAYOUTS as CHAT_LAYOUTS,
  THEME_EFFECTS as EFFECTS,
  THEME_INPUT_STYLES as INPUT_STYLES,
  THEME_LABEL_STYLES as LABEL_STYLES,
  THEME_MOTION_LEVELS as MOTION_LEVELS,
  THEME_SCENES as SCENES,
  THEME_PANEL_LAYOUTS as PANEL_LAYOUTS,
  THEME_SPINNERS as SPINNERS,
  THEME_SURFACES as SURFACE_STYLES,
} from '@evaos/contract'
import type { ColorScheme, SemanticColors } from '@relay/widget-runtime/theme'
import { ANIM_SCENES } from './anim'
import { mixHex, readableToward, worstBacking } from './readable'
import { WALLPAPERS, wallpaperFor } from './wallpapers'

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
  aurora: 'Aurora',
  creek: 'Creek',
  'glyph-rain': 'Glyph rain',
  'koi-pond': 'Koi pond (glyphs)',
  'glyph-meadow': 'Glyph meadow',
  ripples: 'Cursor ripples',
  'night-sea': 'Night sea',
  topo: 'Topo halftone',
}

/**
 * Looks saved before the painted scenes were removed: each old scene (or its still) and where it
 * went, the picture of the same subject or the koi pond shader scene.
 */
const RETIRED: Record<
  string,
  { kind: 'image'; image: string } | { kind: 'scene'; scene: SceneId }
> = {
  forest: { kind: 'image', image: 'still:forest-glass' },
  mecha: { kind: 'image', image: 'still:mecha-hangar' },
  dusk: { kind: 'image', image: 'still:dusk-observatory' },
  koi: { kind: 'scene', scene: 'koi-pond' },
}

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
export type AnimPalette = (typeof ANIM_PALETTES)[number]
export type AnimDither = (typeof ANIM_DITHERS)[number]
/** A shader scene's settings (theme/anim): picking a scene resets all but the palette. */
export type AnimSettings = {
  /** Scene time per second, 0 (still) to 3. */
  speed: number
  /** How much goes on, 0 to 1. */
  density: number
  /** Pixel, glyph cell or dot size, px, within the scene's own range (2 to 28 overall). */
  size: number
  /** Palette colors used, 2 to 8. */
  levels: number
  palette: AnimPalette
  /** Dither threshold pattern, for the scenes that dither. */
  dither: AnimDither
  /** How much the motion quiets behind the chat column, 0 to 1. */
  calm: number
}

export type SurfaceStyle = (typeof SURFACE_STYLES)[number]
export type LabelStyle = (typeof LABEL_STYLES)[number]
export type ActivityStyle = (typeof ACTIVITY_STYLES)[number]
export type MotionLevel = (typeof MOTION_LEVELS)[number]
export type SpinnerStyle = (typeof SPINNERS)[number]
export type PanelLayout = (typeof PANEL_LAYOUTS)[number]
export type ChatLayout = (typeof CHAT_LAYOUTS)[number]
export type InputStyle = (typeof INPUT_STYLES)[number]

// A type alias, not an interface, so the config still fits the IPC contract's Record<string, unknown>.
export type ShellLook = {
  background: {
    kind: BackgroundKind
    /** `still:<id>` (a bundled picture, theme/wallpapers.ts) or the absolute path of a copy in Relay's app data. */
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
    /** A shader scene's settings. */
    anim: AnimSettings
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
  decorations: { hazardStripes: boolean }
  /**
   * How a reply's thinking and tool calls show: `relay` as always, or `tree` (one collapsible
   * summary over a tree of steps, chat/ActivityTree.tsx) with its options.
   */
  activity: { style: ActivityStyle; collapsed: boolean; detail: boolean; connectors: boolean }
  /** How much the shell moves (`relay` as always) and the working spinner. */
  motion: { level: MotionLevel; spinner: SpinnerStyle }
  /**
   * Panels `relay` (as always), `floating` (inset rounded cards, the background around them) or
   * `docked` (edge to edge); the chat on its pane's `card` or as `text` straight on the window.
   */
  layout: { panels: PanelLayout; chat: ChatLayout }
  /**
   * How the chat's composer draws (theme/input-styles.css): `relay` as always, `pill`, `minimal`,
   * `card` or `bracketed`. Only its presentation changes; its contents and behaviour never do.
   */
  input: { style: InputStyle }
}

export const defaultLook: ShellLook = {
  background: {
    kind: 'none',
    image: 'still:forest-glass',
    scene: 'aurora',
    motion: true,
    fit: 'cover',
    position: 'center',
    dim: 0.15,
    blur: 0,
    anim: {
      ...ANIM_SCENES.aurora.defaults,
      palette: 'theme',
    },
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
    // Frosted, not a slab: the art reads through; the readable wash keeps text legible on it.
    opacity: 0.45,
    blur: 18,
  },
  chatBackdrop: { enabled: true, blur: 24, opacity: 0.55 },
  labels: 'normal',
  decorations: { hazardStripes: false },
  activity: { style: 'relay', collapsed: true, detail: true, connectors: true },
  motion: { level: 'relay', spinner: 'relay' },
  layout: { panels: 'relay', chat: 'card' },
  input: { style: 'relay' },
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
  const activity = obj(v['activity'])
  const motion = obj(v['motion'])
  const layout = obj(v['layout'])
  const input = obj(v['input'])
  const colors = Array.isArray(dither['colors'])
    ? dither['colors'].filter((c): c is string => typeof c === 'string' && HEX.test(c)).slice(0, 8)
    : []
  // A look saved with a retired painted scene (or its still) takes that scene's replacement.
  const savedImage =
    typeof bg['image'] === 'string' && bg['image'] !== '' ? bg['image'] : d.background.image
  const fromImage = savedImage.startsWith('still:') ? RETIRED[savedImage.slice(6)] : undefined
  const fromScene = typeof bg['scene'] === 'string' ? RETIRED[bg['scene']] : undefined
  const savedKind = pick(BACKGROUND_KINDS, bg['kind'], d.background.kind)
  const moved = savedKind === 'image' ? fromImage : savedKind === 'scene' ? fromScene : undefined
  const kind = moved?.kind ?? savedKind
  const image =
    moved?.kind === 'image'
      ? moved.image
      : fromImage
        ? fromImage.kind === 'image'
          ? fromImage.image
          : d.background.image
        : savedImage
  const charset =
    typeof ascii['charset'] === 'string' && ascii['charset'].length >= 2
      ? [...ascii['charset']].slice(0, 32).join('')
      : d.effect.ascii.charset
  const scene =
    moved?.kind === 'scene'
      ? moved.scene
      : fromScene?.kind === 'scene'
        ? fromScene.scene
        : pick(SCENES, bg['scene'], d.background.scene)
  // A shader scene saved without its settings (or moved here from a retired one) starts from its
  // own defaults.
  const animBase = { ...ANIM_SCENES[scene].defaults, palette: d.background.anim.palette }
  const anim = obj(moved?.kind === 'scene' ? null : bg['anim'])
  const [sizeMin, sizeMax] = ANIM_SCENES[scene].sizeRange
  return {
    background: {
      kind,
      image,
      scene,
      motion: bool(bg['motion'], d.background.motion),
      fit: pick(BACKGROUND_FITS, bg['fit'], d.background.fit),
      position: pick(BACKGROUND_POSITIONS, bg['position'], d.background.position),
      dim: num(bg['dim'], 0, 0.9, d.background.dim),
      blur: num(bg['blur'], 0, 40, d.background.blur),
      anim: {
        speed: num(anim['speed'], 0, 3, animBase.speed),
        density: num(anim['density'], 0, 1, animBase.density),
        size: Math.round(num(anim['size'], sizeMin, sizeMax, animBase.size)),
        levels: Math.round(num(anim['levels'], 2, 8, animBase.levels)),
        palette: pick(ANIM_PALETTES, anim['palette'], animBase.palette),
        dither: pick(ANIM_DITHERS, anim['dither'], animBase.dither),
        calm: num(anim['calm'], 0, 1, animBase.calm),
      },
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
    },
    activity: {
      style: pick(ACTIVITY_STYLES, activity['style'], d.activity.style),
      collapsed: bool(activity['collapsed'], d.activity.collapsed),
      detail: bool(activity['detail'], d.activity.detail),
      connectors: bool(activity['connectors'], d.activity.connectors),
    },
    motion: {
      level: pick(MOTION_LEVELS, motion['level'], d.motion.level),
      spinner: pick(SPINNERS, motion['spinner'], d.motion.spinner),
    },
    layout: {
      panels: pick(PANEL_LAYOUTS, layout['panels'], d.layout.panels),
      chat: pick(CHAT_LAYOUTS, layout['chat'], d.layout.chat),
    },
    input: {
      // The composer's corner brackets were a decoration before input styles: a look saved with
      // them on and no input style draws them as the bracketed style.
      style: pick(
        INPUT_STYLES,
        input['style'],
        deco['cornerBrackets'] === true ? 'bracketed' : d.input.style,
      ),
    },
  }
}

/**
 * Motion tokens per level: `fast` (hovers, chevrons), `base` (enter, expand and collapse), the
 * easing, how far a row rises as it enters, and one turn of the spinner. They also re-point the
 * shell's own `--eva-dur-fast` / `--eva-dur-slide`. `relay` sets none (the shell as always).
 */
const MOTION: Record<Exclude<MotionLevel, 'relay'>, Record<string, string>> = {
  off: {
    '--relay-motion-fast': '0s',
    '--relay-motion-base': '0s',
    '--relay-motion-ease': 'linear',
    '--relay-motion-rise': '0px',
    '--relay-motion-spin': '0s',
    '--eva-dur-fast': '0s',
    '--eva-dur-slide': '0s',
  },
  subtle: {
    '--relay-motion-fast': '120ms',
    '--relay-motion-base': '180ms',
    '--relay-motion-ease': 'cubic-bezier(0.25, 1, 0.5, 1)',
    '--relay-motion-rise': '4px',
    '--relay-motion-spin': '1.2s',
    '--eva-dur-fast': '120ms',
    '--eva-dur-slide': '180ms',
  },
  full: {
    '--relay-motion-fast': '180ms',
    '--relay-motion-base': '280ms',
    '--relay-motion-ease': 'cubic-bezier(0.34, 1.36, 0.64, 1)',
    '--relay-motion-rise': '10px',
    '--relay-motion-spin': '0.9s',
    '--eva-dur-fast': '160ms',
    '--eva-dur-slide': '280ms',
  },
}

const mix = (color: string, amount: number): string =>
  amount >= 1 ? color : `color-mix(in srgb, ${color} ${Math.round(amount * 100)}%, transparent)`

/**
 * A surface over the art: `color` at `amount`, or at `--relay-need` when that is more. The art's
 * own dim stops short of washing the picture out (LookBackdrop); the surfaces words sit on make up
 * the rest of what the scheme's text needs, so they read and the art still shows around them.
 */
const over = (color: string, amount: number): string =>
  `color-mix(in srgb, ${color} calc(max(${amount}, var(--relay-need, 0)) * 100%), transparent)`

/** How far quiet text over art or glass leans toward the text color, per scheme. */
const QUIET_PULL: Record<ColorScheme, number> = { light: 0.6, dark: 0.3 }

/**
 * The quiet text (dimmed: labels, status, placeholders) of a look over art or glass: the scheme's
 * dimmed pulled toward its text. Relay's light dimmed reads at 3:1 even on white, so the art under
 * it could never be washed enough and every light surface frosted to its cap; pulled in, it reads
 * at 8:1 on the body and asks the surfaces for about half the wash, so the art shows through them.
 * The scheme's own dimmed without art or glass (the Default look stays Relay).
 */
export function quietText(look: ShellLook, scheme: ColorScheme, colors: SemanticColors): string {
  if (look.surface.style !== 'glass' && look.background.kind === 'none') return colors.dimmed
  return mixHex(colors.text, colors.dimmed, QUIET_PULL[scheme]) ?? colors.dimmed
}

/**
 * The look's tokens for one scope (the window's shell, or the editor's preview window). Empty for
 * the default look, so the shell keeps every value it had. The shell's CSS reads:
 * - `--relay-sidebar` (+ `-filter`): the sidebar's own panel over a background.
 * - `--relay-pane`: tool panes; `--relay-pane-app` the pane holding the chat (a clear tint on a
 *   glass card); `--relay-page` (+ `-filter`) a page in that pane when the pane itself is clear.
 * - `--relay-panel` / `--relay-panel-border`: floating panels (composer, cards over the composer).
 * - `--relay-row`: rows in the chat (user bubbles, worker chips); `--relay-tool-row` and
 *   `-radius` give tool calls a row of their own (its padding is in look.css).
 * - `--relay-filter`: backdrop filter for every glass surface.
 * - `--relay-chat-tint`, `--relay-chat-blur`: the chat's text backdrop.
 * - `--relay-footer`, `--relay-top-scrim`: the scrims under the footer's words and the tab strip.
 * - `--relay-accent-text`: accent words (links, waiting tags, the open nav row), contrast-checked.
 * - `--relay-need` (set by LookBackdrop, not here): the wash the art still owes the text, which
 *   the surfaces over it (`over` above) take up.
 * - `--relay-hazard`: the hazard stripe pattern.
 * - `--relay-motion-*` (MOTION above): durations, easing, rise and spinner turn for the motion
 *   level; read with today's values as fallback.
 * plus base tokens re-pointed inside the scope (`--eva-bg`, `--eva-chrome`, ...) so content that
 * painted the page color lets the art through.
 */
export function lookStyle(
  look: ShellLook,
  scheme: ColorScheme,
  colors: SemanticColors,
  accent: string,
  /** The theme's primary color name: Mantine's unfilled controls read `--mantine-color-<name>-*`. */
  primary: string,
): Record<string, string> {
  const vars: Record<string, string> = {}
  if (look.decorations.hazardStripes) {
    vars['--relay-hazard'] =
      `repeating-linear-gradient(-45deg, var(--mantine-primary-color-filled) 0 12px, #111 12px 24px)`
  }
  if (look.motion.level !== 'relay') Object.assign(vars, MOTION[look.motion.level])
  const backdrop = look.background.kind !== 'none'
  const glass = look.surface.style === 'glass'
  const text = look.layout.chat === 'text'
  if (glass) {
    const tint = look.surface.tint[scheme]
    const opacity = look.surface.opacity
    const panel = over(tint, opacity)
    const dark = scheme === 'dark'
    // Inside a glass panel nothing stacks another fill: inner surfaces are a faint wash of the
    // text color, and inner hairlines go (one hairline per surface, on the panel itself).
    const wash = `color-mix(in srgb, ${colors.text} ${dark ? 7 : 5}%, transparent)`
    Object.assign(vars, {
      '--relay-pane': panel,
      // The chat's card (and the docked sheet): a clear sheet of the tint at half the look's
      // opacity, unblurred, so the art shows sharp through it; the words get what the art still
      // needs from a feathered, blurred column behind them (look.css), only as much more as the
      // sheet's own tint leaves: 1 - (1 - need) / (1 - sheet).
      '--relay-pane-plain': mix(tint, opacity / 2),
      '--relay-card-column': `color-mix(in srgb, ${tint} calc(max(0, 1 - (1 - var(--relay-need, 0)) / ${(1 - opacity / 2).toFixed(3)}) * 100%), transparent)`,
      '--relay-panel': over(tint, Math.min(1, opacity + 0.15)),
      '--relay-panel-border': `color-mix(in srgb, ${colors.text} ${dark ? 14 : 12}%, transparent)`,
      // The chat header's line and its notch's outline (look.css): the hairline over the tint,
      // opaque, so strokes that meet never darken where they overlap.
      '--relay-notch-line': `color-mix(in srgb, ${colors.text} ${dark ? 14 : 12}%, ${tint})`,
      // Rows (bubbles, tool rows, chips): a darker translucent pill in dark, a wash in light.
      '--relay-row': dark
        ? mix(`color-mix(in srgb, #000 35%, ${tint})`, Math.min(1, opacity + 0.1))
        : `color-mix(in srgb, ${colors.text} 7%, ${mix(tint, opacity)})`,
      '--relay-tool-row': wash,
      '--relay-tool-radius': 'var(--eva-radius)',
      '--relay-filter':
        look.surface.blur > 0 ? `blur(${look.surface.blur}px) saturate(1.4)` : 'none',
      '--relay-wash': wash,
      // Activity connectors keep a line inside glass, where --eva-border goes transparent.
      '--relay-connector': `color-mix(in srgb, ${colors.text} ${dark ? 22 : 18}%, transparent)`,
      '--relay-sidebar': 'var(--relay-pane)',
      '--relay-sidebar-filter': 'var(--relay-filter)',
      '--eva-bg': 'transparent',
      '--eva-c-background': 'transparent',
      '--eva-surface': wash,
      '--eva-c-muted-background': wash,
      '--eva-c-tab-active-background': wash,
      '--eva-c-group_box-background': wash,
      '--eva-hover': `color-mix(in srgb, ${colors.text} 10%, transparent)`,
      '--eva-surface-2': `color-mix(in srgb, ${colors.text} 10%, transparent)`,
      '--eva-c-accent-background': `color-mix(in srgb, ${colors.text} 10%, transparent)`,
      '--eva-nav-active-bg':
        'color-mix(in srgb, var(--mantine-primary-color-filled) 24%, transparent)',
      '--eva-border': 'var(--relay-panel-border)',
      '--eva-c-border': 'var(--relay-panel-border)',
      '--mantine-color-body': 'transparent',
      '--mantine-color-default': wash,
    })
  }
  if (backdrop) {
    // The art shows behind the window: the chrome lets it through and every panel draws its own
    // fill (glass, or the solid surface colors), so nothing hides it but the panels themselves.
    Object.assign(vars, {
      '--eva-chrome': 'transparent',
      // The footer's scrim (look.css): its words stay readable over the art, light ones fully;
      // the tab strip's (a lighter fall from the top edge, so the art starts right under it).
      '--relay-footer': over(colors.body, scheme === 'light' ? 0.85 : 0.6),
      '--relay-top-scrim': over(colors.body, 0.6),
    })
    if (scheme === 'light') {
      // The footer's usage warnings: yellow and red text read at 3:1 at best on white; pulled
      // toward the text, they read on the scrim.
      vars['--relay-warn-ink'] =
        `color-mix(in srgb, var(--mantine-color-yellow-9) 60%, ${colors.text})`
      vars['--relay-danger-ink'] =
        `color-mix(in srgb, var(--mantine-color-red-8) 75%, ${colors.text})`
    }
    if (!glass) {
      // Solid panels over the art: the surface colors as they are, opaque.
      vars['--relay-sidebar'] = colors.surface
      vars['--relay-pane'] = colors.body
      vars['--relay-panel-border'] = colors.border
    }
    if (text && look.chatBackdrop.enabled) {
      // Tinted like the glass (a light look's rose or mint, not plain white) when there is glass.
      const tint = glass ? look.surface.tint[scheme] : colors.body
      vars['--relay-chat-tint'] = over(tint, look.chatBackdrop.opacity)
      vars['--relay-chat-blur'] = `blur(${look.chatBackdrop.blur}px)`
    }
  }
  // A page in the chat's pane (Board, Jobs, Settings ...) under glass: the chat card's clear tint
  // plus only what the art still needs (--relay-need), blurred like the glass; not the panels' frost
  // floor, so a page shows the art as the chat beside it does.
  const page = glass
    ? over(look.surface.tint[scheme], look.surface.opacity / 2)
    : backdrop
      ? 'var(--relay-pane)'
      : colors.body
  if (text) {
    // The chat's pane is clear (its words sit on the window); a page shown there brings a panel.
    // With neither art nor glass the window is its chrome color, where dimmed words fall under
    // 4.5:1: the pane keeps its own fill and loses only its frame (look.css).
    Object.assign(vars, {
      '--relay-page': page,
      '--relay-page-filter': 'var(--relay-filter, none)',
    })
    if (glass || backdrop) vars['--relay-pane-app'] = 'transparent'
  } else if (glass) {
    // The card is a clear tint (the words' column carries the rest); a page shown there brings
    // its own, as on the clear Text pane.
    vars['--relay-pane-app'] = 'var(--relay-pane-plain)'
    vars['--relay-page'] = page
    vars['--relay-page-filter'] = 'var(--relay-filter)'
  } else if (backdrop) {
    vars['--relay-pane-app'] = colors.body
  }
  if (glass || backdrop) {
    // Accent words (links, "Waiting on you", the open nav row) over art or glass: the accent pulled
    // toward the text color just enough to read on the panel, on the worst the washed art may show
    // through it (as close to the text as dimmed text allows), and on the open nav row's accent
    // wash over either; placeholders as dimmed as other quiet text.
    const base = glass ? look.surface.tint[scheme] : colors.body
    const quiet = quietText(look, scheme, colors)
    const worst = worstBacking(colors.body, colors.text, quiet) ?? base
    const accentText =
      readableToward(accent, colors.text, [
        [colors.body, 5],
        [base, 5],
        [worst, 5],
        [mixHex(accent, base, 0.24) ?? base, 5],
        [mixHex(accent, worst, 0.24) ?? worst, 4.6],
      ]) ?? `color-mix(in srgb, var(--mantine-primary-color-filled) 55%, ${colors.text})`
    vars['--relay-accent-text'] = accentText
    vars['--mantine-color-anchor'] = accentText
    Object.assign(vars, quietMarks(look, scheme, colors))
    if (glass) vars['--eva-nav-active-fg'] = accentText
    Object.assign(vars, accentMarks(look, scheme, colors, accent, primary))
  }
  return vars
}

/**
 * The quiet text of a look over art or glass (quietText) on every name the shell and Mantine read
 * it by; empty otherwise. The theme editor's draft scope sets them over its own variables too.
 */
export function quietMarks(
  look: ShellLook,
  scheme: ColorScheme,
  colors: SemanticColors,
): Record<string, string> {
  if (look.surface.style !== 'glass' && look.background.kind === 'none') return {}
  const quiet = quietText(look, scheme, colors)
  return {
    '--mantine-color-placeholder': quiet,
    '--mantine-color-dimmed': quiet,
    '--eva-c-muted-foreground': quiet,
    '--eva-c-tab-foreground': quiet,
    '--eva-text-dim': quiet,
  }
}

/**
 * A look over art or glass in a light scheme: Mantine's unfilled accent controls (outline, light,
 * subtle, transparent: the scheme toggle, Undo, sample buttons) draw in
 * --mantine-color-<primary>-outline / -light-color, the filled shade itself. Those two become the
 * accent where it reads on the body, the panel and the worst washed art (4.5:1, as words), else
 * the accent pulled toward the text just enough. Empty otherwise. The theme editor's draft scope
 * sets them over its own Mantine variables too.
 */
export function accentMarks(
  look: ShellLook,
  scheme: ColorScheme,
  colors: SemanticColors,
  accent: string,
  primary: string,
): Record<string, string> {
  const glass = look.surface.style === 'glass'
  if (scheme !== 'light' || (!glass && look.background.kind === 'none')) return {}
  const base = glass ? look.surface.tint[scheme] : colors.body
  const worst = worstBacking(colors.body, colors.text, quietText(look, scheme, colors)) ?? base
  const mark = readableToward(
    accent,
    colors.text,
    [
      [colors.body, 4.5],
      [base, 4.5],
      [worst, 4.5],
    ],
    1,
  )
  if (mark === null) return {}
  return {
    [`--mantine-color-${primary}-outline`]: mark,
    [`--mantine-color-${primary}-light-color`]: mark,
  }
}

/**
 * Every --relay-* token a look can set, cleared (`initial`: each reader's fallback applies). A look
 * scope nested in the window (the editor's preview) starts from these, so the window's tokens
 * never reach a preview whose own look leaves them unset.
 */
export function clearedLookVars(
  scheme: ColorScheme,
  colors: SemanticColors,
): Record<string, string> {
  const all: ShellLook = {
    ...defaultLook,
    background: { ...defaultLook.background, kind: 'scene' },
    surface: { ...defaultLook.surface, style: 'glass' },
    decorations: { hazardStripes: true },
    motion: { level: 'full', spinner: 'dots' },
  }
  // Any accent: only the names matter here.
  const names = new Set([
    '--relay-need',
    ...Object.keys(
      lookStyle(
        { ...all, layout: { panels: 'floating', chat: 'text' } },
        scheme,
        colors,
        '#888888',
        'gray',
      ),
    ),
    ...Object.keys(
      lookStyle(
        { ...all, layout: { panels: 'floating', chat: 'card' } },
        scheme,
        colors,
        '#888888',
        'gray',
      ),
    ),
  ])
  return Object.fromEntries(
    [...names].filter((n) => n.startsWith('--relay-')).map((n) => [n, 'initial']),
  )
}

/** The look's attributes on its scope, for rules no token can express (layout, decorations). */
export function lookAttributes(look: ShellLook): Record<string, string | undefined> {
  const backdrop = look.background.kind !== 'none'
  const text = look.layout.chat === 'text'
  return {
    'data-look-backdrop': backdrop ? look.background.kind : undefined,
    'data-look-surface': look.surface.style === 'glass' ? 'glass' : undefined,
    'data-look-panels': look.layout.panels === 'relay' ? undefined : look.layout.panels,
    'data-look-chat': text ? 'text' : undefined,
    'data-look-chat-backdrop': backdrop && text && look.chatBackdrop.enabled ? 'on' : undefined,
    'data-look-labels': look.labels === 'mono' ? 'mono' : undefined,
    'data-look-hazard': look.decorations.hazardStripes ? 'on' : undefined,
    'data-look-input': look.input.style === 'relay' ? undefined : look.input.style,
    'data-look-motion': look.motion.level === 'relay' ? undefined : look.motion.level,
    // Marks the element a look scope (look.css): its rules stop at a nested scope (the editor's
    // preview window), so each draws only its own look.
    'data-look-scope': '',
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
  accent: string,
  primary: string,
): void {
  const vars = lookStyle(look, scheme, colors, accent, primary)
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

/**
 * The picture the look shows under a scheme, as a URL an <img> loads: a bundled picture from the
 * app (its day under a light scheme when it ships one), his own copies through relay-media. Null
 * for a bundled id that no longer ships.
 */
export function imageUrl(image: string, scheme: ColorScheme): string | null {
  if (!image.startsWith('still:')) return `relay-media://media/?src=${encodeURIComponent(image)}`
  const wallpaper = WALLPAPERS.find((s) => s.value === image)
  return wallpaper ? wallpaperFor(wallpaper, scheme).url : null
}
