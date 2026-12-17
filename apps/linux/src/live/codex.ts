// GPT-Live on the owner's ChatGPT plan: voice billing `subscription` (host-config.ts `voiceBilling`).
// The same `LiveApi` as `openai.ts`, but the session belongs to the Codex CLI's own ChatGPT login:
// each call runs one `codex app-server` child (JSON-RPC over stdio) with every API-key variable
// removed from its environment, so it can only use that login. The host never reads or stores the
// token; `auth.json` stays Codex's. The login is the Codex CLI's default one (`~/.codex`, personal
// plans only), or the calling assistant's own (host.json `voice.codexLogins`, its `CODEX_HOME`): a
// work login must be signed in with its `workDomain` email and may be on a workspace plan.
//   - `create`: `account/read` (the account that login allows), an ephemeral Codex thread
//     that can do nothing, then `thread/realtime/start` (GPT-Live v3 over WebRTC with the phone's
//     offer); `thread/realtime/sdp` carries the answer.
//   - `attach`: the child's realtime notifications become the sideband events `LiveCall` reads, and
//     its sends become app-server calls.
// GPT-Live's delegations reach Codex as turns on that thread; each is interrupted at once, because
// the assistant thread is the brain (client-managed handoffs: `thread/realtime/appendSpeech` says
// its replies). Every append on this lane is speakable, so `session.thinking.append` (background
// notes the API lane keeps quiet) is dropped. The voice is the account's ChatGPT voice setting.
// A failure is the call's error: this lane never falls back to the API key.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CodexLogin } from "../host-config";
import type { LiveApi, LiveEvent, LiveSessionConfig, Sideband, SidebandEvents } from "./openai";

/** Plans of a personal ChatGPT account. Any other plan is a workspace (work) account: only a work login (`workDomain`) uses it. */
export const PERSONAL_PLANS: Readonly<Record<string, true>> = { free: true, go: true, plus: true, pro: true, prolite: true, promax: true };
/** Longest wait for one app-server answer while the call starts. */
const REQUEST_TIMEOUT_MS = 15_000;
/** A created call nobody attaches to within this long is stopped. */
const UNATTACHED_MS = 30_000;
/** At hang-up, how long the plan's usage read may hold the child up. */
const USAGE_WAIT_MS = 2_000;
/** Codex features a voice thread never needs (it is interrupted before it could act anyway). */
const DISABLED_FEATURES = ["apps", "plugins", "browser_use", "computer_use", "shell_tool", "unified_exec", "multi_agent"] as const;

/** `env` without anything that would let Codex bill an API key instead of the ChatGPT login. */
export function codexEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.endsWith("_API_KEY") || key.startsWith("OPENAI_")) continue;
    clean[key] = value;
  }
  return clean;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** "v26.13.0" before "v24.22.0". */
function newestFirst(a: string, b: string): number {
  const parts = (v: string): number[] => v.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The native binary behind npm's `codex` wrapper (`bin/codex.js`), so the child needs no node; else `bin` resolved. */
export function nativeCodex(bin: string): string {
  let real: string;
  try {
    real = realpathSync(bin);
  } catch {
    return bin;
  }
  if (!real.endsWith(join("bin", "codex.js"))) return real;
  const pkg = dirname(dirname(real));
  const vendors = [
    ...listDir(join(pkg, "node_modules", "@openai"))
      .filter((name) => name.startsWith("codex-"))
      .map((name) => join(pkg, "node_modules", "@openai", name, "vendor")),
    join(pkg, "vendor"),
  ];
  for (const vendor of vendors)
    for (const triple of listDir(vendor)) {
      const candidate = join(vendor, triple, "bin", "codex");
      if (isFile(candidate)) return candidate;
    }
  return real;
}

/** The Codex CLI: `$RELAY_CODEX_BIN`, else PATH, else the newest fnm node version that has it (`npm i -g @openai/codex`). */
export function codexBinary(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  const named = env["RELAY_CODEX_BIN"]?.trim();
  if (named !== undefined && named !== "") return named;
  const root = join(home, ".local", "share", "fnm", "node-versions");
  const found =
    Bun.which("codex", { PATH: env["PATH"] ?? "" }) ??
    listDir(root)
      .sort(newestFirst)
      .map((version) => join(root, version, "installation", "bin", "codex"))
      .find((path) => existsSync(path)) ??
    null;
  return found === null ? null : nativeCodex(found);
}

/** MCP servers in Codex's config.toml; a voice thread turns each off (it starts them per thread otherwise). */
export function mcpServerNames(configToml: string): string[] {
  const names = new Set<string>();
  for (const match of configToml.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*$/gm)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) names.add(name);
  }
  return [...names];
}

