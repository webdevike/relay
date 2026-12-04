import { shell } from 'electron'
import type { Artifact } from '@evaos/chat-core/artifacts'
import type { ArtifactsWatch } from '@evaos/contract'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import { KeyedDiff } from '../ipc/keyed-diff'
import type { RelayArtifacts, RelaySource } from './client'
import { reactionThreadOf } from './reactions-ipc'

/** Isaac, as the host knows him: anything done from the panel is his. */
export const ISAAC = 'isaac'

/**
 * `artifacts.watch` / `get` / `unwatch` / `act`, `artifacts.changed` with what each snapshot of a
 * watched thread changed (none when it changed nothing: the host pushes whole threads, ~1 MB for
 * a long one), and `artifacts.status` when Relay comes up or goes down. A thread's key is its
 * reactions thread; it stays watched while any panel shows it.
 */
export function registerArtifactsIpc(
  ctx: MainContext,
  relay: RelaySource & RelayArtifacts,
): () => void {
  const watched = new Map<string, number>()
  /** What the renderer holds of each watched thread. */
  const sent = new Map<
    string,
    { items: KeyedDiff<Artifact>; tabs: string; loaded: boolean; up: boolean }
  >()
  /** The thread in full: the base later patches build on. */
  const full = (thread: string): ArtifactsWatch & { thread: string } => {
    const snap = relay.artifacts(thread)
    const items = snap?.items ?? []
    const tabs = snap?.tabs ?? []
    const state = sent.get(thread) ?? {
      items: new KeyedDiff<Artifact>(),
      tabs: '',
      loaded: false,
      up: false,
    }
    state.tabs = JSON.stringify(tabs)
    state.loaded = snap !== null
    state.up = relay.artifactsUp()
    if (watched.has(thread)) sent.set(thread, state)
    const version = state.items.reset(items)
    return { thread, up: state.up, loaded: state.loaded, items, tabs, version }
  }
  handle(ctx, 'artifacts.watch', ({ file, agent }) => {
    const thread = reactionThreadOf(file, agent, relay.sessions())
    if (thread === null) {
      return {
        thread: null,
        up: relay.artifactsUp(),
        loaded: false,
        items: [],
        tabs: [],
        version: 0,
      }
    }
    watched.set(thread, (watched.get(thread) ?? 0) + 1)
    relay.watchArtifacts(thread)
    return full(thread)
  })
  handle(ctx, 'artifacts.get', ({ thread }) => full(thread))
  handle(ctx, 'artifacts.unwatch', ({ thread }) => {
    const left = (watched.get(thread) ?? 0) - 1
    if (left > 0) watched.set(thread, left)
    else if (watched.delete(thread)) {
      sent.delete(thread)
      relay.unwatchArtifacts(thread)
    }
    return {}
  })
  handle(ctx, 'artifacts.act', ({ thread, action }) => relay.actArtifacts(thread, ISAAC, action))
  handle(ctx, 'artifacts.openExternal', ({ url }) => {
    const web = /^https?:$/.test(new URL(url).protocol)
    if (web) void shell.openExternal(url)
    return { opened: web }
  })
  // The host pushes every thread; only what changed in the ones a panel shows reaches the page.
  const offArtifacts = relay.onArtifacts((thread) => {
    const state = sent.get(thread)
    if (!watched.has(thread) || !state) return
    const snap = relay.artifacts(thread)
    const up = relay.artifactsUp()
    const loaded = snap !== null
    const tabs = snap?.tabs ?? []
    const tabsJson = JSON.stringify(tabs)
    const tabsChanged = tabsJson !== state.tabs
    const flags = loaded !== state.loaded || up !== state.up
    const patch = state.items.diff(snap?.items ?? [], tabsChanged || flags)
    if (!patch) return
    state.tabs = tabsJson
    state.loaded = loaded
    state.up = up
    emit(ctx, 'artifacts.changed', {
      ...patch,
      thread,
      up,
      loaded,
      tabs: tabsChanged ? tabs : null,
    })
  })
  let up = relay.artifactsUp()
  const offStatus = relay.onChange(() => {
    if (relay.artifactsUp() === up) return
    up = !up
    emit(ctx, 'artifacts.status', { up })
  })
  return () => {
    offArtifacts()
    offStatus()
  }
}
