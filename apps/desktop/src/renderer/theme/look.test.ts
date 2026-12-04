import { describe, expect, it } from 'vitest'
import { ANIM_SCENES } from './anim'
import { parseLook } from './look'

// Looks saved before the painted scenes were removed load with each scene's replacement.
describe('parseLook: retired painted scenes', () => {
  it('moves a painted scene background to its bundled picture', () => {
    const bg = parseLook({
      background: { kind: 'scene', scene: 'mecha', image: 'still:mecha' },
    }).background
    expect(bg).toMatchObject({ kind: 'image', image: 'still:mecha-hangar' })
    expect(bg.scene).toBe('aurora')
  })

  it('moves the koi scene and its still to the koi pond shader scene with its own settings', () => {
    const fromScene = parseLook({
      background: { kind: 'scene', scene: 'koi', anim: { speed: 3, size: 99 } },
    }).background
    expect(fromScene).toMatchObject({ kind: 'scene', scene: 'koi-pond' })
    expect(fromScene.anim.speed).toBe(ANIM_SCENES['koi-pond'].defaults.speed)
    const fromStill = parseLook({ background: { kind: 'image', image: 'still:koi' } }).background
    expect(fromStill).toMatchObject({ kind: 'scene', scene: 'koi-pond' })
  })

  it('repairs retired values a hidden background keeps', () => {
    const bg = parseLook({
      background: { kind: 'none', scene: 'dusk', image: 'still:forest' },
    }).background
    expect(bg).toMatchObject({ kind: 'none', image: 'still:forest-glass', scene: 'aurora' })
  })

  it('keeps his own picture and a shader scene as they are', () => {
    expect(parseLook({ background: { kind: 'image', image: '/x/a.png' } }).background.image).toBe(
      '/x/a.png',
    )
    expect(parseLook({ background: { kind: 'scene', scene: 'topo' } }).background.scene).toBe(
      'topo',
    )
  })
})
