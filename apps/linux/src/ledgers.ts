// Where Eva keeps work-item ledgers (Eva's .omp/tools/lib/ticket-paths.ts): `work/items/<key>.md`,
// and eCard tickets in a folder of their own, `work/ecard/ENG-n/ENG-n.md`. A ticket opened before the
// move keeps the old path until it is migrated; a key with both is read from `work/ecard`.
// Same rules as the desktop's @evaos/chat-core/ledgers.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ECARD_KEY = /^ENG-\d+$/;

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Every ledger file by stem: `<stem>.md` under work/items (companions like `ENG-1.pr.md` and the
 * generated `_index.md` are not ledgers) and `work/ecard/<KEY>/<KEY>.md`, which wins a key in both.
 */
export function ledgerFiles(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const items = join(root, "work", "items");
  for (const name of list(items)) {
    if (!/^[A-Za-z0-9-]+\.md$/.test(name) || name.startsWith("_")) continue;
    out.set(name.slice(0, -".md".length), join(items, name));
  }
  const ecard = join(root, "work", "ecard");
  for (const key of list(ecard)) {
    if (!ECARD_KEY.test(key)) continue;
    const file = join(ecard, key, `${key}.md`);
    if (existsSync(file)) out.set(key, file);
  }
  return out;
}

/** The ledger file of `key` (work/ecard first), or null when it has none. */
export function ledgerFile(root: string, key: string): string | null {
  const ecard = join(root, "work", "ecard", key, `${key}.md`);
  if (ECARD_KEY.test(key) && existsSync(ecard)) return ecard;
  const items = join(root, "work", "items", `${key}.md`);
  return existsSync(items) ? items : null;
}
