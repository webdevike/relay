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

function respond(cmd: Record<string, unknown>): void {
  const type = String(cmd["type"]);
  const id = cmd["id"];
  if (type === "fake_silent") return;
  const send = () => {
    if (type === "fake_raw") out(String(cmd["raw"]));
    if (type === "fake_frames") for (const f of cmd["frames"] as unknown[]) frame(f);
    if (type === "fake_exit") process.exit(Number(cmd["code"] ?? 0));
    if (type === "get_state") frame({ id, type: "response", command: type, success: true, data: state });
    else frame({ id, type: "response", command: type, success: true });
  };
  const delay = typeof cmd["delayMs"] === "number" ? cmd["delayMs"] : num("delay", 0);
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
  process.exit(num("exit-on-eof", 0));
});
