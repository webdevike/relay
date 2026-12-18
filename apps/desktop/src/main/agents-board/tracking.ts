// Each assistant's "Currently tracking" override, `work/eva/agents/<id>/tracking.json` (written by
// `relay-linux tracking`), read for the Agents board and parsed again only when the file changed.
// The board's watch on work/eva/agents brings a change to the rail at once. A file that fails
// validation is ignored with a warning (logged once per change), so the rail keeps the default
// rule and never goes blank.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { TrackingOverrideSchema, type AgentBoard } from '@evaos/contract'

type Tracking = AgentBoard['tracking'][string]

const NONE: Tracking = { override: null, warning: null }

export function trackingFile(evaRoot: string, agentId: string): string {
  return path.join(evaRoot, 'work/eva/agents', agentId, 'tracking.json')
}

function parse(file: string): Tracking {
  let json: unknown
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { override: null, warning: `${file} is not JSON; ignored` }
  }
  const r = TrackingOverrideSchema.safeParse(json)
  if (r.success) return { override: r.data, warning: null }
  const issue = r.error.issues[0]
  const where = issue?.path.join('.') || 'file'
  return { override: null, warning: `${file} ignored: ${where}: ${issue?.message}`.slice(0, 400) }
}

export class TrackingReader {
  private readonly seen = new Map<string, { mtimeMs: number; size: number; value: Tracking }>()

  constructor(private readonly evaRoot: string) {}

  read(agentId: string): Tracking {
    const file = trackingFile(this.evaRoot, agentId)
    let st: fs.Stats
    try {
      st = fs.statSync(file)
    } catch {
      this.seen.delete(file)
      return NONE
    }
    const hit = this.seen.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value
    const value = parse(file)
    if (value.warning) console.warn(`tracking: ${value.warning}`)
    this.seen.set(file, { mtimeMs: st.mtimeMs, size: st.size, value })
    return value
  }
}
