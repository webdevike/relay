import { describe, expect, it } from 'vitest'
import { expandBubbles, messageBubbles } from './bubbles'
import { makeMessage } from './message'

const reply = (id: string, text: string, at?: number, streaming = false) => ({
  ...makeMessage(id, 'assistant', text),
  streaming,
  ...(at === undefined ? {} : { at }),
})

describe('expandBubbles', () => {
  it('leaves a list without bubbles as the very same list and rows', () => {
    const list = [
      makeMessage('u', 'user', 'Hi\n[[bubble]]\nthere'),
      reply('a', 'Ship it?\n[[replies: Yes | No]]', 5),
    ]
    expect(expandBubbles(list)).toBe(list)
  })

  it('makes a row per bubble with its own id, time and text, the question bubble asking', () => {
    const m = reply(
      'a1',
      'Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?\n[[replies: Yes | No]]',
      1000,
    )
    const rows = expandBubbles([makeMessage('u', 'user', 'go'), m])
    expect(rows.map((r) => [r.id, r.at, r.text, r.bubble])).toEqual([
      ['u', undefined, 'go', undefined],
      ['a1', 1000, 'Done with X.', { of: 'a1', index: 0, count: 3, asks: false }],
      ['a1~b1', 1001, 'Detail Y.', { of: 'a1', index: 1, count: 3, asks: false }],
      [
        'a1~b2',
        1002,
        'Ship it?\n[[replies: Yes | No]]',
        { of: 'a1', index: 2, count: 3, asks: true },
      ],
    ])
    // Cached per message: the same rows again, so memoized rows do not re-render.
    expect(messageBubbles(m)).toBe(messageBubbles(m))
  })

  it('gives the question to the bubble its token ends, else the last; a token-only bubble joins the one before', () => {
    const middle = expandBubbles([
      reply('a', 'Two.\n[[bubble]]\nFirst?\n[[replies: A | B]]\n[[bubble]]\nFYI.', 1),
    ])
    expect(middle.map((r) => r.bubble?.asks)).toEqual([false, true, false])
    const none = expandBubbles([reply('a', 'One.\n[[bubble]]\nTwo.', 1)])
    expect(none.map((r) => r.bubble?.asks)).toEqual([false, true])
    const alone = expandBubbles([
      reply('a', 'One.\n[[bubble]]\nTwo?\n[[bubble]]\n[[replies: A | B]]', 1),
    ])
    expect(alone.map((r) => [r.text, r.bubble?.asks])).toEqual([
      ['One.', false],
      ['Two?\n[[replies: A | B]]', true],
    ])
  })

  it('cuts pins and the details marker before splitting, and keeps a widget whole in its bubble', () => {
    const widget = '```openui\nroot = Text("a")\n[[bubble]]\n```'
    const rows = expandBubbles([
      reply(
        'a',
        `[[pin: Logs | /tmp/x.log]]\nSee logs.\n[[bubble]]\n[[pin: PR | https://x/1]]\n[[bubble]]\n${widget}`,
        1,
      ),
    ])
    expect(rows.map((r) => r.text)).toEqual(['See logs.', widget])
  })

  it('streams in the last bubble only, holds back a partial marker, and keys nothing before omp stamps it', () => {
    const rows = expandBubbles([reply('s', 'One.\n[[bubble]]\nTwo\n[[bub', undefined, true)])
    expect(rows.map((r) => [r.id, r.text, r.streaming, r.at])).toEqual([
      ['s', 'One.', false, undefined],
      ['s~b1', 'Two', true, undefined],
    ])
    expect(
      expandBubbles([reply('s', 'One\n[[bu', undefined, true)]).map((r) => [r.text, r.bubble]),
    ).toEqual([['One', undefined]])
  })

  it('drops a marker that splits nothing, without making bubbles', () => {
    expect(
      expandBubbles([reply('a', 'Only one.\n[[bubble]]\n', 3)]).map((r) => [
        r.id,
        r.text,
        r.bubble,
      ]),
    ).toEqual([['a', 'Only one.', undefined]])
  })
})