/** "isaac@example.com" as "i…@example.com", for the log. */
function masked(email: string | null | undefined): string {
  if (email === null || email === undefined) return "no email";
  const at = email.indexOf("@");
  return at <= 0 ? "…" : `${email.slice(0, 1)}…${email.slice(at)}`;
}

const Message = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).passthrough().optional(),
});
const AccountRead = z.object({
  account: z.object({ type: z.string(), email: z.string().nullable().optional(), planType: z.string().optional() }).nullable(),
});
export type CodexAccount = z.infer<typeof AccountRead>["account"];

/** Which account a call's Codex login must have. */
export interface AccountRule {
  /** The login, for messages: "Codex on this Mac", "The work Codex login ~/.codex-work". */
  readonly which: string;
  /** What signs it in, and with which account ("your personal ChatGPT account"). */
  readonly signIn: string;
  readonly wanted: string;
  /** A work login: the account's email domain ("ecardsystems.com"); any ChatGPT plan. Absent: a personal plan. */
  readonly workDomain?: string | undefined;
}

/** The rule of `login` (the calling assistant's own Codex login), else of the default one. */
export function accountRule(login: CodexLogin | null): AccountRule {
  const personal = "your personal ChatGPT account";
  if (login === null) return { which: "Codex on this Mac", signIn: "`codex login`", wanted: personal };
  return {
    which: `${login.workDomain === undefined ? "The Codex login" : "The work Codex login"} ${login.shown}`,
    signIn: `\`mkdir -p ${login.shown} && CODEX_HOME=${login.shown} codex login --device-auth\``,
    ...(login.workDomain === undefined ? { wanted: personal } : { wanted: `your @${login.workDomain} work account`, workDomain: login.workDomain }),
  };
}

/** Why `account` may not carry a call under `rule`, or null when it may. Never a reason to try another login. */
export function accountRefusal(account: CodexAccount, rule: AccountRule): string | null {
  const wanted = rule.wanted;
  if (account === null) return `${rule.which} is not signed in (run ${rule.signIn} with ${wanted})`;
  if (account.type !== "chatgpt")
    return `${rule.which} is signed in with ${account.type === "apiKey" ? "an API key" : account.type}, not a ChatGPT plan (run ${rule.signIn} with ${wanted})`;
  if (rule.workDomain !== undefined)
    return (account.email ?? "").toLowerCase().endsWith(`@${rule.workDomain}`)
      ? null
      : `${rule.which} is signed in as ${masked(account.email)}, not an @${rule.workDomain} account; calls on it only use the work account (run ${rule.signIn} with ${wanted})`;
  const plan = account.planType ?? "unknown";
  return PERSONAL_PLANS[plan] === true
    ? null
    : `${rule.which} is signed in to a ${plan} workspace account; calls on it only use a personal plan (run ${rule.signIn} with ${wanted})`;
}
const ThreadStarted = z.object({ thread: z.object({ id: z.string().min(1) }) });
const RateLimits = z.object({
  rateLimits: z.object({ primary: z.object({ usedPercent: z.number(), windowDurationMins: z.number().nullable().optional() }).nullable().optional() }),
});
const RealtimeStarted = z.object({ realtimeSessionId: z.string().nullable() });
const Sdp = z.object({ sdp: z.string().min(1) });
const TranscriptDelta = z.object({ role: z.string(), delta: z.string() });
const ItemAdded = z.object({ item: z.object({ type: z.string(), handoff_id: z.string().optional() }).passthrough() });
const RealtimeError = z.object({ message: z.string() });
const RealtimeClosed = z.object({ reason: z.string().nullable() });
const TurnStarted = z.object({ turn: z.object({ id: z.string() }) });

/** One `codex app-server` child: requests with answers, its notifications, and a refusal for every request it makes of us. */
class AppServer {
  private readonly child;
  private next = 0;
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  private stderrTail = "";
  private exited = false;

