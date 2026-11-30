import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseLocalAnnotations, useLocalAnnotations } from './local-annotations'

const SCOPE = 'example:TEST-1#description'
const KEY = `eva-inline-notes:v1:${SCOPE}`
const legacy = {
  local: true,
  root: {
    id: 'local-old',
    body: 'Earlier note',
    quotedText: 'the quote',
    anchor: { prefix: 'before', suffix: 'after' },
    resolvedAt: null,
  },
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.removeItem(KEY)
})

describe('local annotation storage', () => {
  it('loads an existing root with unknown original time and skips corrupt records and replies', () => {
    expect(parseLocalAnnotations('{broken')).toEqual([])
    expect(parseLocalAnnotations(JSON.stringify({ root: legacy.root }))).toEqual([])
    const [thread] = parseLocalAnnotations(
      JSON.stringify([
        null,
        { local: true, root: { ...legacy.root, anchor: null } },
        {
          ...legacy,
          replies: [
            { id: 'local-reply', body: 'Saved reply', reactions: false },
            false,
            { id: 'local-reply', body: 'Duplicate' },
          ],
        },
      ]),
    )
    expect(thread).toEqual({
      local: true,
      root: { ...legacy.root, author: 'You', at: null, editedAt: null, reactions: [] },
      replies: [
        {
          id: 'local-reply',
          body: 'Saved reply',
          author: 'You',
          at: null,
          editedAt: null,
          reactions: [],
        },
      ],
    })
  })

  it('persists attributed local edits, reactions, replies and resolution without losing legacy anchor fields', () => {
    localStorage.setItem(KEY, JSON.stringify([legacy]))
    const view = renderHook(() => useLocalAnnotations(SCOPE, 'Local Viewer'))
    act(() => view.result.current.reply('local-old', 'My reply'))
    const reply = view.result.current.notes[0]?.replies[0]
    expect(reply?.author).toBe('Local Viewer')
    act(() => {
      view.result.current.edit('local-old', reply!.id, 'New words')
      view.result.current.react('local-old', reply!.id, 'rocket', true)
      view.result.current.resolve('local-old', true)
    })
    expect(() => view.result.current.reply('local-old', 'Not until reopened')).toThrow('Reopen')
    view.unmount()
    const reopened = renderHook(() => useLocalAnnotations(SCOPE, 'Local Viewer'))
    expect(reopened.result.current.notes[0]).toMatchObject({
      root: { ...legacy.root, resolvedAt: expect.any(Number) },
      replies: [
        {
          body: 'New words',
          author: 'Local Viewer',
          reactions: ['rocket'],
          editedAt: expect.any(Number),
        },
      ],
    })
    act(() => reopened.result.current.resolve('local-old', false))
    expect(reopened.result.current.notes[0]?.root.resolvedAt).toBeNull()
  })

  it('does not display a change as saved when persistence fails', () => {
    localStorage.setItem(KEY, JSON.stringify([legacy]))
    const { result } = renderHook(() => useLocalAnnotations(SCOPE, 'Local Viewer'))
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('Storage denied')
    })
    expect(() => result.current.reply('local-old', 'Not saved')).toThrow('Storage denied')
    expect(result.current.notes[0]?.replies).toEqual([])
  })
})
