import { describe, expect, it } from 'vitest'
import { VAULT_STAGES, type VaultStatus, type VaultSummary } from '@evaos/contract'
import { stageBadge } from './stage-badge'

const summary = (
  statuses: Partial<Record<(typeof VAULT_STAGES)[number], VaultStatus>>,
  fill: VaultStatus,
): VaultSummary => ({
  key: 'ENG-1',
  layout: 'ecard',
  current: null,
  stages: VAULT_STAGES.map((id) => ({
    id,
    status: statuses[id] ?? fill,
    reason: null,
    headline: null,
  })),
  ledger: 'work/ecard/ENG-1/ENG-1.md',
  linear: null,
  pr: null,
})

describe('stageBadge', () => {
  it('names a failed stage in red', () => {
    expect(
      stageBadge(
        summary(
          { '01_spec': 'pass', '02_build': 'pass', '03_prove-it': 'pass', '04_break-it': 'fail' },
          'none',
        ),
      ),
    ).toEqual({ label: 'Break it', color: 'red' })
  })
  it('names the first stage not run in gray', () => {
    expect(stageBadge(summary({ '01_spec': 'pass' }, 'none'))).toEqual({
      label: 'Build',
      color: 'gray',
    })
  })
  it('names the last stage in green when all pass', () => {
    expect(stageBadge(summary({}, 'pass'))).toEqual({ label: 'Self-QA', color: 'green' })
  })
  it('shows nothing without a summary', () => {
    expect(stageBadge(null)).toBeNull()
  })
})
