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
// | `/skill:<n>` or a listed skill / file command      | prompt as is, photos too (both paths pass images)             |
// | listed extension / custom / mcp_prompt command      | prompt as is; with photos: literal prompt (would drop photos)  |
// | headless builtin (listed `source: "builtin"`)       | prompt as is (omp runs it, `command_output`, agentInvoked)     |
// | `/compact [instructions]`                          | rpc `compact {customInstructions?}`                           |
// | `/goal`, `/goal status|get|show`, objectiveless set| rpc `goal get`                                                |
// | `/goal pause|resume|drop`, `/goal clear`           | rpc `goal pause|resume|drop` (clear = drop; no confirm in RPC) |
// | `/goal <objective>`, `/goal set|create <obj>`      | rpc `goal create {objective}` after prelude `goal drop`        |
// |                                                    | (TUI `set` replaces; a failed prelude = there was none)        |
// | `/goal budget ...`                                 | refuse (RPC sets a budget only at create)                      |
// | `/new`                                             | lane `new` (fresh seeded launch, never resume)                 |
// | `/exit`, `/quit`, `/q`                             | lane `exit` (managed close)                                    |
// | `/new x`, `/exit x` (arguments)                    | refuse (the commands take none)                                |
// | other TUI-only builtin (table below)               | refuse with what to do instead (never a model prompt)          |
// | unknown `/word` (not builtin, not listed)          | prompt as is (omp sends it to the model, as the TUI would)     |
// | any consumed slash (rpc/lane/refuse/builtin/ext.)  | WITH photos: literal prompt " " + text, photos kept, as today  |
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
  /**
   * Send `command` (no images). With `prelude`, send it first and ignore its failure (a `goal drop`
   * with no goal fails); then send `command` and report its result.
   */
  | { readonly kind: "rpc"; readonly command: SlashRpcCommand; readonly prelude?: SlashRpcCommand }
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
 * slash-commands/builtin-*.ts) other than the ones mapped above, with what to do instead.
 */
const TUI_ONLY: Readonly<Record<string, string>> = {
  btw: "Ask it as a normal message instead.",
  branch: "Rewinding a managed thread is not supported; use /new for a fresh thread.",
  rewind: "Rewinding a managed thread is not supported; use /new for a fresh thread.",
  fork: "Forking a managed thread is not supported; use /new for a fresh thread.",
  tree: "Rewinding a managed thread is not supported; use /new for a fresh thread.",
  resume: "A managed thread never resumes another session; use /new for a fresh thread.",
  clear: "Use /new for a fresh thread.",
  delete: "Deleting sessions is not available from the phone.",
  restart: "Use /exit, then send a message to start the thread again.",
  "guided-goal": "Use /goal <objective> instead.",
  plan: "Plan mode needs the terminal; describe the plan you want in a message instead.",
  "plan-review": "Plan mode needs the terminal.",
  vibe: "Vibe mode needs the terminal.",
  loop: "Loops need the terminal.",
  queue: "Send the message normally; it queues behind the running turn.",
  pause: "Use the stop button instead.",
  live: "Live voice needs the terminal.",
  record: "Recording needs the terminal.",
  settings: "Settings need the terminal.",
  setup: "Provider setup needs the terminal.",
  providers: "Provider setup needs the terminal.",
  login: "Sign-in needs the terminal.",
  logout: "Sign-out needs the terminal.",
  hotkeys: "Hotkeys only exist in the terminal.",
  extensions: "Ask for the extension status in a message instead.",
  status: "Ask for the status in a message instead.",
  agents: "Agent management needs the terminal.",
  hub: "The subagent hub needs the terminal.",
  subagents: "The subagent hub needs the terminal.",
  git: "Ask for the git action in a message instead.",
  local: "This command needs the terminal.",
  skills: "Run a skill with /skill:<name> instead.",
  debug: "The debug menu needs the terminal.",
  tan: "This command needs the terminal.",
  omfg: "This command needs the terminal.",
  cleanse: "This command needs the terminal.",
  collab: "Collaboration needs the terminal.",
  join: "Collaboration needs the terminal.",
  leave: "Collaboration needs the terminal.",
  copy: "Copying needs the terminal.",
  open: "Opening files needs the terminal.",
};

const LANE_OPS: Readonly<Record<string, "new" | "exit">> = { new: "new", exit: "exit", quit: "exit", q: "exit" };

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
  const create = (objective: string): SlashDecision => ({
    kind: "rpc",
    prelude: { type: "goal", op: "drop" },
    command: { type: "goal", op: "create", objective },
  });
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
  const withPhotos = attachments.length > 0;
  // A consumed command would drop the photos: send the caption literally, as today's bridge did.
  const consumed = (decision: SlashDecision): SlashDecision =>
    withPhotos ? { kind: "prompt", message: ` ${text}` } : decision;

  // Skills run first in RPC (rpc-mode.ts:1932-1945) and file commands expand to text; both keep images.
  if (parsed.token.startsWith("skill:")) return asIs;
  const listed =
    available.find((c) => c.name === parsed.token || (c.aliases?.includes(parsed.token) ?? false)) ??
    available.find((c) => c.name === parsed.name || (c.aliases?.includes(parsed.name) ?? false));
  if (listed !== undefined && (listed.source === "skill" || listed.source === "file")) return asIs;

  if (parsed.name === "compact") {
    return consumed({
      kind: "rpc",
      command: parsed.args === "" ? { type: "compact" } : { type: "compact", customInstructions: parsed.args },
    });
  }
  if (parsed.name === "goal") return consumed(goal(parsed.args));
  const lane = LANE_OPS[parsed.name];
  if (lane !== undefined) {
    if (parsed.args !== "" || parsed.token !== parsed.name) {
      return consumed({ kind: "refuse", message: `/${parsed.name} takes no arguments here.` });
    }
    return consumed({ kind: "lane", op: lane });
  }
  if (listed !== undefined) return consumed(asIs);
  const instead = TUI_ONLY[parsed.name];
  if (instead !== undefined) {
    return consumed({ kind: "refuse", message: `/${parsed.name} only works in the omp terminal. ${instead}` });
  }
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
