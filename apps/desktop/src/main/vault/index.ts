// The ticket vault (`vault.root`, `vault.summaries`, `vault.ticket`, `vault.changed`): one eCard
// ticket's folder for the chat rail's ticket keys and Files' ticket overview. On the Mac with the
// Eva folder they are read from disk (read.ts); ticket folders and legacy ledgers are watched once
// first asked for, and a change to a ledger, stage or proof file pushes the keys it touched. On a
// thin client (`host`) the Mini's Relay Host reads them (host.ts) and pushes its changes, and Files
// shows them under VAULT_HOST_ROOT.
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  VAULT_HOST_ROOT,
  VaultSummarySchema,
  VaultTicketSchema,
  type VaultSummary,
} from '@evaos/contract'
import { CodedError } from '../chat/session-ops'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import { watchTrees, type TreeWatch } from '../tree-watch'
import { ECARD_DIR, ITEMS_DIR } from '@evaos/chat-core/ledgers'
import type { HostVault } from './host'
import { changedKey, readSummary, readTicket } from './read'
import { createLiveReader } from './live'

/** File bursts (a check script writing a stage) become one `vault.changed`. */
const CHANGED_DEBOUNCE_MS = 300

export function registerVault(
  ctx: MainContext,
  host: HostVault | null,
  transcript: (file: string) => string | null,
): void {
  // auto-work.json: Eva's, or on a thin client the Agents board's copy of the Mini's (its mirror
  // runs while the ticket page follows the board).
  const live = createLiveReader(
    host !== null ? path.join(ctx.env.configDir, 'host-eva') : ctx.env.evaRoot,
    transcript,
  )
  handle(ctx, 'vault.live', ({ key }) => live.read(key))
  if (host !== null) {
    registerHostVault(ctx, host)
    return
  }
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

  // As Files serves it (files-service `root`: resolved), so the rail's links fall inside it.
  handle(ctx, 'vault.root', async () => ({ root: await fs.promises.realpath(root) }))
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

/** The vault read through the Mini's Relay Host; its pushes reach the renderer as `vault.changed`. */
function registerHostVault(ctx: MainContext, host: HostVault): void {
  /** Keys asked for: a reconnect reads them all again, since changes may have been missed. */
  const asked = new Set<string>()
  const off = host.onChange(({ keys }) => {
    const touched = keys.length > 0 ? keys.filter((k) => asked.has(k)) : [...asked]
    if (touched.length > 0) emit(ctx, 'vault.changed', { keys: touched })
  })

  handle(ctx, 'vault.root', () => ({ root: VAULT_HOST_ROOT }))
  handle(ctx, 'vault.summaries', async ({ keys }) => {
    for (const k of keys) asked.add(k)
    const { tickets = [] } = await host.req({ op: 'summaries', keys })
    return {
      tickets: tickets.flatMap((t): VaultSummary[] => {
        const r = VaultSummarySchema.safeParse(t)
        return r.success ? [r.data] : []
      }),
    }
  })
  handle(ctx, 'vault.ticket', async ({ key }) => {
    asked.add(key)
    const r = VaultTicketSchema.safeParse((await host.req({ op: 'ticket', key })).ticket)
    if (!r.success)
      throw new CodedError(
        'host-refused',
        'The Mini’s Relay Host sent a ticket this app can’t read.',
      )
    return r.data
  })

  ctx.onBeforeQuit(async () => off())
}
