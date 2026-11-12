// Watchers: background checks an assistant runs on a schedule (a deal to look for, a wish-list
// price to recheck). The list lives in `<agentHome>/.omp/assistant/watchers.json`:
//
//   { "watchers": [ { "id": "bulk-deals", "agent": "bulk-deals", "every": "6h",
//                     "prompt": "Watcher run: check the staples list for deals", "enabled": true } ] }
//
// `id` names the watcher in the run log and the metrics, `agent` is the registry id of the
// assistant that does the work, `every` is `<n>m`, `<n>h` or `<n>d` (at least 5 minutes). On a
// managed household, optional `member` (a username, default the owner) names whose thread of the
// assistant gets the line.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdUser } from "@relay/protocol";

export const WATCHER_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const MIN_EVERY_MS = 5 * 60_000;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `every` in milliseconds: `30m`, `6h`, `1d`; null for anything else or under 5 minutes. */
export function parseEvery(text: string): number | null {
  const match = /^([1-9]\d{0,5})([mhd])$/.exec(text.trim());
  if (match === null) return null;
  const ms = Number(match[1]) * (UNIT_MS[match[2] ?? ""] ?? 0);
  return ms >= MIN_EVERY_MS ? ms : null;
}

const WatcherEntry = z.object({
  id: z.string().regex(WATCHER_ID, "id is a lowercase letter, then up to 31 lowercase letters, digits or dashes"),
  agent: z.string().regex(/^[a-z][a-z0-9-]*$/, "agent is an assistant's registry id"),
  every: z.string().refine((every) => parseEvery(every) !== null, "every is <n>m, <n>h or <n>d, at least 5m"),
  prompt: z.string().trim().min(1).max(4000),
  enabled: z.boolean().optional(),
  member: HouseholdUser.optional(),
});

const WatchersFile = z.object({ watchers: z.array(WatcherEntry) });

export interface WatcherConfig {
  readonly id: string;
  readonly agent: string;
  readonly every: string;
  readonly everyMs: number;
  readonly prompt: string;
  readonly enabled: boolean;
  /** The household member whose thread gets the line; absent: the owner's. */
  readonly member?: string;
}

export function watchersPath(agentHome: string): string {
  return join(agentHome, ".omp", "assistant", "watchers.json");
}

/** The watchers in `json` (watchers.json's content); throws a readable error for a bad file or a repeated id. */
export function parseWatchers(json: unknown): WatcherConfig[] {
  const parsed = WatchersFile.safeParse(json);
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  const seen = new Set<string>();
  return parsed.data.watchers.map((entry) => {
    if (seen.has(entry.id)) throw new Error(`watcher ${entry.id} is listed twice`);
    seen.add(entry.id);
    return { id: entry.id, agent: entry.agent, every: entry.every, everyMs: parseEvery(entry.every) ?? MIN_EVERY_MS, prompt: entry.prompt, enabled: entry.enabled ?? true, ...(entry.member === undefined ? {} : { member: entry.member }) };
  });
}

/** watchers.json at `path`; empty when the file does not exist. Throws for an unreadable or invalid one. */
export function loadWatchers(path: string): WatcherConfig[] {
  if (!existsSync(path)) return [];
  try {
    return parseWatchers(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw new Error(`${path} is not valid: ${error instanceof Error ? error.message : String(error)}`);
  }
}
