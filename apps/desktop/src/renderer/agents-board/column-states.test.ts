import { describe, expect, it } from 'vitest'
import { targetState, type TeamState } from './column-states'

const S = (id: string, name: string, type: string, position: number): TeamState => ({
  id,
  name,
  type,
  position,
})
/** eCard's ENG workflow as the host syncs it (positions as Linear has them). */
const ENG: TeamState[] = [
  S('design', 'Design Review', 'started', -1001.47),
  S('triage', 'Triage', 'triage', 0),
  S('backlog', 'Backlog', 'backlog', 0),
  S('todo', 'Todo', 'unstarted', 1),
  S('progress', 'In Progress', 'started', 2),
  S('done', 'Done', 'completed', 3),
  S('canceled', 'Canceled', 'canceled', 4),
  S('review', 'In Review', 'started', 1002),
  S('qa', 'In QA', 'started', 1088.69),
  S('approval', 'Approval Required', 'started', 2022.16),
  S('parking', 'Parking Lot', 'backlog', 2963.84),
]

describe('targetState', () => {
  it('writes the state each column is named after', () => {
    const name = (c: Parameters<typeof targetState>[0]) => {
      const t = targetState(c, ENG, 'triage')
      return t.kind === 'state' ? t.name : t.kind
    }
    expect(name('backlog')).toBe('Backlog')
    expect(name('todo')).toBe('Todo')
    expect(name('progress')).toBe('In Progress')
    expect(name('review')).toBe('In Review')
    expect(name('qa')).toBe('In QA')
    expect(name('done')).toBe('Done')
  })

  it('falls back to the one state a column holds, else asks or says none', () => {
    const custom = [
      S('a', 'Ready', 'unstarted', 1),
      S('b', 'Doing', 'started', 2),
      S('c', 'Shipped', 'completed', 3),
    ]
    expect(targetState('todo', custom, 'x')).toMatchObject({ kind: 'state', id: 'a' })
    expect(targetState('progress', custom, 'x')).toMatchObject({ kind: 'state', id: 'b' })
    expect(targetState('done', custom, 'x')).toMatchObject({ kind: 'state', id: 'c' })
    const two = [...custom, S('d', 'Building', 'started', 4)]
    expect(targetState('progress', two, 'x')).toEqual({
      kind: 'ambiguous',
      options: [S('b', 'Doing', 'started', 2), S('d', 'Building', 'started', 4)],
    })
    expect(targetState('qa', custom, 'x')).toEqual({
      kind: 'none',
      message: 'No Linear state goes in In QA for this team',
    })
  })

  it('writes nothing when the card is already in that state', () => {
    expect(targetState('progress', ENG, 'progress')).toEqual({
      kind: 'none',
      message: "It's already In Progress",
    })
  })
})
