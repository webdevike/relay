// The ticket vault (`vault.summaries`, `vault.ticket`, `vault.changed`): one eCard ticket's folder
// for the chat rail's ticket keys and Files' ticket overview (read.ts). Ticket folders and legacy
// ledgers are watched once first asked for; a change to a ledger, stage or proof file pushes the
// keys it touched.
import * as path from 'node:path'
import { CodedError } from '../chat/session-ops'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import { watchTrees, type TreeWatch } from '../tree-watch'
import { ECARD_DIR, ITEMS_DIR } from '@evaos/chat-core/ledgers'
import { changedKey, readSummary, readTicket } from './read'

/** File bursts (a check script writing a stage) become one `vault.changed`. */
const CHANGED_DEBOUNCE_MS = 300

export function registerVault(ctx: MainContext): void {
  const root = ctx.env.evaRoot
  const pending = new Set<string>()
  let timer: NodeJS.Timeout | undefined
  const changed = (p: string): void => {
    const key = changedKey(root, p)
    if (key === null) return
    pending.add(key)
    timer ??= setTimeout(() => {
      timer = undefined
      const keys = [...pending]
      pending.clear()
      emit(ctx, 'vault.changed', { keys })
    }, CHANGED_DEBOUNCE_MS)
  }

  // work/ecard/<KEY>/<stage>/runs/<n>/file is depth 4 below work/ecard; worktrees are dropped by key.
  let watch: TreeWatch | null = null
  const follow = (): void => {
    watch ??= watchTrees([path.join(root, ECARD_DIR), path.join(root, ITEMS_DIR)], changed, {
      depth: 5,
      ignored: (p) => changedKey(root, p) === null,
      label: 'vault',
    })
  }

  handle(ctx, 'vault.summaries', ({ keys }) => {
    follow()
    return { tickets: keys.flatMap((key) => readSummary(root, key) ?? []) }
  })
  handle(ctx, 'vault.ticket', ({ key }) => {
    follow()
    const ticket = readTicket(root, key)
    if (ticket === null) throw new CodedError('not-found', `${key} has no ledger`)
    return ticket
  })

  ctx.onBeforeQuit(async () => {
    clearTimeout(timer)
    watch?.close()
  })
}
