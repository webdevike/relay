// An agent session's tail (omp jsonl) as the ticket detail's live feed: each tool call in plain
// words (`Running the unit tests`, `Writing the PR description`) and the agent's own short
// messages. Pure: live.ts reads the bytes.
import { oneLine } from '@evaos/chat-core/session'
import type { VaultLiveStep } from '@evaos/contract'

/** Steps the feed keeps (the view shows the last ~10). */
export const MAX_STEPS = 20

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

const STAGE_WORD: Record<string, string> = {
  spec: 'Spec',
  build: 'Build',
  'prove-it': 'Prove it',
  'break-it': 'Break it',
  pr: 'PR',
  'self-review': 'Self-review',
  'self-qa': 'Self-QA',
}

/** A file as its role in the ticket reads (`the PR description`), else its name. */
export function fileWords(p: string): string {
  const name = p.slice(p.lastIndexOf('/') + 1)
  if (name === 'pr-body.md') return 'the PR description'
  if (name === 'spec.md' || name === 'ticket.md') return 'the spec'
  if (name === 'prove-it.md') return 'the proof notes'
  if (name === 'qa.md') return 'the self-QA notes'
  if (name === 'check.md' || name === 'check.json') return 'the stage check'
  if (/^[A-Z][A-Z0-9]*-\d+\.md$/.test(name)) return 'the ledger'
  const round = /^round-(\d+)\.md$/.exec(name)
  if (round) return `the break-it round ${round[1]} notes`
  return name
}

/** What a shell command does, in plain words; the first rule that matches wins. */
const COMMANDS: ReadonlyArray<[RegExp, string | ((m: RegExpExecArray) => string)]> = [
  [/check-([a-z-]+)\.ts/, (m) => `Running the ${STAGE_WORD[m[1]!] ?? m[1]} check`],
  [/\bproof\.ts\b/, 'Posting the proof'],
  [/\breply\.ts\b/, 'Replying to a comment'],
  [/\bwork\.ts\b/, 'Updating the ledger'],
  [/\bpr\s+create\b/, 'Opening the PR'],
  [/\bforge\.ts\b|\bgh\s+pr\b|\btea\s+pr/, 'Checking the PR'],
  [/\bgit\s+commit\b/, 'Committing the change'],
  [/\bgit\s+push\b/, 'Pushing the branch'],
  [/\bgit\s+(rebase|merge|pull)\b/, 'Bringing the branch up to date'],
  [/playwright|\be2e\b/, 'Running the end-to-end tests'],
  [/vitest|\bjest\b|\bbun\s+test\b|\b(pnpm|npm|yarn)\s+(run\s+)?test/, 'Running the unit tests'],
  [/\btsc\b|typecheck/, 'Type-checking'],
  [/eslint|prettier|\blint\b/, 'Linting'],
  [/\b(pnpm|npm|yarn)\s+(run\s+)?build\b|vite\s+build/, 'Building the app'],
  [/ecard-app-switch|\b(pnpm|npm|yarn)\s+(run\s+)?dev\b/, 'Starting the app'],
  [/ui-check|screenshot/, 'Taking screenshots'],
  [/\b(pnpm|npm|bun|yarn)\s+(i|install)\b/, 'Installing dependencies'],
  [/\bgit\s+(diff|log|show|status|blame)\b/, 'Looking at the changes'],
  [/\blinear\s+issue\b/, 'Reading the Linear ticket'],
  [/\bcurl\b/, 'Checking the running app'],
  [/\b(rg|grep)\b/, 'Searching the code'],
  [/\b(cat|sed\s+-n|head|tail|ls)\b/, 'Reading files'],
  [/\bpython3?\b|\b(node|bun)\s+-e\b|\bbun\s+\S+\.(ts|js|mjs)\b/, 'Running a script'],
]

/** A command without its leading `cd <dir> &&` / `export ...;` set-up. */
const commandBody = (cmd: string): string =>
  cmd.replace(/^(\s*(cd\s+\S+|export\s+[^;&]+)\s*(&&|;)\s*)+/, '').trim()

export function commandWords(cmd: string): string {
  const body = commandBody(cmd)
  for (const [re, words] of COMMANDS) {
    const m = re.exec(body)
    if (m) return typeof words === 'string' ? words : words(m)
  }
  return 'Running a command'
}

