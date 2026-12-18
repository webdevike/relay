// The "Now:" line on a rail ticket's hover card: what the ticket is doing right now. Assistants set
// it in the ledger with Eva's `work.ts now <KEY> "<line>"` (frontmatter `now:`, stamped `nowAt:`).
// Pure: the card hands it the ledger text (read through `files.read` on the vault's root, so it
// works on the Mini and on a thin client alike) and the ticket's summary.
import type { VaultSummary } from '@evaos/contract'
import { frontmatter } from '@evaos/chat-core/work'

export interface NowLine {
  text: string
  /** When it was set (epoch ms); null for a check's headline. */
  at: number | null
}

/**
 * The ledger's `now:` with its `nowAt:`; without one, the headline of the current stage's check
 * when it failed; else null (the card shows nothing).
 */
export function nowLine(ledger: string | null, summary: VaultSummary | null): NowLine | null {
  const fields = ledger === null ? null : frontmatter(ledger)
  const now = fields?.get('now')
  if (fields && now) {
    const at = Date.parse(fields.get('nowAt') ?? '')
    return { text: now, at: Number.isNaN(at) ? null : at }
  }
  const stage = summary?.stages.find((s) => s.id === summary.current)
  return stage?.status === 'fail' && stage.headline ? { text: stage.headline, at: null } : null
}
