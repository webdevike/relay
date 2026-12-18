// What the ticket detail view (TicketDetail.tsx) reads from a ticket folder: the ledger's fields,
// log and open questions, each stage's status, check verdict, timing and media, and which proof
// files belong to which stage. Pure: the view hands it the vault ticket and the texts it read.
import { z } from 'zod'
import { VAULT_STAGES, type VaultFile, type VaultTicket } from '@evaos/contract'
import { frontmatter } from '@evaos/chat-core/work'
import { STAGE_LABEL } from './StageStrip'

/** Past the build flow (`11 After merge`): the index after the seven stages. */
export const PAST = VAULT_STAGES.length

/** A stage as the view shows it: its check's verdict, else where the ledger's stage puts it. */
export type StageStatus = 'pass' | 'fail' | 'current' | 'unchecked' | 'upcoming'

export const STATUS_WORD: Record<StageStatus, string> = {
  pass: 'Passed',
  fail: 'Failed',
  current: 'In progress',
  unchecked: 'Done, no check',
  upcoming: 'Not started',
}

export interface LogEntry {
  /** `YYYY-MM-DD`, or empty for an undated line. */
  date: string
  kind: 'move' | 'note'
  text: string
  /** A move's target stage index (PAST beyond the flow), else null. */
  to: number | null
}

export interface Ledger {
  fields: Map<string, string>
  log: LogEntry[]
  open: string[]
}

/** The `- ` lines of the ledger's `## <name>` section. */
function sectionLines(md: string, name: string): string[] {
  const lines = md.split(/\r?\n/)
  const at = lines.findIndex((l) => l.trim() === `## ${name}`)
  if (at < 0) return []
  const out: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (line.startsWith('## ')) break
    if (line.startsWith('- ')) out.push(line.slice(2).trim())
  }
  return out
}

/**
 * A ledger stage label as a stage index: the build flow's (`03_prove-it`, `01_spec: posted`) or the
 * older numbered flow's (`9 PR (draft)`); PAST beyond the flow (`11 After merge`), null when unknown.
 */
export function stageIndex(label: string): number | null {
  const icm = VAULT_STAGES.findIndex((s) => label.includes(s))
  if (icm >= 0) return icm
  if (/break-it/.test(label)) return 3
  const n = Number.parseInt(label, 10)
  if (Number.isNaN(n)) return null
  if (n <= 2) return 0
  if (n <= 6) return 1
  if (n <= 9) return n - 5
  if (n === 10) return 5
  return PAST
}

export function parseLedger(text: string): Ledger {
  const log = sectionLines(text, 'Log').map((line): LogEntry => {
    const move = /^(\d{4}-\d{2}-\d{2}) · (.*)$/.exec(line)
    if (move) {
      const what = move[2]!
      const target = what.includes(' > ')
        ? what.slice(what.lastIndexOf(' > ') + 3)
        : what.replace(/^opened at /, '')
      return { date: move[1]!, kind: 'move', text: what, to: stageIndex(target) }
    }
    const note = /^(\d{4}-\d{2}-\d{2}): (.*)$/.exec(line)
    return note
      ? { date: note[1]!, kind: 'note', text: note[2]!, to: null }
      : { date: '', kind: 'note', text: line, to: null }
  })
  const open = sectionLines(text, 'Open').map((l) => l.replace(/^\d{4}-\d{2}-\d{2}: /, ''))
  return { fields: frontmatter(text), log, open }
}

/** The log by the stage the ticket was in when each line was written (never moving back). */
export function logByStage(log: readonly LogEntry[]): LogEntry[][] {
  const out: LogEntry[][] = Array.from({ length: PAST + 1 }, () => [])
  let at = 0
  for (const e of log) {
    if (e.to !== null) at = Math.max(at, e.to)
    out[at]!.push(e)
  }
  return out
}

/** A move line in stage words: `05_pr > 06_self-review` reads as `PR`, `Self-review`. */
export function moveParts(text: string): { from: string | null; to: string } {
  const words = (s: string): string =>
    s.replace(/\b0[1-7]_[a-z-]+/g, (id) => STAGE_LABEL[id as keyof typeof STAGE_LABEL] ?? id)
  const at = text.lastIndexOf(' > ')
  if (at < 0) return { from: null, to: words(text.replace(/^opened at /, 'Opened at ')) }
  return { from: words(text.slice(0, at)), to: words(text.slice(at + 3)) }
}

export interface CheckParts {
  /** The one result line: a fail's reason, else the check's first note. */
  summary: string
  /** The rest of the notes (Markdown), without the "Checked by" footer. */
  rest: string
  /** When the check ran (ISO), from its footer. */
  at: string | null
}

