import { describe, expect, it } from 'vitest'
import type { ChatList, ChatRow } from '@evaos/contract'
import { ChatFeed } from './chat-feed'

const NOW = 10 * 86_400_000

const row = (id: string, extra: Partial<ChatRow> = {}): ChatRow => ({
  id,
  file: `/s/${id}.jsonl`,
  title: id,
  mtimeMs: NOW - 1000,
  archived: false,
  pinned: false,
  running: false,
  status: null,
  agent: 'Eva',
  workedIn: null,
  work: null,
  model: null,
  jobs: 0,
  failed: false,
  returnedMs: NOW - 1000,
  openedMs: null,
  keptMs: null,
  snoozedUntilMs: null,
  wokeMs: null,
  startedMs: null,
  owner: null,
  ...extra,
})

const list = (rows: ChatRow[]): ChatList => ({
  rows,
  prefs: {
    chat_categories: [],
    chat_group_order: [],
    chat_assignments: {},
    collapsed_groups: [],
    chat_agent: 'Eva',
  },
  error: null,
})

describe('ChatFeed', () => {
  it('holds live chats and only the newest page of settled ones; counts every chat', () => {
    const settled = Array.from({ length: 5 }, (_, i) =>
      row(`old${i}`, { archived: true, returnedMs: NOW - 10_000 * (i + 1) }),
    )
    const all = list([
      row('open'),
      row('pinnedOld', { archived: true, pinned: true }),
      row('waiting', { archived: true, status: 'has-question' }),
      row('tab', { archived: true }),
      row('closedLong', { owner: { agent: 'astra', closed: true }, mtimeMs: NOW - 2 * 86_400_000 }),
      row('closedNow', { owner: { agent: 'astra', closed: true } }),
      row('erenOld', { archived: true, agent: 'Eren' }),
      ...settled,
    ])
    const feed = new ChatFeed({ paneFiles: () => [], now: () => NOW })
    const v = feed.view(all, { archived: 2, keep: ['/s/tab.jsonl'] })
    expect(v.rows.map((r) => r.id).sort()).toEqual(
      ['closedNow', 'old0', 'old1', 'open', 'pinnedOld', 'tab', 'waiting'].sort(),
    )
    expect(v.counts.archived).toEqual({ Eva: 8, Eren: 1 })
    expect(v.counts.agents).toEqual({ Eva: 9, Eren: 1 })
  })

  it('patches only what changed in the view and nothing when nothing did', () => {
    const feed = new ChatFeed({ paneFiles: () => [], now: () => NOW })
    const v = feed.view(list([row('a'), row('b')]), {})
    expect(feed.patch(list([row('a'), row('b')]))).toBeNull()
    const p = feed.patch(list([row('a', { title: 'A2' }), row('c')]))
    expect(p).toMatchObject({ base: v.version, version: v.version + 1, removed: ['b'] })
    expect(p!.upserts.map((r) => r.id)).toEqual(['a', 'c'])
    // Still two chats of Eva's: the counts stay out of the patch.
    expect(p!.counts).toBeNull()
  })
})
