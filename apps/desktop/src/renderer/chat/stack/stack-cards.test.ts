import { describe, expect, it } from 'vitest'
import type { OpenAsk } from '@evaos/contract'
import type { Dialog } from '@evaos/chat-core/message'
import { askDetail, stackCards, type StackSources } from './stack-cards'

const ask = (id: string, at: number, over: Partial<OpenAsk> = {}): OpenAsk => ({
  id,
  source: 'replies',
  label: `Label ${id}`,
  question: `Question ${id}?`,
  replies: [],
  at,
  ...over,
})
const blocked: Dialog = {
  kind: 'ask',
  id: 'ask:b1',
  questions: [{ id: 'q', question: 'Ship it?', options: [{ label: 'Yes' }], multi: false }],
}
const src = (over: Partial<StackSources> = {}): StackSources => ({
  dialog: null,
  asks: [],
  ...over,
})

describe('stackCards', () => {
  it('orders the blocking question first, then open asks oldest first', () => {
    const cards = stackCards(
      src({ dialog: blocked, asks: [ask('bbbbbbbb', 20), ask('aaaaaaaa', 10)] }),
    )
    expect(cards.map((c) => c.id)).toEqual(['dialog:ask:b1', 'ask:aaaaaaaa', 'ask:bbbbbbbb'])
    expect(cards[0]!.title).toBe('Ship it?')
    expect(cards[1]!.title).toBe('Label aaaaaaaa')
  })

  it('leaves out the open ask that mirrors the live dialog, and keeps it when the dialog is gone', () => {
    const mirror = ask('cccccccc', 5, { source: 'ask', askId: 'b1', sessionId: 's1' })
    const other = ask('dddddddd', 6, { source: 'ask', askId: 'zz' })
    expect(stackCards(src({ dialog: blocked, asks: [mirror, other] })).map((c) => c.id)).toEqual([
      'dialog:ask:b1',
      'ask:dddddddd',
    ])
    expect(stackCards(src({ asks: [mirror, other] })).map((c) => c.id)).toEqual([
      'ask:cccccccc',
      'ask:dddddddd',
    ])
  })

  it('no question and no open ask: no cards', () => {
    expect(stackCards(src())).toEqual([])
  })
})

describe('askDetail', () => {
  it('is the question when the label does not say it, with a session default after it', () => {
    expect(askDetail(ask('a', 1))).toBe('Question a?')
    expect(askDetail(ask('a', 1, { label: 'Same?', question: 'Same?' }))).toBeNull()
    expect(
      askDetail(
        ask('a', 1, {
          source: 'session',
          label: 'Golf: tee time?',
          question: 'Book 8am or 9am?',
          replies: ['8am', '9am'],
          default: '9am',
        }),
      ),
    ).toBe('Book 8am or 9am? Going with 9am unless you say otherwise.')
  })
})
