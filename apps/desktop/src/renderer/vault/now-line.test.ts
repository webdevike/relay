import { describe, expect, it } from 'vitest'
import { VAULT_STAGES, type VaultSummary } from '@evaos/contract'
import { nowLine } from './now-line'

const summary = (
  fail: { id: VaultSummary['current']; headline?: string } | null,
): VaultSummary => ({
  key: 'ENG-1',
  layout: 'ecard',
  current: fail?.id ?? '04_break-it',
  stages: VAULT_STAGES.map((id) =>
    id === fail?.id
      ? { id, status: 'fail', reason: 'r', headline: fail.headline ?? null }
      : { id, status: 'pass', reason: null, headline: null },
  ),
  ledger: 'work/ecard/ENG-1/ENG-1.md',
  linear: null,
  pr: null,
})

const ledger = (lines: string): string =>
  `---\nkey: ENG-1\nstage: build: break-it\n${lines}---\n\n## Log\n`

describe('nowLine', () => {
  it("is the ledger's now, colons kept, with when nowAt says", () => {
    expect(
      nowLine(
        ledger('now: Break-it round 2: fixing 9 wrong results\nnowAt: 2026-12-18T17:05:09Z\n'),
        summary({ id: '04_break-it', headline: 'round 2 BROKEN' }),
      ),
    ).toEqual({
      text: 'Break-it round 2: fixing 9 wrong results',
      at: Date.parse('2026-12-18T17:05:09Z'),
    })
  })

  it('has no time when nowAt is missing or unreadable', () => {
    expect(nowLine(ledger('now: x\n'), null)).toEqual({ text: 'x', at: null })
    expect(nowLine(ledger('now: x\nnowAt: soon\n'), null)).toEqual({ text: 'x', at: null })
  })

  it("falls back to the current stage's failed check headline, before or without the ledger", () => {
    const failed = summary({ id: '04_break-it', headline: 'Round 4 broke 12 things' })
    expect(nowLine(ledger(''), failed)).toEqual({ text: 'Round 4 broke 12 things', at: null })
    expect(nowLine(null, failed)).toEqual({ text: 'Round 4 broke 12 things', at: null })
  })

  it('is nothing for a passing stage, a fail with no headline, or another stage failing', () => {
    expect(nowLine(ledger(''), summary(null))).toBeNull()
    expect(nowLine(ledger(''), summary({ id: '04_break-it' }))).toBeNull()
    expect(
      nowLine(ledger(''), {
        ...summary({ id: '03_prove-it', headline: 'h' }),
        current: '04_break-it',
      }),
    ).toBeNull()
    expect(nowLine(null, null)).toBeNull()
  })
})
