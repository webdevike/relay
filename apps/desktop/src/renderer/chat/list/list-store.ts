import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { Categories } from '@evaos/chat-core/categories'
import type { ChatAgent, ChatListPatch, ChatListView, ChatRow } from '@evaos/contract'
import { notifications } from '@mantine/notifications'
import { invoke, on } from '../../ipc'
import { tabsStore } from '../../tabs/tabs-store'
import { bindPref, parseBool, stringSet } from '../../ui-prefs'
import { showSettledToast } from './settle-toast'

export const LIST_LOAD_ERROR =
  'Could not read your chats. Check that the sessions folder exists, then reload.'

/** What the renderer holds of the chat list (main's ChatListView without its version). */
export type ListView = Omit<ChatListView, 'version'>

/** Main's title search across every chat, for the query typed. */
export interface Found {
  query: string
  rows: ChatRow[]
  /** More chats matched than came back. */
  more: boolean
}

export interface ListState {
  list: ListView | null
  /** The view version main's next patch applies to. */
  version: number
  found: Found | null
  /** Row ids whose title, status or mtime just changed; cleared after HIGHLIGHT_MS. */
  changed: Set<string>
  error: string | null
  /** Folders showing every chat instead of ten (`Show N more`); in memory only, as native. */
  expanded: Set<string>
  /** Collapsed groups; seeded from chat.json on the first list, toggled locally after. */
  collapsed: Set<string>
  load(): Promise<void>
  setList(v: ChatListView): void
  /** Applies main's patch; a gap (a patch on another base) loads the view again. */
  applyPatch(p: ChatListPatch): void
  /** The Settled fold reached its end: the next page of settled chats. */
  loadMoreSettled(): Promise<void>
  /** Title search across every chat, loaded or not (main's); '' clears it. */
  search(query: string): Promise<void>
  toggleExpanded(group: string): void
  /** The `Snoozed (n)` and `Settled (n)` folds at the bottom; closed by default. */
  showSnoozed: boolean
  showSettled: boolean
  toggleCollapsed(group: string): Promise<void>
  toggleSnoozed(): void
  toggleSettled(): void
  /** Lists only this agent's chats; saved in chat.json `chat_agent`. */
  setAgent(agent: ChatAgent): Promise<void>
  /** Row menu: one instance for the whole list, anchored at a viewport point. */
  menu: { id: string; x: number; y: number } | null
  /** The chat being renamed inline, and whether its commit is in flight. */
  renaming: string | null
  renamePending: boolean
  /** Message shown under a row after a failed action. */
  rowError: { id: string; message: string } | null
  /** The chat the delete dialog is open for. */
  deleting: ChatRow | null
  openMenu(id: string, x: number, y: number): void
  closeMenu(): void
  startRename(id: string): void
  cancelRename(): void
  commitRename(row: ChatRow, name: string): Promise<void>
  setDeleting(row: ChatRow | null): void
  pin(id: string, pinned: boolean): Promise<void>
  /** Settle (archive) or Unsettle; unsettling also keeps it listed from now (native `kept`). */
  settle(id: string, settled: boolean): Promise<void>
  /** Snooze until a time, or Unsnooze with null. */
  snooze(id: string, untilMs: number | null): Promise<void>
  /** The chat was shown: read since it returned, and no longer woke. */
  markRead(id: string): Promise<void>
  /** Category edits: each returns the Rust error string when the op is rejected, else null. */
  createCategory(name: string): Promise<string | null>
  renameCategory(from: string, to: string): Promise<string | null>
  deleteCategory(name: string): Promise<string | null>
  moveChat(id: string, group: string | null): Promise<string | null>
  /** The delete-category dialog and the category being renamed inline. */
  deletingCategory: string | null
  renamingCategory: string | null
  setDeletingCategory(name: string | null): void
  setRenamingCategory(name: string | null): void
}

export const CATEGORY_FAILED = 'Could not save your categories. Try again.'

export const SETTLE_FAILED = 'Could not settle this chat. Try again.'
export const UNSETTLE_FAILED = 'Could not unsettle this chat. Try again.'
export const PIN_FAILED = 'Could not change the pin. Try again.'
export const SNOOZE_FAILED = 'Could not change the snooze. Try again.'
export const AGENT_FAILED = 'Could not save the agent. Try again.'

export const HIGHLIGHT_MS = 300

const sameWork = (a: ChatRow['work'], b: ChatRow['work']): boolean =>
  a === b || (a !== null && b !== null && a.key === b.key && a.branch === b.branch && a.pr === b.pr)

