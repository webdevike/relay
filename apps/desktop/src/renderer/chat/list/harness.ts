import type { ChatRow } from '@evaos/contract'
import type { ActivityItem } from '@evaos/chat-core/activity'
import { useListStore } from './list-store'

/** The harness label ("Codex", "Claude Code") of the listed session an activity item opens, else null. */
export function harnessOfItem(
  rows: readonly ChatRow[] | undefined,
  item: Pick<ActivityItem, 'open'>,
): string | null {
  const open = item.open
  if (open.to !== 'chat' || open.session === undefined) return null
  return rows?.find((r) => r.id === open.session)?.harness ?? null
}

/** The loaded chat rows, for `harnessOfItem`. */
export function useListRows(): readonly ChatRow[] | undefined {
  return useListStore((s) => s.list?.rows)
}

/** The harness label of the chat in `file`, else null. */
export function useFileHarness(file: string): string | null {
  return useListStore((s) =>
    file === '' ? null : (s.list?.rows.find((r) => r.file === file)?.harness ?? null),
  )
}
