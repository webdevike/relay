import type { THEME_ANIM_SCENES } from '@evaos/contract'
import type { AnimSettings } from '../look'

export type AnimSceneId = (typeof THEME_ANIM_SCENES)[number]

/** A scene's own starting values, set when it is picked (the palette stays as he chose it). */
export type AnimDefaults = Omit<AnimSettings, 'palette'>

/** What a scene's CPU side sees each frame. Lengths in CSS px of the backdrop. */
export interface AnimState {
  /** Scene time, s (speed applied). */
  t: number
  /** This frame's step of scene time, s. */
  dt: number
  w: number
  h: number
  /** Buffer pixels per CSS pixel. */
  dpr: number
  /** The chat column's centre and half width (with a little air). */
  colX: number
  colHalf: number
  params: AnimSettings
}

/** Every uniform the prelude declares, one object per backdrop, written in place each frame. */
export interface AnimUniforms {
  u_res: Float32Array
  u_time: number
  u_dpr: number
  u_pixel: number
  u_cell: number
  u_density: number
  u_levels: number
  u_pal: Float32Array
  u_dmode: number
  u_glyphs: number
  u_col: Float32Array
  u_calm: number
  u_rip: Float32Array
  u_obj: Float32Array
  u_obj2: Float32Array
}

/** A scene's CPU state for one backdrop (koi flock, ripples): stepped, poked, then uploaded. */
export interface AnimLive {
  step?(st: AnimState): void
  /** A pointer move at (x, y), CSS px of the backdrop. */
  pointer?(st: AnimState, x: number, y: number): void
  uniforms(st: AnimState, u: AnimUniforms): void
}

export interface AnimScene {
  id: AnimSceneId
  /** The size control's label and range, px. */
  sizeLabel: string
  sizeRange: readonly [number, number]
  /** Draws through the dither (so the dither pattern applies). */
  dither: boolean
  /** One shader pixel per art pixel, upscaled with image-rendering: pixelated. */
  lowres: boolean
  /** Glyphs for the atlas, light to dense. */
  charset?: string
  defaults: AnimDefaults
  /** The scene's fragment shader after the prelude: its helpers and `main()`. */
  frag: string
  live?(st: AnimState): AnimLive
}
