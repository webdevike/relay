// Mark as handled for an agent card's own Needs you (kind `agent`). derive.ts makes that reason
// from the local run, so the host never has it and its handled.json can't clear it; main keeps it
// here (config dir, `agent-handled.json`): per ticket key, the evidence (the reason's hash) Isaac
// cleared. A new reason has a new hash and shows again.
import { z } from 'zod'
import type { HandledTarget } from '@relay/protocol'
import type { ConfigStore } from '../config-store'

const FILE = 'agent-handled.json'

const AgentHandledFile = z.object({ v: z.literal(1), needs: z.record(z.string(), z.string()) })

type NeedsTarget = Extract<HandledTarget, { kind: 'needs' }>

/** Whether Mark as handled clears an agent card's own reason (kept here, not on the host). */
export function isAgentNeeds(target: HandledTarget): target is NeedsTarget {
  return target.kind === 'needs' && target.reasonKind === 'agent'
}

/** Ticket key to the cleared reason's evidence. */
export function agentHandled(config: ConfigStore): ReadonlyMap<string, string> {
  const parsed = AgentHandledFile.safeParse(config.readJson<unknown>(FILE, null))
  return new Map(parsed.success ? Object.entries(parsed.data.needs) : [])
}

/** Clears this reason (or, `undo`, brings the key's reason back). */
export function markAgentHandled(config: ConfigStore, target: NeedsTarget, undo: boolean): void {
  const needs = Object.fromEntries(agentHandled(config))
  if (undo) delete needs[target.itemId]
  else needs[target.itemId] = target.evidence
  config.writeJson(FILE, { v: 1, needs })
}
