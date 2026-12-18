import { describe, expect, it } from 'vitest'
import { shortTitle } from './ticket-title'

describe('shortTitle', () => {
  it('strips the leading tags', () => {
    expect(shortTitle('[FE] [card-lookup] Find a card by number')).toBe('Find a card by number')
    expect(shortTitle('No tags here')).toBe('No tags here')
  })

  it('keeps a title that is only tags', () => {
    expect(shortTitle('[BE] [card-lookup]')).toBe('[BE] [card-lookup]')
  })
})
