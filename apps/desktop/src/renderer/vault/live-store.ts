import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { VaultLive } from '@evaos/contract'
import { CardTimelinePr } from '@relay/protocol'
import { invoke } from '../ipc'

/**
 * A ticket's live state while its detail page is open: what auto-work runs on it and its live
 * session's tail (`vault.live`, read again every POLL_MS so the feed streams), and its PRs' CI and
 * reviewers as the host syncs them (`tickets.timeline`, every TIMELINE_MS).
 */
export interface LiveState {
  live: Record<string, VaultLive>
  prs: Record<string, CardTimelinePr[]>
}

/** How often the live state is read while a page shows it (the transcript list polls as often). */
const POLL_MS = 1_500
/** PR facts change slowly and the host reads GitHub for them. */
const TIMELINE_MS = 60_000

export const liveStore = createStore<LiveState>(() => ({ live: {}, prs: {} }))

export function useLive<T>(selector: (s: LiveState) => T): T {
  return useStore(liveStore, selector)
}

async function readLive(key: string): Promise<void> {
  const r = await invoke('vault.live', { key })
  if (r.ok) liveStore.setState((s) => ({ live: { ...s.live, [key]: r.value } }))
}

async function readPrs(key: string): Promise<void> {
  const r = await invoke('tickets.timeline', { key })
  if (!r.ok || r.value.source === 'fallback') return
  // The host's schema (its own zod): the timeline answer is typed loosely on this side.
  const prs = CardTimelinePr.array().safeParse(r.value.timeline.prs)
  if (prs.success) liveStore.setState((s) => ({ prs: { ...s.prs, [key]: prs.data } }))
}

const follows = new Map<string, { n: number; stop: () => void }>()

/** Reads `key`'s live state now and on a timer while anything follows it; the answer stops it. */
export function followLive(key: string): () => void {
  const hit = follows.get(key)
  if (hit) hit.n++
  else {
    void readLive(key)
    void readPrs(key)
    const live = setInterval(() => void readLive(key), POLL_MS)
    const prs = setInterval(() => void readPrs(key), TIMELINE_MS)
    follows.set(key, {
      n: 1,
      stop: () => {
        clearInterval(live)
        clearInterval(prs)
      },
    })
  }
  return () => {
    const f = follows.get(key)
    if (!f) return
    if (--f.n > 0) return
    f.stop()
    follows.delete(key)
  }
}
