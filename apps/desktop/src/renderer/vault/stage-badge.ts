// The stage badge on a rail ticket's hover card: the stage the ticket is in, colored by its check.
import type { VaultSummary } from '@evaos/contract'
import { STAGE_LABEL } from './StageStrip'

export interface StageBadge {
  label: string
  color: 'red' | 'gray' | 'green'
}

/**
 * The first stage that is not passing (red when its check failed, gray while running or not run);
 * when every stage passed, the last one in green. Null without stages.
 */
export function stageBadge(summary: VaultSummary | null): StageBadge | null {
  const stages = summary?.stages ?? []
  const open = stages.find((s) => s.status !== 'pass')
  if (open) return { label: STAGE_LABEL[open.id], color: open.status === 'fail' ? 'red' : 'gray' }
  const last = stages.at(-1)
  return last ? { label: STAGE_LABEL[last.id], color: 'green' } : null
}
