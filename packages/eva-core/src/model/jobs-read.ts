// Read-only reader for jobs/ and jobs/.runs/. Never writes: the runner owns .runs. Async all the
// way: the desktop calls it on its main thread, which every keypress passes through.
import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { everyMs, JobDoc, nameError, nextDue } from './jobs'

export type RunState = 'running' | 'ok' | 'failed' | 'never' | 'other'

export interface JobSummary {
  name: string
  description: string | null
  every: string | null
  enabled: boolean
  scheduled: boolean
  maxRun: string | null
  keep: string | null
  lastRunAt: number | null
  runState: RunState
  runStateRaw: string | null
  runNote: string | null
  sessionFile: string | null
  nextDueAt: number | null
  hasScript: boolean
}

export interface JobsReadOpts {
  pidAlive?: (pid: number) => boolean
  fileExists?: (path: string) => boolean | Promise<boolean>
}

const RUN_ID = /^\d{4}-\d{2}-\d{2}T\d{6}$/

/** Signal 0 only checks existence and sends nothing; EPERM means alive. */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** A lock is live when its first whitespace token is a live pid (the runner's rule). */
export function isLockLive(text: string, pidAlive: (pid: number) => boolean): boolean {
  const pid = Number(text.trim().split(/\s+/)[0])
  if (!Number.isInteger(pid) || pid <= 0) return false
  return pidAlive(pid)
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function lockLive(path: string, pidAlive: (pid: number) => boolean): Promise<boolean> {
  if (!(await exists(path))) return false
  const text = await readText(path)
  // Unreadable lock: conservative, treat as live.
  if (text === null) return true
  return isLockLive(text, pidAlive)
}

interface Latest {
  state: string
  note: string | null
  sessionFile: string | null
}

/** The newest run that wrote its status: run ids sort by time, so it is probed newest first. */
async function latestRun(runsDir: string): Promise<Latest | null> {
  let ids: string[]
  try {
    ids = (await readdir(runsDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && RUN_ID.test(e.name))
      .map((e) => e.name)
      .sort()
  } catch {
    return null
  }
  for (let i = ids.length - 1; i >= 0; i--) {
    const text = await readText(join(runsDir, ids[i]!, 'status.json'))
    // No status yet (a run just starting): the one before it is the latest that says anything.
    if (text === null) continue
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      const str = (k: string) => (typeof json[k] === 'string' ? (json[k] as string) : null)
      return {
        state: str('state') ?? 'unknown',
        note: str('note'),
        sessionFile: str('sessionFile'),
      }
    } catch {
      return null
    }
  }
  return null
}

export async function readJobRun(
  root: string,
  name: string,
  opts: JobsReadOpts = {},
): Promise<Pick<JobSummary, 'lastRunAt' | 'runState' | 'runStateRaw' | 'runNote' | 'sessionFile'>> {
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const fileExists = opts.fileExists ?? exists
  const runs = join(root, 'jobs', '.runs')
  const [lastText, latest, locked] = await Promise.all([
    readText(join(runs, name, 'last-run')),
    latestRun(join(runs, name)),
    lockLive(join(runs, `${name}.lock`), pidAlive),
  ])
  const lastN = lastText === null ? NaN : Number(lastText.trim())
  const lastRunAt = Number.isFinite(lastN) && lastN > 0 ? Math.floor(lastN) : null
  const sessionFile =
    latest?.sessionFile && (await fileExists(latest.sessionFile)) ? latest.sessionFile : null
  const base = { lastRunAt, runNote: latest?.note?.slice(0, 500) ?? null, sessionFile }
  if (locked) return { ...base, runState: 'running', runStateRaw: null }
  if (!latest) return { ...base, runState: 'never', runStateRaw: null }
  switch (latest.state) {
    case 'done':
      return { ...base, runState: 'ok', runStateRaw: null }
    case 'failed':
    case 'timeout':
    case 'killed':
      return { ...base, runState: 'failed', runStateRaw: null }
    default:
      return { ...base, runState: 'other', runStateRaw: latest.state }
  }
}

function firstLine(body: string): string | null {
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (t) return t.slice(0, 500)
  }
  return null
}

/** Every job under root/jobs, sorted by name. */
export async function listJobs(root: string, opts: JobsReadOpts = {}): Promise<JobSummary[]> {
  let names: string[]
  try {
    names = (await readdir(join(root, 'jobs'), { withFileTypes: true }))
      .filter(
        (e) =>
          e.isDirectory() &&
          !e.name.startsWith('.') &&
          nameError(e.name) === null &&
          e.name.length <= 64,
      )
      .map((e) => e.name)
  } catch {
    return []
  }
  const jobs = await Promise.all(
    names.sort().map(async (name): Promise<JobSummary | null> => {
      const text = await readText(join(root, 'jobs', name, 'job.md'))
      if (text === null) return null
      const doc = JobDoc.parse(text)
      const s = doc.settings()
      const run = await readJobRun(root, name, opts)
      return {
        name,
        description: firstLine(doc.steps()),
        every: s.every || null,
        enabled: s.enabled,
        scheduled: s.enabled && everyMs(s.every) !== null,
        maxRun: s.maxRun || null,
        keep: s.keep || null,
        ...run,
        nextDueAt: nextDue(s, run.lastRunAt),
        hasScript: doc.get('script') !== null,
      }
    }),
  )
  return jobs.filter((j): j is JobSummary => j !== null)
}
