import { describe, expect, it } from 'vitest'
import type { OpenAsk } from '@evaos/contract'
import type { Dialog } from '@evaos/chat-core/message'
import { askHead, defaultNote, stackCards, type StackSources } from './stack-cards'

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

describe('askHead and defaultNote', () => {
  it('heads the card with a label that adds words, never with the question again', () => {
    expect(askHead(ask('a', 1), 'Waiting on you')).toBe('Label a')
    expect(askHead(ask('a', 1, { label: 'Same?', question: 'Same?' }), 'Waiting on you')).toBe(
      'Waiting on you',
    )
    expect(
      askHead(
        ask('a', 1, { label: 'Ship the…', question: 'Ship the wallet PR?' }),
        'Waiting on you',
      ),
    ).toBe('Waiting on you')
  })

  it("names a session's default only when it is one of its answers", () => {
    const session = ask('a', 1, { source: 'session', replies: ['8am', '9am'], default: '9am' })
    expect(defaultNote(session)).toBe('Going with 9am unless you say otherwise.')
    expect(defaultNote({ ...session, default: '10am' })).toBeNull()
  })
})