/** A tool call in plain words, with the raw bit it came from for a tooltip. */
export function toolWords(name: string, args: unknown): { text: string; detail: string | null } {
  const a = isObj(args) ? args : {}
  const path = str(a.path) ?? str(a.file_path) ?? null
  const detail = (s: string | null | undefined): string | null => (s ? oneLine(s, 200) : null)
  switch (name) {
    case 'bash': {
      const cmd = str(a.command) ?? ''
      return { text: commandWords(cmd), detail: detail(commandBody(cmd)) }
    }
    case 'read':
      return { text: path ? `Reading ${fileWords(path)}` : 'Reading files', detail: detail(path) }
    case 'edit':
    case 'ast_edit':
      return { text: path ? `Editing ${fileWords(path)}` : 'Editing code', detail: detail(path) }
    case 'write':
      // `agent://<name>` is a message to a helper the session started.
      if (path?.startsWith('agent://'))
        return { text: 'Messaging a helper', detail: detail(path.slice('agent://'.length)) }
      return { text: path ? `Writing ${fileWords(path)}` : 'Writing a file', detail: detail(path) }
    case 'grep':
    case 'ast_grep':
      return { text: 'Searching the code', detail: detail(str(a.pattern)) }
    case 'glob':
    case 'find':
      return { text: 'Finding files', detail: detail(str(a.pattern) ?? path) }
    case 'lsp':
      return { text: 'Looking up code', detail: null }
    case 'eval':
      return { text: 'Running a script', detail: null }
    case 'task': {
      const tasks = Array.isArray(a.tasks) ? a.tasks.filter(isObj) : []
      const agents = tasks.map((t) => str(t.agent) ?? 'helper')
      if (agents.includes('break-it')) return { text: 'Starting a break-it attack', detail: null }
      const n = Math.max(1, tasks.length)
      return {
        text: `Handing work to ${n === 1 ? 'a helper' : `${n} helpers`}`,
        detail: detail(tasks.map((t) => str(t.name) ?? str(t.agent) ?? '').join(', ')),
      }
    }
    case 'wait':
      return { text: 'Waiting for a background job', detail: null }
    case 'web_search':
      return { text: 'Searching the web', detail: detail(str(a.query)) }
    case 'browse':
    case 'browser':
      return { text: 'Using the browser', detail: detail(str(a.goal) ?? str(a.url)) }
    case 'todo':
      return { text: 'Updating its checklist', detail: null }
    case 'ask':
      return { text: 'Asking a question', detail: null }
    default:
      return { text: `Using ${name.replace(/_/g, ' ')}`, detail: null }
  }
}

/** The steps of a session's jsonl tail, oldest first (whole lines; a cut first line is skipped). */
export function sessionTail(text: string): VaultLiveStep[] {
  const steps: VaultLiveStep[] = []
  const calls = new Map<string, VaultLiveStep>()
  let time = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(entry)) continue
    const at = Date.parse(str(entry.timestamp) ?? '')
    if (Number.isFinite(at)) time = at
    if (entry.type !== 'message' || !isObj(entry.message)) continue
    const m = entry.message
    if (m.role === 'toolResult') {
      const step = calls.get(str(m.toolCallId) ?? '')
      if (step) step.done = true
      continue
    }
    if (m.role !== 'assistant') continue
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (!isObj(c)) continue
      if (c.type === 'text') {
        const t = oneLine(str(c.text) ?? '', 300)
        if (t !== '') steps.push({ at: time, kind: 'said', text: t, detail: null, done: true })
      } else if (c.type === 'toolCall') {
        const { text: words, detail } = toolWords(str(c.name) ?? 'tool', c.arguments)
        const last = steps.at(-1)
        // The same step again (a run of waits or reads) is one row.
        if (last?.kind === 'tool' && last.text === words && last.done) {
          last.at = time
          last.done = false
          last.detail = detail ?? last.detail
          calls.set(str(c.id) ?? '', last)
          continue
        }
        const step: VaultLiveStep = { at: time, kind: 'tool', text: words, detail, done: false }
        steps.push(step)
        calls.set(str(c.id) ?? '', step)
      }
    }
  }
  return steps.slice(-MAX_STEPS)
}
