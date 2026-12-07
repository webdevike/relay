import { describe, expect, it } from 'vitest'
import { BlockersFileSchema } from '@evaos/contract'
import { blockerRows, blockersCardId, blockersLine, isStandupTitle, rowView } from './blockers-card'

const FILE = BlockersFileSchema.parse({
  generatedAt: '2026-12-07T14:00:00.000Z',
  rows: [
    {
      key: 'ENG-7479',
      title: '[FE] [devices] Device flags',
      url: 'https://linear.app/ecard/issue/ENG-7479',
      flag: 'ecs-platform-client.devices (dev on, stage/prod off)',
      pr: null,
      shippedAt: null,
      why: "Needs Todd's API to land",
      blockers: [
        { key: 'ENG-7171', title: 'API', state: 'In Progress', owner: 'Todd' },
        { key: 'ENG-6910', title: 'Auth', state: 'Backlog', owner: null },
      ],
      move: { kind: 'dm', text: 'about ENG-7171 (In Progress)', who: 'Todd' },
    },
  ],
})

describe('blockers card', () => {
  it('matches SCRUM and standup meetings only', () => {
    for (const t of ['eCard SCRUM', 'Daily Standup', 'stand-up', 'scrum of scrums'])
      expect(isStandupTitle(t)).toBe(true)
    for (const t of ['Developer Sync', 'Teams call', '', null, undefined])
      expect(isStandupTitle(t)).toBe(false)
  })

  it('has its own id and header line', () => {
    expect(blockersCardId('abc')).toBe('blockers:abc')
    expect(blockersLine(3)).toBe('Blockers · 3')
  })

  it('formats a row: ticket key, the why phrase, and the first blocker as a link', () => {
    expect(rowView(FILE.rows[0]!)).toEqual({
      key: 'ENG-7479',
      url: 'https://linear.app/ecard/issue/ENG-7479',
      why: "Needs Todd's API to land",
      blocker: { key: 'ENG-7171', url: 'https://linear.app/ecard/issue/ENG-7171' },
    })
  })

  it('refuses a non-http url', () => {
    expect(rowView({ ...FILE.rows[0]!, url: 'javascript:alert(1)' }).url).toBeNull()
  })

  it('shows no card for a bad, missing or empty file', () => {
    expect(blockerRows(null)).toBeNull()
    expect(blockerRows(undefined)).toBeNull()
    expect(blockerRows({ ...FILE, rows: [] })).toBeNull()
    expect(BlockersFileSchema.safeParse({ rows: 'nope' }).success).toBe(false)
    expect(blockerRows(FILE)).toHaveLength(1)
  })
})