/** A check.md as the stage shows it: one result line, the other notes, and when it ran. */
export function checkParts(text: string, reason: string | null): CheckParts {
  const lines = text.split(/\r?\n/).slice(1)
  const footer = lines.find((l) => l.startsWith('Checked by '))
  const at = /(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(footer ?? '')?.[1] ?? null
  const notes = lines.filter((l) => l !== footer && l.trim() !== '')
  const first = notes[0]?.replace(/^\s*[-*]\s+/, '') ?? ''
  const summary = reason ?? first
  const rest = (summary === first ? notes.slice(1) : notes).join('\n').trim()
  return { summary, rest, at }
}

/**
 * A stage's check.json (Eva's build checks write it beside check.md, flows/build/_tools/lib.ts
 * CheckReport): a plain headline, the findings as short rows with their detail, who acts next.
 */
const ReportSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  headline: z.string(),
  /** 2-4 plain sentences, consequence first (break-it's SUMMARY, else a short why); '' without. */
  summary: z.string().catch(''),
  /** How many findings carry each impact (`crash`, `data leak`...), worst first. */
  impactCounts: z.record(z.string(), z.number().int().positive()).catch({}),
  next: z.string().catch(''),
  findings: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        /** Markdown: the finding's full text (a break's repro and evidence). */
        detail: z.string(),
        /** `file:line` as the stage output names it. */
        where: z.string().optional(),
        /** That file from Eva's root, when the check found it in a worktree. */
        path: z.string().optional(),
        line: z.number().int().positive().optional(),
        severity: z.string().optional(),
        /** What the failure costs: `data leak`, `security`, `crash`, `wrong result`... */
        impact: z.string().optional(),
      }),
    )
    .catch([]),
  /** Files with the detail (check.md, a round file), from Eva's root. */
  files: z.array(z.string()).catch([]),
})
export type CheckReport = z.infer<typeof ReportSchema>
export type Finding = CheckReport['findings'][number]

