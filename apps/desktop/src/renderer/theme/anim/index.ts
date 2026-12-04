import { THEME_ANIM_SCENES } from '@evaos/contract'
import type { AnimSettings, SceneId, ShellLook } from '../look'
import { aurora } from './scenes/aurora'
import { creek } from './scenes/creek'
import { glyphMeadow } from './scenes/glyph-meadow'
import { glyphRain } from './scenes/glyph-rain'
import { koiPond } from './scenes/koi-pond'
import { nightSea } from './scenes/night-sea'
import { ripples } from './scenes/ripples'
import { topo } from './scenes/topo'
import type { AnimScene, AnimSceneId } from './types'

/**
 * The animated backgrounds (from work/relay-anim-bg): each one WebGL1 fragment shader over the
 * shared prelude, plus a little CPU state for some (koi flock, cursor ripples). They draw in the
 * look's palette, the theme's own colors by default, and quiet down behind the chat column.
 */

export const ANIM_SCENES: Record<AnimSceneId, AnimScene> = {
  aurora,
  creek,
  'glyph-rain': glyphRain,
  'koi-pond': koiPond,
  'glyph-meadow': glyphMeadow,
  ripples,
  'night-sea': nightSea,
  topo,
}

export function isAnimScene(id: SceneId): id is AnimSceneId {
  return (THEME_ANIM_SCENES as readonly string[]).includes(id)
}

/** The look's scene settings for drawing: the size kept within the scene's own range. */
export function animSettings(scene: AnimScene, anim: AnimSettings): AnimSettings {
  const [min, max] = scene.sizeRange
  return { ...anim, size: Math.min(max, Math.max(min, anim.size)) }
}

/** The look with `scene` picked: a shader scene starts from its own defaults, keeping the palette. */
export function withScene(look: ShellLook, scene: SceneId): ShellLook {
  const background = { ...look.background, scene }
  if (isAnimScene(scene)) {
    background.anim = { ...ANIM_SCENES[scene].defaults, palette: look.background.anim.palette }
  }
  return { ...look, background }
}
