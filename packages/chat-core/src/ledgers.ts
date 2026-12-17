// Where Eva keeps work-item ledgers (Eva's .omp/tools/lib/ticket-paths.ts): `work/items/<key>.md`,
// and eCard tickets in a folder of their own, `work/ecard/ENG-n/ENG-n.md`. A ticket opened before the
// move keeps the old path until it is migrated; a key with both is read from `work/ecard`.
import * as fs from 'node:fs'
import * as path from 'node:path'

export const ITEMS_DIR = 'work/items'
export const ECARD_DIR = 'work/ecard'
const ECARD_KEY = /^ENG-\d+$/

const list = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * Every ledger file by stem: `<stem>.md` under work/items (companions like `ENG-1.pr.md` and the
 * generated `_index.md` are not ledgers) and `work/ecard/<KEY>/<KEY>.md`, which wins a key in both.
 */
export function ledgerFiles(root: string): Map<string, string> {
  const out = new Map<string, string>()
  const items = path.join(root, ITEMS_DIR)
  for (const name of list(items)) {
    if (!name.endsWith('.md')) continue
    const stem = name.slice(0, -'.md'.length)
    if (stem === '' || stem.includes('.') || stem.startsWith('_')) continue
    out.set(stem, path.join(items, name))
  }
  const ecard = path.join(root, ECARD_DIR)
  for (const key of list(ecard)) {
    if (!ECARD_KEY.test(key)) continue
    const file = path.join(ecard, key, `${key}.md`)
    if (fs.existsSync(file)) out.set(key, file)
  }
  return out
}

/** The ledger file of `key` (work/ecard first), or null when it has none. */
export function ledgerFile(root: string, key: string): string | null {
  const ecard = path.join(root, ECARD_DIR, key, `${key}.md`)
  if (ECARD_KEY.test(key) && fs.existsSync(ecard)) return ecard
  const items = path.join(root, ITEMS_DIR, `${key}.md`)
  return fs.existsSync(items) ? items : null
}

/** The ledger's path from Eva's root (`work/items/x.md`, `work/ecard/ENG-1/ENG-1.md`). */
export function ledgerLabel(file: string): string {
  const at = file.search(/\/work\/(items|ecard)\//)
  return at < 0 ? file : file.slice(at + 1)
}

/** Whether a change under work/ecard can touch a ledger: a ticket folder itself, or its `<KEY>.md`. */
export function ecardLedgerChange(ecardRoot: string, p: string): boolean {
  const rel = path.relative(ecardRoot, p).split(path.sep)
  return rel.length < 2 || (rel.length === 2 && rel[1] === `${rel[0]}.md`)
}
