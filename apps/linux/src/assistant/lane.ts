// The runtime of managed assistant lanes (`lane.machine.ts`): an assistant whose lane file exists
// (`lane-store.ts`) runs as the host's own `omp --mode rpc-ui` child, a new session every launch,
// and the host speaks omp RPC to it for every input and control (turns, slash commands, abort,
// model and thinking changes, dialog answers, state). The relay-bridge extension inside the child
// still reports rows and status over the agents socket, which is how the phone sees the thread.
//
// `Lanes` holds one actor per managed lane and is the only place that:
//   - decides which bridge hellos are a lane's own child and quarantines every other hello that
//     names a managed assistant or its session (`helloGate`): quarantined connections are never
//     listed, routed, retired, ended or pane-closed;
//   - writes lane files (launch, file change, held, flip) and hands a lane back to herdr (backout);
//   - answers the host's lane routes (`/assistant/lane`, `/assistant/rollover`, `/assistant/lanes`,
//     `/assistant/quiesce`) and stops children on shutdown.
// Nothing here touches an unmanaged lane, an external provider, or a process it did not spawn.

import { spawn as spawnProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { type FileHandle, lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import type { AgentApproval, AgentAsk, AgentAskAnswer, AgentSession, AgentSkill, ApprovalConfirmation, AssistantMessage } from "@relay/protocol";
import { type Actor, createActor, fromPromise, type SnapshotFrom, type StateValue, waitFor } from "xstate";
import {
  type ChildEnvConfig,
  childArgv,
  type CloseMode,
  type CloseResult,
  composeEnv,
  OmpChild,
  signalOwn,
  Unanswered,
  parseChildEnv,
  type PreflightDeps,
  preflight,
  preflightLane,
  primePath,
} from "../agents/omp-rpc";
import { type AnswerOutcome, type OmpDialogChange, OmpDialogs } from "../agents/omp-ui";
import { AckFailure, type AgentProviderChange, IndeterminateAck } from "../seams";
import {
  type LaneChildRef,
  type LaneCloseResult,
  type LaneInputItem,
  type LaneResult,
  INDETERMINATE,
  laneMachine,
} from "./lane.machine";
import { type AvailableCommand, capabilities, classifySlash } from "./lane-slash";
import { herdrStore, type LastRollover, type LaneRead, type LaneRecord, LaneStore, laneFromHerdr, OWNED_LEDGER, type OwnedRead, readOwnedLedger, saveHerdrDurably, setOwned, withHistory } from "./lane-store";
import type { SessionHolder } from "./session-lease";
import { type LaneAlertKind, laneAlert } from "./lane-alert";
import { type Clearance, LANE_PROC_ENV, LaneProcs, type LaneProcsDeps, type Orphan } from "./lane-procs";
import { type TransferLock, takeTransferLock } from "./transfer-lock";
import { assignedProfile } from "./registry";

/** How long a launched child has to say hello. */
export const LANE_REGISTER_MS = 30_000;
/** How long the seed (recap) may run before the launch is refused. */
export const LANE_SEED_MS = 10_000;
/** After a seed exits, how long its output pipes may stay open (held by something it left) before they are let go. */
const SEED_DRAIN_MS = 1_000;
/** The longest omp has to admit one input (RPC `prompt` response); omp://rpc.md allows up to 20 s for images. */
export const LANE_DELIVER_MS = 20_000;
/** The least time a text input needs left before its line is written; with images, `LANE_DELIVER_MS`. */
export const LANE_ADMIT_MIN_MS = 5_000;
/** How long `get_state` may take during a quiet check. */
export const LANE_STATE_MS = 3_000;
/** How long before a rollover's deadline its quiet check gives up, so the `busy` answer (nothing done) arrives by the deadline. */
export const LANE_QUIET_MARGIN_MS = 250;
/** The rollover job's busy rule: a transcript touched in this window is busy. */
export const LANE_BUSY_MS = 10 * 60_000;
/** How long the host waits for a lane operation's answer before reporting it pending. */
export const LANE_OP_MS = 25_000;
/** How long a phone turn may take from arrival to omp's admission, cold start included: one monotonic deadline for every launch step and the write. */
export const LANE_TURN_MS = 38_000;
/** After a turn's deadline, how long a failed launch's child may take to be seen gone (force ladder: SIGTERM 3 s + SIGKILL 2 s); 38 + 5 s stays inside the phone's 45 s. */
export const LANE_CLEANUP_MS = 5_000;
/** How long a dialog answer's barrier (`get_available_thinking_levels`) may take: its response proves omp read the answer. */
export const LANE_DIALOG_BARRIER_MS = 10_000;
/** How long flip waits for the pre-flip pane's omp to disconnect and its process to exit. */
export const FLIP_PANE_MS = 20_000;
/** Quarantined connections a lane keeps listed (oldest dropped first). */
export const QUARANTINE_KEEP = 32;
/** How long shutdown waits for every child's EOF exit together, before the force ladder for any child still running. */
export const SHUTDOWN_MS = 3_000;
/** How long a lane-ending operation (close, rollover, backout, quiesce) waits for writes the gate already admitted; each is bounded by its own timeout (≤ `LANE_DELIVER_MS`). */
export const GATE_DRAIN_MS = LANE_DELIVER_MS + 2_000;
/** How long flip waits for omps that outlived a host restart to reconnect before it trusts the bridge's listing. */
export const FLIP_RECONNECT_MS = 10_000;
/** How long `POST /assistant/lane` waits for a backout's answer before reporting it pending (inside the route's 60 s idle timeout); the backout itself goes on, lock held. */
export const BACKOUT_ANSWER_MS = 55_000;
/**
 * r10 E1: the only assistants this host build may ever run as omp lanes (the canary). child-env.json `lanes` can
 * only narrow it. An id outside it is never a lane whatever exists on disk for it (lane file, launch dir, process
 * record, tombstone, ledger entry): a stray at most, never held, marked, given a thread row or signalled. The
 * rollover job carries the same set (`eva-rollover/scripts/rollover.ts` `CANARY_LANES`). Widening it is a reviewed build (S8).
 */
export const CANARY_LANES: readonly string[] = ["polaris"];

export interface LaneAgent {
  readonly id: string;
  readonly title: string;
  readonly profile?: string;
  readonly model?: string;
  readonly external?: boolean;
}

export interface LanesDeps {
  /** The host's resolved `$XDG_CONFIG_HOME/relay/assistants`. */
  readonly assistantsDir: string;
  /** Root of the per-launch session dirs (`<assistantsDir>/../omp-sessions`). */
  readonly sessionsRoot: string;
  readonly agentHome: string;
  /** `<agentHome>/.omp/assistant/child-env.json`. */
  readonly childEnvPath: string;
  /** Where each child's stderr ring goes. */
  readonly logDir: string;
  readonly agent: (id: string) => LaneAgent | undefined;
  /** The bridge's live sessions (quarantined connections are never in it). */
  readonly sessions: () => readonly AgentSession[];
  /** What the bridge knows of a live connection's process: pid, herdr pane, transcript. Null once it is gone. */
  readonly paneOf: (sessionId: string) => { readonly pid: number | null; readonly herdrPane: string | null; readonly sessionFile: string | null } | null;
  /** Foreground pids of herdr pane `paneId` (`herdr pane process-info`, bounded); rejects when herdr cannot say in time. */
  readonly paneProcesses: (paneId: string) => Promise<readonly number[]>;
  /**
   * Closes herdr pane `paneId` (`herdr pane close`, bounded): `closed` once herdr confirmed, `unknown`
   * when it was asked and did not answer in time; rejects when herdr refuses. No other way to stop it is tried.
   */
  readonly closePane: (paneId: string) => Promise<"closed" | "unknown">;
  /** Every pane herdr knows that runs an agent (`herdr agent list`, bounded); rejects when herdr cannot say. */
  readonly herdrPanes: () => Promise<readonly { readonly paneId: string; readonly agent: string }[]>;
  /**
   * Processes holding omp session `sessionId`'s write lease in the host's state root, or with
   * `transcript` open for writing (omp://session.md; `session-lease.ts`): the flip's positive owner
   * check on the recorded transcript. Rejects when it cannot tell.
   */
  readonly sessionHolders: (sessionId: string, transcript: string) => Promise<readonly SessionHolder[]>;
  /** Resolves once omps that outlived a host restart have had time to reconnect (the bridge's `reconnected`). */
  readonly reconnected: () => Promise<void>;
  /** The herdr-lane thread of `id` has a start, a delivery or a close in flight (flip waits for none). */
  readonly legacyBusy: (id: string) => boolean;
  /** The bridge's pending ask/approval for a session (pre-flip pane checks). */
  readonly blocked: (sessionId: string) => boolean;
  /** Puts a host row into the lane's thread (an exit, a command's output, a held notice). */
  readonly row: (id: string, row: AssistantMessage) => void;
  /** A lane's state moved: its listing may have changed. Also when Isaac's unfinished input finished (its `prompt_result`): his queued turns may go on. */
  readonly changed: (id: string) => void;
  /**
   * Isaac stopped the lane (abort, a phone `/exit` or `/new`): called before the stop is written, so the
   * thread quotes back the turns it queued instead of sending them into the next turn (PLAN §2.13).
   */
  readonly stopped: (id: string, why: string) => void;
  /** Dialog cards of an own child, as provider changes for the transport. */
  readonly providerChange: (change: AgentProviderChange) => void;
  /** Host env the child inherits by name (HOME, USER, LOGNAME, SHELL, TMPDIR, LANG). */
  readonly hostEnv: Record<"HOME" | "USER" | "LOGNAME" | "SHELL" | "TMPDIR" | "LANG", string | undefined>;
  /** `RELAY_AGENTS_SOCKET`, `RELAY_HOST_URL`, `RELAY_HOST_TOKEN` for the child. */
  readonly hostOwnedEnv: () => Record<string, string>;
  readonly preflightDeps: PreflightDeps;
  readonly readSecrets: (file: string) => string;
  readonly log: (line: string) => void;
  readonly now: () => number;
  /** Monotonic ms for lane deadlines (turns, rollovers); default `performance.now()`. Test seam. */
  readonly clock?: () => number;
  /** Test seams. */
  readonly spawnChild?: typeof OmpChild.spawn;
  readonly runSeed?: (argv: string[], env: Record<string, string>, timeoutMs: number, signal?: AbortSignal, hold?: SeedHold) => Promise<{ code: number | null; out: string }>;
  /** Test seams of the lanes' process record (`lane-procs.ts`): its `ps`, settle wait, lane tag, coalition and kernel-birth readers. */
  readonly procs?: Pick<LaneProcsDeps, "ps" | "settleMs" | "nice" | "coalition" | "kernelBirth">;
  /** Test seam: the canary set (default `CANARY_LANES`). */
  readonly canary?: readonly string[];
  /** Test seam: the longest wait for omp's admission of one input (default `LANE_DELIVER_MS`). */
  readonly admitMs?: number;
  /** Test seam: how long a backout's answer waits before it says pending (default `BACKOUT_ANSWER_MS`). */
  readonly backoutAnswerMs?: number;
}

/**
 * A seed's record-then-spawn (D1): the record's tag `fd` for the seed's fd 3; `launcher` the argv prefix that
 * starts it at the lane tag and has it check itself and write its birth record before it runs (r12,
 * `LaneProcs.launcher`); `spawned` with its pid right after the spawn; `ended` once its own handle saw it exit
 * (by itself, or after its timeout or an abort killed it through that handle, r13; r14: it alone, never its group).
 */
export interface SeedHold {
  readonly fd: number;
  readonly launcher: readonly string[];
  readonly spawned: (pid: number) => void;
  readonly ended: () => Promise<unknown>;
}

/** What a bridge hello says about itself, as the gate needs it. */
export interface HelloFacts {
  readonly sessionId: string;
  readonly pid?: number;
  readonly launchId?: string;
  readonly kind?: string;
  readonly assistant?: string;
  readonly sessionFile?: string;
}

export interface LaneListing {
  readonly agent: string;
  readonly state: string;
  readonly held: string | null;
  readonly owner: { pid: number; launchId: string; launchDir: string; startedAt: number; sessionId: string | null } | null;
  readonly unobserved: string | null;
  readonly openDialogs: number;
  readonly lastClose: LaneCloseResult | null;
  readonly lastRollover: LastRollover | null;
  readonly record: LaneRecord | null;
  readonly quarantined: readonly { sessionId: string; pid: number | null; at: number }[];
}

function under(dir: string, file: string): boolean {
  let real: string;
  let base: string;
  try {
    base = realpathSync(dir);
    real = existsSync(file) ? realpathSync(file) : join(realpathSync(join(file, "..")), file.split(sep).pop() ?? "");
  } catch {
    return false;
  }
  const rel = relative(base, real);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

function isFile(path: string | undefined): path is string {
  if (path === undefined) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Two paths name one file (as given, or after resolving links). */
function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** What one transcript scan may read before it stops (Sol B5): the host loop serves every lane, Dot and the phones. */
export const SCAN_BYTES = 16 * 1024 * 1024;
const SCAN_CHUNK = 64 * 1024;
/** omp's exit marker is one short row: a transcript that grew past a close's cursor by more than this grew by something else. */
export const LATE_TAIL_BYTES = 64 * 1024;
/** The busy walk's budgets: entries visited, depth, and time; past any of them it cannot tell (read as busy). */
export const WALK_ENTRIES = 20_000;
export const WALK_DEPTH = 8;
const WALK_MS = 2_000;

/**
 * Whether a transcript has at least one message row (a launch that never materialized has none). Streams
 * the file in chunks and stops at the first one; past `SCAN_BYTES` without one, a transcript that large is
 * taken to have turns (it is recapped rather than skipped). Never reads a whole transcript (Sol B5).
 */
export async function hasMessages(file: string): Promise<boolean> {
  const needle = Buffer.from('"type":"message"');
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(SCAN_CHUNK + needle.length);
    let carry = 0;
    for (let pos = 0; pos < SCAN_BYTES; ) {
      const { bytesRead } = await handle.read(buf, carry, SCAN_CHUNK, pos);
      if (bytesRead === 0) return false;
      const end = carry + bytesRead;
      if (buf.subarray(0, end).includes(needle)) return true;
      // The needle may straddle two chunks: keep its length less one byte.
      carry = Math.min(needle.length - 1, end);
      buf.copy(buf, 0, end - carry, end);
      pos += bytesRead;
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/** The first of `files` (newest first) that exists and has a message row. */
async function newestWithMessages(files: readonly (string | undefined)[]): Promise<string | undefined> {
  for (const file of files) if (isFile(file) && (await hasMessages(file))) return file;
  return undefined;
}

/**
 * Latest mtime of a transcript and anything under its sibling directory (subagent transcripts), as the
 * rollover job reads busyness. Bounded (Sol B5): links are never followed (`lstat`: no loops), at most
 * `WALK_DEPTH` deep and `WALK_ENTRIES` entries, and only until `until` on `clock`. Null when it could not
 * finish within those, or could not inspect something under it (Astra r8: unreadable is not idle): the
 * caller reads that as busy. Only an entry that is not there (ENOENT, ENOTDIR) is nothing to count.
 */
export async function lastActivityMs(file: string, until: number, clock: () => number): Promise<number | null> {
  let latest = (await stat(file)).mtimeMs;
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      return gone(error);
    }
    if (depth > WALK_DEPTH) return names.length === 0;
    for (const name of names) {
      entries += 1;
      if (entries > WALK_ENTRIES || clock() > until) return false;
      const p = join(dir, name);
      try {
        const st = await lstat(p);
        if (st.isDirectory()) {
          if (!(await walk(p, depth + 1))) return false;
        } else if (st.mtimeMs > latest) latest = st.mtimeMs;
      } catch (error) {
        // Vanished while walking is nothing to count; anything else cannot be told apart from fresh work.
        if (!gone(error)) return false;
      }
    }
    return true;
  };
  return (await walk(file.replace(/\.jsonl$/, ""), 0)) ? latest : null;
}

/** A path that is not there (or not a directory where one was walked into): nothing under it to count. */
function gone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Rows a transcript gained past byte `cursor` that are not omp's own exit marker: something ran after the
 * quiet check. Reads at most `LATE_TAIL_BYTES` past the cursor: more growth than that is late as it stands.
 */
export async function grewPast(file: string | null, cursor: number): Promise<boolean> {
  if (file === null || !isFile(file)) return false;
  const handle = await open(file, "r");
  let tail: string;
  try {
    const size = (await handle.stat()).size;
    if (size <= cursor) return false;
    if (size - cursor > LATE_TAIL_BYTES) return true;
    const bytes = Buffer.alloc(size - cursor);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, cursor);
    tail = bytes.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
  for (const line of tail.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (typeof row === "object" && row !== null && "customType" in row && row.customType === "session_exit") continue;
      return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** The quoted text of an input and the pictures it carried, as recovery rows name them. */
function describe(item: LaneInputItem): string {
  const images = item.images ?? [];
  const pictures = images.length === 0 ? "" : ` with ${String(images.length)} picture${images.length === 1 ? "" : "s"} (${images.map((image) => image.mimeType).join(", ")})`;
  return `“${item.text.slice(0, 200)}”${pictures}`;
}

/**
 * Keeps an input that stopped unfinished, exactly, for Isaac to review (Sol B2 / Astra 3c): its text and
 * every picture under `<dir>/<stamp>-<opId>/` (0700: `message.txt`, `photo-<n>.<type>`). Never replayed.
 */
function keepForReview(dir: string, at: number, item: LaneInputItem): { readonly kept: string } | { readonly failed: string } {
  const into = join(dir, `${new Date(at).toISOString().replace(/[:.]/g, "-")}-${item.opId}`);
  try {
    mkdirSync(into, { recursive: true, mode: 0o700 });
    writeFileSync(join(into, "message.txt"), item.text, { mode: 0o600 });
    for (const [n, image] of (item.images ?? []).entries())
      writeFileSync(join(into, `photo-${String(n + 1)}.${image.mimeType.split("/")[1] ?? "bin"}`), Buffer.from(image.data, "base64"), { mode: 0o600 });
    return { kept: into };
  } catch (error) {
    return { failed: errorText(error) };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** omp's `error` field as text: a string, or an object's `message` (`prompt_result`), else "no reason". */
function reasonOf(error: unknown): string {
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message;
  return "no reason";
}

/** What `POST /assistant/rollover` answers (C2). */
export interface RolloverAnswer {
  readonly result: "rolled" | "pending" | "failed" | "fresh" | "busy" | "held";
  readonly detail?: string;
}

/** The session id in a transcript's header row (`{"type":"session","id":…}`, after omp's title row); null when it has none yet. */
function headerId(file: string): string | null {
  const fd = openSync(file, "r");
  const buf = Buffer.alloc(16 * 1024);
  let n: number;
  try {
    n = readSync(fd, buf, 0, buf.length, 0);
  } finally {
    closeSync(fd);
  }
  for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
    if (!line.startsWith('{"type":"session"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return null;
    }
    return typeof row === "object" && row !== null && "id" in row && typeof row.id === "string" ? row.id : null;
  }
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A row the host puts into the thread: `status` (quiet), `card` (a command's output, titled), `error` (shown and pushed). */
function hostRow(id: string, at: number, role: "status" | "card" | "error", text: string, title?: string): AssistantMessage {
  return {
    id: `lane-${id}-${String(at)}-${Math.random().toString(36).slice(2, 6)}`,
    role,
    text,
    at,
    ...(title === undefined ? {} : { title }),
  };
}

/**
 * One input written to omp, by its request id, from just before the write until omp accounted for it
 * (Sol B2 / Astra 3c). Its phase moves only on omp's own frames for that id, in the order they arrive
 * (`OmpChild.request`'s `onAnswer` sees the first response before any later frame of the same read):
 * `written` (no answer yet), `admitted` (omp took it; its `prompt_result` not seen), `done` (completed,
 * or completed locally), `refused` (omp's first answer was a failure, so it was not taken).
 */
interface Ticket {
  readonly requestId: string;
  readonly item: LaneInputItem;
  phase: "written" | "admitted" | "done" | "refused";
  /** The first answer's data (a native command's result). */
  data?: unknown;
  /** Why omp refused it, or why it failed after admission (shown once). */
  reason?: string;
}

class Lane {
  readonly actor: Actor<typeof laneMachine>;
  child: OmpChild | null = null;
  childRef: LaneChildRef | null = null;
  dialogs: OmpDialogs | null = null;
  /** The own child's current session id, set by the gate. */
  sessionId: string | null = null;
  private hello: { launchId: string; resolve: (facts: HelloFacts) => void } | null = null;
  readonly quarantined = new Map<string, { sessionId: string; pid: number | null; at: number }>();
  private seq = 0;
  /** omp's command list for the own child (`get_available_commands`, `available_commands_update`): phone slash commands are classified against it. */
  private available: AvailableCommand[] = [];
  /**
   * Every input written to the own child and not yet accounted for (`Ticket`), by request id. A user
   * input stays here from its write until its `prompt_result` (or local completion): while one does, the
   * next user input is refused before anything is written (contract 5: one unfinished user input, no
   * steering). An exit names each of them, exactly.
   */
  private readonly tickets = new Map<string, Ticket>();
  /** Cancels the launch in flight (seed, preflight, spawn, hello, prime) from outside the machine: shutdown. */
  private launchAbort: AbortController | null = null;
  /** The running launch (seed, spawn, hello, prime) until it has settled; backout joins it before handing the lane back. */
  private launchRun: Promise<unknown> | null = null;
  /** What the last launch's seed did, for the rollover's answer: `recapped`, `nothing to recap`. */
  private lastRecap: string | null = null;
  /** The rollover this host started last: its window, and its answer once the op ended (`noteRollover`). */
  private rolloverOp: {
    readonly opId: string;
    readonly window: string;
    readonly answer: { readonly promise: Promise<RolloverAnswer>; readonly resolve: (answer: RolloverAnswer) => void };
    answered: boolean;
    pendingAlerted: boolean;
    /** The line's fate as the exit row saw it before the op answered. */
    line: LastRollover["line"] | null;
    /** The window was recorded as started (`lastRollover` pending/unknown) before its point of no return. */
    ticketed: boolean;
  } | null = null;

  constructor(
    readonly id: string,
    private readonly lanes: Lanes,
    held: string | null,
  ) {
    const deps = lanes.deps;
    const machine = laneMachine.provide({
      actors: {
        launch: fromPromise(({ input, signal }) => this.launch(input.rollover, input.deadline, signal)),
        deliver: fromPromise(({ input }) => this.deliver(input.input)),
        close: fromPromise(({ input }) => this.close(input.mode, input.purpose, input.deadline)),
        release: fromPromise(() => this.releaseHold()),
        returnToHerdr: fromPromise(({ input }) => this.returnToHerdr(input.force)),
      },
      actions: {
        // A close's result (not `child.exited`) reports only when an input was cut.
        showExit: ({ context, event }) => {
          this.showExit(context.unobserved ?? context.pending, event.type !== "child.exited");
        },
        recordHeld: ({ context }) => {
          this.recordHeld(context.held ?? "held");
        },
      },
    });
    const agent = deps.agent(id);
    this.actor = createActor(machine, { input: { id, title: agent?.title ?? id, held } });
    let last = "";
    this.actor.subscribe((snapshot) => {
      this.noteRollover(snapshot.context.result);
      const value = JSON.stringify(snapshot.value);
      if (value === last) return;
      last = value;
      deps.log(`assistant ${id}: lane ${value}`);
      deps.changed(id);
    });
  }

  /** Starts the actor. Called once the lane is in `Lanes`' map: its first `changed` makes listeners read the lanes, which must find it. */
  start(): void {
    this.actor.start();
  }

  get title(): string {
    return this.lanes.deps.agent(this.id)?.title ?? this.id;
  }

  /** Monotonic ms: every lane deadline is on this clock. */
  private clock(): number {
    return this.lanes.deps.clock?.() ?? performance.now();
  }

  opId(kind: string): string {
    this.seq += 1;
    return `${kind}-${String(this.seq)}`;
  }

  /** Sends `event` and waits for the result carrying `opId`; a timeout answers `pending` (the operation carries on). */
  async op(event: Parameters<Actor<typeof laneMachine>["send"]>[0], opId: string, timeoutMs: number): Promise<LaneResult> {
    if (!this.actor.getSnapshot().can(event)) {
      return { opId, ok: false, code: "refused", message: `not possible while ${JSON.stringify(this.actor.getSnapshot().value)}` };
    }
    this.actor.send(event);
    try {
      const snapshot = await waitFor(this.actor, (s) => s.context.result?.opId === opId || s.status === "done", { timeout: Math.max(0, timeoutMs) });
      const result = snapshot.context.result;
      if (result?.opId === opId) return result;
      return { opId, ok: false, code: "refused", message: "lane returned" };
    } catch {
      // The actor can be stopped (lane returned and dropped) before this waiter sees its last snapshot: read the answer from it.
      const result = this.actor.getSnapshot().context.result;
      if (result?.opId === opId) return result;
      return { opId, ok: false, code: "pending", message: "still running; see GET /assistant/lanes" };
    }
  }

  /** The state as a dotted path (`ready.unconfirmed`), as `GET /assistant/lanes` lists it. */
  state(): string {
    const flat = (value: StateValue): string =>
      typeof value === "string" ? value : Object.entries(value).map(([key, sub]) => (sub === undefined ? key : `${key}.${flat(sub)}`)).join(",");
    return flat(this.actor.getSnapshot().value);
  }

  /** The gate found this lane's own child's hello. */
  ownHello(facts: HelloFacts): void {
    this.sessionId = facts.sessionId;
    if (this.hello !== null && facts.launchId === this.hello.launchId) {
      const waiter = this.hello;
      this.hello = null;
      waiter.resolve(facts);
    }
    if (facts.sessionFile !== undefined) this.noteFile(facts.sessionFile);
  }

  /** omp reported the own child's transcript (first write, or an in-process session change): the lane file follows it. */
  noteFile(file: string): void {
    const ref = this.childRef;
    if (ref === null || !under(ref.launchDir, file)) return;
    const read = this.lanes.store.read(this.id);
    if (read.kind !== "ok" || read.record.sessionFile === file) return;
    const previous = read.record.sessionFile;
    const history = isFile(previous) && previous !== file ? withHistory(read.record.history, previous) : read.record.history;
    // The running child goes on; a lane file that no longer names its transcript stops the next launch (Astra 4).
    if (this.persist(`record its transcript ${file}`, (record) => ({ ...record, sessionFile: file, history })))
      this.lanes.deps.log(`assistant ${this.id}: thread is ${file}`);
    else this.actor.send({ type: "persist.failed", reason: `lane file does not name its transcript ${file}` });
  }

  record(): LaneRecord | null {
    const read = this.lanes.store.read(this.id);
    return read.kind === "ok" ? read.record : null;
  }

  /**
   * One lane-file update, fallible without leaving the lane (Astra 4): a write or rename that fails is
   * an operator alert (`persist_failed`) and `false`, never an exception out of an actor or a callback.
   * A file deleted under the lane is rewritten from the host's copy with the update; one that does not
   * parse, or is gone with no copy, is not updated and that is a failure too (Astra SF): the caller
   * keeps its hold in memory until a later write lands (release).
   */
  private persist(what: string, update: (record: LaneRecord) => LaneRecord): boolean {
    const read = this.lanes.store.read(this.id);
    const base = read.kind === "ok" ? read.record : read.kind === "absent" ? this.lanes.store.remembered(this.id) : null;
    try {
      if (base === null) throw new Error(read.kind === "invalid" ? `it does not parse: ${read.reason}` : "it is missing and the host has no copy of it");
      this.lanes.store.write(this.id, update(base));
      return true;
    } catch (error) {
      this.lanes.alert(
        this.id,
        "persist_failed",
        `could not ${what} in ${this.id}.lane.json (${errorText(error)}). It is not launched again until it is switched back or released.`,
      );
      return false;
    }
  }

  /** `recordHeld`: the operator alert, then the hold in the lane file (a failed write is its own alert; the lane is held in memory either way). */
  private recordHeld(reason: string): void {
    this.lanes.alert(this.id, "held", `paused (${reason}). Nothing new is sent to it until it is switched back or released.`);
    this.persist("record its hold", (record) => ({ ...record, held: { reason, at: new Date(this.lanes.deps.now()).toISOString() } }));
  }

  /** The `release` actor: clears `held` in the lane file; a failed write rejects and the lane stays held. */
  private releaseHold(): Promise<undefined> {
    return this.persist("clear its hold", ({ held: _held, ...rest }) => rest)
      ? Promise.resolve(undefined)
      : Promise.reject(new Error(`${this.id}.lane.json could not be written; still held`));
  }

  /**
   * The exit row(s), one per input omp had not accounted for (Sol B2 / Astra 3c): written and not
   * confirmed (`quoted`, the machine's unconfirmed or mid-write input, counts as one), or admitted and
   * not completed. Each quotes the exact text; its pictures are kept on disk for review (never replayed),
   * and the row says to check what completed before sending it again. `closing`: a close only reports
   * when there is such an input.
   */
  private showExit(quoted: LaneInputItem | null, closing: boolean): void {
    const deps = this.lanes.deps;
    const at = deps.now();
    const open = [...this.tickets.values()]
      .filter((ticket) => ticket.phase === "written" || ticket.phase === "admitted")
      .map((ticket) => ({ item: ticket.item, admitted: ticket.phase === "admitted" }));
    this.tickets.clear();
    if (quoted !== null && !open.some((entry) => entry.item === quoted)) open.push({ item: quoted, admitted: false });
    if (open.some((entry) => !entry.admitted && entry.item.kind === "rollover")) this.rolloverLine("unknown", `${this.title} stopped before omp confirmed the rollover line`);
    if (open.length === 0) {
      if (!closing) deps.row(this.id, hostRow(this.id, at, "error", `${this.title} stopped. Your next message starts a fresh, recapped context.`, `${this.title} stopped`));
      return;
    }
    for (const { item, admitted } of open) {
      const whose = item.kind === "user" ? "your message" : "a background job's line";
      const images = item.images ?? [];
      let pictures = "";
      if (images.length > 0) {
        const kept = keepForReview(join(deps.logDir, "recovery", this.id), at, item);
        const named = `${String(images.length)} picture${images.length === 1 ? "" : "s"} (${images.map((image) => image.mimeType).join(", ")})`;
        pictures = "kept" in kept ? ` with ${named}; the message and its pictures are kept for review in ${kept.kept}` : ` with ${named}, which could not be kept (${kept.failed})`;
      }
      const quote = `“${item.text}”${pictures}`;
      const text = admitted
        ? `${this.title} stopped while working on ${whose} ${quote}. Check what completed before sending it again; the next message starts a fresh, recapped context.`
        : `${this.title} stopped before ${whose} was confirmed: ${quote}. Check what completed before sending it again.`;
      deps.row(this.id, hostRow(this.id, at, "error", text, `${this.title} stopped`));
    }
  }

  /** `child-env.json` parsed and preflighted; `signal` stops the preflight (a turn's deadline, a cancelled launch) with nothing spawned. */
  private async childEnv(signal?: AbortSignal): Promise<ChildEnvConfig> {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(this.lanes.deps.childEnvPath, "utf8"));
    } catch (error) {
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} can't start: child-env.json unreadable (${errorText(error)})` });
    }
    const parsed = parseChildEnv(json);
    if (!parsed.ok) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} can't start: child-env.json ${parsed.reason}` });
    const checked = await preflight(parsed.config, this.lanes.deps.preflightDeps, this.lanes.deps.readSecrets, signal);
    if (!checked.ok) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} can't start: ${checked.reason}` });
    return parsed.config;
  }

  private env(config: ChildEnvConfig, launchId: string): Record<string, string> {
    return composeEnv(
      config,
      this.lanes.deps.hostEnv,
      { ...this.lanes.deps.hostOwnedEnv(), RELAY_ASSISTANT: this.id, RELAY_ASSISTANT_TITLE: this.title, RELAY_LAUNCH_ID: launchId },
      this.lanes.deps.readSecrets,
    );
  }

  /**
   * The host-owned recap launch `launchId` primes from (C4): one file per launch, outside every lane
   * dir (`.recaps` is no assistant id), so a seed orphaned by a dead host can neither overwrite the
   * next launch's recap nor make the lane dir look newer than a later hand-back.
   */
  private recapPath(launchId: string): string {
    return join(this.lanes.deps.sessionsRoot, ".recaps", `${this.id}-${launchId}.md`);
  }

  /**
   * Runs `child-env.json`'s seed (`recap.ts`) on transcript `from`, bounded by `timeoutMs`; throws on
   * any failure. `out`: a managed launch's recap file (C4: `--out`, never thread.md), answering its
   * text (the file is then removed), or null when the transcript had nothing to recap. `append`: the
   * backout's hand-back recap, one section appended to the herdr lane's thread.md (contract 3: never
   * a rewrite, so human notes written meanwhile stay), at most once per hand-back `id` (C3: recap.ts
   * appends nothing when a section with that id is there, whichever host appended it). An already
   * aborted `signal` runs nothing; aborting it later kills the seed, and the call still waits for its
   * exit. The seed is in the lane's process record (`launchId`) before it is spawned (C2).
   */
  async seed(
    config: ChildEnvConfig,
    env: Record<string, string>,
    launchId: string,
    from: string,
    target: { readonly out: string } | { readonly append: string; readonly id: string },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const cancelled = (): boolean => signal?.aborted === true;
    if (cancelled()) throw new Error("launch cancelled");
    const refused = (why: string): AckFailure =>
      new AckFailure({
        code: "agent_launch_failed",
        message: `${this.title} couldn't refresh its notes (${why}); nothing was sent. Try again, or ask Eva to switch ${this.title} back.`,
      });
    const argv = [...config.seed, "--agent", this.id, "--title", this.title, "--from", from, ...("out" in target ? ["--out", target.out] : ["--append", target.append, "--id", target.id])];
    const run = this.lanes.deps.runSeed ?? runSeed;
    const procs = this.lanes.procs;
    let tag: { readonly fd: number; readonly token: string };
    let launcher: string[];
    try {
      launcher = procs.launcher();
      tag = procs.intent(this.id, launchId, "seed");
    } catch (error) {
      throw refused(`its process could not be recorded before it ran: ${errorText(error)}`);
    }
    // The host's copy of the tag closes at the spawn: only the seed holds it (else `lsof` would name the host).
    let held = true;
    const letGo = (): void => {
      if (held) closeSync(tag.fd);
      held = false;
    };
    const seed = { spawned: false };
    let ran: { code: number | null; out: string };
    try {
      ran = await run(argv, { ...env, [LANE_PROC_ENV]: tag.token }, timeoutMs, signal, {
        fd: tag.fd,
        launcher,
        spawned: (pid) => {
          letGo();
          seed.spawned = true;
          procs.spawned(this.id, launchId, "seed", pid);
        },
        ended: () => procs.ended(this.id, launchId, "seed"),
      });
    } finally {
      letGo();
      // Nothing was spawned (a cancel before it, a spawn that failed, a seam): nothing to prove later.
      if (!seed.spawned) procs.forget(this.id, launchId, "seed");
    }
    const { code, out } = ran;
    if (cancelled()) throw new Error("launch cancelled");
    if (code !== 0) throw refused(`recap exit ${String(code)}: ${out.trim().slice(0, 200)}`);
    const lines = out.split("\n").map((line) => line.trim());
    if (lines.includes("nothing to recap")) return null;
    if (!lines.some((line) => line.startsWith("{") && line.includes('"ok":true'))) throw refused(`recap gave no result: ${out.trim().slice(0, 200)}`);
    if (!("out" in target)) return "";
    try {
      return readFileSync(target.out, "utf8").trim();
    } catch (error) {
      throw refused(`recap file unreadable: ${errorText(error)}`);
    } finally {
      try {
        unlinkSync(target.out);
      } catch {
        // never written (or already gone)
      }
    }
  }

  /**
   * One launch; its run is kept until it settles (child stopped on failure), so a backout can join it.
   * It stops when the machine leaves `starting` (its `signal`) or when `stopLaunch` cancels it.
   */
  private launch(rollover: boolean, deadline: number | null, signal: AbortSignal): Promise<LaneChildRef> {
    const cancel = new AbortController();
    this.launchAbort = cancel;
    const run = this.runLaunch(rollover, deadline, AbortSignal.any([signal, cancel.signal]));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.launchRun = settled;
    void settled.then(() => {
      if (this.launchRun === settled) this.launchRun = null;
      if (this.launchAbort === cancel) this.launchAbort = null;
    });
    return run;
  }

  /** Cancels a launch in flight (its seed is killed, its child force-closed) and answers its run to join; null when none runs. */
  stopLaunch(why: string): Promise<unknown> | null {
    this.launchAbort?.abort(new Error(why));
    return this.launchRun;
  }

  /**
   * Seed, spawn, hello, lane file, prime. `deadline` (a turn's): every step's bound is what is left of
   * it, so the sender's answer never waits on stacked step timers; past it the launch fails and nothing
   * was sent. Null (rollover, `/new`): each step has its own bound.
   */
  private async runLaunch(rollover: boolean, deadline: number | null, signal: AbortSignal): Promise<LaneChildRef> {
    const deps = this.lanes.deps;
    const within = (cap: number, step: string): number => {
      if (deadline === null) return cap;
      const left = Math.min(cap, deadline - this.clock());
      if (left <= 0) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} took too long to start (${step}); nothing was sent. Send it again.` });
      return left;
    };
    const agent = deps.agent(this.id);
    if (agent === undefined || agent.external === true)
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.id} is not a registry assistant the host can run` });
    const assigned = assignedProfile(this.id);
    if (assigned !== undefined && agent.profile !== assigned)
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} requires the ${assigned} profile. Nothing was started.` });
    // Preflight hashing is charged to the turn's one deadline (Sol SF / Astra SF clock): past it, or once
    // the launch is cancelled, the hashes stop and nothing is spawned.
    const checking = new AbortController();
    const cancelled = (): void => checking.abort(new Error("the launch was cancelled; nothing was sent"));
    if (signal.aborted) cancelled();
    else signal.addEventListener("abort", cancelled, { once: true });
    const ranOut =
      deadline === null
        ? undefined
        : setTimeout(() => checking.abort(new Error("it ran out of time checking its runtime; nothing was sent. Send it again.")), within(Number.POSITIVE_INFINITY, "preflight"));
    let config: ChildEnvConfig;
    try {
      config = await this.childEnv(checking.signal);
    } finally {
      clearTimeout(ranOut);
      signal.removeEventListener("abort", cancelled);
    }
    if (!config.lanes.includes(this.id))
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} is not enabled for omp lanes on this host (child-env.json lanes); back it out to herdr` });
    const prime = this.prime();
    if (prime === null) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} has no prime.md (or it is empty); nothing was sent.` });
    const launchId = randomUUID();
    const env = this.env(config, launchId);
    const record = this.record();
    if (record === null) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title}'s lane file is unreadable` });
    // C2: nothing an earlier launch (or a host that died) started for this lane may still run when this one starts.
    const unproven = await this.lanes.proveGone(this.id);
    if (unproven !== null) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} is held: ${unproven}. Nothing was sent.` });
    // The newest transcript with a turn in it: a launch that never got a message has nothing to recap.
    const source = await newestWithMessages([record.sessionFile, ...[...record.history].reverse()]);
    const recap = source === undefined ? null : await this.seed(config, env, launchId, source, { out: this.recapPath(launchId) }, within(LANE_SEED_MS, "recap"), signal);
    this.lastRecap = recap === null ? "nothing to recap" : "recapped";
    if (signal.aborted) throw new Error("launch cancelled");
    const launchDir = join(deps.sessionsRoot, this.id, launchId);
    mkdirSync(launchDir, { recursive: true, mode: 0o700 });
    // A rollover from an idle lane: its window is recorded as started before the spawn (its point of no
    // return), so a host that dies after it never starts a second rollover that night (Sol B3).
    if (rollover && !this.ticketRollover())
      throw new PersistFailed({ code: "agent_launch_failed", message: `${this.title} could not record the rollover window before starting; nothing was started.` });
    const argv = childArgv(config, {
      sessionDir: launchDir,
      ...(agent.profile === undefined ? {} : { profile: agent.profile }),
      ...(agent.model === undefined ? {} : { model: agent.model }),
    });
    const spawn = deps.spawnChild ?? OmpChild.spawn;
    mkdirSync(deps.logDir, { recursive: true });
    const registerMs = within(LANE_REGISTER_MS, "spawn");
    // Record-then-spawn (C2): the child is in the lane's process record, and holds its tag, before anything else can happen.
    let tag: { readonly fd: number; readonly token: string };
    let launcher: string[];
    try {
      launcher = this.lanes.procs.launcher();
      tag = this.lanes.procs.intent(this.id, launchId, "child");
    } catch (error) {
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} could not record its process before starting (${errorText(error)}); nothing was started.` });
    }
    let child: OmpChild;
    try {
      child = spawn({
        argv,
        env: { ...env, [LANE_PROC_ENV]: tag.token },
        cwd: deps.agentHome,
        launchId,
        stderrPath: join(deps.logDir, `omp-${this.id}-${launchId}.stderr`),
        log: deps.log,
        holdFd: tag.fd,
        launcher,
      });
    } catch (error) {
      this.lanes.procs.forget(this.id, launchId, "child");
      throw error;
    } finally {
      closeSync(tag.fd);
    }
    this.lanes.procs.spawned(this.id, launchId, "child", child.identity.pid);
    const ref: LaneChildRef = { launchId, pid: child.identity.pid, launchDir, startedAt: deps.now() };
    this.child = child;
    this.childRef = ref;
    this.sessionId = null;
    this.available = [];
    this.tickets.clear();
    this.dialogs = new OmpDialogs({
      title: this.title,
      write: (frame) => child.send(frame),
      // Any response after an answer proves omp read it (it dispatches `extension_ui_response` when it reads the line).
      barrier: () => child.request({ type: "get_available_thinking_levels" }, LANE_DIALOG_BARRIER_MS).then(() => undefined),
      changed: (change) => this.dialogChanged(change),
      row: (text, role) => deps.row(this.id, hostRow(this.id, deps.now(), role, text, role === "error" ? text : undefined)),
      log: deps.log,
    });
    child.onFrame = (frame) => this.frame(child, frame);
    child.onProtocolError = (reason) => {
      deps.log(`assistant ${this.id}: omp ${String(child.identity.pid)} protocol failure: ${reason}`);
      deps.row(this.id, hostRow(this.id, deps.now(), "error", `${this.title} sent something Relay can't read; it was stopped.`, `${this.title} stopped`));
      void this.stopChild(child, "operator");
    };
    void child.exited.then(({ code, signal: sig }) => {
      deps.log(`assistant ${this.id}: omp ${String(child.identity.pid)} exited ${String(code)}${sig === null ? "" : ` ${sig}`}`);
      if (this.child !== child) return;
      // Open asks and approvals settle under the session id the phone knows them by, before it is cleared.
      this.dialogs?.dismissAll(`${this.title} stopped`);
      this.child = null;
      this.childRef = null;
      this.sessionId = null;
      this.actor.send({ type: "child.exited" });
    });
    deps.log(`assistant ${this.id}: launched omp ${String(ref.pid)} (launch ${launchId}) in ${launchDir}`);
    const abort = (): void => void this.stopChild(child, "force");
    signal.addEventListener("abort", abort, { once: true });
    try {
      const registered = Promise.withResolvers<HelloFacts>();
      const timer = setTimeout(() => {
        this.hello = null;
        registered.reject(new AckFailure({ code: "agent_launch_failed", message: `${this.title} did not connect to Relay Host within ${String(Math.round(registerMs / 1000))} s` }));
      }, registerMs);
      this.hello = { launchId, resolve: registered.resolve };
      void child.exited.then(() => registered.reject(new AckFailure({ code: "agent_launch_failed", message: `${this.title} stopped while starting` })));
      signal.addEventListener("abort", () => registered.reject(new Error("launch cancelled")), { once: true });
      const facts = await registered.promise.finally(() => {
        clearTimeout(timer);
        this.hello = null;
      });
      // One lane-file write before the prime: the previous file to history, the new pointer. Unwritten, the launch stops here (Astra 4).
      const previous = record.sessionFile;
      const history = isFile(previous) ? withHistory(record.history, previous) : record.history;
      if (previous !== undefined && !isFile(previous)) deps.log(`assistant ${this.id}: previous pointer ${previous} never materialized; dropped`);
      const fresh = this.record() ?? record;
      try {
        this.lanes.store.write(this.id, { ...fresh, history, sessionFile: facts.sessionFile ?? launchDir });
      } catch (error) {
        this.lanes.alert(this.id, "persist_failed", `could not record its new session in ${this.id}.lane.json (${errorText(error)}); the launch was stopped.`);
        throw new PersistFailed({ code: "agent_launch_failed", message: `${this.title} could not record its new session (${errorText(error)}); nothing was sent.` });
      }
      await child.request({ type: "set_event_filter", events: [] }, within(LANE_DELIVER_MS, "setup")).catch((error: unknown) => {
        deps.log(`assistant ${this.id}: set_event_filter failed: ${errorText(error)}`);
      });
      // Switches an extension's `ui.askDialog` to one `method:"ask"` frame per form; omp's built-in `ask` tool
      // still walks its form field by field (select/input/editor), omp://rpc.md Extension UI Sub-Protocol.
      await child.request({ type: "set_ask_dialog", enabled: true }, within(LANE_DELIVER_MS, "setup")).catch((error: unknown) => {
        deps.log(`assistant ${this.id}: set_ask_dialog failed: ${errorText(error)}`);
      });
      const answer = await child.request({ type: "prompt", message: recap === null ? prime : `${prime}\n\n## Recap of your last conversation\n\n${recap}` }, within(LANE_DELIVER_MS, "prime"));
      if (answer["success"] !== true)
        throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} refused its prime: ${reasonOf(answer["error"])}` });
      void child
        .request({ type: "get_available_commands" }, LANE_DELIVER_MS)
        .then((commands) => {
          this.noteCommands(commands["data"]);
        })
        .catch((error: unknown) => {
          deps.log(`assistant ${this.id}: get_available_commands failed: ${errorText(error)}`);
        });
      deps.log(`assistant ${this.id}: primed (${this.lastRecap})${rollover ? " for a rollover" : ""}`);
      return ref;
    } catch (error) {
      // The launch failed: its child is stopped and seen to exit before the lane can launch again.
      const closed = await this.stopChild(child, "force");
      if (child.alive()) {
        deps.log(`assistant ${this.id}: omp ${String(ref.pid)} outlived its failed launch (${closed.outcome}); lane held`);
        throw new ChildStuck({ code: "agent_launch_failed", message: `${this.title} could not start, and its omp ${String(ref.pid)} did not stop` }, ref);
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private prime(): string | null {
    try {
      const text = readFileSync(primePath(this.lanes.deps.agentHome, this.id), "utf8").trim();
      return text.length === 0 ? null : text;
    } catch {
      return null;
    }
  }

  /** `get_available_commands` data or an `available_commands_update` frame: `{ commands }`. */
  private noteCommands(data: unknown): void {
    if (typeof data !== "object" || data === null || !("commands" in data) || !Array.isArray(data.commands)) return;
    this.available = data.commands.filter(
      (command: unknown): command is AvailableCommand =>
        typeof command === "object" && command !== null && "name" in command && typeof command.name === "string" && "source" in command && typeof command.source === "string",
    );
  }

  /** omp's command list for the own child (empty until it answered), for the phone's command menu. */
  commands(): readonly AvailableCommand[] {
    return this.available;
  }

  private dialogChanged(change: OmpDialogChange): void {
    const sessionId = this.sessionId;
    if (sessionId === null) return;
    this.lanes.deps.providerChange({ ...change, sessionId } as AgentProviderChange);
  }

  private frame(child: OmpChild, frame: Record<string, unknown>): void {
    if (this.child !== child) return;
    const deps = this.lanes.deps;
    switch (frame["type"]) {
      case "extension_ui_request":
        if (frame["method"] === "cancel" && typeof frame["targetId"] === "string") this.dialogs?.onCancel(frame["targetId"]);
        else this.dialogs?.onRequest(frame);
        return;
      case "available_commands_update":
        this.noteCommands(frame);
        return;
      case "command_output":
        // A card: the phone shows it (a status row is hidden there).
        if (typeof frame["text"] === "string" && frame["text"].trim() !== "")
          deps.row(this.id, hostRow(this.id, deps.now(), "card", frame["text"].trim().slice(0, 4000), "Command output"));
        return;
      case "prompt_result": {
        // An input's completion (omp://rpc.md: always after its response). Correlated by request id only.
        const ticket = typeof frame["id"] === "string" ? this.tickets.get(frame["id"]) : undefined;
        if (ticket === undefined) return;
        const unanswered = ticket.phase === "written";
        this.completed(ticket, frame);
        if (unanswered && this.actor.getSnapshot().matches({ ready: "unconfirmed" })) this.settle(ticket.item, "admitted");
        return;
      }
      case "response": {
        // A response whose request still waits goes to `OmpChild.request` (and `answered`); these came after it gave up, or second.
        const ticket = typeof frame["id"] === "string" ? this.tickets.get(frame["id"]) : undefined;
        if (ticket === undefined) return;
        if (ticket.phase === "written") {
          this.lateAnswer(ticket, frame);
          return;
        }
        // A failure after admission (omp://rpc.md: "a failure after admission can still emit a later error response with the same id").
        if (frame["success"] !== true && ticket.reason === undefined) {
          ticket.reason = reasonOf(frame["error"]);
          deps.row(
            this.id,
            hostRow(
              this.id,
              deps.now(),
              "error",
              `${this.title} took ${describe(ticket.item)} but then reported an error (${ticket.reason}). Check what completed before sending it again.`,
              `${this.title} reported an error`,
            ),
          );
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * omp's first answer for `ticket`, in time (`OmpChild.request`'s `onAnswer`, before any later frame of
   * the same read) or late. A failure first: refused before admission, so not taken. Success: admitted,
   * or done when it was a native command (its response is its result) or a builtin that completed locally
   * (`agentInvoked:false`, no `prompt_result` follows).
   */
  private answered(ticket: Ticket, frame: Record<string, unknown>): void {
    if (ticket.phase !== "written") return;
    if (frame["success"] !== true) {
      ticket.phase = "refused";
      ticket.reason = reasonOf(frame["error"]);
      this.tickets.delete(ticket.requestId);
      return;
    }
    const data = frame["data"];
    ticket.data = data;
    const local = typeof data === "object" && data !== null && "agentInvoked" in data && data.agentInvoked === false;
    if (ticket.item.decision?.kind === "rpc" || local) {
      ticket.phase = "done";
      this.tickets.delete(ticket.requestId);
    } else ticket.phase = "admitted";
  }

  /**
   * `prompt_result` for `ticket`: its work ended. `aborted` or `error` is said so in the thread (a
   * correlated abort or failure is not a delivered turn; omp://rpc.md *prompt payload*), once.
   */
  private completed(ticket: Ticket, frame: Record<string, unknown>): void {
    const deps = this.lanes.deps;
    ticket.phase = "done";
    this.tickets.delete(ticket.requestId);
    // Isaac's turn is finished with: the lane is free for his next (stacked) one, a change listeners hear.
    if (ticket.item.kind === "user") deps.changed(this.id);
    const status = frame["status"];
    if (status !== "aborted" && status !== "error") return;
    deps.log(`assistant ${this.id}: ${ticket.requestId} ended ${String(status)}`);
    if (status === "error" && ticket.reason !== undefined) return;
    const text =
      status === "aborted"
        ? `${this.title} stopped working on ${describe(ticket.item)} before finishing it (aborted). Check what completed before sending it again.`
        : `${this.title} could not finish ${describe(ticket.item)} (${reasonOf(frame["error"])}). Check what completed before sending it again.`;
    deps.row(this.id, hostRow(this.id, deps.now(), "error", text, `${this.title} did not finish it`));
  }

  /**
   * omp's first answer for the unconfirmed input, after the host stopped waiting (Sol B2 / Astra 6).
   * Success: admitted (or, with `agentInvoked:false`, already completed locally): the one input is
   * accounted for. Failure: since no success came first, omp refused it before admission, so it was
   * definitely not taken.
   */
  private lateAnswer(ticket: Ticket, frame: Record<string, unknown>): void {
    const deps = this.lanes.deps;
    this.answered(ticket, frame);
    if (!this.actor.getSnapshot().matches({ ready: "unconfirmed" })) return;
    const item = ticket.item;
    if (ticket.phase === "refused") {
      deps.log(`assistant ${this.id}: omp refused ${ticket.requestId} late, before admitting it: ${ticket.reason ?? "no reason"}`);
      deps.row(
        this.id,
        hostRow(
          this.id,
          deps.now(),
          "error",
          `${this.title} refused ${describe(item)} before taking it (${ticket.reason ?? "no reason"}). It was not delivered.`,
          `${this.title} did not take it`,
        ),
      );
      this.settle(item, "refused");
      return;
    }
    if (item.decision?.kind === "rpc") this.rpcOutcome(item.decision.command, ticket.data);
    deps.log(`assistant ${this.id}: omp took ${ticket.requestId} late${ticket.phase === "done" ? " (completed)" : ""}`);
    this.settle(item, "admitted");
  }

  /** The unconfirmed input is accounted for: the lane takes input again; a rollover line records its fate. */
  private settle(item: LaneInputItem, outcome: "admitted" | "refused"): void {
    if (item.kind === "rollover")
      this.rolloverLine(outcome === "admitted" ? "admitted" : "failed", outcome === "admitted" ? "line admitted late" : "line refused by omp");
    this.actor.send({ type: "input.settled" });
  }

  /** The user input omp has not completed (written or admitted, no `prompt_result` yet), if any (contract 5). */
  private unfinished(): Ticket | undefined {
    return [...this.tickets.values()].find((ticket) => ticket.item.kind === "user" && (ticket.phase === "written" || ticket.phase === "admitted"));
  }

  /** The machine takes an input now (idle: it launches; ready and open: it writes). */
  private accepts(): boolean {
    return this.actor.getSnapshot().can({ type: "input.submit", input: { opId: "probe", text: "", kind: "user", deadline: 0 } });
  }

  /**
   * Isaac's last input is unfinished: omp has not completed it, or it is still being launched for or
   * written. Exactly when `submit` refuses his next turn "still working" (contract 5); stacking queues it instead.
   */
  waitsOnUser(): boolean {
    if (this.unfinished() !== undefined) return true;
    const context = this.actor.getSnapshot().context;
    return !this.accepts() && (context.unobserved ?? context.pending)?.kind === "user";
  }

  /** The lane takes Isaac's next turn now: the machine accepts an input and none of his is unfinished (a held lane accepts none). */
  free(): boolean {
    return this.accepts() && this.unfinished() === undefined;
  }

  /** A native command's result as a card in the thread (the phone shows it). */
  private rpcOutcome(command: { readonly type: string }, data: unknown): void {
    const deps = this.lanes.deps;
    let text = "Done.";
    if (command.type === "compact") text = "Compacted the conversation.";
    else if (command.type === "goal") {
      const goal = typeof data === "object" && data !== null && "goal" in data ? data.goal : null;
      const objective = typeof goal === "object" && goal !== null && "objective" in goal && typeof goal.objective === "string" ? goal.objective : null;
      const status = typeof goal === "object" && goal !== null && "status" in goal && typeof goal.status === "string" ? ` (${goal.status})` : "";
      text = objective === null ? "No goal." : `Goal: ${objective}${status}`;
    }
    deps.row(this.id, hostRow(this.id, deps.now(), "card", text, `/${command.type}`));
  }

  /**
   * One phone turn or job line: classified (a phone slash command may be a native command, a lane
   * operation or a visible refusal, `lane-slash.ts`), then the lane's one input. One monotonic
   * deadline from arrival bounds the launch and the write; the answer comes by then (plus the
   * cleanup of a failed launch). Rejects `AckFailure` when nothing was sent, `IndeterminateAck`
   * when it was written and omp's admission was not seen.
   */
  async submit(text: string, kind: "user" | "background", images?: LaneInputItem["images"], arrived = this.clock()): Promise<void> {
    const deadline = arrived + LANE_TURN_MS;
    const title = this.title;
    let decision: LaneInputItem["decision"];
    const stillWorking = (): AckFailure =>
      new AckFailure({ code: "agent_cannot_respond", message: `${title} is still working on your last message; send this once it replies.` });
    if (kind === "user") {
      const classified = classifySlash(text, images ?? [], this.available);
      if (classified.kind === "refuse") throw new AckFailure({ code: "agent_cannot_respond", message: classified.message });
      if (classified.kind === "lane") return this.laneCommand(classified.op, deadline);
      // Contract 5: one unfinished user input. Until omp completed the last one (its `prompt_result`, or
      // the child's exit), the next is refused before anything is written, never steered in behind it.
      if (this.unfinished() !== undefined) throw stillWorking();
      if (classified.kind === "rpc" || classified.message !== text) decision = classified;
    }
    const input: LaneInputItem = {
      opId: this.opId("input"),
      text,
      kind,
      deadline,
      ...(images === undefined || images.length === 0 ? {} : { images }),
      ...(decision === undefined ? {} : { decision }),
    };
    const event = { type: "input.submit", input } as const;
    const snapshot = this.actor.getSnapshot();
    if (!snapshot.can(event)) {
      if (kind === "background") throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is busy; nothing was sent` });
      if ((snapshot.context.unobserved ?? snapshot.context.pending)?.kind === "user") throw stillWorking();
      throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is busy (${this.state()}); nothing was sent. Send it again in a moment.` });
    }
    const result = await this.op(event, input.opId, deadline - this.clock() + LANE_CLEANUP_MS);
    if (result.ok) return;
    // Possibly taken by omp: the sender must check, and the same turn sent again is not delivered twice.
    if (result.code === INDETERMINATE || result.code === "pending")
      throw new IndeterminateAck({
        code: "agent_cannot_respond",
        message: result.code === "pending" ? `${title} did not answer in time; check what completed before sending again.` : result.message,
      });
    const code = result.code === "busy" || result.code === "refused" ? "agent_cannot_respond" : result.code;
    throw new AckFailure({ code: code as "agent_cannot_respond", message: result.message });
  }

  /** The phone's `/exit` (a managed close, as `agent.end`) and `/new` (that close, then a fresh seeded launch; never a resume). */
  private async laneCommand(op: "new" | "exit", deadline: number): Promise<void> {
    const opId = this.opId(op === "new" ? "new" : "close");
    this.lanes.deps.stopped(this.id, op === "new" ? "you started a fresh thread with /new" : "you closed it with /exit");
    const result =
      op === "new"
        ? await this.op({ type: "lane.new", opId, deadline }, opId, deadline - this.clock() + LANE_CLEANUP_MS)
        : await this.op({ type: "lane.close", opId }, opId, LANE_OP_MS);
    if (result.ok) return;
    throw new AckFailure({
      code: result.code === "held" ? "agent_launch_failed" : "agent_cannot_respond",
      message: result.code === "pending" ? `${this.title} is still ${op === "new" ? "starting a fresh thread" : "closing"}; check the thread.` : result.message,
    });
  }

  /**
   * Delivers one input to the own child (Sol B2 / Astra 3c). Its ticket is in place before the write
   * and moves on omp's own frames for its request id only (`answered`, `completed`): admission (the
   * response) resolves; `agentInvoked:false` means it already completed locally. A written request with
   * no response by the deadline stays the lane's one unconfirmed input (`IndeterminateAck`) until omp's
   * own later answer for that id; nothing else (a bridge row, a transcript row with the same words)
   * counts as its receipt.
   */
  private async deliver(input: LaneInputItem): Promise<undefined> {
    const deps = this.lanes.deps;
    const child = this.child;
    if (child === null || !child.alive()) throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is not running; nothing was sent` });
    const admit = deps.admitMs ?? LANE_DELIVER_MS;
    const need = (input.images?.length ?? 0) > 0 ? admit : Math.min(admit, LANE_ADMIT_MIN_MS);
    const left = (): number => input.deadline - this.clock();
    const late = (): AckFailure => new AckFailure({ code: "agent_cannot_respond", message: `${this.title} took too long to start; nothing was sent. Send it again.` });
    if (left() < need) throw late();
    // A job line is never queued behind work, also right after a cold launch (the prime's turn runs then);
    // only the rollover's own trigger steers in behind the prime.
    if (input.kind === "background") {
      if ((this.dialogs?.openCount() ?? 0) > 0) throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is waiting on Isaac; nothing was sent` });
      // omp's own state decides, not the bridge's status; the check spends only what is left above the write's own need, measured now.
      const stateMs = Math.min(LANE_STATE_MS, left() - need);
      const state = stateMs > 0 ? await child.getState(stateMs).catch(() => null) : null;
      if (state === null || state["isSettled"] !== true || state["isStreaming"] === true || state["queuedMessageCount"] !== 0)
        throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is busy; nothing was sent` });
      if (left() < need) throw late();
    }
    const requestId = `turn-${input.opId}`;
    const decision = input.decision;
    const ticket: Ticket = { requestId, item: input, phase: "written" };
    this.tickets.set(requestId, ticket);
    const onAnswer = (frame: Record<string, unknown>): void => this.answered(ticket, frame);
    try {
      if (decision?.kind === "rpc")
        // `compact` answers when the compaction ends: it gets the turn's whole remaining time.
        await child.request({ ...decision.command, id: requestId }, decision.command.type === "compact" ? left() : Math.min(admit, left()), onAnswer);
      else
        // The first user input of a cold launch steers in behind the prime's turn (omp queues it).
        await child.request(
          {
            type: "prompt",
            id: requestId,
            message: decision?.message ?? input.text,
            streamingBehavior: "steer",
            ...(input.images === undefined || input.images.length === 0
              ? {}
              : { images: input.images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) }),
          },
          Math.min(admit, left()),
          onAnswer,
        );
    } catch (error) {
      // Written, unanswered: omp may have taken it. Its ticket stays (`written`): the lane's one unconfirmed input; the sender is told so.
      if (error instanceof Unanswered)
        throw new IndeterminateAck({
          code: "agent_cannot_respond",
          message: `${this.title} did not confirm your message in time; it may still answer. Check what completed before sending it again.`,
        });
      this.tickets.delete(requestId);
      if (error instanceof AckFailure) throw error;
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} did not take it (${errorText(error)}); nothing was sent` });
    }
    // A failed first response: omp refused it before admission (omp://rpc.md), so it was not taken.
    if (ticket.phase === "refused") {
      if (decision?.kind === "rpc" && decision.command.type === "goal" && decision.command.op === "create")
        throw new AckFailure({
          code: "agent_cannot_respond",
          message: `${this.title} did not start that goal (${ticket.reason ?? "no reason"}); any goal it already had is unchanged. To replace it, send /goal drop first, then /goal <objective>.`,
        });
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} did not take it: ${ticket.reason ?? "no reason"}; nothing was delivered` });
    }
    if (decision?.kind === "rpc") this.rpcOutcome(decision.command, ticket.data);
    return undefined;
  }

  session(): AgentSession | undefined {
    return this.lanes.deps.sessions().find((session) => session.id === this.sessionId && session.status !== "ended");
  }

  /**
   * Quiet check (quiet mode, inside `deadline`: past it nothing is done and the answer is busy), EOF,
   * the exit ladder, the late check. A close that was not clean, or was late, is an operator alert.
   */
  private async close(mode: "quiet" | "operator" | "force", purpose: string, deadline: number | null): Promise<LaneCloseResult> {
    const child = this.child;
    if (child === null) return { outcome: "clean", late: false, detail: "no child" };
    const file = this.record()?.sessionFile ?? null;
    const transcript = isFile(file ?? undefined) ? file : null;
    const cursor = transcript === null ? 0 : statSync(transcript).size;
    if (mode === "quiet") {
      const busy = (detail: string): LaneCloseResult => ({ outcome: "busy", late: false, detail });
      if (this.actor.getSnapshot().context.unobserved !== null) return busy("an input is still unconfirmed");
      if (this.tickets.size > 0) return busy("an input is still running");
      if ((this.dialogs?.openCount() ?? 0) > 0) return busy("a question is open");
      const session = this.session();
      if (session !== undefined && session.status !== "idle") return busy(`status ${session.status}`);
      if ((session?.backgroundJobs?.length ?? 0) > 0) return busy("background jobs running");
      if (purpose === "rollover" && transcript !== null) {
        // Bounded (Sol B5): a walk that cannot finish within its budget, or the op's deadline, reads as busy.
        const until = Math.min(this.clock() + WALK_MS, deadline ?? Number.POSITIVE_INFINITY);
        const activity = await lastActivityMs(transcript, until, () => this.clock());
        if (activity === null) return busy("its recent activity could not be checked in time");
        if (this.lanes.deps.now() - activity < LANE_BUSY_MS) return busy("active in the last 10 minutes");
      }
      // The check ends a margin before the op's deadline, so its `busy` (nothing done) is the caller's answer, not `pending`.
      const stateMs = deadline === null ? LANE_STATE_MS : Math.min(LANE_STATE_MS, deadline - this.clock() - LANE_QUIET_MARGIN_MS);
      if (stateMs <= 0) return busy("no time left before the close");
      const state = await child.getState(stateMs);
      if (state === null) return busy("no get_state answer");
      const quiet =
        state["isSettled"] === true &&
        state["isStreaming"] !== true &&
        state["isCompacting"] !== true &&
        state["hasPendingAsyncWork"] !== true &&
        state["queuedMessageCount"] === 0;
      if (!quiet) return busy(`not settled: ${JSON.stringify({ isStreaming: state["isStreaming"], queued: state["queuedMessageCount"], async: state["hasPendingAsyncWork"] })}`);
      // EOF is the point of no return: past the deadline nothing has been done yet, so nothing is.
      if (deadline !== null && this.clock() >= deadline) return busy("no time left before the close");
    }
    // The rollover's window is recorded as started before EOF, its point of no return (Sol B3): a host that
    // dies past here leaves `pending`, never a second rollover that night. Unrecorded, nothing is done.
    if (purpose === "rollover" && !this.ticketRollover())
      return { outcome: "busy", late: false, detail: "the rollover window could not be recorded before the close; nothing was done" };
    const result = await this.stopChild(child, mode);
    const late = await grewPast(transcript ?? (isFile(this.record()?.sessionFile) ? (this.record()?.sessionFile ?? null) : null), cursor);
    this.lanes.deps.log(`assistant ${this.id}: closed omp ${String(child.identity.pid)}: ${result.outcome}${late ? " late" : ""} in ${String(result.ms)} ms`);
    // A forced close the operator asked for (`--force`) is the expected outcome, not an incident.
    if (result.outcome === "stuck" || (result.outcome !== "clean" && mode !== "force") || late)
      this.lanes.alert(
        this.id,
        result.outcome === "clean" ? "late" : result.outcome,
        `${purpose} close of omp ${String(child.identity.pid)} ended ${result.outcome}${late ? "; its transcript grew after the quiet check, so something may have run" : ""}.`,
      );
    return { outcome: result.outcome, late, detail: `code ${String(result.code)} signal ${String(result.signal)}` };
  }

  /** The own child still runs (its close ended `stuck`, or a failed launch's cleanup did): nothing may treat the lane as free. */
  childAlive(): boolean {
    return this.child !== null && this.child.alive();
  }

  /** Orderly closes running, by child: a second call joins the first (a `force` one skips what is left of its EOF wait). */
  private readonly stops = new Map<OmpChild, Promise<CloseResult>>();

  /**
   * Every stop of an own child (D1, r13, r14): the close ladder (EOF, which stays the normal close: omp drains and
   * disposes its session; then SIGTERM and SIGKILL to the child alone through its spawn handle, `signalOwn`; never
   * its group). Its exit, seen by that handle, marks its record entry `ended` once a listing shows nothing of the
   * lane left; what it left (in its group or outside it) that still runs keeps it open, named and never signalled
   * (the lane's next proof refuses). A child that exits on its own never passes here: it is never `ended`.
   */
  stopChild(child: OmpChild, mode: CloseMode): Promise<CloseResult> {
    const running = this.stops.get(child);
    if (running !== undefined) {
      if (mode === "force") void child.close("force");
      return running;
    }
    const done = (async (): Promise<CloseResult> => {
      const result = await child.close(mode);
      if (!child.alive()) await this.lanes.procs.ended(this.id, child.identity.launchId, "child");
      return result;
    })().finally(() => this.stops.delete(child));
    this.stops.set(child, done);
    return done;
  }

  /**
   * Hands the lane back to herdr, only once no process of it can still run: a launch in flight is
   * joined (its abort stopped the seed and the child), and the own child must be seen to exit. A
   * child still running here (held: its close or a failed launch's cleanup did not end it) is stopped
   * only by an explicit `--force` (Sol SF): without it the backout answers busy, nothing changed. A
   * child that outlives the ladder fails the backout: the lane stays on omp, held, child kept.
   * Resolves (`returned`) only once every process the host ever started for the lane is proven gone
   * (C2: reaped, or the backout fails and the lane holds) and the herdr record with the whole history
   * and the lane file's tombstone are both durably written (Sol B4 / Astra 6); any failure rejects and
   * holds the lane, and the next backout, on this host or a replacement, resumes from what is on disk:
   * its recap carries the hand-back's id, so it is never appended twice (C3).
   */
  private async returnToHerdr(force: boolean): Promise<string> {
    const deps = this.lanes.deps;
    const notes: string[] = [];
    if (this.launchRun !== null) {
      await this.launchRun;
      notes.push("launch joined");
    }
    const child = this.child;
    if (child !== null && child.alive()) {
      if (!force)
        throw new StillRunning(
          `${this.title}'s omp ${String(child.identity.pid)} still runs (its last stop did not end it); nothing was stopped or changed. Back it out with --force to run the stop ladder again (SIGTERM, then SIGKILL).`,
        );
      const closed = await this.stopChild(child, "force");
      notes.push(`child ${closed.outcome}`);
      if (child.alive())
        throw new Error(`omp ${String(child.identity.pid)} is still running after its close (${closed.outcome}); ${this.title} stays on omp, run the backout again`);
    } else notes.push("no child");
    // C2: an old seed or child (a host that died, a launch's leftovers) must be gone before the seed touches thread.md.
    const unproven = await this.lanes.proveGone(this.id);
    if (unproven !== null) throw new Error(unproven);
    const record = this.handbackRecord();
    const last = await newestWithMessages([record.sessionFile, ...[...record.history].reverse()]);
    // The herdr lane primes from thread.md: the hand-back appends one recap section to it (contract 3), never rewrites it.
    let recap: "recapped" | "nothing to recap" | { failed: string } = "nothing to recap";
    if (last !== undefined) {
      // C3: the hand-back's id is the launch whose transcript it recaps (its launch dir), else that transcript's name: the same on any host.
      const [launch, name, ...deeper] = relative(join(deps.sessionsRoot, this.id), last).split(sep);
      const id = (launch !== undefined && launch !== ".." && name !== undefined && deeper.length === 0 ? launch : basename(last, ".jsonl")).replace(/[^A-Za-z0-9._-]/g, "_");
      try {
        const config = await this.childEnv();
        const thread = join(deps.agentHome, "work", "eva", "agents", this.id, "thread.md");
        const out = await this.seed(config, this.env(config, "backout"), `backout-${randomUUID()}`, last, { append: thread, id }, LANE_SEED_MS);
        recap = out === null ? "nothing to recap" : "recapped";
      } catch (error) {
        recap = { failed: error instanceof AckFailure ? error.error.message : errorText(error) };
      }
    }
    notes.push(typeof recap === "string" ? recap : `recap failed: ${recap.failed}`);
    // The hand-back's own seed too: `returned` only once nothing of the lane runs.
    const lingering = await this.lanes.proveGone(this.id);
    if (lingering !== null) throw new Error(lingering);
    const history = withHistory(record.history.filter((file) => isFile(file)), isFile(record.sessionFile) ? record.sessionFile : undefined);
    saveHerdrDurably(deps.assistantsDir, this.id, { history });
    const tombstone = this.lanes.store.retire(this.id, new Date(deps.now()), record);
    if (tombstone.restored) {
      notes.push(`lane file was missing; tombstone ${tombstone.path} written from the host's copy`);
      this.lanes.alert(
        this.id,
        "marker_restored",
        `${this.id}.lane.json vanished during the switch back; its tombstone was written from the host's copy and the launch dirs, so a restart and the rollover job see it handed back. Find out what deleted it.`,
      );
    } else notes.push(`lane file ${tombstone.path}`);
    deps.log(`assistant ${this.id}: returned to herdr: ${notes.join("; ")}`);
    deps.row(
      this.id,
      hostRow(
        this.id,
        deps.now(),
        "status",
        recap === "recapped"
          ? `${this.title} switched back to its terminal; its notes were recapped from its last conversation, and its next reply starts a fresh context.`
          : recap === "nothing to recap"
            ? `${this.title} switched back to its terminal; there was nothing to recap, so its next reply starts from its notes as they were.`
            : `${this.title} switched back to its terminal; its notes could not be refreshed, so its next reply starts from the notes as they were.`,
      ),
    );
    return notes.join("; ");
  }

  /**
   * The record a hand-back starts from: the lane file, or, when it vanished or does not parse during
   * the transfer, the host's last copy of it (else the herdr record's pre-flip history), never the
   * herdr record alone; either way with every launch transcript on disk under this lane's dir, so no
   * managed-era transcript is left out of the herdr history.
   */
  private handbackRecord(): LaneRecord {
    const deps = this.lanes.deps;
    const read = this.lanes.store.read(this.id);
    const base = read.kind === "ok" ? read.record : (this.lanes.store.remembered(this.id) ?? laneFromHerdr(herdrStore(deps.assistantsDir, this.id).load()));
    let launches: string[] = [];
    try {
      launches = launchTranscripts(join(deps.sessionsRoot, this.id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { ...base, history: launches.reduce((history, file) => withHistory(history, file), base.history) };
  }

  /** Request on the own child (abort, set_model, …); refused when there is none. */
  async rpc(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (child === null || !child.alive()) throw new AckFailure({ code: "agent_not_found", message: `${this.title} is not running` });
    // Isaac's stop: what he queued is quoted back before omp ends the turn (its `prompt_result` would free the lane for them).
    if (command["type"] === "abort") this.lanes.deps.stopped(this.id, `you stopped ${this.title}`);
    const answer = await child.request(command, LANE_DELIVER_MS);
    if (answer["success"] !== true)
      throw new AckFailure({ code: "agent_cannot_respond", message: String(answer["error"] ?? `${String(command["type"])} refused`) });
    return answer;
  }

  /**
   * `POST /assistant/rollover` for this lane (C2), read-only part (contract 6): a same-window call never
   * takes a fence or starts a second op. `window`: the job's window start (ISO), the identity of one
   * night's rollover. A rollover of `window` this host runs is attached to (answered by `deadline`);
   * one the lane file records answers from it (`fresh` once its line was admitted, else `pending` or
   * `failed` as recorded: a window recorded as started by a host that died stays `pending` that night);
   * a held lane answers `held`. Null when a new rollover may start (`startRollover`).
   */
  rolloverStatus(window: string, deadline: number): Promise<RolloverAnswer> | null {
    const running = this.rolloverOp;
    if (running !== null && running.window === window && !running.answered) return this.awaitRollover(running, deadline);
    const last = this.record()?.lastRollover;
    if (last?.window === window) {
      if (last.line === "admitted") return Promise.resolve({ result: "fresh", detail: `rolled at ${last.at}` });
      if (last.result === "pending" || last.result === "failed") return Promise.resolve({ result: last.result, ...(last.detail === undefined ? {} : { detail: last.detail }) });
    }
    const snapshot = this.actor.getSnapshot();
    if (snapshot.matches("held")) return Promise.resolve({ result: "held", detail: snapshot.context.held ?? "held" });
    return null;
  }

  /**
   * Starts this window's rollover; the caller holds the lane's fence until the op is over. Answers by
   * `deadline` (monotonic): `rolled` only once omp admitted the new child's prime and the rollover line;
   * `pending` while the op runs past the deadline or the line's admission is unknown (the op goes on);
   * `failed` for a seed, spawn, prime or line failure; `held` when the lane holds or could not record
   * it. The deadline bounds everything before EOF (the point of no return: a quiet check that does not
   * fit answers busy with nothing done); after it each launch step keeps its own bound. A plain answer
   * (not `{answer}`) means nothing started.
   */
  startRollover(window: string, deadline: number): { readonly answer: Promise<RolloverAnswer> } | RolloverAnswer {
    if (deadline - this.clock() <= 0) return { result: "busy", detail: "no time left in this run; nothing was done" };
    const opId = this.opId("rollover");
    const line: LaneInputItem = {
      opId: this.opId("line"),
      text: `[From ${this.title}'s background jobs] Rollover: fresh context. Your recap of the last conversation is above; your notes are in work/eva/agents/${this.id}/thread.md`,
      kind: "rollover",
      // The line's write has its own bound (`LANE_DELIVER_MS`); the op's deadline only decides when the job hears `pending`.
      deadline: Number.POSITIVE_INFINITY,
    };
    const event = { type: "lane.rollover", opId, line, deadline } as const;
    if (!this.actor.getSnapshot().can(event)) return { result: "busy", detail: `not possible while ${this.state()}; nothing was done` };
    const op = { opId, window, answer: Promise.withResolvers<RolloverAnswer>(), answered: false, pendingAlerted: false, line: null, ticketed: false };
    this.rolloverOp = op;
    this.lastRecap = null;
    this.actor.send(event);
    return { answer: this.awaitRollover(op, deadline) };
  }

  /**
   * Records the running rollover's window as started (`pending`, line `unknown`) before its point of no
   * return (EOF to the old child, or the spawn from an idle lane), once per op. False, with the lane
   * held, when the lane file does not show it afterwards: the caller then does nothing.
   */
  private ticketRollover(): boolean {
    const op = this.rolloverOp;
    if (op === null || op.answered || op.ticketed) return true;
    if (!this.writeRollover(op.window, { result: "pending", line: "unknown" }, "started; its outcome was not recorded yet")) return false;
    op.ticketed = true;
    return true;
  }

  private async awaitRollover(op: NonNullable<Lane["rolloverOp"]>, deadline: number): Promise<RolloverAnswer> {
    const stop = new AbortController();
    const out = await Promise.race([
      op.answer.promise,
      sleep(Math.max(0, deadline - this.clock()), null, { signal: stop.signal, ref: false }).catch(() => null),
    ]);
    stop.abort();
    if (out !== null) return out;
    if (!op.pendingAlerted) {
      op.pendingAlerted = true;
      this.lanes.alert(this.id, "rollover_pending", `the rollover for ${op.window} was still running at its deadline (${this.state()}); it goes on, and the next run reads its result.`);
    }
    return { result: "pending", detail: `still running (${this.state()}); see GET /assistant/lanes lastRollover` };
  }

  /** The rollover op's own answer reached the machine: persisted as `lastRollover` (C2) and handed to whoever waits. */
  private noteRollover(result: LaneResult | null): void {
    const op = this.rolloverOp;
    if (op === null || op.answered || result?.opId !== op.opId) return;
    op.answered = true;
    const recap = this.lastRecap === null ? "" : `; ${this.lastRecap}`;
    let out: RolloverAnswer;
    let entry: Pick<LastRollover, "result" | "line"> | null;
    if (result.ok) {
      out = { result: "rolled", detail: `prime and line admitted${recap}` };
      entry = { result: "rolled", line: "admitted" };
    } else if (result.code === "pending") {
      out = { result: "pending", detail: result.message };
      entry = { result: "pending", line: "unknown" };
    } else if (result.code === "busy" || result.code === "refused") {
      out = { result: "busy", detail: result.message };
      entry = null;
    } else {
      out = { result: result.code === "held" ? "held" : "failed", detail: result.message };
      entry = { result: result.code === "held" ? "held" : "failed", line: op.line ?? "failed" };
    }
    if (entry !== null) {
      // A result the lane file could not record is never answered `rolled` (Astra SF): the window stays
      // recorded as started (`pending`), the lane holds until the file is repaired.
      if (!this.writeRollover(op.window, entry, out.detail) && entry.result === "rolled")
        out = { result: "held", detail: `prime and line admitted, but ${this.id}.lane.json could not record this window; held until it is repaired (it is never rolled twice)` };
      if (entry.result === "pending" && !op.pendingAlerted) {
        op.pendingAlerted = true;
        this.lanes.alert(this.id, "rollover_pending", `rollover for ${op.window}: ${result.ok ? "" : result.message}`);
      }
      if (entry.result === "failed") this.lanes.alert(this.id, "rollover_failed", `rollover for ${op.window} failed: ${out.detail ?? ""}`);
    }
    this.lanes.deps.log(`assistant ${this.id}: rollover ${out.result}${out.detail === undefined ? "" : ` (${out.detail})`}`);
    op.answer.resolve(out);
  }

  /** The rollover line's fate became known after the op answered (late admission, late refusal, exit): `lastRollover` follows it. */
  private rolloverLine(line: LastRollover["line"], detail: string): void {
    const op = this.rolloverOp;
    if (op === null) return;
    if (!op.answered) {
      op.line = line;
      return;
    }
    const result = line === "admitted" ? "rolled" : "failed";
    this.writeRollover(op.window, { result, line }, detail);
    if (result === "failed") this.lanes.alert(this.id, "rollover_failed", `rollover for ${op.window}: ${detail}`);
  }

  /** `lastRollover` written and read back; false (alerted, the lane held) when the lane file does not show it. */
  private writeRollover(window: string, entry: Pick<LastRollover, "result" | "line">, detail: string | undefined): boolean {
    const at = new Date(this.lanes.deps.now()).toISOString();
    const persisted = this.persist("record the rollover", (record) => ({ ...record, lastRollover: { window, at, ...entry, ...(detail === undefined ? {} : { detail }) } }));
    const recorded = this.record()?.lastRollover;
    if (persisted && recorded?.window === window && recorded.at === at && recorded.result === entry.result && recorded.line === entry.line) return true;
    if (persisted) this.lanes.alert(this.id, "persist_failed", `could not record the rollover for ${window}: ${this.id}.lane.json is missing or unreadable`);
    this.actor.send({ type: "persist.failed", reason: "lane file does not record the last rollover" });
    return false;
  }
}

/** A failed launch whose child did not exit: the lane holds with the child kept (`lane.machine.ts`). */
class ChildStuck extends AckFailure {
  readonly childStuck = true;

  constructor(
    error: AckFailure["error"],
    readonly child: LaneChildRef,
  ) {
    super(error);
  }
}

/** A launch whose lane-file write failed: the lane holds, owner and marker as they were (Astra 4, `lane.machine.ts`). */
class PersistFailed extends AckFailure {
  readonly persistFailed = true;
}

/** A backout without `--force` found the own child still running: refused with nothing stopped or written (Sol SF). */
class StillRunning extends Error {
  readonly stillRunning = true;
}

/**
 * The seed process, holding the record's tag (`hold.fd`) as its fd 3 and started through `hold.launcher` (r12:
 * `/usr/bin/nice` and the self-check, which exec it: the pid is the seed's; below the lane tag it exits
 * `LAUNCH_REFUSED` having run nothing); `hold.spawned` hears its pid right after the spawn. It runs detached (its
 * own group and session, apart from the host's): its timeout and an abort SIGKILL it alone (r14: never its group)
 * through its spawn handle while the handle has not reaped it (`signalOwn`, r13). Its record entry is `ended`
 * once its exit is seen and a listing shows nothing it left (a seed never backgrounds work), and only with a birth
 * record.
 */
async function runSeed(argv: string[], env: Record<string, string>, timeoutMs: number, signal?: AbortSignal, hold?: SeedHold): Promise<{ code: number | null; out: string }> {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return { code: null, out: "empty seed argv" };
  // An abort that came before the spawn runs nothing (a listener added now would never fire).
  if (signal?.aborted === true) return { code: null, out: "cancelled before it ran" };
  const proc =
    hold === undefined
      ? spawnProcess(cmd, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawnProcess(hold.launcher[0] as string, [...hold.launcher.slice(1), ...argv], { env, detached: true, stdio: ["ignore", "pipe", "pipe", hold.fd] });
  const failed = Promise.withResolvers<Error>();
  proc.once("error", failed.resolve);
  const pid = proc.pid;
  if (pid === undefined) return { code: null, out: `seed did not start: ${(await failed.promise).message}` };
  hold?.spawned(pid);
  const exited = Promise.withResolvers<number | null>();
  proc.once("exit", exited.resolve);
  const closed = Promise.withResolvers<undefined>();
  proc.once("close", () => closed.resolve(undefined));
  const kill = (): void => void signalOwn(proc, "SIGKILL");
  const timer = setTimeout(kill, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  const chunks: Buffer[] = [];
  proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
  proc.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
  // Joined either way: a killed seed is waited for, so it cannot write its recap after its caller moved on.
  const code = await exited.promise;
  clearTimeout(timer);
  signal?.removeEventListener("abort", kill);
  // Its pipes close with it; one held open by something it left is not waited on for long.
  await Promise.race([closed.promise, sleep(SEED_DRAIN_MS)]);
  proc.stdout?.destroy();
  proc.stderr?.destroy();
  await hold?.ended();
  return { code, out: Buffer.concat(chunks).toString("utf8") };
}

/**
 * `LaneStore` that remembers each lane's last record read or written, so a marker deleted under a
 * live lane can be put back from memory (C5). Retiring a lane (backout) forgets it.
 */
export class RememberingLaneStore extends LaneStore {
  private readonly last = new Map<string, LaneRecord>();

  override read(id: string): LaneRead {
    const read = super.read(id);
    if (read.kind === "ok") this.last.set(id, read.record);
    return read;
  }

  override write(id: string, record: LaneRecord): void {
    super.write(id, record);
    this.last.set(id, record);
  }

  override retire(id: string, at: Date, record?: LaneRecord): { readonly path: string; readonly restored: boolean } {
    const tombstone = super.retire(id, at, record);
    this.last.delete(id);
    return tombstone;
  }

  remembered(id: string): LaneRecord | null {
    return this.last.get(id) ?? null;
  }
}

/** Latest mtime of lane dir `dir` and its launch dirs (a launch adds a dir; nothing else does); null when it is not a directory. */
function laneDirActivity(dir: string): number | null {
  const st = statSync(dir, { throwIfNoEntry: false });
  if (st?.isDirectory() !== true) return null;
  let latest = st.mtimeMs;
  for (const name of readdirSync(dir)) {
    const sub = statSync(join(dir, name), { throwIfNoEntry: false });
    if (sub?.isDirectory() === true && sub.mtimeMs > latest) latest = sub.mtimeMs;
  }
  return latest;
}

/** When `id` was last handed back to herdr: the newest `<id>.lane.returned-<iso>.json` tombstone's stamp; null when there is none. */
function lastReturned(assistantsDir: string, id: string): number | null {
  let latest: number | null = null;
  for (const name of readdirSync(assistantsDir)) {
    const stamp = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/.exec(name.startsWith(`${id}.lane.returned-`) ? name.slice(`${id}.lane.returned-`.length) : "");
    if (stamp === null) continue;
    const at = Date.parse(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}.${stamp[5]}Z`);
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** Transcripts of every launch under lane dir `dir`, oldest first: real directories and regular `.jsonl` files only (no link is followed). */
function launchTranscripts(dir: string): string[] {
  const files: { file: string; at: number }[] = [];
  for (const launch of readdirSync(dir)) {
    const launchDir = join(dir, launch);
    if (lstatSync(launchDir, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    for (const name of readdirSync(launchDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(launchDir, name);
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st?.isFile() === true) files.push({ file, at: st.mtimeMs });
    }
  }
  return files.sort((a, b) => a.at - b.at).map((entry) => entry.file);
}

export class Lanes {
  readonly store: RememberingLaneStore;
  private readonly lanes = new Map<string, Lane>();
  /** Ids whose flip or backout is running: their turns are refused meanwhile. */
  private readonly switching = new Set<string>();
  private sealedAll = false;
  /** The mutation gate: writes admitted and not yet settled, per assistant (`admit`). */
  private readonly writes = new Map<string, number>();
  /** Every admitted, unsettled write by its concrete connection and that connection's transcript at admission, labelled or not (`ledger`). */
  private readonly sessionWrites = new Set<{ readonly sessionId: string; readonly file: string | null }>();
  /** A lane-ending operation running per assistant (`exclusive`): new writes are refused meanwhile. */
  private readonly fences = new Map<string, { readonly why: string }>();
  private readonly drainWaiters = new Map<string, Set<() => void>>();
  /** The recorded transcript of each assistant being flipped: an unlabelled omp on it counts as that assistant's. */
  private readonly flipFiles = new Map<string, string>();
  /** The last herdr-lane omp seen per assistant (pid, pane): a disconnected one that still runs blocks a flip. */
  private readonly lastSeen = new Map<string, { readonly pid: number; readonly herdrPane: string | null }>();
  /** Lanes whose assistant left the registry, being closed and dropped (`reconcile`). */
  private readonly retiring = new Set<string>();
  /** Failures already alerted (`<id> <what>`), so a failure repeating on every bridge change alerts once until it clears. */
  private readonly alerted = new Set<string>();
  /** Transcripts an own child reported whose header names another session (alerted once each). */
  private readonly foreignFiles = new Set<string>();
  /** Alerts raised recently, for `laneAlert`'s dedup (contract 7). */
  private readonly recentAlerts = new Map<string, number>();
  /** child-env.json's verdict as last parsed, keyed by its stat, so ownership lookups do not re-read it each time. */
  private config: { readonly key: string; readonly verdict: { readonly ok: true; readonly lanes: readonly string[] } | { readonly ok: false; readonly reason: string } } | null = null;
  /** lanes-owned.json as last read, keyed by its stat (C1). */
  private ownedCache: { readonly key: string; readonly read: OwnedRead } | null = null;
  /** Host-owned lanes child-env.json `lanes` stopped naming, and why (C1 `config_withdrawn`): nothing is sent or launched; backout is the way out. */
  private readonly withdrawn = new Map<string, string>();
  /** Every process the host started for a lane, by lane (C2, `lane-procs.ts`). */
  readonly procs: LaneProcs;

  constructor(readonly deps: LanesDeps) {
    this.store = new RememberingLaneStore(deps.assistantsDir);
    this.procs = new LaneProcs({ ...deps.procs, dir: join(deps.sessionsRoot, ".procs"), log: deps.log });
    for (const id of this.store.ids()) this.load(id);
    this.holdOrphans();
    // A host that died (SIGKILL, a crash) may have left a child or a seed running: reaped, or the lane held, before anything else of it runs.
    // D3: only a lane loaded now (marker, held orphan, valid ledger entry) has that authority; any other record is a stray, left untouched.
    let ids: string[] = [];
    try {
      ids = this.procs.ids();
    } catch (error) {
      deps.log(`managed lanes: cannot read the process record (${errorText(error)}); each lane proves its own before it runs`);
    }
    for (const id of ids) {
      if (this.lanes.has(id)) void this.proveGone(id);
      else
        this.alertOnce(
          id,
          "procs",
          "stray_marker",
          `a process record (${join(deps.sessionsRoot, ".procs", `${id}.json`)}) exists for ${this.deps.agent(id)?.title ?? id}, which the host does not run as an omp lane; ignored: nothing in it is signalled, held or routed. Check it, then remove it.`,
        );
    }
  }

  /**
   * D1: every process the host recorded for lane `id` is accounted for (its end recorded, with its birth
   * record): null. Otherwise the reason, after the operator alert (`orphan_unverified`, naming the candidate
   * orphans) and a hold on the lane (nothing is launched, returned or released until a later proof succeeds or
   * the operator clears it: `procsChecked`). Nothing is ever signalled here (r13).
   */
  async proveGone(id: string): Promise<string | null> {
    // r10 E2: a record to prove, but no positive ownership (a canary id the ledger lists or child-env.json names):
    // nothing in it is looked at, the lane is held instead.
    const denied = this.processAuthority(id);
    if (denied !== null && this.procs.recorded(id)) {
      const detail = `its process record is not looked at and nothing is signalled: no positive ownership (${denied})`;
      this.alert(id, "held", `${detail}; nothing is launched, switched back or released until the ledger or child-env.json says who owns it. Fix that, then release or switch it back.`);
      this.lanes.get(id)?.actor.send({ type: "persist.failed", reason: `held: ${detail}` });
      return detail;
    }
    const proof = await this.procs.prove(id);
    if (proof.ok) return null;
    const detail = `a process the host started for it could not be proven stopped (${proof.reason})`;
    const remedy =
      proof.unaccounted === undefined
        ? "Check the pids, stop them, then release or switch it back."
        : `Check the candidate orphans (nothing was signalled for them), stop what is positively its work, then run relay-host assistant lane-procs-checked --agent ${id} (adding --keep <pid>@<kernel birth> --reason <why>, naming each process as listed, for each one that is positively not its work, which keeps running${proof.matches?.some((match) => !match.own) === true ? "; a recorded leader whose identity is unresolved is never stopped on that match: check it by hand, and --stale <pid>@<kernel birth> --reason <what you found> once it is positively not its process" : ""}), then release or switch it back.`;
    this.alert(id, "orphan_unverified", `${detail}; nothing is launched, switched back or released until it is. ${remedy}`);
    this.lanes.get(id)?.actor.send({ type: "persist.failed", reason: `orphan_unverified: ${proof.reason}` });
    return detail;
  }

  /** A registry assistant the host can run: external and unknown ids never take a lane, whatever files exist for them. */
  private runnable(id: string): boolean {
    const agent = this.deps.agent(id);
    return agent !== undefined && agent.external !== true;
  }

  /** r10 E1: `id` is in this build's canary set (`CANARY_LANES`). */
  private canary(id: string): boolean {
    return (this.deps.canary ?? CANARY_LANES).includes(id);
  }

  /**
   * r10 E2: why the host may not act on lane `id`'s recorded processes (look at, signal, reap or clear them),
   * or null when it may: a canary id that a valid ledger owns or child-env.json positively names. A config or
   * ledger that is missing, unreadable or invalid grants nothing (the lane is held instead).
   */
  private processAuthority(id: string): string | null {
    if (!this.canary(id)) return `${id} is not a canary lane of this host build`;
    const ledger = this.ownership();
    if (ledger.kind === "ok" && ledger.owned.has(id)) return null;
    const gate = this.eligibility(id);
    if (gate.kind === "eligible") return null;
    return `${ledger.kind === "invalid" ? `${OWNED_LEDGER} ${ledger.reason}` : `${OWNED_LEDGER} does not list ${id}`}, and ${gate.kind === "unknown" ? gate.reason : `child-env.json lanes does not name ${id}`}`;
  }

  /**
   * The canary interlock for ownership (contract 2; Sol B1, Astra 1): `eligible` when child-env.json
   * parses and lists `id`; `excluded` when it parses and does not (a lane file or launch dir for `id`
   * the host does not own is then a stray: alerted, ignored, the lane stays herdr); `unknown` when
   * child-env.json is missing or does not parse (a marker then holds that lane, never herdr). A lane
   * the host owns (C1, `lanes-owned.json`) stays managed whatever the config says later, held while
   * the config does not name it (`withdraw`), until it is backed out.
   */
  private eligibility(id: string): { readonly kind: "eligible" | "excluded" } | { readonly kind: "unknown"; readonly reason: string } {
    // r10 E1: outside the canary set nothing on disk makes an id a lane: excluded before the config is read.
    if (!this.canary(id)) return { kind: "excluded" };
    const path = this.deps.childEnvPath;
    let key: string;
    try {
      const st = statSync(path);
      key = `${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}`;
    } catch (error) {
      return { kind: "unknown", reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "child-env.json is missing" : `child-env.json is unreadable (${errorText(error)})` };
    }
    if (this.config?.key !== key) {
      let verdict: NonNullable<Lanes["config"]>["verdict"];
      try {
        const parsed = parseChildEnv(JSON.parse(readFileSync(path, "utf8")));
        verdict = parsed.ok ? { ok: true, lanes: parsed.config.lanes } : { ok: false, reason: `child-env.json ${parsed.reason}` };
      } catch (error) {
        verdict = { ok: false, reason: `child-env.json is unreadable (${errorText(error)})` };
      }
      this.config = { key, verdict };
    }
    const { verdict } = this.config;
    if (!verdict.ok) return { kind: "unknown", reason: verdict.reason };
    return { kind: verdict.lanes.includes(id) ? "eligible" : "excluded" };
  }

  /** A lane file or launch dir for an assistant child-env.json does not enable: the operator hears of it; nothing is renamed, held or routed. */
  private stray(id: string, what: string): void {
    const title = this.deps.agent(id)?.title ?? id;
    this.alert(
      id,
      "stray_marker",
      `${what} exists for ${title}, which child-env.json does not enable for omp lanes; ignored, ${title} stays on its terminal (herdr). Remove it, or enable ${title} and restart the host.`,
    );
  }

  /**
   * lanes-owned.json (C1), re-read only when its stat changed; one that cannot be inspected is `invalid` (fail
   * closed). r10 E1: an entry for an id outside the canary set grants nothing (alerted once as a stray).
   */
  private ownership(): OwnedRead {
    let key: string;
    try {
      const st = statSync(join(this.deps.assistantsDir, OWNED_LEDGER));
      key = `${String(st.ino)}:${String(st.size)}:${String(st.mtimeMs)}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
      return { kind: "invalid", reason: `unreadable: ${errorText(error)}` };
    }
    if (this.ownedCache?.key !== key) {
      const read = readOwnedLedger(this.deps.assistantsDir);
      const strays = read.kind === "ok" ? [...read.owned].filter((id) => !this.canary(id)) : [];
      for (const id of strays)
        this.alertOnce(id, "ledger", "stray_marker", `${OWNED_LEDGER} lists ${id}, which is not a canary lane of this host build; ignored: nothing of it is held, signalled or routed. Check it, then remove the entry.`);
      this.ownedCache = {
        key,
        read: read.kind !== "ok" || strays.length === 0 ? read : { kind: "ok", owned: new Set([...read.owned].filter((id) => this.canary(id))), since: new Map([...read.since].filter(([id]) => this.canary(id))) },
      };
    }
    return this.ownedCache.read;
  }

  /**
   * C1 authority at load: managed ⇔ (eligible ∧ lane file) ∨ owned. A lane file of an excluded id the
   * host does not own (no valid ledger entry: an unreadable ledger grants none, r9 D3) is a stray; an
   * owned lane the config does not name loads held (`withdraw`); a ledger that cannot be read holds every
   * other canary lane with a file, an excluded one too (r10 E1: it may be owned; only a canary id can
   * be); an eligible lane file the ledger does not list yet (r7-era state) is recorded as owned first,
   * and holds when that cannot be written. An id outside the canary set is `excluded` and never owned.
   */
  private load(id: string, heldInMemory?: string): Lane | undefined {
    if (!this.runnable(id)) {
      if (this.store.exists(id)) this.deps.log(`assistant ${id}: ${id}.lane.json ignored: not a registry assistant the host runs (external or unknown)`);
      return undefined;
    }
    const gate = this.eligibility(id);
    const ledger = this.ownership();
    const owned = ledger.kind === "ok" && ledger.owned.has(id);
    if (gate.kind === "excluded" && !owned && !(this.canary(id) && ledger.kind === "invalid")) {
      if (this.store.exists(id)) this.stray(id, `${id}.lane.json`);
      return undefined;
    }
    const read = this.store.read(id);
    if (read.kind === "absent" && heldInMemory === undefined) return undefined;
    let unrecorded: string | null = null;
    if (gate.kind === "eligible" && !owned && ledger.kind !== "invalid" && read.kind !== "absent") {
      try {
        setOwned(this.deps.assistantsDir, id, true, new Date(this.deps.now()));
      } catch (error) {
        unrecorded = `its ownership could not be recorded in ${OWNED_LEDGER} (${errorText(error)}); held until it is released`;
      }
    }
    // A marker while the config or the ledger cannot say: that lane holds (it keeps recovery authority), it never falls through to herdr.
    const gated: { readonly kind: LaneAlertKind; readonly reason: string } | null =
      ledger.kind === "invalid"
        ? { kind: "held", reason: `${OWNED_LEDGER} ${ledger.reason}; held until it is fixed and the lane is released` }
        : unrecorded !== null
          ? { kind: "persist_failed", reason: unrecorded }
          : gate.kind === "unknown"
            ? { kind: "held", reason: `${gate.reason}; held until it is fixed and the lane is released` }
            : null;
    const held =
      read.kind === "invalid" ? `lane file unreadable: ${read.reason}` : read.kind === "ok" ? (read.record.held?.reason ?? gated?.reason ?? null) : (heldInMemory ?? null);
    if (held !== null && gated !== null && held === gated.reason) this.alert(id, gated.kind, `${gated.reason} (nothing is sent to it meanwhile)`);
    const lane = new Lane(id, this, held);
    this.lanes.set(id, lane);
    this.withdrawn.delete(id);
    this.deps.log(`assistant ${id}: managed lane${held === null ? "" : ` (held: ${held})`}`);
    lane.start();
    if (gate.kind === "excluded") this.withdraw(lane);
    return lane;
  }

  /**
   * C1 / r9 D3: a lane the host runs that child-env.json does not positively name: `lanes` does not
   * (shrunk after the flip), or the file is missing or does not parse while the host owns the lane (or
   * its ledger cannot say). It stays managed and is held: nothing is sent to it or launched (a running
   * child takes no new input), only a backout ends it. Checked at load, at every lookup (`lane`) and
   * admission (`admit`); a no-op while the config names it. Latched until a release finds the config
   * naming it again. Alerted once.
   */
  private withdraw(lane: Lane): void {
    if (this.withdrawn.has(lane.id)) return;
    const gate = this.eligibility(lane.id);
    if (gate.kind === "eligible") return;
    if (gate.kind === "unknown") {
      // Not owned: a marker `load` already holds for that config (nothing of it runs or can be released meanwhile).
      const ledger = this.ownership();
      if (ledger.kind === "absent" || (ledger.kind === "ok" && !ledger.owned.has(lane.id))) return;
    }
    const reason =
      gate.kind === "unknown"
        ? `${gate.reason}, so it cannot say whether lanes names ${lane.id} (config_withdrawn)`
        : `child-env.json lanes does not name ${lane.id} (config_withdrawn)`;
    this.withdrawn.set(lane.id, reason);
    lane.actor.send({ type: "persist.failed", reason });
    this.alert(lane.id, "config_withdrawn", `${reason}; ${lane.title} stays on omp, held: nothing is sent to it or launched until it is switched back (assistant lane --backend herdr)`);
  }

  /** C1 after a durable return (herdr record and tombstone fsync'd): `id` leaves the ledger. A failed write is alerted; the next host start finishes it from the tombstone. */
  private disown(id: string): void {
    try {
      setOwned(this.deps.assistantsDir, id, false, new Date(this.deps.now()));
    } catch (error) {
      this.alert(id, "persist_failed", `switched back, but ${OWNED_LEDGER} could not be updated (${errorText(error)}); the rollover job leaves it alone until the host's next start finishes this`);
    }
  }

  /**
   * A launch dir of an id `lanes` excludes and the host does not own by a valid ledger entry (r8: Sol B2,
   * Astra 1; r9 D3: an unreadable ledger grants none): a stray at most. Checking it never holds, writes
   * or emits a thread row; an error checking it is only named in the stray alert.
   */
  private strayDir(id: string, dir: string): void {
    let what: string | null;
    try {
      const activity = laneDirActivity(dir);
      const returned = activity === null ? null : lastReturned(this.deps.assistantsDir, id);
      what = activity === null || (returned !== null && returned >= activity) ? null : `launch dir ${dir}`;
    } catch (error) {
      what = `launch dir ${dir} (it could not be checked: ${errorText(error)})`;
    }
    if (what !== null) this.stray(id, what);
  }

  /**
   * C5 after a restart: a lane dir `<sessionsRoot>/<id>` with no lane file and no backout tombstone
   * newer than its last launch was managed when its marker went missing; so is an id the ledger lists
   * with no lane file (C1). It is held (marker rewritten with `held`, operator alert), never silently
   * handed to herdr. An owned id finished its return, and leaves the ledger, only when its newest
   * tombstone is not older than that ownership's `since` (r9 D3: an older one is an earlier flip's,
   * e.g. a second flip that stopped between taking ownership and publishing its marker) nor than its
   * launch activity. An id `lanes` excludes without a valid ledger entry (an unreadable ledger grants
   * none) is looked at only as a stray (`strayDir`), before any check that could hold it.
   */
  private holdOrphans(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.deps.sessionsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.deps.log(`managed lanes: cannot read ${this.deps.sessionsRoot} (${error instanceof Error ? error.message : String(error)}); lanes without a marker are not checked`);
    }
    const ledger = this.ownership();
    const owned = ledger.kind === "ok" ? ledger.owned : new Set<string>();
    for (const id of new Set([...names, ...owned])) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !this.runnable(id) || this.store.exists(id)) continue;
      const dir = join(this.deps.sessionsRoot, id);
      if (!owned.has(id) && this.eligibility(id).kind === "excluded" && !(this.canary(id) && ledger.kind === "invalid")) {
        this.strayDir(id, dir);
        continue;
      }
      let reason: string;
      let history: string[];
      try {
        const activity = laneDirActivity(dir);
        const since = ledger.kind === "ok" ? ledger.since.get(id) : undefined;
        if (activity === null && since === undefined) continue;
        const returned = lastReturned(this.deps.assistantsDir, id);
        if (returned !== null && (activity === null || returned >= activity) && (since === undefined || returned >= since)) {
          if (since !== undefined) this.disown(id);
          continue;
        }
        reason =
          activity === null || (returned !== null && returned >= activity)
            ? `${id} is host-owned (${OWNED_LEDGER}) but ${id}.lane.json is missing${returned === null ? "" : "; its last switch back is older than that ownership"}`
            : `${id}.lane.json is missing but ${dir} shows it ran on omp${returned === null ? "" : " after it was last switched back"}`;
        history = (activity === null ? [] : launchTranscripts(dir)).reduce((acc, file) => withHistory(acc, file), laneFromHerdr(herdrStore(this.deps.assistantsDir, id).load()).history);
      } catch (error) {
        reason = `${dir} could not be checked (${error instanceof Error ? error.message : String(error)})`;
        history = [];
      }
      this.alert(id, "held", `${reason}; held until it is switched back or released (nothing is sent to it meanwhile)`);
      try {
        this.store.write(id, { v: 1, history, held: { reason, at: new Date(this.deps.now()).toISOString() } });
      } catch (error) {
        this.alert(id, "persist_failed", `could not write its held lane file (${error instanceof Error ? error.message : String(error)}); held in memory only`);
      }
      this.load(id, reason);
    }
  }

  /**
   * The lane of `id` while it is managed. A returned lane is dropped. A lane whose file vanished while
   * its actor lives (C5) is not: the file is rewritten from the host's copy and the operator alerted,
   * so neither the job nor a restart can take the lane for herdr. A lane whose assistant left the
   * registry stays until `reconcile` has closed it, but takes nothing new and quarantines no one.
   */
  private lane(id: string): Lane | undefined {
    const lane = this.lanes.get(id);
    if (lane === undefined) return this.runnable(id) && this.store.exists(id) ? this.load(id) : undefined;
    if (lane.actor.getSnapshot().status === "done") {
      this.lanes.delete(id);
      return this.runnable(id) && this.store.exists(id) ? this.load(id) : undefined;
    }
    // A backout retires the file itself, inside its own operation.
    if (this.runnable(id) && !this.switching.has(id) && !this.store.exists(id)) this.restoreMarker(lane);
    this.withdraw(lane);
    return lane;
  }

  /** C5: the lane file vanished under a live lane. Rewritten from the host's copy; when that fails (or there is no copy), the lane latches a hold in memory (Astra SF) until a release writes it again. */
  private restoreMarker(lane: Lane): void {
    const id = lane.id;
    try {
      const at = new Date(this.deps.now()).toISOString();
      const remembered = this.store.remembered(id);
      const record = remembered ?? { ...laneFromHerdr(herdrStore(this.deps.assistantsDir, id).load()), held: { reason: "lane file vanished before the host had read it", at } };
      this.store.write(id, record);
      if (remembered === null) lane.actor.send({ type: "persist.failed", reason: "lane file vanished before the host had read it" });
      this.alerted.delete(`${id} marker`);
      this.alert(id, "marker_restored", `${id}.lane.json vanished while ${lane.title} ran on omp; the host rewrote it from its own copy. Find out what deleted it.`);
    } catch (error) {
      lane.actor.send({ type: "persist.failed", reason: `lane file vanished and could not be rewritten: ${errorText(error)}` });
      this.alertOnce(
        id,
        "marker",
        "persist_failed",
        `${id}.lane.json vanished and could not be rewritten (${errorText(error)}); held in memory (nothing new is launched) until it is switched back, or released once the file can be written`,
      );
    }
  }

  /** `alert`, once per lane and `what` until `alerted` is cleared for it. */
  private alertOnce(id: string, what: string, kind: LaneAlertKind, detail: string): void {
    const key = `${id} ${what}`;
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    this.alert(id, kind, detail);
  }

  managed(id: string): boolean {
    return this.lane(id) !== undefined;
  }

  /**
   * r9 D2 (read-only): `id` is or may once have been host-owned: a backout tombstone of any age
   * (`lastReturned`), or an entry in a valid ledger. An assistants dir or ledger that cannot be read
   * answers for a canary-eligible id that it may have been (fail closed) and for any other id that it
   * was not (its herdr path is unchanged). r10 E1: an id outside the canary set never was, whatever
   * tombstone exists for it.
   */
  everManaged(id: string): boolean {
    if (!this.canary(id)) return false;
    try {
      if (lastReturned(this.deps.assistantsDir, id) !== null) return true;
    } catch {
      return this.eligibility(id).kind === "eligible";
    }
    const ledger = this.ownership();
    if (ledger.kind === "invalid") return this.eligibility(id).kind === "eligible";
    return ledger.kind === "ok" && ledger.owned.has(id);
  }

  /** A flip of herdr lane `id` is under way: its herdr path takes no turn, line, start or control until it ends. */
  flipping(id: string): boolean {
    return this.switching.has(id) && this.lanes.get(id) === undefined;
  }

  /**
   * Stacking (PLAN §2.13): Isaac's turn `text` goes to his thread's queue rather than to lane `id` now:
   * turns are queued already (`queued`), or the lane still works on his unfinished last one (contract 5's
   * "still working"). A lane operation (`/new`, `/exit`) or a slash command the lane refuses never waits.
   */
  wouldWait(id: string, text: string, images: LaneInputItem["images"], queued: boolean): boolean {
    const lane = this.lane(id);
    if (lane === undefined) return false;
    const kind = classifySlash(text, images ?? [], lane.commands()).kind;
    return kind !== "lane" && kind !== "refuse" && (queued || lane.waitsOnUser());
  }

  /** Stacking: lane `id` takes Isaac's next turn right now (the same gates as `submit`, and none of his unfinished). */
  free(id: string): boolean {
    const lane = this.lane(id);
    if (lane === undefined || !this.runnable(id) || this.switching.has(id) || this.sealedAll || this.fences.has(id) || this.withdrawn.has(id)) return false;
    return !lane.actor.getSnapshot().matches("held") && lane.free();
  }

  /** The assistant a listed session belongs to: its own child's lane, its `assistant` label, or (during a flip) the assistant whose recorded transcript it runs. */
  private assistantOf(sessionId: string): string | null {
    const own = this.ownerOf(sessionId);
    if (own !== undefined) return own.id;
    const session = this.deps.sessions().find((entry) => entry.id === sessionId);
    if (session === undefined) return null;
    if (session.kind === "assistant" && session.assistant !== undefined) return session.assistant;
    const file = this.deps.paneOf(sessionId)?.sessionFile ?? session.sessionFile;
    if (file !== undefined) for (const [id, recorded] of this.flipFiles) if (sameFile(file, recorded)) return id;
    return null;
  }

  /** A model change is not a receipt. Check the saved assignment against the connected owner before either transport writes. */
  assertModelBoundary(sessionId: string): void {
    const id = this.assistantOf(sessionId);
    if (id === null) return;
    const assigned = assignedProfile(id);
    if (assigned === undefined) return;
    const saved = this.deps.agent(id);
    const owner = this.deps.sessions().find(row => row.id === sessionId);
    if (saved?.external || saved?.profile !== assigned || owner?.kind !== "assistant" || owner.assistant !== id || owner.account?.profile !== assigned)
      throw new AckFailure({ code: "agent_cannot_respond", message: `${id}: saved profile and connected owner must both be ${assigned}. Model change held; nothing was sent.` });
    if (owner.status !== "idle" || this.deps.blocked(sessionId))
      throw new AckFailure({ code: "agent_cannot_respond", message: `${id}: owner is not at an idle boundary. Model change held; nothing was sent.` });
  }

  /**
   * The one mutation gate (Sol B1 / Astra 5). Every write addressed to an assistant's session, a
   * herdr pane's or an own child's (replies, notes, guest and canvas rows, title/model/thinking
   * changes, abort, end, ask and approval answers), is admitted here before anything is sent and
   * counted until it settles. Refused with nothing sent while that assistant is flipped or backed out,
   * while a lane-ending operation runs on it (`exclusive`), while lanes are sealed for an install
   * (own children), or once it left the registry. A flip refuses while any admitted write is still in
   * flight. Returns the release (idempotent); a session of no assistant passes, still counted by its
   * connection and transcript (`ledger`), so a flip sees a write a generic omp on the thread's file took.
   */
  admit(sessionId: string, what: string): () => void {
    const own = this.ownerOf(sessionId);
    const id = this.assistantOf(sessionId);
    if (id === null) return this.ledger(sessionId, () => undefined);
    const title = this.deps.agent(id)?.title ?? id;
    const refuse = (why: string): AckFailure =>
      new AckFailure({ code: "agent_cannot_respond", message: `${title} ${why}; nothing was sent (${what}). Try again in a minute.` });
    if (this.switching.has(id)) throw refuse("is switching over");
    const fence = this.fences.get(id);
    if (fence !== undefined) throw refuse(`is ${fence.why}`);
    if (own !== undefined) {
      if (this.sealedAll) throw refuse("is paused for an install");
      if (!this.runnable(id)) throw refuse("is no longer in the registry");
      this.withdraw(own);
      const withdrawn = this.withdrawn.get(id);
      if (withdrawn !== undefined) throw refuse(`is paused (${withdrawn}); switch it back to its terminal`);
      // Bound identity: the bridge connection this session id reaches is the lane's own child.
      if (this.deps.paneOf(sessionId)?.pid !== own.childRef?.pid) throw refuse("is not connected as its own omp");
      // Contract 6: only a primed child in `ready.*` takes a control; a starting (bound, unprimed), closing, returning or held lane takes none.
      if (!own.actor.getSnapshot().matches("ready")) throw refuse(`is ${own.state()}, not ready for it`);
    }
    this.writes.set(id, (this.writes.get(id) ?? 0) + 1);
    let released = false;
    return this.ledger(sessionId, () => {
      if (released) return;
      released = true;
      const left = (this.writes.get(id) ?? 1) - 1;
      if (left > 0) {
        this.writes.set(id, left);
        return;
      }
      this.writes.delete(id);
      for (const wake of this.drainWaiters.get(id) ?? []) wake();
      this.drainWaiters.delete(id);
    });
  }

  /** Records an admitted write by its concrete connection and the transcript that connection ran when admitted, whatever its label, until `release` (Sol B3 / Astra 2). */
  private ledger(sessionId: string, release: () => void): () => void {
    const entry = {
      sessionId,
      file: this.deps.paneOf(sessionId)?.sessionFile ?? this.deps.sessions().find((session) => session.id === sessionId)?.sessionFile ?? null,
    };
    this.sessionWrites.add(entry);
    return () => {
      this.sessionWrites.delete(entry);
      release();
    };
  }

  /** Writes admitted for `id` and not yet settled. */
  inFlight(id: string): number {
    return this.writes.get(id) ?? 0;
  }

  /** Waits (≤ `timeoutMs`) until no admitted write of `id` is in flight; false when one still is. */
  private async drained(id: string, timeoutMs: number): Promise<boolean> {
    if (this.inFlight(id) === 0) return true;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const wake = (): void => {
      resolve(true);
    };
    const waiters = this.drainWaiters.get(id) ?? new Set();
    waiters.add(wake);
    this.drainWaiters.set(id, waiters);
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.drainWaiters.get(id)?.delete(wake);
    }
  }

  /**
   * Fences `id` for a lane-ending operation (close, rollover, quiesce): new writes are refused at
   * once, then this waits for admitted ones to settle. Resolves with the fence's release, or null
   * (nothing fenced) when a transfer or another fence holds `id`, or its writes did not settle in time.
   */
  async exclusive(id: string, why: string, timeoutMs = GATE_DRAIN_MS): Promise<(() => void) | null> {
    if (this.switching.has(id) || this.fences.has(id)) return null;
    const fence = { why };
    this.fences.set(id, fence);
    const lift = (): void => {
      if (this.fences.get(id) === fence) this.fences.delete(id);
    };
    if (!(await this.drained(id, timeoutMs))) {
      lift();
      return null;
    }
    return lift;
  }

  /**
   * Lifts a fence once `lane`'s operation is over (contract 6), never when only an HTTP waiter gave up:
   * no close, launch, line admission, return or release runs, and no rollover line awaits omp's answer.
   * At once when none runs now.
   */
  private liftAfterOps(lane: Lane, lift: () => void): void {
    const running = (snapshot: SnapshotFrom<typeof laneMachine>): boolean =>
      snapshot.status === "active" &&
      (snapshot.matches("closing") ||
        snapshot.matches("starting") ||
        snapshot.matches("admitting") ||
        snapshot.matches("returning") ||
        snapshot.matches("releasing") ||
        (snapshot.matches({ ready: "unconfirmed" }) && snapshot.context.unobserved?.kind === "rollover"));
    if (!running(lane.actor.getSnapshot())) {
      lift();
      return;
    }
    void waitFor(lane.actor, (snapshot) => !running(snapshot)).then(lift, lift);
  }

  /** The own child's live session for `id`, if any. */
  sessionOf(id: string): string | null {
    return this.lane(id)?.sessionId ?? null;
  }

  /** The lane whose own child runs `sessionId`. */
  private ownerOf(sessionId: string): Lane | undefined {
    for (const lane of this.lanes.values()) if (lane.sessionId === sessionId && lane.child !== null) return lane;
    return undefined;
  }

  owns(sessionId: string): boolean {
    return this.ownerOf(sessionId) !== undefined;
  }

  record(id: string): LaneRecord | null {
    return this.lane(id)?.record() ?? null;
  }

  /**
   * The bridge's hello gate; it decides only (the lane takes an `own` session in `bound`, once the
   * bridge has bound that connection). `own`: this lane's spawned child (its first hello, carrying
   * the launch id; a reconnect; or an in-process session change inside its launch dir). `quarantine`:
   * any other hello naming a registry-managed assistant or an own child's session, and the own child
   * of a lane whose assistant left the registry. `null`: not ours (unmanaged, external and unknown
   * assistants): the bridge's own path runs unchanged. A lane's file or transcript failing to read
   * parks that hello (that lane only); it never throws into the bridge.
   */
  helloGate(facts: HelloFacts): "own" | "quarantine" | null {
    try {
      return this.decideHello(facts);
    } catch (error) {
      const lane = [...this.lanes.values()].find((entry) => entry.childRef?.pid === facts.pid) ?? this.lanes.get(facts.assistant ?? "");
      const why = `hello check failed: ${error instanceof Error ? error.message : String(error)}`;
      if (lane === undefined) {
        this.deps.log(`agent session ${facts.sessionId}: ${why}; not a managed lane's, left to the bridge`);
        return null;
      }
      return this.quarantine(lane, facts, why);
    }
  }

  private decideHello(facts: HelloFacts): "own" | "quarantine" | null {
    for (const lane of this.lanes.values()) {
      const ref = lane.childRef;
      if (ref === null || lane.child === null || !lane.child.alive()) continue;
      if (facts.pid !== ref.pid) continue;
      if (!this.runnable(lane.id)) return this.quarantine(lane, facts, "its assistant left the registry; its omp is being closed");
      // Our spawned pid. Its first hello must carry our launch id; a re-announce after an in-process
      // session change carries none (F33), so after registration only a *different* launch id disqualifies.
      if (facts.launchId !== undefined && facts.launchId !== ref.launchId) return this.quarantine(lane, facts, "own pid with another launch id");
      if (lane.sessionId === null && facts.launchId === undefined) return this.quarantine(lane, facts, "own pid's first hello carries no launch id");
      const fileOk = facts.sessionFile === undefined || under(ref.launchDir, facts.sessionFile);
      if (facts.kind !== "assistant" || facts.assistant !== lane.id || !fileOk) return this.quarantine(lane, facts, "own pid with the wrong identity");
      // A transcript already on disk must be this session's own: its header names the hello's session
      // id. One not yet written is taken as the launch's pointer and checked once it exists (`observe`).
      if (isFile(facts.sessionFile)) {
        const header = headerId(facts.sessionFile);
        if (header !== facts.sessionId) return this.quarantine(lane, facts, header === null ? "its transcript has no readable session header" : `transcript header names session ${header}`);
      }
      return "own";
    }
    // Only a lane the registry still runs claims anything: a retiring lane is no authority over other connections.
    for (const lane of this.lanes.values())
      if (lane.sessionId !== null && facts.sessionId === lane.sessionId && this.runnable(lane.id)) return this.quarantine(lane, facts, "claims the own child's session");
    if (facts.assistant === undefined || !this.runnable(facts.assistant)) return null;
    const lane = this.lane(facts.assistant);
    return lane === undefined ? null : this.quarantine(lane, facts, "claims a managed assistant");
  }

  /**
   * The bridge bound an `own` hello's connection (`helloBound`): its pid and session are set and any
   * other connection on that session is dropped or parked. Only now does the lane take the session as
   * its child's (and the launch go on to its prime), so routing by that session id reaches this child.
   */
  bound(facts: HelloFacts): void {
    for (const lane of this.lanes.values()) {
      const ref = lane.childRef;
      if (ref === null || lane.child === null || facts.pid !== ref.pid) continue;
      this.contained(lane, "hello", () => {
        lane.ownHello(facts);
      });
      return;
    }
  }

  /** Runs `work` for one lane from a shared bridge callback: a failure is that lane's (alerted once), never the bridge's. */
  private contained(lane: Lane, what: string, work: () => void): void {
    try {
      work();
      this.alerted.delete(`${lane.id} ${what}`);
    } catch (error) {
      this.alertOnce(lane.id, what, "persist_failed", `${lane.title}'s ${what} could not be recorded (${error instanceof Error ? error.message : String(error)}); its other lanes and the bridge carry on`);
    }
  }

  /** Parks a hello for `lane` (listed under `quarantined`) and raises the `quarantine` alert, deduplicated by its reason so a flood is one signal (Sol SF operator signal, Astra 1). */
  private quarantine(lane: Lane, facts: HelloFacts, why: string): "quarantine" {
    lane.quarantined.delete(facts.sessionId);
    lane.quarantined.set(facts.sessionId, { sessionId: facts.sessionId, pid: facts.pid ?? null, at: this.deps.now() });
    // Diagnostics only, so bounded: the oldest entries go first.
    for (const key of lane.quarantined.keys()) {
      if (lane.quarantined.size <= QUARANTINE_KEEP) break;
      lane.quarantined.delete(key);
    }
    this.deps.log(`assistant ${lane.id}: quarantined omp ${String(facts.pid ?? "?")} session ${facts.sessionId}: ${why} (left running, not listed)`);
    this.alert(lane.id, "quarantine", `an omp connection was parked (left running, not listed or routed): ${why}. See GET /assistant/lanes quarantined for its pid and session.`);
    return "quarantine";
  }

  /**
   * A bridge change: lanes watch their own sessions' transcripts, and the herdr-lane omps of every
   * other assistant are remembered (a flip must not take a disconnected one for absent). Each lane's
   * work is contained to that lane. Bridge rows are never an input's receipt (only omp's own answer for
   * its request id is, `Lane.frame`).
   */
  observe(change: AgentProviderChange): void {
    if (change.kind === "sessions") {
      for (const session of this.deps.sessions()) {
        if (session.kind !== "assistant" || session.assistant === undefined || this.ownerOf(session.id) !== undefined) continue;
        const facts = this.deps.paneOf(session.id);
        if (facts?.pid !== null && facts?.pid !== undefined) this.lastSeen.set(session.assistant, { pid: facts.pid, herdrPane: facts.herdrPane });
      }
      for (const lane of this.lanes.values()) {
        if (lane.sessionId === null) continue;
        this.contained(lane, "transcript", () => {
          const file = this.deps.sessions().find((session) => session.id === lane.sessionId)?.sessionFile;
          if (file !== undefined && this.ownFile(lane, file)) lane.noteFile(file);
        });
      }
      return;
    }
  }

  /**
   * A transcript the own child reports after its hello (a late status report): taken once its header
   * names the child's bound session, or while it is not written yet (the launch's pointer, checked
   * again on the next report). One naming another session is never recorded and is alerted once.
   */
  private ownFile(lane: Lane, file: string): boolean {
    if (!isFile(file)) return true;
    const header = headerId(file);
    if (header === lane.sessionId) return true;
    if (header !== null && !this.foreignFiles.has(file)) {
      this.foreignFiles.add(file);
      this.alert(lane.id, "quarantine", `its omp reported transcript ${file}, whose header names session ${header}, not its own ${lane.sessionId ?? "?"}; not recorded`);
    }
    return false;
  }

  /**
   * The registry changed (`main.ts` calls this right after taking the new registry, before the
   * threads reload). A lane whose assistant left the registry or became external keeps no authority:
   * it takes no input or write, quarantines no other connection, parks its own child's hellos, and is
   * closed and dropped once nothing of it runs. Its lane file stays (switch it back, or re-add the
   * assistant, to decide). A lane whose assistant came back before its close ended is kept.
   */
  reconcile(): void {
    for (const lane of [...this.lanes.values()]) {
      if (this.runnable(lane.id) || this.retiring.has(lane.id)) continue;
      this.retiring.add(lane.id);
      this.deps.log(`assistant ${lane.id}: left the registry (or became external) while on omp; closing its lane`);
      void this.retire(lane).finally(() => this.retiring.delete(lane.id));
    }
  }

  private async retire(lane: Lane): Promise<void> {
    for (let attempt = 0; lane.childAlive() && attempt < 3; attempt += 1) {
      const result = await this.close(lane.id);
      if (result?.ok === true || !lane.childAlive()) break;
      await sleep(1_000);
    }
    if (this.runnable(lane.id) || this.lanes.get(lane.id) !== lane) return;
    if (lane.childAlive()) {
      this.alert(lane.id, "stuck", `${lane.title} left the registry, but its omp ${String(lane.childRef?.pid ?? "?")} did not close; switch it back to stop it`);
      return;
    }
    lane.actor.stop();
    this.lanes.delete(lane.id);
    this.deps.log(`assistant ${lane.id}: lane dropped (not in the registry); its lane file stays`);
  }

  /**
   * One input for `id` (Isaac's turn, a job line, an answer follow-up). Resolves once omp admitted
   * it; rejects with `AckFailure` before anything was sent when the lane cannot take it now.
   */
  async submit(id: string, text: string, kind: "user" | "background", images?: LaneInputItem["images"]): Promise<void> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: `${id} is not a managed lane` });
    const title = lane.title;
    if (!this.runnable(id)) throw new AckFailure({ code: "agent_not_found", message: `${title} is no longer in the registry; nothing was sent` });
    if (this.switching.has(id) || this.sealedAll || this.fences.has(id))
      throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is switching over; nothing was sent. Send again in a minute.` });
    const withdrawn = this.withdrawn.get(id);
    if (withdrawn !== undefined)
      throw new AckFailure({ code: "agent_launch_failed", message: `${title} is paused (${withdrawn}); nothing was sent. Switch it back to its terminal.` });
    const snapshot = lane.actor.getSnapshot();
    if (snapshot.matches("held"))
      throw new AckFailure({ code: "agent_launch_failed", message: `${title} is paused (${snapshot.context.held ?? "held"}); nothing was sent.` });
    // The deadline, the slash classification and the wait are the lane's own (one monotonic deadline from here).
    // A phone `/exit` or `/new` closes the child: fenced like any lane-ending operation, so no control,
    // note or answer is written to the child while it closes. Its gate drain is charged to the same deadline.
    const arrived = this.deps.clock?.() ?? performance.now();
    if (kind !== "user" || classifySlash(text, images ?? [], lane.commands()).kind !== "lane") return lane.submit(text, kind, images, arrived);
    const lift = await this.exclusive(id, "closing", Math.min(GATE_DRAIN_MS, LANE_TURN_MS - LANE_ADMIT_MIN_MS));
    if (lift === null) throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is switching over or still taking a control; nothing was done. Try again in a minute.` });
    try {
      await lane.submit(text, kind, images, arrived);
    } finally {
      this.liftAfterOps(lane, lift);
    }
  }

  /** `agent.reply` and friends for an own child's session. */
  async submitTo(sessionId: string, text: string, images?: LaneInputItem["images"]): Promise<void> {
    const lane = this.ownerOf(sessionId);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: "that omp session is no longer running" });
    return this.submit(lane.id, text, "user", images);
  }

  async rpcTo(sessionId: string, command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const lane = this.ownerOf(sessionId);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: "that omp session is no longer running" });
    return lane.rpc(command);
  }

  dialogsOf(sessionId: string): OmpDialogs | null {
    return this.ownerOf(sessionId)?.dialogs ?? null;
  }

  /** The phone's command menu for an own child's session: what its slash input actually does (`lane-slash.ts` `capabilities`); null for any other session. */
  skillsOf(sessionId: string): AgentSkill[] | null {
    const lane = this.ownerOf(sessionId);
    if (lane === undefined) return null;
    return capabilities(lane.commands()).map((command) => ({
      name: command.name,
      description: command.description,
      command: `/${command.name}`,
      takesText: command.hint !== undefined,
      ...(command.hint === undefined ? {} : { hint: command.hint }),
    }));
  }

  pendingAsk(sessionId: string): AgentAsk | null {
    return this.dialogsOf(sessionId)?.pendingAsk() ?? null;
  }

  pendingApproval(sessionId: string): AgentApproval | null {
    return this.dialogsOf(sessionId)?.pendingApproval() ?? null;
  }

  /** An own child's ask answer: written now; the promise is how it settled (`omp-ui.ts`), which the caller's gate admission waits for. */
  answerAsk(sessionId: string, askId: string, results: readonly AgentAskAnswer[]): Promise<AnswerOutcome> {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that question is no longer open" });
    return dialogs.answerAsk(askId, results);
  }

  cancelAsk(sessionId: string, askId: string): Promise<AnswerOutcome> {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that question is no longer open" });
    return dialogs.cancelAsk(askId);
  }

  decideApproval(sessionId: string, approvalId: string, allow: boolean, confirmed?: ApprovalConfirmation): Promise<AnswerOutcome> {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that approval is no longer open" });
    return dialogs.decideApproval(approvalId, allow, confirmed);
  }

  /**
   * Operator close (`agent.end`, registry removal): fenced, so no control, note or answer is written to
   * the child while it closes; the fence lifts once the close is over, not when this waiter gives up.
   */
  async close(id: string): Promise<LaneResult | null> {
    const lane = this.lane(id);
    if (lane === undefined) return null;
    const opId = lane.opId("close");
    const lift = await this.exclusive(id, "closing");
    if (lift === null) return { opId, ok: false, code: "busy", message: `${lane.title} is switching over, closing, or still taking a control; try again` };
    try {
      return await lane.op({ type: "lane.close", opId }, opId, LANE_OP_MS);
    } finally {
      this.liftAfterOps(lane, lift);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const lane = this.ownerOf(sessionId);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: "that omp session is no longer running" });
    const result = await this.close(lane.id);
    if (result !== null && !result.ok) throw new AckFailure({ code: "agent_cannot_respond", message: result.message });
  }

  /**
   * `POST /assistant/rollover {agent, since, deadlineMs}` (C2): `since` is the job's window start (the
   * window's identity), `deadlineMs` its remaining budget, counted on the host's monotonic clock from
   * here; the gate drain is charged to it too. The answer comes by then: `rolled`, `pending`, `failed`,
   * `fresh`, `busy`, `held` or `not_managed`. Contract 6: a same-window call while the op runs, or after
   * it, only reads (`Lane.rolloverStatus`: no fence, no second op); a started op keeps its fence until
   * the op is over (old child closed, new child primed, the line's admission known), not until `pending`.
   */
  async rollover(id: string, since: number, deadlineMs = LANE_OP_MS): Promise<{ result: string; detail?: string }> {
    const clock = (): number => this.deps.clock?.() ?? performance.now();
    const deadline = clock() + deadlineMs;
    const lane = this.lane(id);
    if (lane === undefined) return { result: "not_managed" };
    const withdrawn = this.withdrawn.get(id);
    if (withdrawn !== undefined) return { result: "held", detail: `${withdrawn}; nothing was done` };
    const window = new Date(since).toISOString();
    const known = lane.rolloverStatus(window, deadline);
    if (known !== null) return known;
    // L2: mutation gate wraps the op (no control, note or answer is written while the old child closes or the new one starts).
    const lift = await this.exclusive(id, "rolling over", Math.max(0, Math.min(GATE_DRAIN_MS, deadline - clock())));
    if (lift === null) return { result: "busy", detail: `${lane.title} is switching over or still taking a control; nothing changed` };
    const started = lane.startRollover(window, deadline);
    if (!("answer" in started)) {
      lift();
      return started;
    }
    this.liftAfterOps(lane, lift);
    return started.answer;
  }

  /**
   * `assistant lane --backend omp`. Takes the transfer lock (C3) and seals the assistant (its herdr
   * path takes no turn, line, start, write or session control meanwhile), then closes exactly the
   * pane that runs the thread's recorded transcript, verified by its omp pid in herdr's own process
   * list, through herdr only, and writes the lane file once that omp has disconnected and its process
   * is gone. With no pane listed, absence must be positive: no disconnected omp of it still runs and
   * every omp pane herdr knows is connected to Relay. Everything seen is checked again after each
   * wait and right before the close. Anything else is refused with nothing done, or, once the close
   * was asked for, reported as `failed`/`unknown`, never flipped.
   */
  async flip(id: string): Promise<{ result: string; detail?: string }> {
    const agent = this.deps.agent(id);
    if (agent === undefined || agent.external === true)
      throw new AckFailure({ code: "invalid_command", message: `${id} is not an assistant the host can run` });
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(this.deps.childEnvPath, "utf8"));
    } catch {
      throw new AckFailure({ code: "agent_launch_failed", message: `child-env.json unreadable at ${this.deps.childEnvPath}` });
    }
    const parsed = parseChildEnv(json);
    if (!parsed.ok) throw new AckFailure({ code: "agent_launch_failed", message: `child-env.json ${parsed.reason}` });
    if (!parsed.config.lanes.includes(id))
      throw new AckFailure({ code: "invalid_command", message: `${id} is not enabled for omp lanes on this host (child-env.json lanes: ${parsed.config.lanes.join(", ") || "none"}); nothing changed` });
    // Runtime pin and a nonempty prime, before anything irreversible (R: `preflightLane`).
    const checked = await preflightLane(parsed.config, id, primePath(this.deps.agentHome, id), this.deps.preflightDeps, this.deps.readSecrets);
    if (!checked.ok) throw new AckFailure({ code: "agent_launch_failed", message: `${checked.reason}; nothing changed` });
    // From here to `switching.add` nothing awaits: an install seal, another transfer or the job's lock seen here holds for the whole flip.
    if (this.store.exists(id)) throw new AckFailure({ code: "invalid_command", message: `${id} already runs on omp` });
    if (this.switching.has(id) || this.fences.has(id)) throw new AckFailure({ code: "invalid_command", message: `${id} is already switching` });
    if (this.sealedAll) throw new AckFailure({ code: "invalid_command", message: "lanes are sealed for an install; flip after it" });
    let lock: TransferLock;
    try {
      lock = takeTransferLock(this.deps.assistantsDir, id, "host-flip", this.deps.now);
    } catch (error) {
      return { result: "refused", detail: `could not take ${id}'s transfer lock (${error instanceof Error ? error.message : String(error)}); nothing changed` };
    }
    if (!lock.ok) return { result: "busy", detail: `${agent.title}'s transfer lock is held (${lock.by}); nothing changed` };
    this.switching.add(id);
    try {
      // C2: a lane that ran on omp before must have nothing of it still running before it is published again.
      const unproven = await this.proveGone(id);
      if (unproven !== null) return { result: "refused", detail: `${unproven}; nothing changed` };
      return await this.flipHeld(id, agent.title);
    } finally {
      this.switching.delete(id);
      this.flipFiles.delete(id);
      lock.release();
    }
  }

  /**
   * The flip under the transfer lock and seal (`flip`). Absence is positive (Sol B3 / Astra 2): every
   * write admitted on a connection that claims the thread or ran its recorded transcript (labelled or
   * not) must have settled; the herdr record is read again before the close and before publication;
   * a claimant labelled as another assistant is never closed; and no live omp other than the pane it
   * closes may hold the recorded transcript's omp session lease, none at all once that pane is gone.
   */
  private async flipHeld(id: string, title: string): Promise<{ result: string; detail?: string }> {
    const nothing = "nothing changed";
    const herdr = herdrStore(this.deps.assistantsDir, id).load();
    const recorded = herdr?.sessionFile;
    if (recorded !== undefined) this.flipFiles.set(id, recorded);
    // Every omp that claims it: labelled as it, or running its recorded transcript under any label.
    const claimants = (): AgentSession[] =>
      this.deps.sessions().filter((session) => {
        if (session.status === "ended") return false;
        if (session.kind === "assistant" && session.assistant === id) return true;
        const file = this.deps.paneOf(session.id)?.sessionFile ?? session.sessionFile;
        return recorded !== undefined && file !== undefined && sameFile(file, recorded);
      });
    // Sealed, so nothing new is admitted; anything admitted before must have settled: its counted writes,
    // and any write on a connection that claims it or ran its recorded transcript, whatever its label.
    const inFlight = (): string | null => {
      if (this.inFlight(id) > 0) return "a message, note or control to it is still being written";
      const claiming = new Set(claimants().map((session) => session.id));
      for (const write of this.sessionWrites)
        if (claiming.has(write.sessionId) || (recorded !== undefined && write.file !== null && sameFile(write.file, recorded)))
          return `a message, note or control to omp session ${write.sessionId}, on its transcript, is still being written`;
      return this.deps.legacyBusy(id) ? "a start, a message or a close of it is in flight" : null;
    };
    // The herdr record as it is now, not as the flip found it.
    const replaced = (): string | null => {
      const now = herdrStore(this.deps.assistantsDir, id).load()?.sessionFile;
      return now === recorded ? null : `${title}'s herdr record changed while the host was checking (now ${now ?? "no transcript"}, was ${recorded ?? "no transcript"})`;
    };
    // Positive owner (r8 §8 lease row): before the close, the pane's own omp `pid` must be seen holding the recorded
    // transcript's session lease in this host's state root, and no other process may hold that lease or have the
    // transcript open for writing. No holder seen is no proof (an older omp takes no lease; one with another HOME or
    // state dir leases elsewhere), and anything that cannot be inspected refuses. Nothing recorded: no transcript to hold.
    const inspect = async (): Promise<readonly SessionHolder[] | string> => {
      if (recorded === undefined) return [];
      try {
        const holders = await this.leaseHolders(recorded);
        return holders ?? `${title}'s recorded transcript ${recorded} does not exist, so no omp can be seen holding it`;
      } catch (error) {
        return `whether an omp still writes ${title}'s transcript could not be checked (${errorText(error)})`;
      }
    };
    const others = (holders: readonly SessionHolder[], except: number | null): string | null => {
      const rest = holders.filter((holder) => holder.pid !== except);
      if (rest.length === 0) return null;
      const what = rest.map((holder) => `omp ${String(holder.pid)} ${holder.lease ? "holds the session lease of" : "has open for writing"}`).join(" and ");
      return `${what} ${title}'s transcript ${recorded ?? ""}, and is not the pane the host closes`;
    };
    const knownHolder = async (pid: number | null): Promise<string | null> => {
      if (recorded === undefined) return null;
      const holders = await inspect();
      if (typeof holders === "string") return holders;
      const extra = others(holders, pid);
      if (extra !== null) return extra;
      if (pid === null)
        return `no live pane of ${title} is seen holding its transcript's session lease, so an omp writing it outside this host's view (an older omp, or one with another HOME) cannot be ruled out; open ${title}'s terminal (herdr) and flip again`;
      if (!holders.some((holder) => holder.pid === pid && holder.lease))
        return `omp ${String(pid)}, the pane the host would close, is not seen holding the session lease of ${title}'s transcript ${recorded} in this host's state root (an older omp takes none; one with another HOME or state dir leases elsewhere)`;
      return null;
    };
    // After the close: nothing holds the lease or writes the transcript any more.
    const noHolder = async (): Promise<string | null> => {
      const holders = await inspect();
      return typeof holders === "string" ? holders : others(holders, null);
    };
    const busy = inFlight();
    if (busy !== null) return { result: "busy", detail: `${title}: ${busy}; ${nothing}` };
    // omps that outlived a host restart reconnect within the bridge's grace: until then a listing proves nothing.
    await Promise.race([this.deps.reconnected(), sleep(FLIP_RECONNECT_MS)]);
    const first = claimants();
    if (first.length > 1)
      return { result: "refused", detail: `${String(first.length)} sessions claim ${title} (${first.map((pane) => pane.id).join(", ")}); ${nothing}` };
    const pane = first[0];
    let closed: string;
    if (pane === undefined) {
      const held = (await this.heldByUnlisted(id, title)) ?? (await knownHolder(null));
      if (held !== null) return { result: "refused", detail: `${held}; ${nothing}` };
      // Checked again after the waits: nothing may have appeared, been admitted or rewritten meanwhile.
      const appeared = claimants();
      if (appeared.length > 0) return { result: "refused", detail: `omp session ${appeared.map((s) => s.id).join(", ")} claimed ${title} while the host was checking; ${nothing}` };
      const late = inFlight();
      if (late !== null) return { result: "busy", detail: `${title}: ${late}; ${nothing}` };
      const changed = replaced();
      if (changed !== null) return { result: "refused", detail: `${changed}; ${nothing}` };
      closed = "nothing to hold (no transcript in its herdr record), none listed, none disconnected";
    } else {
      // The one claimant as it stands now: idle, unblocked, labelled as this assistant or not at all, a herdr pane with a known pid on the recorded transcript, which the herdr record still names.
      const look = (): { readonly pid: number; readonly herdrPane: string } | { readonly result: string; readonly detail: string } => {
        const now = claimants();
        if (!this.runnable(id)) return { result: "refused", detail: `${title} left the registry while the host was checking; ${nothing}` };
        if (now.length !== 1 || now[0]?.id !== pane.id)
          return { result: "refused", detail: `the sessions claiming ${title} changed while the host was checking (now ${now.map((s) => s.id).join(", ") || "none"}, was ${pane.id}); ${nothing}` };
        const session = now[0];
        if (session.kind === "assistant" && session.assistant !== undefined && session.assistant !== id)
          return { result: "refused", detail: `session ${session.id} runs ${title}'s recorded transcript but is ${session.assistant}'s; its pane is not closed; ${nothing}` };
        const changed = replaced();
        if (changed !== null) return { result: "refused", detail: `${changed}; ${nothing}` };
        if (session.status !== "idle" || this.deps.blocked(session.id) || (session.backgroundJobs?.length ?? 0) > 0)
          return { result: "busy", detail: `the running ${title} is ${session.status === "idle" ? "waiting on Isaac or running background jobs" : session.status}; ${nothing}` };
        const pending = inFlight();
        if (pending !== null) return { result: "busy", detail: `${title}: ${pending}; ${nothing}` };
        const facts = this.deps.paneOf(session.id);
        if (facts === null || facts.pid === null || facts.herdrPane === null)
          return { result: "refused", detail: `session ${session.id} is not a herdr pane with a known omp pid; ${nothing}` };
        if (recorded === undefined || facts.sessionFile === null || !sameFile(facts.sessionFile, recorded))
          return { result: "refused", detail: `session ${session.id} runs ${facts.sessionFile ?? "no reported transcript"}, not ${title}'s recorded ${recorded ?? "(none)"}; ${nothing}` };
        return { pid: facts.pid, herdrPane: facts.herdrPane };
      };
      const before = look();
      if ("result" in before) return before;
      let pids: readonly number[];
      try {
        pids = await this.deps.paneProcesses(before.herdrPane);
      } catch (error) {
        return { result: "refused", detail: `herdr could not list pane ${before.herdrPane}'s processes (${error instanceof Error ? error.message : String(error)}); ${nothing}` };
      }
      if (!pids.includes(before.pid))
        return { result: "refused", detail: `herdr pane ${before.herdrPane} does not run omp ${String(before.pid)} (it runs ${pids.join(", ") || "nothing"}); ${nothing}` };
      // An omp no session lists (a disconnected generic one) may write the same transcript: only the pane's own omp may hold its lease.
      const other = await knownHolder(before.pid);
      if (other !== null) return { result: "refused", detail: `${other}; ${nothing}` };
      // Right before the close: everything seen before the waits still holds (same claimant, omp, pane, file and record; idle; nothing admitted).
      const after = look();
      if ("result" in after) return after;
      if (after.pid !== before.pid || after.herdrPane !== before.herdrPane)
        return { result: "refused", detail: `session ${pane.id} moved from omp ${String(before.pid)} in pane ${before.herdrPane} to omp ${String(after.pid)} in pane ${after.herdrPane} while the host was checking; ${nothing}` };
      // One clock from the close request: herdr's own (bounded) answer counts against it.
      const until = this.deps.now() + FLIP_PANE_MS;
      let asked: "closed" | "unknown";
      try {
        asked = await this.deps.closePane(before.herdrPane);
      } catch (error) {
        return {
          result: "failed",
          detail: `herdr did not close pane ${before.herdrPane} (${error instanceof Error ? error.message : String(error)}); the pane may still run; not flipped`,
        };
      }
      const unanswered = asked === "unknown" ? " (herdr never answered the close)" : "";
      // Positive exit: the omp's connection is gone and its process is gone.
      while (this.deps.paneOf(pane.id) !== null || pidAlive(before.pid)) {
        if (this.deps.now() > until) {
          const detail = `asked herdr to close pane ${before.herdrPane}${unanswered}; after ${String(FLIP_PANE_MS / 1000)} s omp ${String(before.pid)} ${pidAlive(before.pid) ? "still runs" : "is gone but still connected"}; not flipped. Check \`herdr pane list\` before trying again.`;
          this.alert(id, "stuck", detail);
          return { result: "unknown", detail };
        }
        await sleep(100);
      }
      closed = `pane ${before.herdrPane} (session ${pane.id}, omp ${String(before.pid)}) closed and gone${unanswered}`;
    }
    const failed = pane === undefined ? "refused" : "failed";
    // Publication: nothing holds the transcript's lease any more, then (no await from here to the write) still a
    // registry assistant, the same herdr record, and nothing claims it now.
    const lingering = await noHolder();
    if (lingering !== null) {
      const detail = `${lingering} after ${closed}; not flipped`;
      this.alert(id, "held", detail);
      return { result: failed, detail };
    }
    if (!this.runnable(id)) return { result: failed, detail: `${title} left the registry during the flip (${closed}); not flipped` };
    const successors = claimants();
    if (successors.length > 0) {
      const detail = `omp session ${successors.map((s) => s.id).join(", ")} claimed ${title} during the flip (${closed}); not flipped`;
      this.alert(id, "held", detail);
      return { result: "failed", detail };
    }
    const fresh = herdrStore(this.deps.assistantsDir, id).load();
    if (fresh?.sessionFile !== recorded) {
      const detail = `${replaced() ?? `${title}'s herdr record changed while the host was checking`} (${closed}); not flipped`;
      this.alert(id, "held", detail);
      return { result: failed, detail };
    }
    // C1: the ledger lists it before its lane file is first published; a lane file that cannot be written takes the entry back.
    try {
      setOwned(this.deps.assistantsDir, id, true, new Date(this.deps.now()));
      try {
        this.store.write(id, laneFromHerdr(fresh));
      } catch (error) {
        try {
          setOwned(this.deps.assistantsDir, id, false, new Date(this.deps.now()));
        } catch (undo) {
          throw new Error(`${errorText(error)}; and ${OWNED_LEDGER} still lists it (${errorText(undo)}), so a restart holds it`);
        }
        throw error;
      }
    } catch (error) {
      const detail = `${closed}, then ${id}.lane.json could not be written (${errorText(error)}); ${title} stays on its terminal (herdr) and its next turn opens a fresh pane. Not flipped.`;
      this.alert(id, "publication_failed", detail);
      return { result: "failed", detail };
    }
    this.load(id);
    this.deps.log(`assistant ${id}: flipped to omp (lane file written; ${closed})`);
    return { result: "flipped", detail: closed };
  }

  /**
   * Who holds the omp session lease of transcript `file` (by its header's session id) or has it open
   * for writing; null when the file does not exist (ENOENT). Rejects when it cannot tell: a transcript
   * that cannot be inspected, no readable header, a lease that cannot be inspected.
   */
  private async leaseHolders(file: string): Promise<readonly SessionHolder[] | null> {
    try {
      if (!statSync(file).isFile()) throw new Error(`${file} is not a regular file`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const session = headerId(file);
    if (session === null) throw new Error(`${file} has no readable session header`);
    return this.deps.sessionHolders(session, file);
  }

  /**
   * Why an omp no session lists may still hold `id`'s thread, or null when none can: the last omp seen
   * for it is disconnected but still runs (a reconnect gap), or herdr has an omp pane no live
   * connection accounts for. Zero listed claimants alone is not absence.
   */
  private async heldByUnlisted(id: string, title: string): Promise<string | null> {
    const seen = this.lastSeen.get(id);
    if (seen !== undefined && pidAlive(seen.pid))
      return `${title}'s omp ${String(seen.pid)}${seen.herdrPane === null ? "" : ` (herdr pane ${seen.herdrPane})`} is not connected to Relay but still runs (a reconnect gap)`;
    let panes: readonly { readonly paneId: string; readonly agent: string }[];
    try {
      panes = await this.deps.herdrPanes();
    } catch (error) {
      return `herdr could not list its panes (${error instanceof Error ? error.message : String(error)}), so an omp holding ${title}'s transcript can't be ruled out`;
    }
    const connected = new Set(this.deps.sessions().flatMap((session) => this.deps.paneOf(session.id)?.herdrPane ?? []));
    const loose = panes.filter((entry) => entry.agent === "omp" && !connected.has(entry.paneId)).map((entry) => entry.paneId);
    if (loose.length > 0)
      return `herdr pane${loose.length === 1 ? "" : "s"} ${loose.join(", ")} run${loose.length === 1 ? "s" : ""} omp not connected to Relay; ${loose.length === 1 ? "it" : "one"} could hold ${title}'s transcript`;
    return null;
  }

  /**
   * `assistant lane --backend herdr [--force]`: from any lane state, back to a fresh herdr pane, once
   * no process of the lane runs. Under the transfer lock (C3) and the seal, after every write the
   * gate admitted has settled. The lock and the seal last until the hand-back itself ends (its last
   * durable write, or its failure), never only until this answer (contract 6): past
   * `BACKOUT_ANSWER_MS` the answer is `pending` and the hand-back goes on under both.
   */
  async backout(id: string, force: boolean): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "invalid_command", message: `${id} is not on omp` });
    if (this.switching.has(id)) return { result: "busy", detail: `${lane.title} is already switching; nothing changed` };
    let lock: TransferLock;
    try {
      lock = takeTransferLock(this.deps.assistantsDir, id, "host-backout", this.deps.now);
    } catch (error) {
      return { result: "failed", detail: `could not take ${id}'s transfer lock (${error instanceof Error ? error.message : String(error)}); nothing changed` };
    }
    if (!lock.ok) return { result: "busy", detail: `${lane.title}'s transfer lock is held (${lock.by}); nothing changed` };
    this.switching.add(id);
    const handBack = this.handBack(lane, force).finally(() => {
      this.switching.delete(id);
      lock.release();
      // Back on herdr (or still on omp): either way the thread's queued turns may go on now that no switch runs.
      this.deps.changed(id);
    });
    const stop = new AbortController();
    const answer = await Promise.race([handBack, sleep(this.deps.backoutAnswerMs ?? BACKOUT_ANSWER_MS, null, { signal: stop.signal, ref: false }).catch(() => null)]);
    stop.abort();
    return (
      answer ?? {
        result: "pending",
        detail: `${lane.title}'s switch back is still running (${lane.state()}); it keeps the transfer lock until it ends. See GET /assistant/lanes.`,
      }
    );
  }

  /** The backout under the transfer lock and seal (`backout`): resolves only once the lane's hand-back reached its end. */
  private async handBack(lane: Lane, force: boolean): Promise<{ result: string; detail?: string }> {
    const id = lane.id;
    if (!(await this.drained(id, GATE_DRAIN_MS))) return { result: "busy", detail: `a control, note or answer to ${lane.title} is still being written; nothing changed` };
    // A close or an input write already running ends within its own bound (ladder ≤ 13 s, admission ≤ 20 s):
    // backout follows it instead of interrupting a write it cannot take back.
    const busy = (snapshot: SnapshotFrom<typeof laneMachine>): boolean =>
      snapshot.matches("closing") || snapshot.matches("admitting") || snapshot.matches({ ready: "delivering" });
    if (busy(lane.actor.getSnapshot())) await waitFor(lane.actor, (snapshot) => !busy(snapshot), { timeout: LANE_OP_MS }).catch(() => undefined);
    const opId = lane.opId("backout");
    // No timeout: the hand-back's own steps are each bounded (join, stop ladder, seed), and its end is what releases the lock.
    const result = await lane.op({ type: "lane.backout", opId, force }, opId, Number.POSITIVE_INFINITY);
    if (result.ok) {
      lane.actor.stop();
      this.lanes.delete(id);
      this.withdrawn.delete(id);
      // C1: removed only now, after the herdr record and the tombstone are durable.
      this.disown(id);
      return { result: "returned", detail: result.value };
    }
    return { result: result.code === "busy" ? "busy" : "failed", detail: result.message };
  }

  /** Clears `held` (operator); refused while any child of the lane still runs, or anything it ever started is not proven gone (C2). */
  async release(id: string): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "invalid_command", message: `${id} is not on omp` });
    if (lane.childAlive()) return { result: "refused", detail: `${lane.title}'s omp still runs; back it out instead` };
    // C1 / r9 D3: unless child-env.json names it, backout is the only way out; an eligible lane the ledger does not list yet is recorded first.
    const gate = this.eligibility(id);
    if (gate.kind === "excluded")
      return { result: "refused", detail: `child-env.json lanes does not name ${id}; switch ${lane.title} back to its terminal instead (assistant lane --backend herdr)` };
    if (gate.kind === "unknown")
      return {
        result: "refused",
        detail: `${gate.reason}, so it cannot say whether lanes names ${id}; fix it and release again, or switch ${lane.title} back to its terminal (assistant lane --backend herdr)`,
      };
    const unproven = await this.proveGone(id);
    if (unproven !== null) return { result: "refused", detail: unproven };
    try {
      setOwned(this.deps.assistantsDir, id, true, new Date(this.deps.now()));
    } catch (error) {
      return { result: "refused", detail: `${lane.title}'s ownership could not be recorded in ${OWNED_LEDGER} (${errorText(error)}); still held` };
    }
    this.withdrawn.delete(id);
    const opId = lane.opId("release");
    const result = await lane.op({ type: "lane.release", opId }, opId, LANE_OP_MS);
    return result.ok ? { result: result.value } : { result: "refused", detail: result.message };
  }

  /**
   * D1 operator clearance (`POST /assistant/lane/procs-checked`): for a held lane with no own child alive,
   * accepted only when its proof refuses for entries that each have a birth record, and (r10 E3) its listing
   * names nothing unkept: no recorded leader alive, nothing left in a leader's group, no stray at the lane tag (a
   * seen stop, not an attestation). r14: `keep` leaves processes the operator found positively not the lane's work
   * running and recorded, so a Polaris-only backout completes beside them; r15: each named as the instance the
   * operator inspected (`<pid>@<kernel birth>`, Sol r15), and `stale` recovers an entry whose recorded leader's pid
   * and start second another process holds, unresolved by any kernel birth (Astra r15), leaving it running. Those
   * entries are marked `ended` (`attestedAt`). A refusal names what still runs, for the operator to stop or keep.
   * Never signals. The lane stays held until a release or backout.
   */
  async procsChecked(id: string, call?: Clearance): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "invalid_command", message: `${id} is not on omp` });
    if (lane.childAlive()) return { result: "refused", detail: `${lane.title}'s omp still runs; back it out instead` };
    if (lane.actor.getSnapshot().context.held === null) return { result: "refused", detail: `${lane.title} is not held; nothing to clear` };
    // r10 E2: the clearance looks at the lane's processes: only with positive ownership.
    const denied = this.processAuthority(id);
    if (denied !== null) return { result: "refused", detail: `no positive ownership (${denied}); nothing was looked at or signalled` };
    const out = await this.procs.attest(id, call);
    if (!out.ok) return { result: "refused", detail: out.reason };
    const listed = (list: readonly Orphan[]): string => list.map((one) => `${String(one.pid)} (${one.command}, started ${one.start}, ${one.instance ?? "?"})`).join(", ");
    const kept = listed(out.kept);
    const stale = listed(out.stale);
    const extra = `${stale === "" ? "" : `; taken as not its recorded process (--stale), left running: ${stale}`}${kept === "" ? "" : `; kept running, recorded as not its work: ${kept}`}`;
    this.deps.log(`assistant ${id}: the operator's check cleared ${out.attested.join(", ")}: no lane work left in the listing (nothing signalled)${extra}${extra === "" ? "" : ` (${call?.reason ?? ""})`}`);
    return {
      result: "checked",
      detail: `${out.attested.length === 1 ? "entry" : "entries"} ${out.attested.join(", ")} recorded as ended: no process of the lane is left (none in its groups, none at the lane tag outside a live tree)${extra}. Release or switch ${lane.title} back next.`,
    };
  }

  /**
   * Install: seal (no new input, write or flip) before looking at any lane, then a quiet clean close
   * of each, fenced like any lane-ending operation; any refusal unseals all. A flip, backout or close
   * already running could commit after the lanes were looked at, so it refuses the install instead.
   */
  async quiesce(): Promise<{ result: "sealed" | "refused"; lanes: Record<string, string> }> {
    this.sealedAll = true;
    const running = [...new Set([...this.switching, ...this.fences.keys()])];
    if (running.length > 0) {
      await this.unquiesce();
      return { result: "refused", lanes: Object.fromEntries(running.map((id) => [id, "busy: a flip, backout, close or rollover of it is running"])) };
    }
    const out: Record<string, string> = {};
    const lanes = [...this.lanes.values()];
    const results = await Promise.all(
      lanes.map(async (lane) => {
        const lift = await this.exclusive(lane.id, "pausing for an install");
        if (lift === null) {
          out[lane.id] = "busy: a control, note or answer to it is still being written, or a transfer started";
          return false;
        }
        try {
          const opId = lane.opId("quiesce");
          const result = await lane.op({ type: "lane.quiesce", opId }, opId, LANE_OP_MS);
          out[lane.id] = result.ok ? result.value : `${result.code}: ${result.message}`;
          return result.ok;
        } finally {
          this.liftAfterOps(lane, lift);
        }
      }),
    );
    if (results.every(Boolean)) return { result: "sealed", lanes: out };
    await this.unquiesce();
    return { result: "refused", lanes: out };
  }

  async unquiesce(): Promise<void> {
    this.sealedAll = false;
    for (const lane of this.lanes.values()) {
      if (!lane.actor.getSnapshot().matches("sealed")) continue;
      const opId = lane.opId("unseal");
      await lane.op({ type: "quiesce.cancel", opId }, opId, LANE_OP_MS);
    }
  }

  /**
   * Shutdown's first step: every launch in flight is cancelled (its seed killed and joined, a child it
   * spawned force-closed), EOF to every own child, then, for any child still running after
   * `SHUTDOWN_MS`, the force ladder (SIGTERM now, SIGKILL after): no child refusing EOF and no seed
   * outlives the host (Sol SF). Bounded by `SHUTDOWN_MS` plus the ladder's SIGTERM and SIGKILL waits.
   */
  async shutdown(): Promise<void> {
    this.sealedAll = true;
    const lanes = [...this.lanes.values()];
    const launches = lanes.flatMap((lane) => lane.stopLaunch("the host is shutting down") ?? []);
    const children = lanes.flatMap((lane) => (lane.child === null ? [] : [{ lane, child: lane.child }]));
    await Promise.race([Promise.allSettled(children.map(({ lane, child }) => lane.stopChild(child, "operator"))), sleep(SHUTDOWN_MS)]);
    const refusing = children.filter(({ child }) => child.alive());
    if (refusing.length > 0) {
      this.deps.log(`managed lanes: ${String(refusing.length)} omp child(ren) still running after EOF; stopping them (SIGTERM, then SIGKILL)`);
      await Promise.allSettled(refusing.map(({ lane, child }) => lane.stopChild(child, "force")));
    }
    await Promise.allSettled(launches);
  }

  listing(): LaneListing[] {
    // The files on disk and the lanes alive in memory: a lane whose file vanished is listed (and its file rewritten) as long as it lives.
    return [...new Set([...this.store.ids(), ...this.lanes.keys()])].flatMap((id) => {
      const lane = this.lane(id);
      if (lane === undefined) return [];
      const snapshot = lane.actor.getSnapshot();
      const ref = lane.childRef;
      return [
        {
          agent: id,
          state: lane.state(),
          held: snapshot.context.held,
          owner: ref === null ? null : { ...ref, sessionId: lane.sessionId },
          unobserved: snapshot.context.unobserved?.text.slice(0, 120) ?? null,
          openDialogs: lane.dialogs?.openCount() ?? 0,
          lastClose: snapshot.context.lastClose,
          lastRollover: lane.record()?.lastRollover ?? null,
          record: lane.record(),
          quarantined: [...lane.quarantined.values()],
        },
      ];
    });
  }

  /** The operator alert (C6): `alerts.jsonl`, an error row in the lane's thread, the log. Never throws. */
  alert(id: string, kind: LaneAlertKind, detail: string): void {
    laneAlert(
      {
        assistantsDir: this.deps.assistantsDir,
        row: this.deps.row,
        log: this.deps.log,
        now: this.deps.now,
        title: (agent) => this.deps.agent(agent)?.title ?? agent,
        recent: this.recentAlerts,
      },
      id,
      kind,
      detail,
    );
  }
}
