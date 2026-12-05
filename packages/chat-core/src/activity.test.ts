import { describe, expect, it } from 'vitest'
import { ActivityItem, WORKER_LINGER_MS, activitySections, chipRuns } from './activity'

const NOW = new Date(2026, 10, 4, 14, 0).getTime()

function item(over: Partial<ActivityItem> & Pick<ActivityItem, 'id'>): ActivityItem {
  return {
    kind: 'session',
    owner: 'assistant:nova',
    title: over.id,
    status: 'working',
    intent: '',
    startedAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    open: { to: 'chat', thread: `session:${over.id}`, session: over.id },
    ...over,
  }
}

describe('activitySections', () => {
  const rows = [
    item({
      id: 'ask',
      owner: 'assistant:astra',
      status: 'waiting',
      intent: 'Which branch?',
      updatedAt: NOW - 5000,
    }),
    item({ id: 'ask-older', owner: 'session:x', status: 'waiting', updatedAt: NOW - 9000 }),
    item({ id: 'ask-nova', status: 'waiting', updatedAt: NOW - 7000 }),
    item({
      id: 'mine',
      kind: 'harness',
      open: { to: 'terminal', pane: 'w1:p3' },
      startedAt: NOW - 1000,
    }),
    item({ id: 'canvas', kind: 'canvas', open: { to: 'canvas', slug: 'roadmap' } }),
    item({ id: 'helper', kind: 'helper', open: { to: 'subagent', file: '/s/h.jsonl', name: 'h' } }),
    item({
      id: 'other-helper',
      kind: 'helper',
      owner: 'assistant:astra',
      open: { to: 'subagent', file: '/s/o.jsonl', name: 'o' },
    }),
    item({ id: 'polaris', owner: 'assistant:polaris' }),
    item({ id: 'loose', owner: 'other', kind: 'harness', open: { to: 'terminal', pane: 'w1:p9' } }),
    item({ id: 'self', open: { to: 'chat', thread: 'assistant:nova' } }),
    item({ id: 'done-today', status: 'done', updatedAt: NOW - 3_600_000 }),
    item({ id: 'done-yesterday', status: 'done', updatedAt: NOW - 30 * 3_600_000 }),
    item({ id: 'failed-today', status: 'failed', updatedAt: NOW - 600_000 }),
  ]

  it("pins what waits on Isaac on top, oldest ask first, only this thread's own", () => {
    expect(activitySections(rows, 'assistant:nova', NOW).waiting.map((i) => i.id)).toEqual([
      'ask-nova',
    ])
    expect(activitySections(rows, 'assistant:astra', NOW).waiting.map((i) => i.id)).toEqual(['ask'])
  })

  it("lists this thread's own work (newest first) without its helpers, which the Artifacts rows draw, and without itself", () => {
    const s = activitySections(rows, 'assistant:nova', NOW)
    expect(s.mine.map((i) => i.id)).toEqual(['mine', 'canvas'])
  })

  it("has no other owner's work or groups on an owner's page", () => {
    const s = activitySections(rows, 'assistant:nova', NOW, ['assistant:astra'])
    expect(s.others).toEqual([])
    const chat = activitySections(rows, 'session:x', NOW)
    expect(chat.waiting.map((i) => i.id)).toEqual(['ask-older'])
    expect(chat.mine).toEqual([])
    expect(chat.others).toEqual([])
  })

  it('without an owner lists everything: every ask, the owners grouped, assistants first in the order given, loose ones last', () => {
    const s = activitySections(rows, null, NOW, [
      'assistant:nova',
      'assistant:astra',
      'assistant:polaris',
    ])
    expect(s.waiting.map((i) => i.id)).toEqual(['ask-older', 'ask-nova', 'ask'])
    expect(s.mine).toEqual([])
    expect(s.others.map((g) => [g.owner, g.items.map((i) => i.id)])).toEqual([
      ['assistant:nova', ['mine', 'canvas', 'helper', 'self']],
      ['assistant:astra', ['other-helper']],
      ['assistant:polaris', ['polaris']],
      ['other', ['loose']],
    ])
  })

  it('collapses what finished today under this thread, newest first, and drops yesterday', () => {
    expect(activitySections(rows, 'assistant:nova', NOW).earlier.map((i) => i.id)).toEqual([
      'failed-today',
      'done-today',
    ])
  })
})

describe('chipRuns', () => {
  it('is every run the thread owns (helpers included), oldest first, ended ones only while they linger, never itself', () => {
    const helper = (id: string, over: Partial<ActivityItem>): ActivityItem =>
      item({
        id,
        kind: 'helper',
        open: { to: 'subagent', file: `/s/${id}.jsonl`, name: id },
        ...over,
      })
    const list = [
      item({ id: 'worker', startedAt: NOW - 50_000 }),
      helper('helper', { startedAt: NOW - 90_000 }),
      helper('nested-done', { status: 'done', updatedAt: NOW - WORKER_LINGER_MS + 1000 }),
      helper('stale-failed', { status: 'failed', updatedAt: NOW - WORKER_LINGER_MS - 1000 }),
      item({
        id: 'room',
        kind: 'canvas',
        open: { to: 'canvas', slug: 'plan' },
        startedAt: NOW - 10_000,
      }),
      item({ id: 'astra', owner: 'assistant:astra' }),
      item({ id: 'self', open: { to: 'chat', thread: 'assistant:nova' } }),
    ]
    expect(chipRuns(list, 'assistant:nova', NOW).map((i) => i.id)).toEqual([
      'helper',
      'nested-done',
      'worker',
      'room',
    ])
    expect(chipRuns(list, null, NOW)).toEqual([])
  })
})