  constructor(
    bin: string,
    env: Record<string, string>,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onExit: (reason: string) => void,
  ) {
    this.child = Bun.spawn([bin, "app-server", ...DISABLED_FEATURES.flatMap((feature) => ["--disable", feature])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    void this.readStdout();
    void this.readStderr();
    void this.child.exited.then((code) => {
      this.exited = true;
      const tail = this.stderrTail.trim().split("\n").at(-1)?.slice(0, 200) ?? "";
      const reason = `codex app-server exited (${String(code)})${tail === "" ? "" : `: ${tail}`}`;
      for (const { reject } of this.pending.values()) reject(new Error(reason));
      this.pending.clear();
      this.onExit(reason);
    });
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error("codex app-server is not running"));
    this.next += 1;
    const id = this.next;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`codex app-server did not answer ${method} within ${String(timeoutMs / 1000)} s`));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    this.write({ id, method, params });
    return promise;
  }

  notify(method: string): void {
    this.write({ method });
  }

  kill(): void {
    if (!this.exited) this.child.kill();
  }

  private write(message: Record<string, unknown>): void {
    if (this.exited) return;
    void this.child.stdin.write(`${JSON.stringify(message)}\n`);
    void this.child.stdin.flush();
  }

  private async readStdout(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = Message.safeParse(raw);
        if (parsed.success) this.message(parsed.data);
      }
    }
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.child.stderr) this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-2_000);
  }

  private message(message: z.infer<typeof Message>): void {
    if (message.id !== undefined && message.method !== undefined) {
      // Approvals, tool calls, input requests: a voice thread takes no actions.
      this.write({ id: message.id, error: { code: -32000, message: "Relay voice calls take no actions" } });
      return;
    }
    if (message.id !== undefined) {
      if (typeof message.id !== "number") return;
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method !== undefined) this.onNotification(message.method, message.params);
  }
}

/** One call: its app-server child, Codex thread and realtime session. */
class CodexCall {
  private readonly server: AppServer;
  private threadId = "";
  private sessionId: string | null = null;
  private startup: { resolve: (sdp: string) => void; reject: (error: Error) => void } | null = null;
  private events: SidebandEvents | null = null;
  private readonly early: LiveEvent[] = [];
  private startedAt = 0;
  private closedByUs = false;
  private gone = false;
  private readonly unattached: Timer;

  constructor(
    bin: string,
    env: Record<string, string>,
    private readonly codexHome: string,
    private readonly rule: AccountRule,
    private readonly log: (line: string) => void,
    private readonly onGone: () => void,
  ) {
    this.server = new AppServer(bin, env, (method, params) => {
      this.notification(method, params);
    }, (reason) => {
      this.exited(reason);
    });
    this.unattached = setTimeout(() => {
      if (this.events === null) this.close();
    }, UNATTACHED_MS);
  }

  /** Checks the account, opens the thread and starts GPT-Live with the phone's `offer`; resolves with the session id and SDP answer. */
  async start(config: LiveSessionConfig, offer: string): Promise<{ sessionId: string; answer: string }> {
    await this.server.request("initialize", { clientInfo: { name: "relay-host", title: "Relay", version: "1" }, capabilities: { experimentalApi: true, requestAttestation: false } });
    this.server.notify("initialized");
    const { account } = AccountRead.parse(await this.server.request("account/read", {}));
    const refusal = accountRefusal(account, this.rule);
    if (refusal !== null || account === null) throw new Error(refusal ?? "no account");
    const plan = account.planType ?? "unknown";
    void this.usage().then((usage) => {
      this.log(`live: ChatGPT plan ${plan} (${masked(account.email)}) via Codex at ${this.codexHome}${usage}`);
    });
    const mcpOff: Record<string, boolean> = {};
    for (const name of this.mcpServers()) mcpOff[`mcp_servers.${name}.enabled`] = false;
    const cwd = join(tmpdir(), "relay-voice-codex");
    mkdirSync(cwd, { recursive: true });
    const thread = ThreadStarted.parse(
      await this.server.request("thread/start", {
        cwd,
        sandbox: "read-only",
        approvalPolicy: "untrusted",
        ephemeral: true,
        environments: [],
        config: mcpOff,
        developerInstructions: "This thread only carries a voice call. Never run tools or commands. Reply with: ok",
      }),
    );
    this.threadId = thread.thread.id;
    const { promise: answered, resolve, reject } = Promise.withResolvers<string>();
    this.startup = { resolve, reject };
    await this.server.request("thread/realtime/start", {
      threadId: this.threadId,
      outputModality: "audio",
      version: "v3",
      transport: { type: "webrtc", sdp: offer },
      prompt: config.instructions,
      includeStartupContext: false,
      initialItems: config.input.map((message) => ({ role: message.role, text: message.text })),
      clientManagedHandoffs: true,
    });
    const timer = setTimeout(() => {
      this.startup?.reject(new Error(`GPT-Live sent no answer within ${String(REQUEST_TIMEOUT_MS / 1000)} s`));
    }, REQUEST_TIMEOUT_MS);
    try {
      const answer = await answered;
      this.startedAt = Date.now();
      return { sessionId: this.sessionId ?? this.threadId, answer };
    } finally {
      clearTimeout(timer);
      this.startup = null;
    }
  }

