// One ticket's vault, read from disk (no electron): the ledger, the seven build stages with their
// check.md verdicts and files, and the proof folder. Only those are listed: the git worktrees a
// ticket folder also holds (`work/ecard/ENG-n/<repo>`) never are.
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  VAULT_STAGES,
  type VaultFile,
  type VaultStageId,
  type VaultStatus,
  type VaultSummary,
  type VaultTicket,
} from '@evaos/contract'
import { ECARD_DIR, ITEMS_DIR } from '@evaos/chat-core/ledgers'
import { frontmatter } from '@evaos/chat-core/work'

/** Files listed per stage or proof folder, and how deep a folder is walked. */
const MAX_FILES = 500
const MAX_DEPTH = 4

const MARKDOWN = /\.(md|markdown)$/i
const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif)$/i
const TEXT = /\.(json|jsonl|txt|log|ya?ml|csv|ts|tsx|js|mjs|html|css|diff|patch|sh)$/i

interface Where {
  key: string
  layout: 'ecard' | 'items'
  /** Absolute. */
  dir: string
  ledger: string
}

/** Where a key's ledger is: its ticket folder first (as Eva's ticket-paths.ts), else work/items. */
export function locate(root: string, key: string): Where | null {
  const dir = path.join(root, ECARD_DIR, key)
  const ledger = path.join(dir, `${key}.md`)
  if (fs.existsSync(ledger)) return { key, layout: 'ecard', dir, ledger }
  const items = path.join(root, ITEMS_DIR, `${key}.md`)
  if (fs.existsSync(items))
    return { key, layout: 'items', dir: path.join(root, ITEMS_DIR), ledger: items }
  return null
}

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** A check.md's verdict: its first line, `pass` or `fail: <why>`; no file is `none`. */
export function verdict(text: string | null): { status: VaultStatus; reason: string | null } {
  if (text === null) return { status: 'none', reason: null }
  const first = text.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (first === 'pass') return { status: 'pass', reason: null }
  const fail = /^fail\b:?\s*(.*)$/i.exec(first)
  if (fail) return { status: 'fail', reason: (fail[1] ?? '').slice(0, 400) || null }
  return { status: 'none', reason: null }
}

/** The ledger's `stage:` as one of the seven (`03_prove-it`, `01_spec: posting`), else null. */
export function currentStage(stage: string | undefined): VaultStageId | null {
  const id = /^\s*(0[1-7]_[a-z-]+)/.exec(stage ?? '')?.[1]
  return VAULT_STAGES.find((s) => s === id) ?? null
}

/** Markdown first (check.md after the stage's own), then images, then the rest; by name. */
const ORDER: Record<VaultFile['kind'], number> = { markdown: 0, image: 2, text: 3, other: 4 }
const rank = (f: VaultFile): number =>
  f.kind === 'markdown' && f.name === 'check.md' ? 1 : ORDER[f.kind]
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Every file under `dir` (its scaffold README.md left out), from Eva's `root`. */
export function folderFiles(root: string, dir: string): VaultFile[] {
  const out: VaultFile[] = []
  const walk = (abs: string, rel: string, depth: number): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return
      if (e.name.startsWith('.')) continue
      const name = rel === '' ? e.name : `${rel}/${e.name}`
      const full = path.join(abs, e.name)
      if (e.isDirectory()) {
        // Dot folders (.git) are skipped above.
        if (depth < MAX_DEPTH && e.name !== 'node_modules') walk(full, name, depth + 1)
        continue
      }
      if (!e.isFile() || name === 'README.md') continue
      let size = 0
      try {
        size = fs.statSync(full).size
      } catch {
        continue
      }
      out.push({
        path: path.relative(root, full).split(path.sep).join('/'),
        name,
        kind: MARKDOWN.test(e.name)
          ? 'markdown'
          : IMAGE.test(e.name)
            ? 'image'
            : TEXT.test(e.name)
              ? 'text'
              : 'other',
        size,
      })
    }
  }
  walk(dir, '', 0)
  return out.sort((a, b) => rank(a) - rank(b) || byName.compare(a.name, b.name))
}

/** check.json's `headline` (the check's plain one-line summary), else null. */
function headline(text: string | null): string | null {
  try {
    const h = (JSON.parse(text ?? '') as { headline?: unknown } | null)?.headline
    return typeof h === 'string' && h.trim() !== '' ? h.trim().slice(0, 400) : null
  } catch {
    return null
  }
}

function stageStates(w: Where): Array<{
  id: VaultStageId
  status: VaultStatus
  reason: string | null
  headline: string | null
}> {
  if (w.layout === 'items') return []
  return VAULT_STAGES.map((id) => {
    const v = verdict(readText(path.join(w.dir, id, 'check.md')))
    const h = v.status === 'fail' ? headline(readText(path.join(w.dir, id, 'check.json'))) : null
    return { id, ...v, headline: h }
  })
}

/** The summary's fields from a located ledger, and its `title:` for the vault. */
function summaryOf(root: string, w: Where): VaultSummary & { title: string | null } {
  const fields = frontmatter(readText(w.ledger) ?? '')
  const field = (name: string): string | null => fields.get(name)?.trim() || null
  return {
    key: w.key,
    layout: w.layout,
    current: currentStage(fields.get('stage')),
    stages: stageStates(w),
    ledger: path.relative(root, w.ledger).split(path.sep).join('/'),
    linear: field('linear'),
    pr: field('pr'),
    title: field('title')?.slice(0, 400) ?? null,
  }
}

export function readSummary(root: string, key: string): VaultSummary | null {
  const w = locate(root, key)
  if (w === null) return null
  const { title: _, ...summary } = summaryOf(root, w)
  return summary
}

export function readTicket(root: string, key: string): VaultTicket | null {
  const w = locate(root, key)
  if (w === null) return null
  return {
    ...summaryOf(root, w),
    dir: path.relative(root, w.dir).split(path.sep).join('/'),
    stages: stageStates(w).map((s) => ({ ...s, files: folderFiles(root, path.join(w.dir, s.id)) })),
    proof: w.layout === 'ecard' ? folderFiles(root, path.join(w.dir, 'proof')) : [],
  }
}

/**
 * The ticket a change under Eva's `root` touches, when it is one the vault shows: a ticket
 * folder's ledger, stage or proof file (`work/ecard/<KEY>/...`), or a legacy ledger. A worktree's
 * files are no change.
 */
export function changedKey(root: string, p: string): string | null {
  const rel = path.relative(root, p).split(path.sep)
  if (rel[0] === 'work' && rel[1] === 'items' && rel.length === 3) {
    const m = /^([A-Z][A-Z0-9]*-\d+)\.md$/.exec(rel[2] ?? '')
    return m?.[1] ?? null
  }
  if (rel[0] !== 'work' || rel[1] !== 'ecard') return null
  const key = rel[2]
  if (key === undefined || !/^[A-Z][A-Z0-9]*-\d+$/.test(key)) return null
  const top = rel[3]
  if (top === undefined) return key
  if (top === `${key}.md` || top === 'proof') return key
  return (VAULT_STAGES as readonly string[]).includes(top) ? key : null
}
