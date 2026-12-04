import type { ActivityItem } from '@evaos/chat-core/activity'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import { KeyedDiff } from '../ipc/keyed-diff'
import type { RelayActivity, RelayArtifacts, RelaySource } from './client'

/**
 * `activity.watch` answers with the host's activity list and asks for it (now and after every
 * reconnect); `activity.changed` carries what each snapshot the host pushes changed, and nothing
 * when it changed nothing. The list is the host's, so the Mini and the MacBook show the same rows.
 */
export function registerActivityIpc(
  ctx: MainContext,
  relay: RelaySource & RelayArtifacts & RelayActivity,
): () => void {
  const diff = new KeyedDiff<ActivityItem>()
  let up = relay.artifactsUp()
  handle(ctx, 'activity.watch', () => {
    relay.watchActivity()
    const items = [...relay.activity()]
    up = relay.artifactsUp()
    return { up, items, version: diff.reset(items) }
  })
  const push = (upChanged: boolean): void => {
    const patch = diff.diff(relay.activity(), upChanged)
    if (patch) emit(ctx, 'activity.changed', { ...patch, up })
  }
  const offActivity = relay.onActivity(() => push(false))
  const offStatus = relay.onChange(() => {
    if (relay.artifactsUp() === up) return
    up = !up
    push(true)
  })
  return () => {
    offActivity()
    offStatus()
  }
}
