import { describe, expect, it, vi } from 'vitest'

vi.mock('../ipc', () => ({ invoke: vi.fn(), on: () => () => {} }))

import type { Assistant } from '@evaos/contract'
import { advanceSeen, unreadOf } from './unread'

const agent = (id: string, replies: number[]): Assistant => ({
  id,
  title: id,
  scope: '',
  avatar: { style: 'notionists', seed: id },
  status: 'idle',
  background: 0,
  turn: false,
  tool: null,
  file: `/s/${id}.jsonl`,
  reply: null,
  replies,
})

describe('assistant unread', () => {
  it('starts with what a thread already said seen, then counts only newer replies', () => {
    const before = [agent('nova', [10, 20]), agent('iris', [])]
    const seen = advanceSeen({}, before, null)
    expect(seen).toEqual({ nova: 20, iris: 0 })
    const after = [agent('nova', [10, 20, 30, 40]), agent('iris', [50])]
    expect(after.map((a) => unreadOf(a, seen, null))).toEqual([2, 1])
    // Nothing new moves nothing.
    expect(advanceSeen(seen, after, null)).toBe(seen)
  })

  it('shows no count on the thread in front and clears it once Isaac looked', () => {
    const seen = { nova: 20, astra: 5 }
    const list = [agent('nova', [20, 30, 40]), agent('astra', [5, 6])]
    expect(unreadOf(list[0]!, seen, 'nova')).toBe(0)
    const looked = advanceSeen(seen, list, 'nova')
    expect(looked).toEqual({ nova: 40, astra: 5 })
    // Switched to Astra: Nova stays read, Astra's own count goes.
    expect(list.map((a) => unreadOf(a, looked, 'astra'))).toEqual([0, 0])
    expect(unreadOf(list[1]!, looked, null)).toBe(1)
  })
})