/** Every field equal; `work` by value. */
const sameRow = (a: ChatRow, b: ChatRow): boolean =>
  (Object.keys(a) as (keyof ChatRow)[]).every((k) =>
    k === 'work' ? sameWork(a.work, b.work) : a[k] === b[k],
  )

/** What the highlight flash marks: a new title, status or return. */
const flashes = (a: ChatRow, b: ChatRow): boolean =>
  a.title !== b.title || a.status !== b.status || a.returnedMs !== b.returnedMs

const failed = (message: string): void => {
  notifications.show({ color: 'red', message, autoClose: 6000 })
}

let highlightTimer: ReturnType<typeof setTimeout> | null = null

/** Settled chats one scroll to the end of the fold loads. */
export const SETTLED_PAGE = 40
/** Chat files in the app tabs: main keeps them in the view whatever their state. */
let keep: string[] = []
let loading: Promise<void> | null = null
let reloadAfter = false
let searchSeq = 0

/** Rows marked changed flash for HIGHLIGHT_MS. */
function highlight(set: (partial: Partial<ListState>) => void, changed: Set<string>): void {
  if (highlightTimer) clearTimeout(highlightTimer)
  highlightTimer = null
  if (changed.size === 0) return
  highlightTimer = setTimeout(() => {
    highlightTimer = null
    set({ changed: new Set() })
  }, HIGHLIGHT_MS)
}

const newestFirst = (a: ChatRow, b: ChatRow): number =>
  b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file)

const flip = (set: Set<string>, name: string): Set<string> => {
  const next = new Set(set)
  if (!next.delete(name)) next.add(name)
  return next
}

