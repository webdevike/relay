// Phone slash commands on a managed lane (an `omp --mode rpc-ui` child). Today's herdr bridge typed
// a slash command into omp's TUI editor, so every TUI builtin ran; over RPC only some do. This module
// decides, without I/O, what one phone submission becomes on the managed path (Sol B4, Astra parity).
//
// Sources (omp 18.22.2, `research/omp-src/packages/coding-agent/src`, and `omp://rpc.md`):
// - rpc-mode.ts:1893-2059: an RPC `prompt` runs, in order, a skill (`dispatchRpcSkillPrompt`, images
//   kept), then a builtin through `executeAcpBuiltinSlashCommand` (acp-builtins.ts:52-68: only
//   builtins with a headless `handle`; a TUI-only builtin returns false and the text goes on to
//   `session.prompt`, i.e. to the model as plain text), then `session.prompt`, which runs extension
//   and custom commands (consumed, images not passed) and expands file commands (images kept)
//   (session/agent-session.ts:9036-9063).
// - helpers/parse.ts:22-36: a command is only parsed when the text starts with "/"; the name ends at
//   the first whitespace or ":" (so `/model:x` is `/model`).
// - rpc.md "prompt payload": a builtin that finishes locally answers `agentInvoked: false` and may
//   emit `command_output` frames; rpc.md "Compaction": RPC `compact {customInstructions?}`; rpc.md
//   "goal payload" / modes/rpc/rpc-goal.ts:19-25: RPC `goal {op: get|create|resume|pause|drop,
//   objective?, token_budget?}`, `create` refused while a goal is active or paused, no budget change.
// - builtin-lifecycle.ts:173-180 (`/new`), 888-892 (`/exit`), builtin-control.ts (`/quit`, alias `q`),
//   builtin-modes.ts:335-358 (`/goal`): TUI-only (no `handle`).
// - Today's phone grammar: omp-extension/relay-bridge.ts:1371-1505 and src/agents/goal.ts
//   `phoneGoalCommand`; photos with any slash caption went out via `sendUserMessage`, i.e. literally.
//
// Mapping (one phone submission, `text` trimmed of nothing but checked from its first character):
// | Input                                              | Result                                                        |
// |----------------------------------------------------|---------------------------------------------------------------|
// | plain text (no leading "/")                        | prompt, text as is (photos ride along)                        |
// | ANY slash caption WITH photos                      | literal prompt " " + text, photos kept: nothing is dispatched |
// |                                                    | as a command (relay-bridge.ts sendUserMessage did the same)   |
// | `/skill:<n>` or a listed skill / file command      | prompt as is                                                  |
// | listed extension / custom / mcp_prompt command      | prompt as is                                                  |
// | headless builtin (listed `source: "builtin"`)       | prompt as is (omp runs it, `command_output`, agentInvoked)     |
// | `/compact [instructions]`                          | rpc `compact {customInstructions?}`                           |
// | `/goal`, `/goal status|get|show`, objectiveless set| rpc `goal get`                                                |
// | `/goal pause|resume|drop`, `/goal clear`           | rpc `goal pause|resume|drop` (clear = drop; no confirm in RPC) |
// | `/goal <objective>`, `/goal set|create <obj>`      | rpc `goal create {objective}` only: omp refuses it while a     |
// |                                                    | goal is active or paused, so the existing goal is kept and     |
// |                                                    | Isaac is told to `/goal drop` first (never a drop + create)    |
// | `/goal budget ...`                                 | refuse (RPC sets a budget only at create)                      |
// | `/new`                                             | lane `new` (fresh seeded launch, never resume)                 |
// | `/exit`, `/quit`, `/q`                             | lane `exit` (managed close)                                    |
// | `/new x`, `/exit x` (arguments)                    | refuse (the commands take none)                                |
// | other TUI-only builtin (table below)               | refuse with what to do instead (never a model prompt): "only   |
// |                                                    | works in the omp terminal", or "isn't wired in Relay" where     |
// |                                                    | omp://rpc.md has an RPC for it Relay does not use              |
// | unknown `/word` (not builtin, not listed)          | prompt as is (omp sends it to the model, as the TUI would)     |
//
// Every table is a Map: a name is looked up as an own key only, so `/constructor`, `/toString` or
// `/__proto__` is an unknown word (sent to the model as typed) and can never become a lane operation.
//
// The literal form puts one space before the "/": omp parses commands only at position 0
// (parse.ts:23, agent-session.ts:9037), so the model gets the caption and the photos unchanged.

/** One entry of omp's `get_available_commands` / `available_commands_update` (rpc-types.ts:222-229). */
export interface AvailableCommand {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly input?: { readonly hint?: string };
  readonly source: "builtin" | "skill" | "extension" | "custom" | "mcp_prompt" | "file";
}