/** A check.json's report; null when it is missing or not one. */
export function parseReport(text: string | null): CheckReport | null {
  if (text === null) return null
  try {
    const r = ReportSchema.safeParse(JSON.parse(text))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

const VIDEO = /\.(mp4|webm|mov|m4v)$/i

export interface MediaItem {
  /** From Eva's root. */
  path: string
  name: string
  kind: 'image' | 'video'
}

function mediaOf(f: VaultFile): MediaItem | null {
  if (f.kind === 'image') return { path: f.path, name: f.name, kind: 'image' }
  return VIDEO.test(f.name) ? { path: f.path, name: f.name, kind: 'video' } : null
}

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

/**
 * Each stage's media: proof files its notes (the stage's Markdown) name, then its own folder's
 * images and videos. Proof no stage names goes to Prove it.
 */
export function stageMedia(
  ticket: VaultTicket,
  text: (path: string) => string | null,
): MediaItem[][] {
  const proof = ticket.proof.map(mediaOf).filter((m) => m !== null)
  const notes = ticket.stages.map((s) =>
    s.files
      .filter((f) => f.kind === 'markdown')
      .map((f) => text(f.path) ?? '')
      .join('\n'),
  )
  const named = new Set<string>()
  const out = ticket.stages.map((s, i) => {
    const mine = proof.filter((m) => notes[i]!.includes(baseName(m.path)))
    for (const m of mine) named.add(m.path)
    return [...mine, ...s.files.map(mediaOf).filter((m) => m !== null)]
  })
  const proveIt = VAULT_STAGES.indexOf('03_prove-it')
  out[proveIt]?.push(...proof.filter((m) => !named.has(m.path)))
  return out
}

/** before-X / after-X / X-before / X-after (`-`, `_` or `.` between): which side, and X. */
export function pairSide(name: string): { side: 'before' | 'after'; key: string } | null {
  const base = baseName(name)
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
  const pre = /^(before|after)[-_.](.+)$/.exec(base)
  if (pre) return { side: pre[1] as 'before' | 'after', key: pre[2]! }
  const post = /^(.+)[-_.](before|after)$/.exec(base)
  if (post) return { side: post[2] as 'before' | 'after', key: post[1]! }
  return null
}

export type MediaEntry =
  | { kind: 'one'; item: MediaItem }
  | { kind: 'pair'; key: string; before: MediaItem; after: MediaItem }

/** Image before/after pairs as one entry each, the rest as they are; a bug fix leads with its pairs. */
export function groupMedia(items: readonly MediaItem[], bug: boolean): MediaEntry[] {
  const sides = new Map<string, { before?: MediaItem; after?: MediaItem }>()
  for (const m of items) {
    const p = m.kind === 'image' ? pairSide(m.name) : null
    if (p) sides.set(p.key, { ...sides.get(p.key), [p.side]: m })
  }
  const seen = new Set<string>()
  const out: MediaEntry[] = []
  for (const m of items) {
    if (seen.has(m.path)) continue
    seen.add(m.path)
    const p = m.kind === 'image' ? pairSide(m.name) : null
    const pair = p ? sides.get(p.key) : undefined
    if (p && pair?.before && pair.after) {
      if (!out.some((e) => e.kind === 'pair' && e.key === p.key))
        out.push({ kind: 'pair', key: p.key, before: pair.before, after: pair.after })
    } else out.push({ kind: 'one', item: m })
  }
  return bug
    ? [...out.filter((e) => e.kind === 'pair'), ...out.filter((e) => e.kind === 'one')]
    : out
}

/** A bug fix, by its title or labels. */
export function isBugFix(title: string, labels: readonly string[]): boolean {
  return /\b(bug|fix(es|ed)?)\b/i.test(`${title} ${labels.join(' ')}`)
}

/** A date-only stamp reads as its midday, so it lands on its day in any zone. */
export const dayOf = (d: string): Date => new Date(d.length === 10 ? `${d}T12:00:00` : d)

export const fmtDate = (d: string): string =>
  dayOf(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

export function fmtDuration(ms: number): string {
  if (ms < 3.6e6) return `${Math.max(1, Math.round(ms / 6e4))}m`
  if (ms < 48 * 3.6e6) return `${Math.round(ms / 3.6e6)}h`
  return `${Math.round(ms / 8.64e7)}d`
}

export interface StageView {
  index: number
  label: string
  status: StageStatus
  /** A fail's reason. */
  reason: string | null
  files: VaultFile[]
  /** Its check.md, read (null when there is none or it is not read yet). */
  check: CheckParts | null
  checkPath: string | null
  /** Its check.json when it agrees with the verdict (else the view falls back to check.md). */
  report: CheckReport | null
  /** How long it took (`3h`, `20m so far`), else the day it started; empty before it starts. */
  time: string
  /** When it started (ms), null before it starts or when nothing dates it. */
  since: number | null
}

/**
 * The seven stages as the view shows them. A legacy ticket (ledger only) has no stage folders:
 * its stages are placed by the ledger's stage alone. A stage runs from the previous stage's check
 * to its own; without checks, the ledger's move dates bound it.
 */
export function stageViews(
  ticket: VaultTicket,
  ledger: Ledger | null,
  current: number | null,
  text: (path: string) => string | null,
  now: number,
): StageView[] {
  const views = VAULT_STAGES.map((id, index): StageView => {
    const s = ticket.stages.find((x) => x.id === id)
    const status: StageStatus =
      s?.status === 'pass' || s?.status === 'fail'
        ? s.status
        : current === null || index > current
          ? 'upcoming'
          : index === current
            ? 'current'
            : 'unchecked'
    const checkFile = s?.files.find((f) => f.name === 'check.md') ?? null
    const checkText = checkFile ? text(checkFile.path) : null
    const reportFile = s?.files.find((f) => f.name === 'check.json') ?? null
    const report = reportFile ? parseReport(text(reportFile.path)) : null
    return {
      index,
      label: STAGE_LABEL[id],
      status,
      reason: s?.reason ?? null,
      files: s?.files ?? [],
      check: checkText === null ? null : checkParts(checkText, s?.reason ?? null),
      checkPath: checkFile?.path ?? null,
      report: report !== null && report.verdict === status ? report : null,
      time: '',
      since: null,
    }
  })
  const moves = (ledger?.log ?? []).filter((e) => e.to !== null)
  const opened = ledger?.log.find((e) => e.date !== '')?.date ?? null
  for (const v of views) {
    if (v.status === 'upcoming') continue
    const i = v.index
    const start =
      (i > 0 ? views[i - 1]!.check?.at : null) ??
      (i === 0 ? opened : null) ??
      moves.find((m) => m.to === i)?.date ??
      null
    const end =
      v.check?.at ??
      (v.status === 'current' ? null : (moves.find((m) => (m.to ?? 0) > i)?.date ?? null))
    if (start === null) continue
    const from = dayOf(start).getTime()
    v.since = from
    const to = end === null ? null : dayOf(end).getTime()
    v.time =
      to !== null && to >= from
        ? fmtDuration(to - from)
        : v.status === 'current' && now >= from
          ? `${fmtDuration(now - from)} so far`
          : fmtDate(start)
  }
  return views
}

/** The description's first paragraph, without its headings. */
export function firstParagraph(desc: string): string {
  const body = desc.replace(/^#+ .*$/gm, '').trim()
  return body.split(/\n\s*\n/)[0]?.trim() ?? ''
}

/**
 * What a ticket is in one sentence, from its description (or spec): the house spec's "With this
 * change, ..." sentence of the first paragraph, else its first sentence; links as their words.
 */
export function whatItIs(desc: string): string {
  const para = firstParagraph(desc)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
  const sentences = para.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
  const change = sentences.find((s) => /^with this change,?\s+/i.test(s))
  if (change === undefined) return sentences[0] ?? ''
  const rest = change.replace(/^with this change,?\s+/i, '')
  return rest.charAt(0).toUpperCase() + rest.slice(1)
}

/** Bare `work/...` paths in ledger text as code spans, which the view turns into Files links. */
export const linkPaths = (s: string): string =>
  s.replace(/(?<![`\w/])(?:\/Users\/[^/\s]+\/Eva\/)?(work\/[\w./@-]+[\w/])/g, '`$1`')