export const listStore = createStore<ListState>((set, get) => ({
  list: null,
  version: 0,
  found: null,
  changed: new Set(),
  error: null,
  expanded: new Set(),
  collapsed: new Set(),
  showSnoozed: false,
  showSettled: false,
  menu: null,
  renaming: null,
  renamePending: false,
  rowError: null,
  deleting: null,
  deletingCategory: null,
  renamingCategory: null,
  load() {
    // One load at a time; a load asked meanwhile runs once more after it, with the newest window.
    if (loading) {
      reloadAfter = true
      return loading
    }
    loading = (async () => {
      do {
        reloadAfter = false
        const r = await invoke('chat.list', { keep })
        // The contract already validated the value in main; this guards a failed invoke only.
        if (!r.ok || !Array.isArray(r.value.rows)) {
          set({ error: LIST_LOAD_ERROR })
          return
        }
        get().setList(r.value)
      } while (reloadAfter)
    })().finally(() => {
      loading = null
    })
    return loading
  },
  setList(v) {
    const prev = get().list
    const before = new Map(prev?.rows.map((r) => [r.id, r]))
    const changed = new Set<string>()
    // Unchanged rows keep their object identity so memoised rows do not re-render.
    const rows = v.rows.map((r) => {
      const old = before.get(r.id)
      if (old && sameRow(old, r)) return old
      if (prev !== null && (!old || flashes(old, r))) changed.add(r.id)
      return r
    })
    const { version, ...view } = v
    set((s) => ({
      list: { ...view, rows },
      version,
      changed,
      error: v.error,
      collapsed: s.list === null ? new Set(v.prefs.collapsed_groups) : s.collapsed,
    }))
    highlight(set, changed)
  },
  applyPatch(p) {
    const { list, version } = get()
    if (list === null || p.base !== version) {
      void get().load()
      return
    }
    const byId = new Map(list.rows.map((r) => [r.id, r]))
    const changed = new Set<string>()
    for (const r of p.upserts) {
      const old = byId.get(r.id)
      if (old && sameRow(old, r)) continue
      if (!old || flashes(old, r)) changed.add(r.id)
      byId.set(r.id, r)
    }
    for (const id of p.removed) byId.delete(id)
    set({
      list: {
        ...list,
        rows: [...byId.values()].sort(newestFirst),
        prefs: p.prefs ?? list.prefs,
        counts: p.counts ?? list.counts,
        error: p.error,
      },
      version: p.version,
      changed,
      error: p.error,
    })
    highlight(set, changed)
  },
  async loadMoreSettled() {
    const list = get().list
    if (!list) return
    const r = await invoke('chat.list', { keep, archived: list.archivedLimit + SETTLED_PAGE })
    if (r.ok) get().setList(r.value)
  },
  async search(query) {
    const q = query.trim()
    const mine = ++searchSeq
    if (q === '') {
      set({ found: null })
      return
    }
    // The list's agent: Isaac's own chats of it, as the list shows them, so the limit spends on those.
    const agent = get().list?.prefs.chat_agent
    const r = await invoke('chat.search', { query: q, ...(agent ? { agent } : {}) })
    if (!r.ok || mine !== searchSeq) return
    set({ found: { query: q.toLowerCase(), rows: r.value.rows, more: r.value.more } })
  },
  toggleExpanded: (group) => set((s) => ({ expanded: flip(s.expanded, group) })),
  async toggleCollapsed(group) {
    const before = get().collapsed
    const next = flip(before, group)
    set({ collapsed: next })
    const r = await invoke('chat.setCollapsed', { groups: [...next] })
    // Roll back only if nothing else changed the set meanwhile.
    if (!r.ok && get().collapsed === next) set({ collapsed: before })
  },
  toggleSnoozed: () => set((s) => ({ showSnoozed: !s.showSnoozed })),
  toggleSettled: () => set((s) => ({ showSettled: !s.showSettled })),
  async setAgent(agent) {
    const list = get().list
    if (!list || list.prefs.chat_agent === agent) return
    const before = list.prefs
    const next = { ...before, chat_agent: agent }
    set({ list: { ...list, prefs: next } })
    const r = await invoke('chat.setAgent', { agent })
    if (!r.ok) {
      const cur = get().list
      if (cur && cur.prefs === next) set({ list: { ...cur, prefs: before } })
      failed(AGENT_FAILED)
    }
  },
  openMenu: (id, x, y) => set({ menu: { id, x, y }, rowError: null }),
  closeMenu: () => set({ menu: null }),
  startRename: (id) => set({ renaming: id, renamePending: false, rowError: null, menu: null }),
  cancelRename: () => set({ renaming: null, renamePending: false }),
  async commitRename(row, name) {
    const next = name.trim()
    if (next === '' || next === row.title) {
      get().cancelRename()
      return
    }
    set({ renamePending: true })
    const r = await invoke('chat.rename', { file: row.file, name: next })
    set({ renaming: null, renamePending: false })
    if (r.ok) {
      patchRow(set, get, row.id, { title: r.value.title })
    } else {
      set({ rowError: { id: row.id, message: r.error.message } })
    }
  },
  setDeleting: (row) => set({ deleting: row, menu: null }),
  async pin(id, pinned) {
    const r = await invoke('chat.pin', { id, pinned })
    if (!r.ok) failed(PIN_FAILED)
  },
  async settle(id, settled) {
    const row = get().list?.rows.find((r) => r.id === id)
    if (!row) return
    patchRow(set, get, id, settled ? { archived: true } : { archived: false, keptMs: Date.now() })
    const r = await invoke('chat.archive', { id, archived: settled })
    if (!r.ok) {
      patchRow(set, get, id, { archived: row.archived, keptMs: row.keptMs })
      failed(settled ? SETTLE_FAILED : UNSETTLE_FAILED)
      return
    }
    if (settled) showSettledToast(() => void get().settle(id, false))
  },
  async snooze(id, untilMs) {
    const row = get().list?.rows.find((r) => r.id === id)
    if (!row) return
    patchRow(set, get, id, { snoozedUntilMs: untilMs })
    const r = await invoke('chat.snooze', { id, untilMs })
    if (!r.ok) {
      patchRow(set, get, id, { snoozedUntilMs: row.snoozedUntilMs })
      failed(SNOOZE_FAILED)
    }
  },
  async markRead(id) {
    patchRow(set, get, id, { openedMs: Date.now(), wokeMs: null })
    // A failed save only leaves the chat unread until the next list push.
    await invoke('chat.markRead', { id })
  },
  setDeletingCategory: (name) => set({ deletingCategory: name, menu: null }),
  setRenamingCategory: (name) => set({ renamingCategory: name }),
  createCategory: (name) => editCategories(set, get, (c) => c.add(name)),
  renameCategory: (from, to) => editCategories(set, get, (c) => c.rename(from, to)),
  deleteCategory: (name) =>
    editCategories(set, get, (c) => {
      c.remove(name)
      return { ok: true }
    }),
  moveChat: (id, group) =>
    editCategories(set, get, (c) => {
      c.assign(id, group)
      return { ok: true }
    }),
}))

type Edit = (c: Categories) => { ok: true } | { ok: false; error: string }

/**
 * Applies one Categories op to a copy of the prefs, shows it at once, then saves the three keys in
 * one write. A rejected op changes nothing; a failed save rolls back.
 */
