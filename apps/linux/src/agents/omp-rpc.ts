/**
 * Managed assistant child: one `omp --mode rpc-ui` process per lane, spoken to over NDJSON on stdin/stdout.
 * Pure parts (env, argv, preflight) take their effects as parameters; `OmpChild` is the only thing that spawns.
 *
 * Runtime pin (Sol B4 / Astra 9): `child-env.json` pins omp, the bridge, the config file and every absolute
 * element of the seed argv by sha256; preflight refuses any mismatch, a relative or missing PATH entry and,
 * through `preflightLane`, a missing or empty prime. argv loads exactly one extension: `--no-extensions`
 * turns discovery off (configured, installed and profile extensions included) and `--extension <bridge>`
 * names the pinned bridge (omp: "Disable extension discovery (explicit -e paths still work)").
 *
 * Framing (Sol SF / Sol B5): the host speaks RPC protocol v1 and never sends `negotiate_protocol`; v2 is
 * not needed. v2 only chunks omp's *outbound* frames, and every outbound frame the host relies on is
 * small: the event filter is empty (`set_event_filter []`), so omp writes only responses, `prompt_result`,
 * dialogs, `command_output` and the command list. Under v1 omp caps each of those at 1 MiB including the
 * newline (`MAX_RPC_FRAME_BYTES`, advertised as `maxFrameBytes`); a bigger response arrives as
 * `success:false` ("exceeded the transport limit"), which every caller reads as a refusal or busy, never as
 * success, and a bigger dialog event is shrunk, which fails validation and is cancelled. The host's own
 * 8 MiB line guard (`DEFAULT_MAX_FRAME_BYTES`) only bounds host memory. Inbound, omp reads one unchunked
 * JSONL line of any length (pinned `modes/rpc/rpc-input.ts` `readLines`, no cap; rpc.md only says clients
 * SHOULD stay near 1 MiB), so a phone turn's photos are not cut to 1 MiB: what the host writes is bounded
 * by `MAX_INPUT_FRAME_BYTES` instead (the phone's own limits, 4 photos of ≤ 6 MiB base64 plus text), and
 * anything larger is refused before it is written.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type * as BunFfiModule from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, ftruncateSync, openSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { MAX_IMAGE_BASE64, MAX_REPLY_IMAGES } from "@relay/protocol";

/**
 * The longest line the host writes to omp (see Framing above): a turn with the phone's most photos at
 * their largest (`MAX_REPLY_IMAGES` × `MAX_IMAGE_BASE64`) plus 1 MiB for its text and the frame. A longer
 * line is refused before anything is written.
 */
export const MAX_INPUT_FRAME_BYTES = MAX_REPLY_IMAGES * MAX_IMAGE_BASE64 + 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// child-env.json
// ---------------------------------------------------------------------------------------------

export interface ChildEnvConfig {
  v: 1;
  omp: string;
  ompSha256: string;
  bridge: string;
  bridgeSha256: string;
  config: string;
  configSha256: string;
  path: string[];
  set: Record<string, string>;
  fromSecrets: string[];
  secretsFile: string;
  seed: string[];
  /** sha256 of every absolute element of `seed` (the executable first, then the script), keyed by that exact element. */
  seedSha256: Record<string, string>;
  /** The assistant ids that may run as managed omp lanes on this host; every other id is refused a flip and a launch (empty = none). */
  lanes: string[];
}