  attach(events: SidebandEvents): Sideband {
    clearTimeout(this.unattached);
    this.events = events;
    // The plan's `session.started` reaches only the phone's data channel; the call greets on it,
    // once it holds the sideband this returns.
    setTimeout(() => {
      if (!this.closedByUs) events.event({ type: "session.started" });
    }, 0);
    for (const event of this.early.splice(0)) events.event(event);
    return {
      send: (event) => {
        this.send(event);
      },
      close: () => {
        this.close();
      },
    };
  }

  /** Stops the child: after logging the plan's usage, when it is still up. */
  close(): void {
    if (this.closedByUs) return;
    this.closedByUs = true;
    clearTimeout(this.unattached);
    void (async () => {
      if (this.threadId !== "") this.log(`live: call over on the ChatGPT plan${await this.usage()}`);
      this.server.kill();
      this.finish();
    })();
  }

  private finish(): void {
    if (this.gone) return;
    this.gone = true;
    this.onGone();
  }

  /** ", 22% of the weekly Codex limit used", or "" when the plan does not say. */
  private async usage(): Promise<string> {
    try {
      const { rateLimits } = RateLimits.parse(await this.server.request("account/rateLimits/read", {}, USAGE_WAIT_MS));
      const primary = rateLimits.primary;
      if (primary === null || primary === undefined) return "";
      const days = Math.round((primary.windowDurationMins ?? 0) / 1440);
      const window = days === 7 ? "weekly " : days > 0 ? `${String(days)}-day ` : "";
      return `, ${String(primary.usedPercent)}% of the ${window}Codex limit used`;
    } catch {
      return "";
    }
  }

  private mcpServers(): string[] {
    const file = join(this.codexHome, "config.toml");
    try {
      return mcpServerNames(readFileSync(file, "utf8"));
    } catch {
      return [];
    }
  }

  private send(event: Readonly<Record<string, unknown>>): void {
    const fail = (error: unknown): void => {
      this.log(`live: ${String(event["type"])} not delivered: ${error instanceof Error ? error.message : String(error)}`);
    };
    switch (event["type"]) {
      case "session.commentary.append": {
        const text = event["content"];
        if (typeof text === "string" && text !== "") this.server.request("thread/realtime/appendSpeech", { threadId: this.threadId, text }).catch(fail);
        return;
      }
      case "session.close":
        this.server.request("thread/realtime/stop", { threadId: this.threadId }).catch(fail);
        return;
      default:
        // `session.thinking.append`: no quiet channel on this lane (every append is spoken).
        return;
    }
  }

  /** The time on the session's timeline (ms since it was answered), for the transcript the call orders by. */
  private at(): number {
    return this.startedAt === 0 ? 0 : Date.now() - this.startedAt;
  }

  private emit(event: LiveEvent): void {
    if (this.events === null) this.early.push(event);
    else this.events.event(event);
  }

