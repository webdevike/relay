// Fake `omp --mode rpc-ui` for omp-rpc tests. Run with bun. Flags (argv):
//   --state=<json>       fields merged into the get_state data
//   --delay=<ms>         delay every response
//   --ignore-eof         keep running after stdin closes
//   --exit-on-eof=<n>    exit with code n when stdin closes (default 0)
//   --ignore-term        survive SIGTERM
//   --emit-oversized=<n> at start, write n bytes of 'x' with no newline, then a newline
//   --emit-garbage       at start, write a non-JSON line
//   --emit-ui            at start, write an extension_ui_request frame
//   --hello              at start, write a {type:"ready"} frame
// Extra commands (not omp): fake_raw {raw}, fake_frames {frames}, fake_silent, fake_exit {code}.
// Any command may carry delayMs, which delays only its own response.
// Lane tests:
//   --log=<path>         append every command received (one JSON line each) to <path>
//   --builtin=<prefix>   a `prompt` whose message starts with <prefix> runs as a builtin: its
//                        response carries data {agentInvoked:false} and a command_output frame follows
//   --prompt-result      after every other `prompt` response, write {type:"prompt_result"}
//   --ui-on=<message>    after the response to a `prompt` with exactly this message, write a confirm
//                        extension_ui_request (id "ui-2"): a question opened mid-turn. A later `prompt`
//                        while it is open cancels it first (`method:"cancel"`), as omp's steer does (F31)
//   --refuse-prompt      answer every `prompt` with success:false
//   --coalesce=<message> answer the `prompt` with exactly this message with its success response, a later
//                        error response for the same id and its prompt_result (status error), all in one write
//   --silent-state       never answer `get_state` (a quiet check that times out)
//   --eof-delay=<ms>     on stdin EOF, exit (cleanly) only after this long: an old child still closing
//   --slow=<message>:<ms> delay the response (and prompt_result) to the `prompt` with exactly this message
//   --goal-exists        RPC `goal`: a goal is active (`create` is refused, as omp does; other ops answer it)
//   --commands=<json>    `get_available_commands` answers `{ commands: <json> }`
//   --models=<json>      `get_available_models` answers `{ models: <json> }`
//   --orphans=<dir>      at start, as an ordinary tool call that leaves background work: `sh -c '<bun> -e … &'` in
//                        its own session (omp's externals are), so the bun is adopted by launchd in a group with no
//                        live leader; it inherits this process's environment (a lane's `RELAY_LANE_PROC` token
//                        included). Its pid goes to <dir>/node.pid.
//   --group-daemon=<dir> at start, as omp starts an MCP server: `group-daemon.ts server <dir>` in this process's own
//                        group (r14 Astra 1: a daemon there can serve another client, whose worker runs in the group)

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const flags = new Map<string, string>();
for (const arg of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
  if (m) flags.set(m[1] as string, m[2] ?? "");
}
const num = (name: string, fallback: number): number => {
  const v = flags.get(name);
  return v === undefined || v === "" ? fallback : Number(v);
};

const state: Record<string, unknown> = {
  sessionId: "fake-session",
  sessionFile: null,
  isStreaming: false,
  messageCount: 0,
  ...(flags.has("state") ? (JSON.parse(flags.get("state") as string) as Record<string, unknown>) : {}),
};

if (flags.has("ignore-term")) process.on("SIGTERM", () => {});

const out = (text: string) => process.stdout.write(text);
const frame = (obj: unknown) => out(`${JSON.stringify(obj)}\n`);

