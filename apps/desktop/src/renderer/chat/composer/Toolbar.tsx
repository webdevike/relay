import { memo, type ReactNode } from 'react'
import { ModelPicker } from './ModelPicker'
import type { LaunchControls } from './useLaunchState'
import { useChatStore } from '../chat-store'

/**
 * The bar's controls: attach at the left; model, stop and send at the right (an assistant's
 * thread has no model picker). Modes, the account and the context ring sit in ComposerRow, under
 * the bar. Memoized: the composer passes stable props, so a keystroke re-renders the text field,
 * not this.
 */
export const Toolbar = memo(function Toolbar({
  paneId,
  disabled,
  launch,
  attach,
  assistant = false,
  children,
}: {
  paneId: string
  disabled: boolean
  launch: LaunchControls
  attach: ReactNode
  /** An assistant's thread: its model and thinking level live in the avatar menu (AgentEdit), not here. */
  assistant?: boolean
  children: ReactNode
}) {
  // Closed (omp exited or was closed) or starting a new process: nothing to switch yet.
  const stopped = useChatStore((s) => s.panes[paneId]?.stopped ?? false)
  const off = disabled || stopped || launch.busy
  return (
    <>
      <div className="eva-composer-toolbar">
        <div className="eva-composer-tools">{attach}</div>
        <div className="eva-composer-actions">
          {assistant ? null : (
            <ModelPicker
              state={launch.state}
              defaultThinking={launch.defaultThinking}
              models={launch.models}
              disabled={off}
              onChange={(p) => void launch.apply(p)}
            />
          )}
          {children}
        </div>
      </div>
      {launch.error ? (
        <div className="eva-composer-notice" role="alert" data-testid="composer-launch-error">
          {launch.error}
        </div>
      ) : null}
    </>
  )
})
