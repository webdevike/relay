// The Board Timeline's own reads on this Mac: eCard's past platform releases from GitHub (`gh`)
// and every open Linear issue assigned to Isaac (this Mac's Linear key). The host's ticket sync
// carries only recently changed tickets, so the Timeline plans from Linear directly when it can.
// Only the live app in local mode reads; elsewhere (a thin client, dev, e2e) `timeline.facts`
// answers nulls with the reason and the Timeline falls back to the host's tickets and the cadence.
import * as os from 'node:os'
import type { TimelineFacts, TimelineTicket } from '@evaos/contract'
import type { MainContext } from '../context'
import type { ToolRun } from '../context-popover/pr-source'
import { handle } from '../ipc/handle'
import { apiKey } from '../linear/linear-ipc'

/** A read is reused this long; a failed read is not kept. */
const TTL_MS = 5 * 60_000
/** The platform release: its API service's prod deploy (reports-app ships the same minute). */
const RELEASE_REPO = 'eCardSystems/node-client-api-service'
const RELEASE_WORKFLOW = 'Production Deployment'
const PAGE = 100
const MAX_PAGES = 5

const ASSIGNED = `query($after: String) { viewer { assignedIssues(first: ${PAGE}, after: $after,
  filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) {
  nodes { identifier title priority prioritySortOrder estimate
    state { name type color } projectMilestone { name targetDate } }
  pageInfo { hasNextPage endCursor } } } }`

interface RawIssue {
  identifier: string
  title: string
  priority: number
  prioritySortOrder: number
  estimate: number | null
  state: { name: string; type: string; color: string }
  projectMilestone: { name: string; targetDate: string | null } | null
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** Successful prod deploys on main, as local days, newest first. */
async function readReleases(run: ToolRun): Promise<string[]> {
  const r = await run(
    'gh',
    [
      'run',
      'list',
      '-R',
      RELEASE_REPO,
      '--workflow',
      RELEASE_WORKFLOW,
      '--branch',
      'main',
      '--status',
      'success',
      '--limit',
      '60',
      '--json',
      'createdAt',
    ],
    os.homedir(),
  )
  if (r.code !== 0) throw new Error(`gh run list (${RELEASE_REPO}) failed`)
  const days = (JSON.parse(r.stdout) as { createdAt: string }[]).map(({ createdAt }) => {
    const d = new Date(createdAt)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  })
  return [...new Set(days)].sort().reverse()
}

async function readAssigned(token: string): Promise<TimelineTicket[]> {
  const out: TimelineTicket[] = []
  let after: string | null = null
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: token },
      body: JSON.stringify({ query: ASSIGNED, variables: { after } }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`Linear answered ${res.status}`)
    const body = (await res.json()) as {
      data?: {
        viewer: {
          assignedIssues: {
            nodes: RawIssue[]
            pageInfo: { hasNextPage: boolean; endCursor: string | null }
          }
        }
      }
      errors?: { message: string }[]
    }
    if (body.errors?.length || !body.data)
      throw new Error(body.errors?.[0]?.message ?? 'Linear sent no data')
    const { nodes, pageInfo } = body.data.viewer.assignedIssues
    for (const n of nodes)
      out.push({
        key: n.identifier,
        title: n.title,
        state: n.state,
        priority: n.priority,
        prioritySortOrder: n.prioritySortOrder,
        estimate: n.estimate,
        milestone: n.projectMilestone,
      })
    if (!pageInfo.hasNextPage) break
    after = pageInfo.endCursor
  }
  return out
}

/** `run` null: no reads on this Mac (a thin client, whose host has the gh login and Linear key). */
export function registerTimelineIpc(ctx: MainContext, run: ToolRun | null): void {
  const reads = run !== null && ctx.env.live && !ctx.env.e2e
  let cached: { at: number; facts: Promise<TimelineFacts> } | null = null

  const load = async (): Promise<TimelineFacts> => {
    if (!run || !reads) {
      const why = run
        ? 'This instance reads no live GitHub or Linear data'
        : 'A thin client reads GitHub and Linear through its host'
      return { releases: null, tickets: null, notes: [why] }
    }
    const notes: string[] = []
    const token = await apiKey(ctx.env.evaRoot, ctx.env.configDir)
    if (!token) notes.push('No Linear key on this Mac (connect Linear in Settings > Connections)')
    const [releases, tickets] = await Promise.all([
      readReleases(run).catch((e: unknown) => {
        notes.push(`GitHub release history unavailable: ${(e as Error).message}`)
        return null
      }),
      token
        ? readAssigned(token).catch((e: unknown) => {
            notes.push(`Linear unavailable: ${(e as Error).message}`)
            return null
          })
        : null,
    ])
    return { releases, tickets, notes }
  }

  handle(ctx, 'timeline.facts', async () => {
    if (!cached || Date.now() - cached.at > TTL_MS) {
      const facts = load()
      cached = { at: Date.now(), facts }
      void facts.then((f) => {
        if (f.notes.length > 0 && cached?.facts === facts) cached = null
      })
    }
    return cached.facts
  })
}