/** The RPC commands this module produces (rpc.md "Compaction", "goal payload"). */
export type SlashRpcCommand =
  | { readonly type: "compact"; readonly customInstructions?: string }
  | { readonly type: "goal"; readonly op: "get" | "pause" | "resume" | "drop" }
  | { readonly type: "goal"; readonly op: "create"; readonly objective: string };

export type SlashDecision =
  /** Send `message` as an RPC `prompt` with the submission's images. */
  | { readonly kind: "prompt"; readonly message: string }
  /** Send `command` (no images) and report its result. */
  | { readonly kind: "rpc"; readonly command: SlashRpcCommand }
  /** A lane operation: `new` = fresh seeded launch, `exit` = managed close. Never a resume. */
  | { readonly kind: "lane"; readonly op: "new" | "exit" }
  /** Nothing sent; show `message` in the thread. */
  | { readonly kind: "refuse"; readonly message: string };

/** What the phone's command menu may offer for a managed lane. */
export interface SlashCapability {
  readonly name: string;
  readonly description: string;
  readonly hint?: string;
}

/**
 * TUI-only builtins (no headless `handle` in omp 18.22.2; names and aliases from
 * slash-commands/builtin-*.ts) other than the ones mapped above, with what to do instead. `rpc`: omp
 * offers it over RPC (omp://rpc.md: `btw`, `live_start`, `login`/`logout`, `fork`, `branch`,
 * `navigate_tree`, `switch_session`), but Relay does not wire it for a managed lane.
 */
const TUI_ONLY: ReadonlyMap<string, { readonly instead: string; readonly rpc?: true }> = new Map([
  ["btw", { instead: "Ask it as a normal message instead.", rpc: true }],
  ["branch", { instead: "Rewinding a managed thread is not supported; use /new for a fresh thread.", rpc: true }],
  ["rewind", { instead: "Rewinding a managed thread is not supported; use /new for a fresh thread.", rpc: true }],
  ["fork", { instead: "Forking a managed thread is not supported; use /new for a fresh thread.", rpc: true }],
  ["tree", { instead: "Rewinding a managed thread is not supported; use /new for a fresh thread.", rpc: true }],
  ["resume", { instead: "A managed thread never resumes another session; use /new for a fresh thread.", rpc: true }],
  ["clear", { instead: "Use /new for a fresh thread." }],
  ["delete", { instead: "Deleting sessions is not available from the phone." }],
  ["restart", { instead: "Use /exit, then send a message to start the thread again." }],
  ["guided-goal", { instead: "Use /goal <objective> instead." }],
  ["plan", { instead: "Plan mode needs the terminal; describe the plan you want in a message instead." }],
  ["plan-review", { instead: "Plan mode needs the terminal." }],
  ["vibe", { instead: "Vibe mode needs the terminal." }],
  ["loop", { instead: "Loops need the terminal." }],
  ["queue", { instead: "Send the message normally once it has replied." }],
  ["pause", { instead: "Use the stop button instead." }],
  ["live", { instead: "Start a call from the phone instead.", rpc: true }],
  ["record", { instead: "Recording needs the terminal." }],
  ["settings", { instead: "Settings need the terminal." }],
  ["setup", { instead: "Provider setup needs the terminal." }],
  ["providers", { instead: "Provider setup needs the terminal." }],
  ["login", { instead: "Sign in on the Mini instead.", rpc: true }],
  ["logout", { instead: "Sign out on the Mini instead.", rpc: true }],
  ["hotkeys", { instead: "Hotkeys only exist in the terminal." }],
  ["extensions", { instead: "Ask for the extension status in a message instead." }],
  ["status", { instead: "Ask for the status in a message instead." }],
  ["agents", { instead: "Agent management needs the terminal." }],
  ["hub", { instead: "The subagent hub needs the terminal." }],
  ["subagents", { instead: "The subagent hub needs the terminal." }],
  ["git", { instead: "Ask for the git action in a message instead." }],
  ["local", { instead: "This command needs the terminal." }],
  ["skills", { instead: "Run a skill with /skill:<name> instead." }],
  ["debug", { instead: "The debug menu needs the terminal." }],
  ["tan", { instead: "This command needs the terminal." }],
  ["omfg", { instead: "This command needs the terminal." }],
  ["cleanse", { instead: "This command needs the terminal." }],
  ["collab", { instead: "Collaboration needs the terminal." }],
  ["join", { instead: "Collaboration needs the terminal." }],
  ["leave", { instead: "Collaboration needs the terminal." }],
  ["copy", { instead: "Copying needs the terminal." }],
  ["open", { instead: "Opening files needs the terminal." }],
]);

const LANE_OPS: ReadonlyMap<string, "new" | "exit"> = new Map([
  ["new", "new"],
  ["exit", "exit"],
  ["quit", "exit"],
  ["q", "exit"],
]);

