// `relay-linux tracking <agent> add|drop|reset|states|days|show`: an assistant steers its own
// "Currently tracking" rail on Isaac's word, never by hand-editing JSON. Changes go to
// `<agent home>/work/eva/agents/<agent>/tracking.json`, written atomically; Relay Desktop watches
// that folder, so the rail follows at once. Without the file the rail uses the default rule
// (In Progress or In Review in Linear, agent work in the last 3 days). `show` asks the Relay
// Desktop on this Mac (agent control `tracking.show`) what the rail shows and why. The file's shape
// is the desktop's (packages/contract/src/tracking.ts TrackingOverrideSchema), mirrored here.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { appAgentHome } from "../host-config";

const Key = z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/).max(40);

const OverrideSchema = z
  .object({
    include: z.array(Key).max(200).default([]),
    exclude: z.array(Key).max(200).default([]),
    states: z.array(z.string().trim().min(1).max(80)).min(1).max(20).nullable().default(null),
    activityDays: z.number().positive().max(365).nullable().default(null),
    updatedAt: z.string().max(40).optional(),
  })
  .strict();
type Override = z.output<typeof OverrideSchema>;

export const TRACKING_USAGE = `tracking <agent> show [--json]       what <agent>'s rail shows and why (kept by rule, included, excluded)
  tracking <agent> add <KEY>...        always show these tickets (and stop excluding them)
  tracking <agent> drop <KEY>...       never show these tickets (and stop including them)
  tracking <agent> states <list>|default  keep these Linear states instead of In Progress, In Review
                                       (comma separated: states In Review, In QA)
  tracking <agent> days <n>|default    agent work in the last <n> days instead of 3
  tracking <agent> reset               back to the default rule (removes the override)`;

/** `~/Eva/work/eva/agents/<agent>/tracking.json`; the agent's folder must exist. */
export function trackingFile(agentHome: string, agent: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agent)) throw new Error(`tracking: bad assistant id ${agent}`);
  const dir = join(agentHome, "work", "eva", "agents", agent);
  if (!existsSync(dir)) throw new Error(`tracking: no assistant folder ${dir}`);
  return join(dir, "tracking.json");
}

/** The override in `file`; none when missing. A file that fails validation starts over, said on stderr. */
export function readOverride(file: string): Override | null {
  if (!existsSync(file)) return null;
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error(`tracking: ${file} is not JSON; starting from the default`);
    return null;
  }
  const r = OverrideSchema.safeParse(json);
  if (r.success) return r.data;
  console.error(`tracking: ${file} is invalid (${r.error.issues[0]?.message}); starting from the default`);
  return null;
}

