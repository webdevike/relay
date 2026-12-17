import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { FileContent, VaultSummary, VaultTicket } from '@evaos/contract'
import { invoke, on } from '../ipc'

/**
 * The ticket vault's reads: stage strips for the rail's ticket cards, whole tickets for open vault
 * tabs and the files a vault tab shows (through Files' `files.read` on the Eva root). Each is
 * loaded while something follows it and again when main says its ticket changed (`vault.changed`).
 */
export interface VaultState {
  summaries: Record<string, VaultSummary>
  tickets: Record<string, VaultTicket | { error: string }>
  /** By Eva-relative path. */
  files: Record<string, FileContent | { kind: 'error'; message: string }>
  /** Eva's root as Files serves it (`files.root`), for absolute paths (images). */
  root: string | null
}

export const vaultStore = createStore<VaultState>(() => ({
  summaries: {},
  tickets: {},
  files: {},
  root: null,
}))

export function useVault<T>(selector: (s: VaultState) => T): T {
  return useStore(vaultStore, selector)
}

const summaryFollows = new Map<string, number>()
const ticketFollows = new Map<string, number>()
const fileFollows = new Map<string, number>()

async function loadSummaries(keys: string[]): Promise<void> {
  if (keys.length === 0) return
  const r = await invoke('vault.summaries', { keys })
  if (!r.ok) return
  vaultStore.setState((s) => {
    const summaries = { ...s.summaries }
    for (const key of keys) delete summaries[key]
    for (const t of r.value.tickets) summaries[t.key] = t
    return { summaries }
  })
}

async function loadTicket(key: string): Promise<void> {
  const r = await invoke('vault.ticket', { key })
  vaultStore.setState((s) => ({
    tickets: { ...s.tickets, [key]: r.ok ? r.value : { error: r.error.message } },
  }))
}

let rootAsk: Promise<string | null> | null = null

/** Eva's root, asked of Files once (it then serves `files.read` on it). */
function evaRoot(): Promise<string | null> {
  rootAsk ??= invoke('files.root', { file: null }).then((r) => {
    const root = r.ok ? r.value.root : null
    if (root === null) rootAsk = null
    else vaultStore.setState({ root })
    return root
  })
  return rootAsk
}

async function loadFile(path: string): Promise<void> {
  const root = await evaRoot()
  if (root === null) return
  const r = await invoke('files.read', { root, path })
  vaultStore.setState((s) => ({
    files: {
      ...s.files,
      [path]: r.ok ? r.value : { kind: 'error' as const, message: r.error.message },
    },
  }))
}

let off: (() => void) | null = null

/** Starts following `key` in `follows`; the answer stops it. Main's changes are heard while anything is followed. */
function follow(follows: Map<string, number>, key: string): () => void {
  follows.set(key, (follows.get(key) ?? 0) + 1)
  off ??= on('vault.changed', ({ keys }) => {
    void loadSummaries(keys.filter((k) => summaryFollows.has(k)))
    for (const k of keys) {
      if (ticketFollows.has(k)) void loadTicket(k)
      for (const path of fileFollows.keys())
        if (path.includes(`/${k}/`) || path.endsWith(`/${k}.md`)) void loadFile(path)
    }
  })
  return () => {
    const n = (follows.get(key) ?? 1) - 1
    if (n > 0) follows.set(key, n)
    else follows.delete(key)
    if (summaryFollows.size + ticketFollows.size + fileFollows.size === 0) {
      off?.()
      off = null
    }
  }
}

/** The rail's stage strips for `keys`, now and on every change. */
export function followSummaries(keys: readonly string[]): () => void {
  const stops = keys.map((k) => follow(summaryFollows, k))
  void loadSummaries([...keys])
  return () => {
    for (const stop of stops) stop()
  }
}

/** One ticket's vault, now and on every change. */
export function followTicket(key: string): () => void {
  const stop = follow(ticketFollows, key)
  void loadTicket(key)
  void evaRoot()
  return stop
}

/** One file of a vault (Eva-relative), now and whenever its ticket changes. */
export function followFile(path: string): () => void {
  const stop = follow(fileFollows, path)
  void loadFile(path)
  return stop
}
