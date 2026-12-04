import type { ChatList, ChatListView, ChatRow } from '@evaos/contract'

/** A read, idle Eva chat that returned at `returnedMs` (default 1000); tests override fields. */
export function chatRow(id: string, title: string, extra: Partial<ChatRow> = {}): ChatRow {
  const returnedMs = extra.returnedMs ?? 1000
  return {
    id,
    file: `/s/${id}.jsonl`,
    title,
    mtimeMs: returnedMs,
    archived: false,
    pinned: false,
    running: false,
    status: null,
    agent: 'Eva',
    workedIn: null,
    work: null,
    model: null,
    jobs: 0,
    failed: false,
    returnedMs,
    openedMs: returnedMs,
    keptMs: null,
    snoozedUntilMs: null,
    wokeMs: null,
    startedMs: null,
    owner: null,
    ...extra,
  }
}

export const listPrefs = (extra: Partial<ChatList['prefs']> = {}): ChatList['prefs'] => ({
  chat_categories: [],
  chat_group_order: [],
  chat_assignments: {},
  collapsed_groups: [],
  chat_agent: 'Eva',
  ...extra,
})

/** Main's view of `rows`: every row loaded, counts over them, version 1. */
export function listView(rows: ChatRow[], prefs = listPrefs()): ChatListView {
  const agents: Record<string, number> = {}
  const archived: Record<string, number> = {}
  for (const r of rows) {
    if (r.owner !== null) continue
    agents[r.agent] = (agents[r.agent] ?? 0) + 1
    if (r.archived) archived[r.agent] = (archived[r.agent] ?? 0) + 1
  }
  return { rows, prefs, error: null, version: 1, counts: { agents, archived }, archivedLimit: 40 }
}