async function editCategories(
  set: (partial: Partial<ListState>) => void,
  get: () => ListState,
  edit: Edit,
): Promise<string | null> {
  const list = get().list
  if (!list) return null
  const cats = Categories.fromPrefs(list.prefs)
  const res = edit(cats)
  if (!res.ok) return res.error
  const next = { ...list.prefs, ...cats.toPrefs() }
  set({ list: { ...list, prefs: next } })
  const r = await invoke('chat.setCategories', cats.toPrefs())
  if (!r.ok) {
    const cur = get().list
    if (cur && cur.prefs === next) set({ list: { ...cur, prefs: list.prefs } })
    notifications.show({ color: 'red', message: CATEGORY_FAILED, autoClose: 6000 })
    return CATEGORY_FAILED
  }
  return null
}

/** Replaces fields of one row in place (a later pushed list wins). */
function patchRow(
  set: (partial: Partial<ListState>) => void,
  get: () => ListState,
  id: string,
  patch: Partial<ChatRow>,
): void {
  const list = get().list
  if (!list) return
  set({ list: { ...list, rows: list.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) } })
}

/** The chat files open in app tabs, sorted: main keeps those chats in the view. */
function tabChats(): string[] {
  const files = new Set<string>()
  for (const t of tabsStore.getState().tabs.list) {
    const chat = t.here.page === 'chat' ? t.here.chat : null
    if (chat !== null && chat.endsWith('.jsonl')) files.add(chat)
  }
  return [...files].sort()
}

let subscribers = 0
let unsubscribe: (() => void) | null = null

/**
 * Main's list patches and the tabs' chats, shared by every subscriber (one patch applies once);
 * returns the unsubscribe.
 */
export function subscribeListChanges(): () => void {
  if (subscribers++ === 0) {
    keep = tabChats()
    const offPatch = on('chat.listChanged', (p) => listStore.getState().applyPatch(p))
    // A chat opened in a tab joins the view (a settled one too), so its row stays current.
    const offTabs = tabsStore.subscribe(() => {
      const next = tabChats()
      if (next.join('\n') === keep.join('\n')) return
      keep = next
      const shown = new Set(listStore.getState().list?.rows.map((r) => r.file))
      if (next.some((f) => !shown.has(f))) void listStore.getState().load()
    })
    unsubscribe = () => {
      offPatch()
      offTabs()
    }
  }
  let done = false
  return () => {
    if (done) return
    done = true
    if (--subscribers === 0) {
      unsubscribe?.()
      unsubscribe = null
    }
  }
}

/**
 * The loaded rows plus every chat main finds for `query` (title text, session id or file): agent
 * actions name chats the renderer may not hold (settled ones beyond the loaded page).
 */
export async function rowsMatching(query: string): Promise<ChatRow[]> {
  if (!listStore.getState().list) await listStore.getState().load()
  const rows = listStore.getState().list?.rows ?? []
  const q = query.trim()
  if (q === '') return rows
  const r = await invoke('chat.search', { query: q, limit: 1000 })
  if (!r.ok) return rows
  const have = new Set(rows.map((x) => x.id))
  return [...rows, ...r.value.rows.filter((x) => !have.has(x.id))]
}

export function useListStore<T>(selector: (s: ListState) => T): T {
  return useStore(listStore, selector)
}

export function resetListForTests(): void {
  if (highlightTimer) clearTimeout(highlightTimer)
  highlightTimer = null
  listStore.setState({
    list: null,
    version: 0,
    found: null,
    changed: new Set(),
    error: null,
    expanded: new Set(),
    collapsed: new Set(),
    showSnoozed: false,
    showSettled: false,
    menu: null,
    renaming: null,
    renamePending: false,
    rowError: null,
    deleting: null,
    deletingCategory: null,
    renamingCategory: null,
  })
}

// The folds are the user's choices (collapsed groups already live in chat.json).
bindPref(listStore, 'chat.list.snoozedOpen', {
  select: (s) => s.showSnoozed,
  apply: (showSnoozed) => ({ showSnoozed }),
  parse: parseBool,
})
bindPref(listStore, 'chat.list.settledOpen', {
  select: (s) => s.showSettled,
  apply: (showSettled) => ({ showSettled }),
  parse: parseBool,
})
bindPref(listStore, 'chat.list.expanded', {
  select: (s) => s.expanded,
  apply: (expanded) => ({ expanded }),
  ...stringSet,
})
