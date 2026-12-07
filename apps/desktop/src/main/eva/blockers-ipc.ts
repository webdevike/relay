import * as fs from 'node:fs'
import * as path from 'node:path'
import { BlockersFileSchema, type BlockersFile } from '@evaos/contract'
import type { MainContext } from '../context'
import { handle } from '../ipc/handle'

/** Astra's auto-work scan writes this; the path is fixed, the renderer supplies none. */
export const BLOCKERS_FILE = 'work/eva/agents/astra/blockers.json'

/** The blockers file, or null when it is missing, unreadable or not the contract's shape (no card). */
export function readBlockers(root: string): BlockersFile | null {
  try {
    const parsed = BlockersFileSchema.safeParse(
      JSON.parse(fs.readFileSync(path.join(root, BLOCKERS_FILE), 'utf8')),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function registerBlockersIpc(ctx: MainContext): void {
  handle(ctx, 'eva.blockers', () => readBlockers(ctx.env.evaRoot))
}
