import * as os from 'node:os'
import type { Assistant, ContextQuery, ContextSnapshot, ExperimentRow } from '@evaos/contract'
import { listJobs, type JobSummary } from '@evaos/eva-core/model/jobs-read'
import type { ChatHandles } from '../chat'
import type { MainContext } from '../context'
import type { PrSource, ToolRun } from './pr-source'
import { clockFor } from '../eva/runtime'
import { relayConfigDir } from '../relay/device'
import type { ExperimentsService } from '../experiments/experiments-service'
import { emit, handle } from '../ipc/handle'
import type { WriteQueue } from '../write-queue'
import { BackgroundCache } from './bg-cache'
import { readGit, type GitFacts } from './git'
import { ItemReader } from './items'
import { PinStore } from './pins'
import { hostThreadFile, LineCache } from './sessions'
import { buildSnapshot } from './snapshot'

/** Test Bench folders are listed at most this often. */
const EXPERIMENTS_TTL_MS = 5_000
/** Jobs and their latest runs are read (async) at most this often. */
const JOBS_TTL_MS = 5_000
/** Work item ledgers are listed at most this often. */
const ITEMS_TTL_MS = 5_000
/**
 * File-change bursts become one `context.changed`: soon while the popover is open, rarely while
 * it is closed (then only the header button shows the snapshot, and any session file write in
 * any store is a change).
 */
const CHANGED_OPEN_MS = 400
const CHANGED_CLOSED_MS = 5_000
/** A snapshot answers asks for the same place this long while nothing it reads changed. */
const MEMO_OPEN_MS = 1_000
const MEMO_CLOSED_MS = 5_000

/**
 * `context.get` (the popover's snapshot), `context.pin` / `context.unpin`, and `context.changed`
 * whenever a background gh or git read, a pin, or a session file changes what it would show.
 * Snapshots are built only when asked, and an ask that nothing changed since answers the last one.
 */
export function registerContext(
  ctx: MainContext,
  queue: WriteQueue,
  chat: Pick<
    ChatHandles,
    'placeOf' | 'onSessionsChanged' | 'assistants' | 'relaySessions' | 'sessionFile'
  >,
  experiments: ExperimentsService,
  run: ToolRun,
  prs: PrSource,
): void {
  const home = os.homedir()
  const clock = clockFor(ctx)
  let timer: NodeJS.Timeout | undefined
  /** Whether the popover was open at the last ask. */
  let open = false
  /** Bumped by every change a snapshot could show. */
  let epoch = 0
  const changed = (): void => {
    epoch++
    if (timer) return
    timer = setTimeout(
      () => {
        timer = undefined
        emit(ctx, 'context.changed', {})
      },
      open ? CHANGED_OPEN_MS : CHANGED_CLOSED_MS,
    )
  }

  const offPrs = prs.onChange(changed)
  // Fixture data (dev, e2e) names real PRs and threads; only live data reaches GitHub and the host.
  const ghAllowed = prs.allowed
  const hostDir = ghAllowed ? (ctx.env.relayDir ?? relayConfigDir(process.env, home)) : null
  const gits = new BackgroundCache<GitFacts>({
    onChange: changed,
    hotMs: 5_000,
    coldMs: 60_000,
    backoffMs: 60_000,
  })
  const items = new ItemReader(ctx.env.evaRoot, ITEMS_TTL_MS)
  const pins = new PinStore(ctx.config, queue)
  const lines = new LineCache()
  let benchRows: { at: number; rows: Promise<ExperimentRow[]> } | null = null
  let jobRows: { at: number; rows: Promise<JobSummary[]> } | null = null
  let memo: { key: string; epoch: number; at: number; snap: Promise<ContextSnapshot> } | null = null

  handle(ctx, 'context.get', (q) => {
    open = q.open
    const key = JSON.stringify(q)
    const now = Date.now()
    const maxAge = q.open ? MEMO_OPEN_MS : MEMO_CLOSED_MS
    if (memo && memo.key === key && memo.epoch === epoch && now - memo.at < maxAge) return memo.snap
    const snap = build(q)
    memo = { key, epoch, at: now, snap }
    snap.catch(() => {
      if (memo?.snap === snap) memo = null
    })
    return snap
  })
  const build = (q: ContextQuery): Promise<ContextSnapshot> =>
    buildSnapshot(
      {
        evaRoot: ctx.env.evaRoot,
        now: () => clock.now().getTime(),
        items: () => items.all(),
        lines,
        pins: () => pins.list(),
        placeOf: (file) => {
          try {
            return chat.placeOf(file)
          } catch {
            return null
          }
        },
        // Without a Relay link (Relay Dev) the host's own record still names each thread.
        assistants: (): Assistant[] =>
          chat
            .assistants()
            .agents.map((a) =>
              a.file !== null || hostDir === null
                ? a
                : { ...a, file: hostThreadFile(hostDir, a.id) },
            ),
        relaySessions: () => chat.relaySessions(),
        sessionFile: (id) => chat.sessionFile(id),
        pr: (repo, number, hot) => prs.get(repo, number, hot),
        git: (dir, base, hot) =>
          gits.get(`${dir}\n${base ?? ''}`, hot, () =>
            readGit((args, cwd) => run('git', args, cwd), dir, base),
          ),
        jobs: () => {
          const now = Date.now()
          if (jobRows === null || now - jobRows.at > JOBS_TTL_MS) {
            jobRows = { at: now, rows: listJobs(ctx.env.evaRoot).catch(() => []) }
          }
          return jobRows.rows
        },
        experiments: () => {
          const now = Date.now()
          if (benchRows === null || now - benchRows.at > EXPERIMENTS_TTL_MS) {
            benchRows = { at: now, rows: experiments.list().catch(() => []) }
          }
          return benchRows.rows
        },
      },
      q,
    )
  handle(ctx, 'context.pin', async ({ ref }) => {
    const out = await pins.pin(ref)
    changed()
    return { pins: out }
  })
  handle(ctx, 'context.unpin', async ({ id }) => {
    const out = await pins.unpin(id)
    changed()
    return { pins: out }
  })
  // Subagents start and finish, assistants write their notes: a session file changed.
  const offSessions = chat.onSessionsChanged(changed)
  ctx.onBeforeQuit(async () => {
    offSessions()
    offPrs()
    clearTimeout(timer)
  })
}
