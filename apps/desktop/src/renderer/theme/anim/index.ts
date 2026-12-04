import type { AnimSettings, SceneId, ShellLook } from '../look'
import { aurora } from './scenes/aurora'
import { creek } from './scenes/creek'
import { glyphMeadow } from './scenes/glyph-meadow'
import { glyphRain } from './scenes/glyph-rain'
import { koiPond } from './scenes/koi-pond'
import { nightSea } from './scenes/night-sea'
import { ripples } from './scenes/ripples'
import { topo } from './scenes/topo'
import type { AnimScene } from './types'

/**
 * The animated backgrounds (from work/relay-anim-bg): each one WebGL1 fragment shader over the
 * shared prelude, plus a little CPU state for some (koi flock, cursor ripples). They draw in the
 * look's palette, the theme's own colors by default, and quiet down behind the chat column.
 */

export const ANIM_SCENES: Record<SceneId, AnimScene> = {
  aurora,
  creek,
  'glyph-rain': glyphRain,
  'koi-pond': koiPond,
  'glyph-meadow': glyphMeadow,
  ripples,
  'night-sea': nightSea,
  topo,
}

/** The look's scene settings for drawing: the size kept within the scene's own range. */
export function animSettings(scene: AnimScene, anim: AnimSettings): AnimSettings {
  const [min, max] = scene.sizeRange
  return { ...anim, size: Math.min(max, Math.max(min, anim.size)) }
}

/** The look with `scene` picked: it starts from the scene's own defaults, keeping the palette. */
export function withScene(look: ShellLook, scene: SceneId): ShellLook {
  const anim = { ...ANIM_SCENES[scene].defaults, palette: look.background.anim.palette }
  return { ...look, background: { ...look.background, scene, anim } }
}