/** Writes through a dot temp file and a rename: the desktop never reads half a file. */
export function writeOverride(file: string, o: Override, now = new Date()): Override {
  const next = OverrideSchema.parse({ ...o, updatedAt: now.toISOString() });
  const dir = join(file, "..");
  const tmp = join(dir, `.tracking.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return next;
}

const EMPTY: Override = { include: [], exclude: [], states: null, activityDays: null };

function keysOf(args: readonly string[]): string[] {
  if (args.length === 0) throw new Error("tracking: name at least one ticket key (ENG-1234)");
  return args.map((a) => {
    const k = a.trim().toUpperCase();
    if (!Key.safeParse(k).success) throw new Error(`tracking: ${a} is not a ticket key (ENG-1234)`);
    return k;
  });
}

const without = (list: readonly string[], drop: readonly string[]): string[] =>
  list.filter((k) => !drop.includes(k));

/** The override after `verb` (add, drop, states, days); `reset` is null. */
export function applyVerb(o: Override | null, verb: string, args: readonly string[]): Override | null {
  const cur = o ?? EMPTY;
  switch (verb) {
    case "add": {
      const keys = keysOf(args);
      return { ...cur, include: [...without(cur.include, keys), ...keys], exclude: without(cur.exclude, keys) };
    }
    case "drop": {
      const keys = keysOf(args);
      return { ...cur, exclude: [...without(cur.exclude, keys), ...keys], include: without(cur.include, keys) };
    }
    case "states": {
      const text = args.join(" ").trim();
      if (text === "") throw new Error("tracking: states needs a list (In Review, In Progress) or default");
      if (text === "default") return { ...cur, states: null };
      const states = [...new Set(text.split(/[,|]/).map((s) => s.trim()).filter((s) => s !== ""))];
      return { ...cur, states };
    }
    case "days": {
      const text = args[0] ?? "";
      if (text === "default") return { ...cur, activityDays: null };
      const n = Number(text);
      if (!Number.isFinite(n) || n <= 0 || n > 365) throw new Error("tracking: days needs a number from 1 to 365, or default");
      return { ...cur, activityDays: n };
    }
    case "reset":
      return null;
    default:
      throw new Error(`tracking: unknown verb ${verb}\n\n${TRACKING_USAGE}`);
  }
}

/** Relay Desktop's agent control file on this Mac (RELAY_CTL_FILE overrides, as relay-ctl does). */
function controlFile(): string {
  if (process.env["RELAY_CTL_FILE"]) return process.env["RELAY_CTL_FILE"];
  const base =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support")
      : (process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"));
  return join(base, "Relay Desktop", "agent-control.json");
}

interface ShowTicket {
  key: string;
  title: string | null;
  state: string | null;
  shown: boolean;
  by: "rule" | "include" | "exclude";
  why: string;
}
interface ShowValue {
  agent: string;
  file: string;
  override: Override | null;
  warning: string | null;
  rule: { states: string[]; activityDays: number };
  tickets: ShowTicket[];
}

/** What the running Relay Desktop says the rail shows; throws with the reason when it can't. */
async function askDesktop(agent: string): Promise<ShowValue> {
  const file = controlFile();
  let control: { port: number; token: string };
  try {
    control = JSON.parse(readFileSync(file, "utf8")) as { port: number; token: string };
  } catch {
    throw new Error(`Relay Desktop isn't running with agent control (${file})`);
  }
  const res = await fetch(`http://127.0.0.1:${control.port}/actions/tracking.show`, {
    method: "POST",
    headers: { authorization: `Bearer ${control.token}`, "content-type": "application/json" },
    body: JSON.stringify({ params: { agent } }),
  });
  const r = (await res.json()) as { ok: true; value: ShowValue } | { ok: false; code: string; message: string };
  if (!r.ok) {
    const old = r.code === "unknown-action" ? " (this Relay Desktop predates tracking.show; restart it into the new build)" : "";
    throw new Error(`Relay Desktop: ${r.code}: ${r.message}${old}`);
  }
  return r.value;
}

const BY: Record<ShowTicket["by"], string> = { rule: "by rule", include: "included", exclude: "excluded" };

export function formatShow(v: ShowValue): string {
  const rule = `${v.rule.states.join(", ")}; agent work in the last ${v.rule.activityDays} days`;
  const lines = [`${v.agent}: ${rule}${v.override ? ` (override ${v.file})` : " (default rule)"}`];
  if (v.warning) lines.push(`warning: ${v.warning}`);
  const row = (t: ShowTicket): string =>
    `  ${t.key.padEnd(10)} ${(t.state ?? "-").padEnd(12)} ${BY[t.by]}: ${t.why}${t.title ? `  (${t.title})` : ""}`;
  const shown = v.tickets.filter((t) => t.shown);
  const hidden = v.tickets.filter((t) => !t.shown);
  lines.push(`shows ${shown.length}:`, ...(shown.length ? shown.map(row) : ["  nothing"]));
  if (hidden.length) lines.push(`hidden ${hidden.length}:`, ...hidden.map(row));
  return lines.join("\n");
}

export async function trackingCommand(args: readonly string[], opts: { json: boolean }): Promise<void> {
  const [agent, verb, ...rest] = args;
  if (agent === undefined || verb === undefined) throw new Error(`tracking: expected <agent> <verb>\n\n${TRACKING_USAGE}`);
  const file = trackingFile(appAgentHome(), agent);
  if (verb !== "show") {
    const next = applyVerb(readOverride(file), verb, rest);
    if (next === null) {
      rmSync(file, { force: true });
      console.log(`${agent}: default rule (removed ${file})`);
    } else {
      const written = writeOverride(file, next);
      console.log(`${agent}: wrote ${file}\n${JSON.stringify(written)}`);
    }
  }
  try {
    const v = await askDesktop(agent);
    console.log(opts.json ? JSON.stringify(v, null, 2) : formatShow(v));
  } catch (e) {
    // A change is written either way; only the rail's view is missing.
    if (verb === "show") throw e;
    console.error(`tracking: the rail's view is unavailable: ${e instanceof Error ? e.message : String(e)}`);
  }
}
