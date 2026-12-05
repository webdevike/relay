import { memo } from 'react'
import type { Modes } from '@evaos/chat-core/modes'
import { AccountPicker } from './AccountPicker'
import { ContextRing } from './ContextRing'
import { ModesButton } from './ModesButton'
import type { LaunchControls } from './useLaunchState'
import { useChatStore } from '../chat-store'

/**
 * The quiet row under the composer's bar: Modes and (on an unsent omp chat) the account at the
 * left, the context ring at the right. The bar keeps only attach, the model and send.
 * Memoized with stable props, like the Toolbar: a keystroke re-renders the text field, not this.
 */
export const ComposerRow = memo(function ComposerRow({
  paneId,
  disabled,
  launch,
  modes,
  onModes,
}: {
  paneId: string
  disabled: boolean
  launch: LaunchControls
  modes: Modes
  onModes: (modes: Modes) => void
}) {
  const tokens = useChatStore((s) => s.panes[paneId]?.meta.contextTokens ?? null)
  const reported = useChatStore((s) => s.panes[paneId]?.contextWindow ?? null)
  const stopped = useChatStore((s) => s.panes[paneId]?.stopped ?? false)
  const { state } = launch
  // omp only reports the window on some turns; until it does, use the model catalog's.
  const current = state?.model ?? null
  const window =
    reported ??
    (current
      ? (launch.models.find((m) => m.provider === current[0] && m.id === current[1])
          ?.contextWindow ?? null)
      : null)
  return (
    <div className="eva-composer-row" data-testid="composer-row">
      <div className="eva-composer-row-group">
        <ModesButton modes={modes} onChange={onModes} />
        {state && state.unsent && state.harness === 'omp' ? (
          <AccountPicker
            state={state}
            disabled={disabled || stopped || launch.busy}
            onChange={(p) => void launch.apply(p)}
          />
        ) : null}
      </div>
      <ContextRing tokens={tokens} window={window} />
    </div>
  )
})
