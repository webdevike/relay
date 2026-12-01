// Isaac's shipped work for the Board Timeline, read on this Mac with its `gh` login: his merged
// eCardSystems PRs (the gh user's) and node-storefront-service's prod deploys, which storefront PRs
// ship with. `timeline.facts` joins it to the host's release facts. Only a live app in local mode
// reads (not a thin client, dev or e2e). This is the one shipped-work source: a Relay Host that
// serves it replaces this file.
import * as os from 'node:os'
import type { ShippedFacts, ShippedPr } from '@evaos/contract'
import type { MainContext } from '../context'
import type { ToolRun } from '../context-popover/pr-source'

/** A read is reused this long; a failed read is not kept. */
const TTL_MS = 5 * 60_000
const STOREFRONT_REPO = 'eCardSystems/node-storefront-service'
const RELEASE_WORKFLOW = 'Production Deployment'
/** How far back shipped work goes. */
const HISTORY_DAYS = 49
const PAGE = 100
const MAX_PAGES = 5

const MERGED = `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: ${PAGE}, after: $after) {
  nodes { ... on PullRequest { number title url mergedAt baseRefName headRefName repository { name } } }
  pageInfo { hasNextPage endCursor } } }`

interface RawPr {
  number: number
  title: string
  url: string
  mergedAt: string
  baseRefName: string
  headRefName: string
  repository: { name: string }
}

export type ShippedRead = ShippedFacts & { notes: string[] }

const pad = (n: number): string => String(n).padStart(2, '0')

/** Successful prod deploy run times on `repo`'s main, oldest first. */
async function readDeploys(run: ToolRun, repo: string): Promise<string[]> {
  const r = await run(
    'gh',
    [
      'run',
      'list',
      '-R',
      repo,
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
  if (r.code !== 0) throw new Error(`gh run list (${repo}) failed`)
  return (JSON.parse(r.stdout) as { createdAt: string }[]).map((x) => x.createdAt).sort()
}

/** The gh user's merged eCardSystems PRs since `since`. */
async function readMerged(run: ToolRun, since: string): Promise<ShippedPr[]> {
  const q = `author:@me org:eCardSystems is:pr is:merged merged:>=${since}`
  const out: ShippedPr[] = []
  let after: string | null = null
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ['api', 'graphql', '-f', `query=${MERGED}`, '-f', `q=${q}`]
    if (after) args.push('-f', `after=${after}`)
    const r = await run('gh', args, os.homedir())
    if (r.code !== 0) throw new Error('gh search for merged PRs failed')
    const { nodes, pageInfo } = (
      JSON.parse(r.stdout) as {
        data: {
          search: {
            nodes: (RawPr | Record<string, never>)[]
            pageInfo: { hasNextPage: boolean; endCursor: string | null }
          }
        }
      }
    ).data.search
    for (const n of nodes)
      if ('number' in n)
        out.push({
          repo: n.repository.name,
          number: n.number,
          url: n.url,
          title: n.title,
          mergedAt: n.mergedAt,
          base: n.baseRefName,
          head: n.headRefName,
        })
    if (!pageInfo.hasNextPage) break
    after = pageInfo.endCursor
  }
  return out
}

/**
 * Reads shipped work (cached); never rejects: an unreadable part is null with its note. `run`
 * null: a thin client, which has no gh login.
 */
export function shippedReader(ctx: MainContext, run: ToolRun | null): () => Promise<ShippedRead> {
  let cached: { at: number; facts: Promise<ShippedRead> } | null = null

  const load = async (): Promise<ShippedRead> => {
    const d = new Date(Date.now() - HISTORY_DAYS * 86_400_000)
    const since = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    if (!run || !ctx.env.live || ctx.env.e2e) {
      const why = run
        ? 'This instance reads no shipped work from GitHub'
        : 'Shipped work is read only on the Mac with the gh login'
      return { since, storefrontDeploys: null, prs: null, notes: [why] }
    }
    const notes: string[] = []
    const soft = <T>(what: string, p: Promise<T>): Promise<T | null> =>
      p.catch((e: unknown) => {
        notes.push(`${what} unavailable: ${(e as Error).message}`)
        return null
      })
    const [storefrontDeploys, prs] = await Promise.all([
      soft('Storefront release history', readDeploys(run, STOREFRONT_REPO)),
      soft('Your merged PRs', readMerged(run, since)),
    ])
    return { since, storefrontDeploys, prs, notes }
  }

  return () => {
    if (!cached || Date.now() - cached.at > TTL_MS) {
      const facts = load()
      cached = { at: Date.now(), facts }
      void facts.then((f) => {
        if (f.notes.length > 0 && cached?.facts === facts) cached = null
      })
    }
    return cached.facts
  }
}
