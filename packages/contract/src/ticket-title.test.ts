import { describe, expect, it } from 'vitest'
import { layerTag, shortTitle } from './ticket-title'

describe('layerTag', () => {
  it('reads the first leading tag as written', () => {
    expect(layerTag('[FE] [card-lookup] Find a card by number')).toBe('FE')
    expect(layerTag('[BE] [card-lookup]')).toBe('BE')
    expect(layerTag('[design-system] Button sizes')).toBe('design-system')
  })

  it('has none without a leading tag', () => {
    expect(layerTag('Find a card by number')).toBeNull()
    expect(layerTag('Find [FE] later')).toBeNull()
    expect(layerTag('[] Empty')).toBeNull()
  })
})

describe('shortTitle', () => {
  it('strips the leading tags', () => {
    expect(shortTitle('[FE] [card-lookup] Find a card by number')).toBe('Find a card by number')
    expect(shortTitle('No tags here')).toBe('No tags here')
  })

  it('keeps a title that is only tags', () => {
    expect(shortTitle('[BE] [card-lookup]')).toBe('[BE] [card-lookup]')
  })
})
