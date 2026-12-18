import type { VaultStageId, VaultStatus, VaultSummary } from '@evaos/contract'

/** The build flow's stages as Isaac reads them. */
export const STAGE_LABEL: Record<VaultStageId, string> = {
  '01_spec': 'Spec',
  '02_build': 'Build',
  '03_prove-it': 'Prove it',
  '04_break-it': 'Break it',
  '05_pr': 'PR',
  '06_self-review': 'Self-review',
  '07_self-qa': 'Self-QA',
}

/** A stage's dot: its check's verdict, or `running` for the ledger's stage while it has no check yet. */
export type DotState = VaultStatus | 'running'

export const DOT_WORDS: Record<DotState, string> = {
  pass: 'pass',
  fail: 'fail',
  none: 'not run',
  running: 'running',
}

export function dotState(
  stage: { id: VaultStageId; status: VaultStatus },
  current: VaultStageId | null,
): DotState {
  return stage.id === current && stage.status === 'none' ? 'running' : stage.status
}

/** One stage's dot; `live` pulses a running one (an agent works on the ticket now). */
export function StageDot({ state, live = false }: { state: DotState; live?: boolean }) {
  return (
    <span
      className="eva-vault-dot"
      data-state={state}
      data-live={(state === 'running' && live) || undefined}
      aria-hidden
    />
  )
}

/** The seven stages as dots, in order (a legacy ticket has none). */
export function StageStrip({ summary, live }: { summary: VaultSummary; live: boolean }) {
  const words = summary.stages
    .map((s) => {
      const state = dotState(s, summary.current)
      const why = s.headline ?? s.reason
      return `${STAGE_LABEL[s.id]}: ${why && state === 'fail' ? `fail, ${why}` : DOT_WORDS[state]}`
    })
    .join('\n')
  return (
    <span
      className="eva-vault-strip"
      role="img"
      aria-label={words}
      title={words}
      data-testid="vault-strip"
    >
      {summary.stages.map((s) => (
        <StageDot key={s.id} state={dotState(s, summary.current)} live={live} />
      ))}
    </span>
  )
}