  private notification(method: string, params: unknown): void {
    switch (method) {
      case "thread/realtime/started": {
        const started = RealtimeStarted.safeParse(params);
        if (started.success) this.sessionId = started.data.realtimeSessionId;
        return;
      }
      case "thread/realtime/sdp": {
        const sdp = Sdp.safeParse(params);
        if (sdp.success) this.startup?.resolve(sdp.data.sdp);
        return;
      }
      case "thread/realtime/transcript/delta": {
        const delta = TranscriptDelta.safeParse(params);
        if (!delta.success) return;
        const at = this.at();
        this.emit({ type: delta.data.role === "user" ? "session.input_transcript.delta" : "session.output_transcript.delta", delta: delta.data.delta, start_ms: at, end_ms: at });
        return;
      }
      case "thread/realtime/itemAdded": {
        const added = ItemAdded.safeParse(params);
        if (added.success && added.data.item.type === "handoff_request" && added.data.item.handoff_id !== undefined)
          this.emit({ type: "session.delegation.created", delegation: { id: added.data.item.handoff_id }, offset_ms: this.at() });
        return;
      }
      case "turn/started": {
        // A delegation became a Codex turn: the assistant thread answers it instead.
        const turn = TurnStarted.safeParse(params);
        if (turn.success)
          this.server.request("turn/interrupt", { threadId: this.threadId, turnId: turn.data.turn.id }).catch((error: unknown) => {
            this.log(`live: Codex turn ${turn.data.turn.id} not interrupted: ${error instanceof Error ? error.message : String(error)}`);
          });
        return;
      }
      case "thread/realtime/error": {
        const error = RealtimeError.safeParse(params);
        const message = error.success ? error.data.message : "GPT-Live error";
        if (this.startup !== null) this.startup.reject(new Error(message));
        else this.emit({ type: "error", error: { message } });
        return;
      }
      case "thread/realtime/closed": {
        const closed = RealtimeClosed.safeParse(params);
        const reason = closed.success ? (closed.data.reason ?? "closed") : "closed";
        if (this.startup !== null) this.startup.reject(new Error(`GPT-Live closed the session (${reason})`));
        else this.emit({ type: "session.closed", reason });
        return;
      }
      default:
        return;
    }
  }

  private exited(reason: string): void {
    this.startup?.reject(new Error(reason));
    if (!this.closedByUs && this.events !== null) this.events.closed(reason);
    this.finish();
  }
}

export interface CodexLiveDeps {
  /** The host's environment; the child gets it without API keys. */
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  readonly home?: string;
  /** The calling assistant's own Codex login (`codexLogin`); absent: the default one. */
  readonly login?: CodexLogin;
}

export class CodexLive implements LiveApi {
  private readonly calls = new Map<string, CodexCall>();

  constructor(private readonly deps: CodexLiveDeps) {}

  async create(config: LiveSessionConfig, offer: string): Promise<{ sessionId: string; answer: string }> {
    const home = this.deps.home ?? homedir();
    const bin = codexBinary(this.deps.env, home);
    if (bin === null) throw new Error("the Codex CLI is not on this Mac (npm i -g @openai/codex, then codex login)");
    const login = this.deps.login ?? null;
    const rule = accountRule(login);
    const named = this.deps.env["CODEX_HOME"]?.trim();
    const codexHome = login?.home ?? (named === undefined || named === "" ? join(home, ".codex") : named);
    const env = login === null ? codexEnv(this.deps.env) : { ...codexEnv(this.deps.env), CODEX_HOME: login.home };
    let id: string | null = null;
    let call: CodexCall | null = null;
    try {
      // Codex refuses a CODEX_HOME that does not exist; say how to make and sign it in.
      if (login !== null && !existsSync(login.home)) throw new Error(`${rule.which} does not exist yet (run ${rule.signIn} with ${rule.wanted})`);
      const next: CodexCall = new CodexCall(bin, env, codexHome, rule, this.deps.log, () => {
        if (id !== null && this.calls.get(id) === next) this.calls.delete(id);
      });
      call = next;
      const started = await next.start(config, offer);
      id = started.sessionId;
      this.calls.set(id, next);
      return started;
    } catch (error) {
      call?.close();
      throw new Error(`ChatGPT plan: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  attach(sessionId: string, events: SidebandEvents): Promise<Sideband> {
    const call = this.calls.get(sessionId);
    if (call === undefined) return Promise.reject(new Error(`no GPT-Live call ${sessionId} on the ChatGPT plan`));
    return Promise.resolve(call.attach(events));
  }
}