/** parse.ts:22-36: the name ends at the first whitespace or ":"; null when not a command. */
function parse(text: string): { name: string; token: string; args: string } | null {
  if (!text.startsWith("/") || text.length === 1) return null;
  const body = text.slice(1);
  const space = body.search(/\s/);
  const colon = body.indexOf(":");
  const sep = space === -1 ? colon : colon === -1 ? space : Math.min(space, colon);
  const token = space === -1 ? body : body.slice(0, space);
  if (sep === -1) return { name: body, token, args: "" };
  return { name: body.slice(0, sep), token, args: body.slice(sep + 1).trim() };
}

/** Today's `/goal` grammar (src/agents/goal.ts `phoneGoalCommand`) as native RPC `goal`. */
function goal(args: string): SlashDecision {
  const space = args.search(/\s/);
  const word = space === -1 ? args : args.slice(0, space);
  const tail = space === -1 ? "" : args.slice(space).trim();
  // omp's `create` is refused while a goal is active or paused: the existing goal stays untouched.
  const create = (objective: string): SlashDecision => ({ kind: "rpc", command: { type: "goal", op: "create", objective } });
  switch (word) {
    case "":
    case "status":
    case "get":
    case "show":
      if (tail === "") return { kind: "rpc", command: { type: "goal", op: "get" } };
      break;
    case "pause":
    case "resume":
    case "drop":
      if (tail === "") return { kind: "rpc", command: { type: "goal", op: word } };
      break;
    case "clear":
      if (tail === "") return { kind: "rpc", command: { type: "goal", op: "drop" } };
      break;
    case "set":
    case "create":
      return tail === "" ? { kind: "rpc", command: { type: "goal", op: "get" } } : create(tail);
    case "budget":
      return {
        kind: "refuse",
        message:
          "/goal budget can't change a running goal in this thread. Use /goal drop, then /goal <objective> to start it again.",
      };
  }
  return create(args);
}

/**
 * What one phone submission becomes on a managed lane. `attachments` is the submission's photos;
 * `available` is omp's current command list (`get_available_commands`).
 */
export function classifySlash(
  text: string,
  attachments: readonly unknown[],
  available: readonly AvailableCommand[],
): SlashDecision {
  const asIs: SlashDecision = { kind: "prompt", message: text };
  const parsed = parse(text);
  if (parsed === null) return asIs;
  // A slash caption on photos is never dispatched (skills and file commands included): the model gets
  // the caption literally next to the photos, as today's bridge sent it (Sol SF / Astra 7).
  if (attachments.length > 0) return { kind: "prompt", message: ` ${text}` };

  // Skills run first in RPC (rpc-mode.ts:1932-1945); file commands expand to text.
  if (parsed.token.startsWith("skill:")) return asIs;
  const listed =
    available.find((c) => c.name === parsed.token || (c.aliases?.includes(parsed.token) ?? false)) ??
    available.find((c) => c.name === parsed.name || (c.aliases?.includes(parsed.name) ?? false));
  if (listed !== undefined && (listed.source === "skill" || listed.source === "file")) return asIs;

  if (parsed.name === "compact")
    return { kind: "rpc", command: parsed.args === "" ? { type: "compact" } : { type: "compact", customInstructions: parsed.args } };
  if (parsed.name === "goal") return goal(parsed.args);
  const lane = LANE_OPS.get(parsed.name);
  if (lane !== undefined) {
    if (parsed.args !== "" || parsed.token !== parsed.name) return { kind: "refuse", message: `/${parsed.name} takes no arguments here.` };
    return { kind: "lane", op: lane };
  }
  if (listed !== undefined) return asIs;
  const tuiOnly = TUI_ONLY.get(parsed.name);
  if (tuiOnly !== undefined)
    return {
      kind: "refuse",
      message: tuiOnly.rpc === true ? `/${parsed.name} isn't wired in Relay. ${tuiOnly.instead}` : `/${parsed.name} only works in the omp terminal. ${tuiOnly.instead}`,
    };
  return asIs;
}

/**
 * The phone's command menu for a managed lane: omp's headless list plus the commands this module
 * maps (`/goal`, `/new`, `/exit`), with TUI-only ones left out (omp's list never has them).
 */
export function capabilities(available: readonly AvailableCommand[]): SlashCapability[] {
  const own: SlashCapability[] = [
    { name: "new", description: "Start a fresh thread (recap carried over)" },
    { name: "exit", description: "Close this thread's session" },
    { name: "goal", description: "Show, set, pause, resume or drop the goal", hint: "[objective|pause|resume|drop]" },
  ];
  const taken = new Set(own.map((c) => c.name));
  const out = [...own];
  for (const c of available) {
    if (taken.has(c.name)) continue;
    taken.add(c.name);
    out.push({
      name: c.name,
      description: c.description ?? "",
      ...(c.input?.hint === undefined ? {} : { hint: c.input.hint }),
    });
  }
  return out;
}
