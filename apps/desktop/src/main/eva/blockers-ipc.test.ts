import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BLOCKERS_FILE, readBlockers } from './blockers-ipc'

const GOOD = {
  generatedAt: '2026-12-07T14:00:00.000Z',
  rows: [
    {
      key: 'ENG-7479',
      title: '[FE] [devices] Device flags',
      url: 'https://linear.app/ecard/issue/ENG-7479',
      flag: 'ecs-platform-client.devices (dev on, stage/prod off)',
      pr: 'https://github.com/eCardSystems/react-client-reports-app/pull/259',
      shippedAt: '2026-12-04T10:00:00.000Z',
      why: "Needs Bill's device revocation to land",
      blockers: [{ key: 'ENG-7171', title: 'API', state: 'In Progress', owner: 'Todd' }],
      move: { kind: 'standup', text: 'ENG-7171 has no owner', who: null },
    },
  ],
}

function root(content: string | null): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-blk-'))
  if (content !== null) {
    fs.mkdirSync(path.dirname(path.join(r, BLOCKERS_FILE)), { recursive: true })
    fs.writeFileSync(path.join(r, BLOCKERS_FILE), content)
  }
  return r
}

describe('readBlockers', () => {
  it('reads a file shaped like the contract', () => {
    expect(readBlockers(root(JSON.stringify(GOOD)))).toEqual(GOOD)
  })
  it('gives null for a missing, unparseable or wrongly shaped file', () => {
    expect(readBlockers(root(null))).toBeNull()
    expect(readBlockers(root('{nope'))).toBeNull()
    expect(readBlockers(root(JSON.stringify({ generatedAt: 'x' })))).toBeNull()
    const bad = {
      ...GOOD,
      rows: [{ ...GOOD.rows[0], move: { kind: 'shout', text: 'x', who: null } }],
    }
    expect(readBlockers(root(JSON.stringify(bad)))).toBeNull()
  })
})
