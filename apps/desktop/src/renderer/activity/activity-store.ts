import { useEffect } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { ActivityItem } from '@evaos/chat-core/activity'
import { invoke, on } from '../ipc'
import { applyKeyed } from '../keyed-patch'

/** What agents are running, as the host's latest snapshot has it (the same on every Mac). */
export interface ActivityState {
  up: boolean
  items: readonly ActivityItem[]
}

export const activityStore = createStore<ActivityState>(() => ({ up: false, items: [] }))

export function useActivity<T>(selector: (s: ActivityState) => T): T {
  return useStore(activityStore, selector)
}

let watchers = 0
let stop: (() => void) | null = null
/** The version main's next patch builds on; null while a full list is on its way. */
let version: number | null = null

/** Asks main for the whole list (it becomes the base of later patches). */
function resync(): void {
  version = null
  void invoke('activity.watch', {}).then((r) => {
    if (!r.ok) return
    version = r.value.version
    activityStore.setState({ up: r.value.up, items: r.value.items })
  })
}

/**
 * Follows the host's activity list while anything that draws it is mounted: asks for it now (main
 * asks the host again after every reconnect) and applies each change main pushes.
 */
export function startActivity(): () => void {
  if (watchers++ === 0) {
    stop = on('activity.changed', (p) => {
      if (version === null) return
      if (p.base !== version) return resync()
      version = p.version
      const s = activityStore.getState()
      const items =
        p.upserts.length + p.removed.length > 0 || p.order ? applyKeyed(s.items, p) : s.items
      activityStore.setState({ up: p.up, items })
    })
    resync()
  }
  return () => {
    if (--watchers === 0) {
      stop?.()
      stop = null
    }
  }
}

/** The list, followed for as long as the calling component is mounted. */
export function useActivityItems(): readonly ActivityItem[] {
  useEffect(() => startActivity(), [])
  return useActivity((s) => s.items)
}
