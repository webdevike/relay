import { describe, expect, it } from 'vitest'
import { AssistantPortraitSchema } from './assistants'

const FACE = { style: 'micah', seed: 'mint', colors: { paper: '#d0ebff', accent: '#0c8599' } }

describe('AssistantPortraitSchema', () => {
  it('takes a photo portrait and keeps its image beside the face older builds draw', () => {
    const photo = { ...FACE, image: '/assistant/avatar/mint/0123456789abcdef' }
    expect(AssistantPortraitSchema.parse(photo)).toEqual(photo)
    expect(AssistantPortraitSchema.parse({ ...FACE, image: '/Users/ike/Eva/a.png' }).image).toBe(
      '/Users/ike/Eva/a.png',
    )
  })

  it('still takes a drawn portrait and refuses an empty image or one with no face', () => {
    expect(AssistantPortraitSchema.parse(FACE)).toEqual(FACE)
    expect(AssistantPortraitSchema.safeParse({ ...FACE, image: '  ' }).success).toBe(false)
    expect(AssistantPortraitSchema.safeParse({ style: 'image', image: '/x.png' }).success).toBe(
      false,
    )
  })
})