const RESERVED_EXACT = new Set(["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "SHELL", "NODE_OPTIONS", "BUN_OPTIONS"]);
const RESERVED_PREFIXES = ["XDG_", "PI_", "OMP_", "RELAY_", "HINDSIGHT_", "HERDR_", "CMUX_", "DYLD_"];
const HOST_ENV_NAMES = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"] as const;
const OWNED_NAMES = new Set([
  "RELAY_ASSISTANT",
  "RELAY_ASSISTANT_TITLE",
  "RELAY_LAUNCH_ID",
  "RELAY_AGENTS_SOCKET",
  "RELAY_HOST_URL",
  "RELAY_HOST_TOKEN",
]);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function isReserved(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_EXACT.has(upper) || RESERVED_PREFIXES.some((p) => upper.startsWith(p));
}

/** Empty, `$`, backtick or newline: the value could be read as something other than data. */
function ambiguousValue(value: string): boolean {
  return value === "" || /[$`\n\r]/.test(value);
}

const abs = z.string().refine((s) => isAbsolute(s), "must be an absolute path");

const sha = z.string().regex(SHA_RE, "must be 64 lowercase hex characters");

const childEnvSchema = z
  .object({
    v: z.literal(1),
    omp: abs,
    ompSha256: sha,
    bridge: abs,
    bridgeSha256: sha,
    config: abs,
    configSha256: sha,
    path: z.array(abs).min(1),
    set: z.record(z.string()),
    fromSecrets: z.array(z.string()),
    secretsFile: abs,
    seed: z.array(z.string().min(1)).min(2),
    seedSha256: z.record(sha),
    lanes: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "must be an assistant id")),
  })
  .strict();

export function parseChildEnv(json: unknown): { ok: true; config: ChildEnvConfig } | { ok: false; reason: string } {
  const parsed = childEnvSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: `child-env invalid: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "bad shape"}` };
  }
  const config = parsed.data;
  const seen = new Set<string>();
  for (const name of Object.keys(config.set)) {
    if (!NAME_RE.test(name)) return { ok: false, reason: `set name ${JSON.stringify(name)} is not a valid variable name` };
    if (isReserved(name)) return { ok: false, reason: `set name ${name} is reserved` };
    if (ambiguousValue(config.set[name] ?? "")) return { ok: false, reason: `set value for ${name} is empty or contains $, a backtick or a newline` };
    seen.add(name.toUpperCase());
  }
  for (const name of config.fromSecrets) {
    if (!NAME_RE.test(name)) return { ok: false, reason: `fromSecrets name ${JSON.stringify(name)} is not a valid variable name` };
    if (isReserved(name)) return { ok: false, reason: `fromSecrets name ${name} is reserved` };
    if (seen.has(name.toUpperCase())) return { ok: false, reason: `${name} is named twice (set / fromSecrets)` };
    seen.add(name.toUpperCase());
  }
  // The seed executable and its script run with the child's env and write the recap: both are pinned.
  const [seedExe, seedScript] = config.seed;
  if (seedExe === undefined || !isAbsolute(seedExe)) return { ok: false, reason: "seed executable must be an absolute path" };
  if (seedScript === undefined || !isAbsolute(seedScript)) return { ok: false, reason: "seed script (second seed element) must be an absolute path" };
  for (const element of config.seed)
    if (isAbsolute(element) && config.seedSha256[element] === undefined) return { ok: false, reason: `seed element ${element} has no seedSha256 pin` };
  for (const key of Object.keys(config.seedSha256))
    if (!config.seed.includes(key)) return { ok: false, reason: `seedSha256 names ${key}, which is not in seed` };
  return { ok: true, config };
}

/** `[export ]NAME=value` lines; one pair of matching quotes stripped; no expansion. Only `wanted` names are kept. */
function parseSecrets(text: string, wanted: readonly string[]): Map<string, string> {
  const want = new Set(wanted);
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, "");
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (!want.has(name)) continue;
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if (value.length >= 2 && (q === '"' || q === "'") && value.endsWith(q)) value = value.slice(1, -1);
    out.set(name, value);
  }
  return out;
}

/** Reads the secrets file and returns the configured names, or the names that are missing or ambiguous. Never values. */
function loadSecrets(config: ChildEnvConfig, readSecrets: (file: string) => string): { ok: true; values: Map<string, string> } | { ok: false; reason: string } {
  if (config.fromSecrets.length === 0) return { ok: true, values: new Map() };
  let text: string;
  try {
    text = readSecrets(config.secretsFile);
  } catch {
    return { ok: false, reason: `secrets file ${config.secretsFile} unreadable` };
  }
  const values = parseSecrets(text, config.fromSecrets);
  for (const name of config.fromSecrets) {
    const value = values.get(name);
    if (value === undefined) return { ok: false, reason: `secret ${name} missing from ${config.secretsFile}` };
    if (ambiguousValue(value)) return { ok: false, reason: `secret ${name} is empty or contains $, a backtick or a newline` };
  }
  return { ok: true, values };
}

/** Env built from nothing: allowlisted host vars, `PATH`, `set`, secrets, then host-owned `RELAY_*`. Throws `Error(reason)`. */
export function composeEnv(
  config: ChildEnvConfig,
  host: Record<(typeof HOST_ENV_NAMES)[number], string | undefined>,
  owned: Record<string, string>,
  readSecrets: (file: string) => string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of HOST_ENV_NAMES) {
    const value = host[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  env["PATH"] = config.path.join(":");
  for (const [name, value] of Object.entries(config.set)) env[name] = value;
  const secrets = loadSecrets(config, readSecrets);
  if (!secrets.ok) throw new Error(secrets.reason);
  for (const [name, value] of secrets.values) env[name] = value;
  for (const [name, value] of Object.entries(owned)) {
    if (!OWNED_NAMES.has(name)) throw new Error(`${name} is not a host-owned variable`);
    env[name] = value;
  }
  return env;
}

/**
 * PLAN §2.12. Never `--resume`, `--restore` or `--continue`: every launch is a fresh session. Exactly one
 * extension, the pinned bridge: `--no-extensions` disables discovery, `--extension` names the bridge.
 */
export function childArgv(config: ChildEnvConfig, o: { sessionDir: string; profile?: string; model?: string }): string[] {
  if (!isAbsolute(o.sessionDir)) throw new Error("sessionDir must be absolute");
  const argv = [config.omp, "--mode", "rpc-ui", "--session-dir", o.sessionDir, "--config", config.config, "--no-extensions", "--extension", config.bridge];
  if (o.profile) argv.push("--profile", o.profile);
  if (o.model) argv.push("--model", o.model);
  return argv;
}

// ---------------------------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------------------------

export interface PreflightDeps {
  /**
   * Must not block the host loop (`sha256File`): omp and bun are tens of MiB. `signal` aborts when the
   * caller's deadline passes or its launch is cancelled; an implementation that ignores it is still cut
   * off at once by `preflight` (only its read goes on to its own bound).
   */
  sha256(path: string, signal?: AbortSignal): Promise<string>;
  realpath(p: string): string;
  exists(p: string): boolean;
  isDir0700(p: string): boolean;
  which(name: string, path: string[]): string | null;
  home: string;
}

/** Default bound on one file hash; a slower read fails the preflight instead of stalling a flip or a launch. */
export const HASH_TIMEOUT_MS = 15_000;

/**
 * sha256 of a file read as a stream: the loop only hashes one chunk at a time between reads, so other
 * work keeps running during a 100 MiB binary. Rejects after `timeoutMs`, or when `signal` aborts,
 * closing the stream either way.
 */
export function sha256File(path: string, timeoutMs = HASH_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const hash = createHash("sha256");
  const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
  const stop = (error: Error): void => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
    stream.destroy();
    reject(error);
  };
  const timer = setTimeout(() => stop(new Error(`hashing ${path} took longer than ${String(timeoutMs)} ms`)), timeoutMs);
  const aborted = (): void => stop(abortError(signal));
  if (signal?.aborted === true) aborted();
  else signal?.addEventListener("abort", aborted, { once: true });
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("error", (error) => stop(error));
  stream.on("end", () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
    resolve(hash.digest("hex"));
  });
  return promise;
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error(reason === undefined ? "stopped" : String(reason));
}

/** `work`, or a rejection the moment `signal` aborts, whether or not the work itself listens to it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(abortError(signal));
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const stop = (): void => reject(abortError(signal));
  signal.addEventListener("abort", stop, { once: true });
  work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  return promise;
}

type Checked = { ok: true } | { ok: false; reason: string };

/**
 * Every spawn. Reasons name paths and secret names, never values. `signal` (a turn's one deadline, a
 * cancelled launch) stops it between and during hashes: the answer is then a refusal naming why, so
 * nothing is spawned past the caller's deadline (Sol SF / Astra SF clock).
 */
export async function preflight(config: ChildEnvConfig, deps: PreflightDeps, readSecrets: (f: string) => string, signal?: AbortSignal): Promise<Checked> {
  const fail = (reason: string) => ({ ok: false as const, reason });
  // A call, not a property read, so the check after the await is not narrowed away by the one before it.
  const stopped = (): boolean => signal?.aborted === true;
  const pinned = async (label: string, path: string, want: string): Promise<string | null> => {
    if (stopped()) return abortError(signal).message;
    if (!isAbsolute(path)) return `${label} ${path} is not an absolute path`;
    if (!deps.exists(path)) return `${label} ${path} missing`;
    let got: string;
    try {
      got = await untilAborted(deps.sha256(deps.realpath(path), signal), signal);
    } catch (e) {
      if (stopped()) return abortError(signal).message;
      return `${label} ${path} unreadable (${e instanceof Error ? e.message : String(e)})`;
    }
    return got === want ? null : `${label} sha256 does not match child-env`;
  };
  try {
    const pins: [string, string, string][] = [
      ["omp", config.omp, config.ompSha256],
      ["bridge", config.bridge, config.bridgeSha256],
      ["config", config.config, config.configSha256],
      ...config.seed.filter((element) => isAbsolute(element)).map((element, i): [string, string, string] => [i === 0 ? "seed executable" : "seed script", element, config.seedSha256[element] ?? ""]),
    ];
    for (const [label, path, want] of pins) {
      const bad = await pinned(label, path, want);
      if (bad !== null) return fail(bad);
    }
    for (const dir of config.path) {
      if (!isAbsolute(dir)) return fail(`path directory ${dir} is not absolute`);
      if (!deps.exists(dir)) return fail(`path directory ${dir} missing`);
    }
    if (deps.which("bun", config.path) === null) return fail("bun does not resolve on the child PATH");
    const secrets = loadSecrets(config, readSecrets);
    if (!secrets.ok) return fail(secrets.reason);
    if (deps.exists(join(deps.home, ".local/state/omp"))) return fail("~/.local/state/omp exists (omp state outside the lane)");
    if (!deps.isDir0700(join(deps.home, ".omp/run/session-owners"))) return fail("~/.omp/run/session-owners is not a 0700 directory");
  } catch (e) {
    return fail(`preflight error: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { ok: true };
}

/** `<agentHome>/.omp/assistant/agents/<id>/prime.md`, the file every launch primes from. */
export function primePath(agentHome: string, id: string): string {
  return join(agentHome, ".omp", "assistant", "agents", id, "prime.md");
}

/**
 * Everything a lane needs before anything irreversible (a flip closing the herdr pane): the id is enabled,
 * `preflight` passes and the prime is present and not blank. `readText` reads secrets and the prime.
 */
export async function preflightLane(
  config: ChildEnvConfig,
  id: string,
  prime: string,
  deps: PreflightDeps,
  readText: (f: string) => string,
  signal?: AbortSignal,
): Promise<Checked> {
  if (!config.lanes.includes(id)) return { ok: false, reason: `${id} is not enabled for omp lanes on this host (child-env.json lanes)` };
  let text: string;
  try {
    text = readText(prime);
  } catch {
    return { ok: false, reason: `prime ${prime} missing or unreadable` };
  }
  if (text.trim().length === 0) return { ok: false, reason: `prime ${prime} is empty` };
  return preflight(config, deps, readText, signal);
}

// ---------------------------------------------------------------------------------------------
// Child process
// ---------------------------------------------------------------------------------------------

export interface ChildIdentity {
  pid: number;
  pgid: number;
  launchId: string;
}

/**
 * A request omp may have read but never answered: its line was written, then the response did not
 * come in time, or the child exited or was closed first. The caller cannot tell whether omp acted on
 * it; a request that could not be written rejects with a plain `Error` instead.
 */
export class Unanswered extends Error {
  constructor(
    message: string,
    readonly why: "timeout" | "exited" | "closing",
  ) {
    super(message);
  }
}

/** `quiet`/`operator`: EOF then the ladder. `force`: EOF and an immediate SIGTERM to its group, without waiting for the EOF exit. */
export type CloseMode = "quiet" | "operator" | "force";

export interface CloseResult {
  outcome: "clean" | "exit_error" | "forced" | "stuck";
  code: number | null;
  signal: string | null;
  ms: number;
}

const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Stderr file bound. When a write would pass it the file is truncated and writing restarts at 0: the file holds the newest output, never more than this. */
export const STDERR_MAX_BYTES = 256 * 1024;
/** Bytes queued on stdin (not yet accepted by the pipe) beyond which `send`/`request` fail rather than grow memory. */
const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
/** After exit, how long to wait for stdout to end before giving up on trailing frames. */
const STDOUT_DRAIN_MS = 250;

interface LadderTimings {
  eofMs: number;
  termMs: number;
  killMs: number;
}
const DEFAULT_TIMINGS: LadderTimings = { eofMs: 5000, termMs: 3000, killMs: 2000 };

interface Pending {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onAnswer: ((frame: Record<string, unknown>) => void) | undefined;
}

type ExitInfo = { code: number | null; signal: string | null };

/** `waitid(P_PID, pid, &info, WEXITED | WNOHANG | WNOWAIT)`, loaded once; null where there is none (not Bun on macOS). */
let peek: ((pid: number) => number) | null | undefined;
/** macOS `<sys/wait.h>`: `P_PID`, `WNOHANG`, `WEXITED`, `WNOWAIT`; `siginfo_t` is 104 bytes. */
const P_PID = 1;
const PEEK_OPTIONS = 0x01 | 0x04 | 0x20;
const SIGINFO_BYTES = 104;

/**
 * `pid` is a child of this process that nobody has reaped (running, stopped or a zombie): while that holds no
 * other process can have its pid, nor its process group id (a group exists only while a member has its id as
 * pgid, and only a process with that pid can create it). Under Bun on macOS the kernel says, without reaping
 * (`WNOWAIT`); Bun reaps only on the JS thread, so the answer holds until this task yields. Its `exitCode` alone
 * would not do: Bun reaps a child before the handle sets it (r13 probe: 4 in 75k looks). Under Node, libuv sets
 * `exitCode` in the very callback that reaps, so the handle's own answer is exact. Anywhere else: false.
 */
function unreaped(proc: ChildProcess): boolean {
  const pid = proc.pid;
  if (pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return false;
  if (process.versions["bun"] === undefined) return true;
  if (peek === undefined) {
    peek = null;
    if (process.platform === "darwin") {
      // Required here, not imported: the unit tests load this module under Node, which has no `bun:ffi`.
      const ffi = require("bun:ffi") as typeof BunFfiModule;
      const { waitid } = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
        waitid: { args: [ffi.FFIType.i32, ffi.FFIType.u32, ffi.FFIType.ptr, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
      }).symbols;
      const info = new Uint8Array(SIGINFO_BYTES);
      peek = (target) => waitid(P_PID, target, ffi.ptr(info), PEEK_OPTIONS);
    }
  }
  return peek !== null && peek(pid) === 0;
}

/**
 * r13: the host's only way to signal a process. `proc` is a child this host spawned detached (its own session
 * and process group: pgid = its pid); the signal goes to it (`group` false) or to its whole group, itself
 * included (`kill(-pid)`), only while it is `unreaped`, checked in the same task as the signal: then its pid and
 * group are its own, and the group holds only it and what it started that stayed in it (a group can be joined
 * only from inside its session). Work that left the group (its own session; a double fork) is never reached.
 * False when nothing was sent (it is reaped, or that cannot be told); ESRCH counts as sent (it is exiting).
 */
export function signalOwn(proc: ChildProcess, signal: "SIGTERM" | "SIGKILL", group: boolean): boolean {
  const pid = proc.pid;
  if (pid === undefined || !unreaped(proc)) return false;
  try {
    process.kill(group ? -pid : pid, signal);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return true;
}

export class OmpChild {
  readonly identity: ChildIdentity;
  readonly exited: Promise<ExitInfo>;
  onFrame: ((frame: Record<string, unknown>) => void) | null = null;
  onProtocolError: ((reason: string) => void) | null = null;

  private readonly proc: ChildProcess;
  private readonly log: (l: string) => void;
  private readonly maxFrameBytes: number;
  private readonly timings: LadderTimings;
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;

  private exitInfo: ExitInfo | null = null;
  private readonly procExit: Promise<ExitInfo>;
  private stdinClosed = false;
  private closing: Promise<CloseResult> | null = null;
  private skipEofWait: (() => void) | null = null;

  // stdout reader
  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  private parsingStopped = false;

  static spawn(o: {
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    launchId: string;
    stderrPath: string;
    log: (l: string) => void;
    maxFrameBytes?: number;
    /** Test seam: shortens the close ladder (defaults 5 s EOF, 3 s after SIGTERM, 2 s after SIGKILL). */
    timings?: Partial<LadderTimings>;
    /** A descriptor the child inherits as its fd 3 (the lane's process record tag, `lane-procs.ts`: its launcher writes its birth record there). */
    holdFd?: number;
    /** An argv prefix that execs `argv` (the lane tag's self-check, `LaneProcs.launcher`); the pid stays omp's. */
    launcher?: readonly string[];
  }): OmpChild {
    const [cmd, ...args] = o.launcher === undefined ? o.argv : [...o.launcher, ...o.argv];
    if (!cmd || o.argv.length === 0) throw new Error("argv is empty");
    // `detached`: its own process group and session, apart from the host's (pgid = its pid): the close ladder signals that group (`signalOwn`).
    const stdio: ("pipe" | number)[] = o.holdFd === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", o.holdFd];
    const proc = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: true, stdio });
    // Spawn failure (ENOENT, EACCES) surfaces as an async 'error' with no pid; never leave it unhandled.
    let spawnError: Error | null = null;
    proc.once("error", (e) => {
      spawnError = e;
    });
    if (proc.pid === undefined) {
      throw spawnError ?? new Error(`spawn ${cmd} failed`);
    }
    return new OmpChild(proc, { pid: proc.pid, pgid: proc.pid, launchId: o.launchId }, o);
  }

  private constructor(
    proc: ChildProcess,
    identity: ChildIdentity,
    o: { stderrPath: string; log: (l: string) => void; maxFrameBytes?: number; timings?: Partial<LadderTimings> },
  ) {
    this.proc = proc;
    this.identity = identity;
    this.log = o.log;
    this.maxFrameBytes = o.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.timings = { ...DEFAULT_TIMINGS, ...o.timings };
    this.log(`omp child pid=${identity.pid} launch=${identity.launchId} spawned`);

    this.attachStderr(o.stderrPath);

    const stdout = proc.stdout;
    let stdoutEnded = false;
    let onStdoutEnd: () => void = () => {};
    const stdoutDone = new Promise<void>((resolve) => (onStdoutEnd = resolve));
    if (stdout) {
      stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
      stdout.once("end", () => {
        stdoutEnded = true;
        onStdoutEnd();
      });
      stdout.once("error", () => onStdoutEnd());
      stdout.once("close", () => onStdoutEnd());
    } else onStdoutEnd();

    proc.stdin?.on("error", (e) => {
      this.stdinClosed = true;
      this.log(`omp child stdin error: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
      this.rejectAll(new Unanswered("omp child stdin closed", "exited"));
    });
    proc.stdin?.once("close", () => {
      this.stdinClosed = true;
    });

    this.procExit = new Promise<ExitInfo>((resolve) => {
      proc.once("exit", (code, signal) => {
        this.exitInfo = { code, signal };
        this.stdinClosed = true;
        resolve(this.exitInfo);
      });
    });
    this.exited = this.procExit.then(async (info) => {
      // Trailing frames written just before exit may still be in the pipe.
      if (!stdoutEnded) await Promise.race([stdoutDone, new Promise((r) => setTimeout(r, STDOUT_DRAIN_MS))]);
      this.rejectAll(new Unanswered("omp child exited", "exited"));
      return info;
    });
  }

  private attachStderr(path: string): void {
    let fd: number;
    try {
      fd = openSync(path, "w", 0o600);
    } catch (e) {
      this.log(`omp child stderr file unavailable: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
      this.proc.stderr?.resume();
      return;
    }
    let pos = 0;
    let open = true;
    const stop = () => {
      if (!open) return;
      open = false;
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    };
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      if (!open) return;
      try {
        let data = chunk;
        if (data.length > STDERR_MAX_BYTES) data = data.subarray(data.length - STDERR_MAX_BYTES);
        if (pos + data.length > STDERR_MAX_BYTES) {
          ftruncateSync(fd, 0);
          pos = 0;
        }
        writeSync(fd, data, 0, data.length, pos);
        pos += data.length;
      } catch (e) {
        this.log(`omp child stderr write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
        stop();
      }
    });
    this.proc.stderr?.once("close", stop);
    this.proc.stderr?.once("error", stop);
  }

  alive(): boolean {
    return this.exitInfo === null;
  }

  // -- stdout -------------------------------------------------------------------------------

  private protocolError(reason: string): void {
    this.log(`omp child protocol error: ${reason}`);
    try {
      this.onProtocolError?.(reason);
    } catch (e) {
      this.log(`onProtocolError threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The cap applies to bytes of a line as they arrive, so an endless line is cut off before it is buffered. */
  private onStdout(chunk: Buffer): void {
    if (this.parsingStopped) return;
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      if (this.lineBytes + (end - start) > this.maxFrameBytes) {
        this.parsingStopped = true;
        this.lineChunks = [];
        this.lineBytes = 0;
        this.protocolError(`stdout line exceeds ${this.maxFrameBytes} bytes`);
        return;
      }
      if (end > start) {
        this.lineChunks.push(chunk.subarray(start, end));
        this.lineBytes += end - start;
      }
      if (nl === -1) return;
      const buf = this.lineChunks.length === 1 ? (this.lineChunks[0] as Buffer) : Buffer.concat(this.lineChunks, this.lineBytes);
      this.lineChunks = [];
      this.lineBytes = 0;
      this.onLine(buf.toString("utf8"));
      if (this.parsingStopped) return;
      start = nl + 1;
    }
  }

  private onLine(text: string): void {
    const line = text.endsWith("\r") ? text.slice(0, -1) : text;
    if (line.trim() === "") return;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.protocolError(`stdout line is not JSON (${line.length} chars)`);
      return;
    }
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) {
      this.protocolError("stdout line is not a JSON object");
      return;
    }
    const obj = frame as Record<string, unknown>;
    if (obj["type"] === "response" && typeof obj["id"] === "string") {
      const p = this.pending.get(obj["id"]);
      if (p) {
        this.pending.delete(obj["id"]);
        clearTimeout(p.timer);
        // The caller's bookkeeping runs now, before the next line of this chunk (a late error, a
        // `prompt_result`) is dispatched: the resolve below only continues the caller after them (Astra 3c).
        try {
          p.onAnswer?.(obj);
        } catch (e) {
          this.log(`onAnswer threw: ${e instanceof Error ? e.message : String(e)}`);
        }
        p.resolve(obj);
        return;
      }
    }
    try {
      this.onFrame?.(obj);
    } catch (e) {
      this.log(`onFrame threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // -- stdin --------------------------------------------------------------------------------

  private rejectAll(error: Unanswered): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(error);
    }
  }

  private write(frame: Record<string, unknown>): void {
    const stdin = this.proc.stdin;
    if (this.stdinClosed || !this.alive() || !stdin || stdin.destroyed || stdin.writableEnded) throw new Error("omp child stdin is closed");
    if (stdin.writableLength > MAX_QUEUED_BYTES) throw new Error("omp child stdin backlog too large");
    const line = `${JSON.stringify(frame)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_INPUT_FRAME_BYTES)
      throw new Error(`the message is too large for omp (${(bytes / 1048576).toFixed(1)} MiB, at most ${String(MAX_INPUT_FRAME_BYTES / 1048576)} MiB)`);
    // Node queues what the pipe will not take yet and drains in order; writableLength above bounds that queue.
    stdin.write(line);
  }

  send(frame: Record<string, unknown>): void {
    this.write(frame);
  }

  /**
   * Sends `command` and resolves with its `response`. A caller that must match later frames to it
   * (a `prompt`'s `prompt_result`) passes its own `id`, and `onAnswer`, which sees the response
   * synchronously, before any later frame of the same read is dispatched. Rejects with `Unanswered`
   * once the line was written but no response came (timeout, exit, close), else with a plain `Error`
   * (nothing written).
   */
  request(command: Record<string, unknown>, timeoutMs: number, onAnswer?: (frame: Record<string, unknown>) => void): Promise<Record<string, unknown>> {
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const id = typeof command["id"] === "string" && command["id"] !== "" ? command["id"] : `relay-${this.nextId++}`;
    const type = typeof command["type"] === "string" ? command["type"] : "?";
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Unanswered(`omp request ${type} timed out after ${timeoutMs} ms`, "timeout"));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer, onAnswer });
    try {
      this.write({ ...command, id });
    } catch (e) {
      this.pending.delete(id);
      clearTimeout(timer);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
    return promise;
  }

  async getState(timeoutMs = 5000): Promise<Record<string, unknown> | null> {
    let res: Record<string, unknown>;
    try {
      res = await this.request({ type: "get_state" }, timeoutMs);
    } catch (e) {
      if (e instanceof Unanswered && e.why === "timeout") return null;
      throw e;
    }
    const data = res["data"];
    if (res["success"] !== true || typeof data !== "object" || data === null || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  }

  // -- close --------------------------------------------------------------------------------

  /**
   * Concurrent and repeated calls share one ladder; a `force` joining a running one skips its
   * remaining EOF wait. A ladder that ended `stuck` (the child outlived SIGKILL) is not kept: the next
   * call runs the ladder again, so the owner can retry until the child is positively gone.
   */
  close(mode: CloseMode): Promise<CloseResult> {
    if (this.closing) {
      if (mode === "force") this.skipEofWait?.();
      return this.closing;
    }
    const closing = this.runClose(mode).then((result) => {
      if (result.outcome === "stuck" && this.closing === closing) this.closing = null;
      return result;
    });
    this.closing = closing;
    return closing;
  }

  private classifyExit(info: ExitInfo, started: number, forced: boolean): CloseResult {
    const ms = Date.now() - started;
    if (forced) return { outcome: "forced", code: info.code, signal: info.signal, ms };
    const clean = info.code === 0 && info.signal === null;
    return { outcome: clean ? "clean" : "exit_error", code: info.code, signal: info.signal, ms };
  }

  /** Resolves with the exit if it happens within `ms`, else null. */
  private async waitExit(ms: number, interrupt?: Promise<void>): Promise<ExitInfo | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ms);
    });
    try {
      const racers: Promise<ExitInfo | null>[] = [this.procExit, timeout];
      if (interrupt) racers.push(interrupt.then(() => null));
      return await Promise.race(racers);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Signals the child's whole group (omp and what it started that stayed in its group: its MCP servers) while
   * its spawn handle has not reaped it (`signalOwn`): no `ps` lookup is needed or trusted. What omp's shell put
   * in its own session is out of reach: it ends with omp, or holds the lane (`lane-procs.ts` strays).
   */
  private signalLeader(signal: "SIGTERM" | "SIGKILL"): boolean {
    const sent = signalOwn(this.proc, signal, true);
    this.log(`omp child pid=${this.identity.pid}: ${signal} to its group ${sent ? "sent" : "not sent (reaped or not its own)"}`);
    return sent;
  }

  private async runClose(mode: CloseMode): Promise<CloseResult> {
    const started = Date.now();
    const alreadyGone = this.exitInfo;
    if (alreadyGone) return this.classifyExit(alreadyGone, started, false);

    this.stdinClosed = true;
    this.rejectAll(new Unanswered("omp child closing", "closing"));
    try {
      this.proc.stdin?.end();
    } catch {
      // stdin already gone; the ladder still applies
    }

    if (mode !== "force") {
      const interrupt = new Promise<void>((resolve) => (this.skipEofWait = resolve));
      const info = await this.waitExit(this.timings.eofMs, interrupt);
      this.skipEofWait = null;
      if (info) return this.classifyExit(info, started, false);
    }

    if (!this.signalLeader("SIGTERM")) return this.afterRefusal(started);
    let info = await this.waitExit(this.timings.termMs);
    if (info) return this.classifyExit(info, started, true);

    if (!this.signalLeader("SIGKILL")) return this.afterRefusal(started);
    info = await this.waitExit(this.timings.killMs);
    if (info) return this.classifyExit(info, started, true);
    return { outcome: "stuck", code: null, signal: null, ms: Date.now() - started };
  }

  /**
   * A signal could not be sent: the process was reaped (its exit is reported at once, or within the kill wait:
   * Bun reaps before the handle reports) or it is unsignalable (stuck).
   */
  private async afterRefusal(started: number): Promise<CloseResult> {
    const gone = this.exitInfo ?? (await this.waitExit(this.timings.killMs));
    if (gone) return this.classifyExit(gone, started, true);
    return { outcome: "stuck", code: null, signal: null, ms: Date.now() - started };
  }
}