if (flags.has("hello")) frame({ type: "ready" });
if (flags.has("emit-garbage")) out("this is not json\n");
if (flags.has("emit-ui")) frame({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Run it?", message: "ok?" });
if (flags.has("emit-oversized")) out(`${"x".repeat(num("emit-oversized", 0))}\n`);
if (flags.has("orphans")) {
  const dir = flags.get("orphans") as string;
  const script = `'${process.execPath}' -e 'setTimeout(() => {}, 600000)' >/dev/null 2>&1 & echo $! > '${dir}/node.tmp' && mv '${dir}/node.tmp' '${dir}/node.pid'`;
  spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
}
if (flags.has("group-daemon")) spawn(process.execPath, [`${import.meta.dir}/group-daemon.ts`, "server", flags.get("group-daemon") as string], { stdio: "ignore" }).unref();

let openUi: string | null = null;

function respond(cmd: Record<string, unknown>): void {
  const type = String(cmd["type"]);
  const id = cmd["id"];
  if (flags.has("log")) appendFileSync(flags.get("log") as string, `${JSON.stringify(cmd)}\n`);
  if (type === "fake_silent") return;
  if (type === "get_state" && flags.has("silent-state")) return;
  if (type === "prompt" && flags.get("coalesce") === cmd["message"]) {
    out(
      [
        { id, type: "response", command: type, success: true },
        { id, type: "response", command: type, success: false, error: "provider failed after queueing" },
        { type: "prompt_result", id, agentInvoked: true, status: "error", error: { message: "provider failed after queueing" } },
      ]
        .map((f) => `${JSON.stringify(f)}\n`)
        .join(""),
    );
    return;
  }
  if (type === "extension_ui_response" && cmd["id"] === openUi) openUi = null;
  const send = () => {
    if (type === "fake_raw") out(String(cmd["raw"]));
    if (type === "fake_frames") for (const f of cmd["frames"] as unknown[]) frame(f);
    if (type === "fake_exit") process.exit(Number(cmd["code"] ?? 0));
    const builtin = flags.get("builtin");
    if (type === "get_state") frame({ id, type: "response", command: type, success: true, data: state });
    else if (type === "get_available_commands" && flags.has("commands"))
      frame({ id, type: "response", command: type, success: true, data: { commands: JSON.parse(flags.get("commands") as string) as unknown } });
    else if (type === "get_available_models" && flags.has("models"))
      frame({ id, type: "response", command: type, success: true, data: { models: JSON.parse(flags.get("models") as string) as unknown } });
    else if (type === "goal" && flags.has("goal-exists"))
      frame(
        cmd["op"] === "create"
          ? { id, type: "response", command: type, success: false, error: "A goal is already active; drop it first" }
          : { id, type: "response", command: type, success: true, data: { goal: { objective: "keep the old goal", status: "active" }, state: null } },
      );
    else if (type === "prompt" && flags.has("refuse-prompt")) frame({ id, type: "response", command: type, success: false, error: "refused by the fake" });
    else if (type === "prompt" && builtin !== undefined && String(cmd["message"]).startsWith(builtin)) {
      frame({ id, type: "response", command: type, success: true, data: { agentInvoked: false } });
      frame({ type: "command_output", text: `ran ${String(cmd["message"])}` });
    } else {
      if (type === "prompt" && openUi !== null) {
        frame({ type: "extension_ui_request", id: `cancel-${openUi}`, method: "cancel", targetId: openUi });
        openUi = null;
      }
      frame({ id, type: "response", command: type, success: true });
      if (type === "prompt" && flags.has("prompt-result")) frame({ type: "prompt_result", id, agentInvoked: true, status: "completed" });
      if (type === "prompt" && flags.get("ui-on") === cmd["message"]) {
        frame({ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "Go on?", message: "go on?" });
        openUi = "ui-2";
      }
    }
  };
  // Split on the last ":" so a message may contain colons (the rollover line does).
  const slowFlag = flags.get("slow");
  const slow = slowFlag === undefined ? undefined : [slowFlag.slice(0, slowFlag.lastIndexOf(":")), slowFlag.slice(slowFlag.lastIndexOf(":") + 1)];
  const delay =
    typeof cmd["delayMs"] === "number"
      ? cmd["delayMs"]
      : type === "prompt" && slow !== undefined && slow[0] === cmd["message"]
        ? Number(slow[1])
        : num("delay", 0);
  if (delay > 0) setTimeout(send, delay);
  else send();
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim() === "") continue;
    respond(JSON.parse(line) as Record<string, unknown>);
  }
});
process.stdin.on("end", () => {
  if (flags.has("ignore-eof")) {
    setInterval(() => {}, 1_000_000);
    return;
  }
  const exit = (): never => process.exit(num("exit-on-eof", 0));
  const delay = num("eof-delay", 0);
  if (delay > 0) setTimeout(exit, delay);
  else exit();
});
