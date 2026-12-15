import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { Assistant } from '@evaos/contract'
import { activePlace, tabsStore } from '../tabs/tabs-store'
import { agentIdOf, assistantsStore } from './assistants-store'

/**
 * What Isaac has seen of each assistant's thread: the time of the newest reply it held when the
 * thread was last in front (epoch ms, omp's clock), by agent id. Kept on this device.
 */
export type Seen = Readonly<Record<string, number>>

const SEEN_KEY = 'relay.assistant-seen'

function load(): Seen {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}')
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
    return Object.fromEntries(
      Object.entries(raw).filter((e): e is [string, number] => Number.isFinite(e[1])),
    )
  } catch {
    return {}
  }
}

export const seenStore = createStore<Seen>(() => load())

export function useSeen(): Seen {
  return useStore(seenStore, (s) => s)
}

/**
 * `seen` moved up to each thread's newest reply where the thread is in front (`open`), and set for
 * an assistant heard of for the first time, so what it already said reads as seen. The same object
 * when nothing moved.
 */
export function advanceSeen(seen: Seen, agents: readonly Assistant[], open: string | null): Seen {
  let next: Record<string, number> | null = null
  for (const a of agents) {
    const was = seen[a.id]
    const newest = a.replies.at(-1) ?? 0
    if (was !== undefined && (a.id !== open || newest <= was)) continue
    next ??= { ...seen }
    next[a.id] = Math.max(was ?? 0, newest)
  }
  return next ?? seen
}

/**
 * The replies in `a`'s thread Isaac can see and has not: those written after the newest one he
 * had seen. None while its thread is in front (`open`).
 */
export function unreadOf(a: Assistant, seen: Seen, open: string | null): number {
  const since = seen[a.id]
  if (a.id === open || since === undefined) return 0
  let n = 0
  for (const at of a.replies) if (at > since) n++
  return n
}

/** Marks the thread in front seen as the list and the tabs change. Returns the unsubscribe. */
export function startAssistantSeen(): () => void {
  const sync = (): void => {
    const agents = assistantsStore.getState().data?.agents
    if (!agents) return
    const seen = seenStore.getState()
    const next = advanceSeen(seen, agents, agentIdOf(activePlace(tabsStore.getState())))
    if (next === seen) return
    seenStore.setState(next, true)
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(next))
    } catch {
      // Private storage off: this launch still counts right; the next starts from what it hears.
    }
  }
  const offList = assistantsStore.subscribe(sync)
  const offTabs = tabsStore.subscribe(sync)
  sync()
  return () => {
    offList()
    offTabs()
  }
}
