// The omp AgentProvider: a unix-socket server that every interactive omp session connects to
// via apps/linux/omp-extension/relay-bridge.ts. One connection == one session; the connection
// dropping is the session ending. Frames are JSONL both ways.
//
//   extension -> host   hello (full session info) | status | messages { append } | message.update { id, text, streaming } |
//                       result { id, ok, error?, value? } | gate.status { gate } |
//                       approval.request { id, toolName, command, reason? } | approval.resolved { id }
//   host -> extension   conversation { id } | reply { id, text, submit, images? } | note { id, text } |
//                       options { id } | image { id, imageId } | configure { id, ...change } | abort { id } |
//                       end { id } | gate { id, action, target?, reason?, photo? } | approval { id, approvalId, allow } |
//                       canvas { id, content, details } (a live canvas row: `relay-canvas` custom message) |
//                       guest { id, content, details } (another assistant in the chat: `relay-guest` custom message)
//
// Sessions are validated with zod at this boundary: a misbehaving extension version can only
// produce a logged parse error, never a malformed frame on the phone's WebSocket.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Socket, SocketHandler } from "bun";
import {
  AgentAccount,
  AgentMessage,
  AgentAskQuestion,
  AgentBackgroundJob,
  AgentGoal,
  type AgentApproval,
  type ApprovalConfirmation,
  AgentImage,
  AgentOptions,
  AgentSession,
  AgentStatus,
  GateStatus,
  type AgentAsk,
  type AgentAskAnswer,
  type AgentImage as AgentImageT,
  type AgentSession as AgentSessionT,
  type CanvasEntry as CanvasEntryT,
  type GuestEntry as GuestEntryT,
  type AgentMessage as AgentMessageT,
  type AgentOptions as AgentOptionsT,
  type GateStatus as GateStatusT,
} from "@relay/protocol";
import { z } from "zod";
import {
  AckFailure,
  type AgentConfigChange,
  type AgentProvider,
  type AgentProviderChange,
  type GateCommand,
} from "../seams";
import { destructivePattern } from "./destructive";
import { closeHerdrPane, launchInHerdr, type LaunchOptions } from "./herdr";

const StatusFrame = z.object({
  t: z.literal("status"),
  status: AgentStatus,
  statusDetail: z.string().optional(),
  lastActivity: z.string(),
  lastActivityAt: z.number().finite(),
  title: z.string().min(1).optional(),
  model: z.string().optional(),
  modelVendor: z.string().optional(),
  thinkingLevel: z.string().optional(),
  contextUsed: z.number().min(0).max(1).optional(),
  account: AgentAccount.optional(),
  /** A mirrored subagent stops taking replies when it finishes; top-level sessions never send it. */
  canRespond: z.boolean().optional(),
  /** The transcript on disk, once omp has one; the assistant service keeps it to resume the thread. */
  sessionFile: z.string().min(1).optional(),
  /** Running and just-ended async jobs; absent when there are none. Every status carries the current list. */
  backgroundJobs: z.array(AgentBackgroundJob).optional(),
  /** Set while a handoff or compaction summarizes the session; absent otherwise. */
  handingOff: z.boolean().optional(),
  /** The session's goal while active or paused; absent when it has none. Every status carries the current one. */
  goal: AgentGoal.optional(),
});

const Inbound = z.discriminatedUnion("t", [
  z
    .object({ t: z.literal("hello") })
    .merge(AgentSession.omit({ id: true }))
    .extend({
      sessionId: z.string().min(1),
      sessionFile: z.string().min(1).optional(),
      launchId: z.string().min(1).optional(),
      /** The omp process; absent from extensions that predate it. Two connections for one session with different pids are two omps on one transcript. */
      pid: z.number().int().positive().optional(),
      /** The herdr pane omp runs in (`HERDR_PANE_ID`), when it runs in one: closing it ends that omp. */
      herdrPane: z.string().min(1).optional(),
    }),
  StatusFrame,
  z.object({ t: z.literal("messages"), append: z.array(AgentMessage).min(1) }),
  z.object({
    t: z.literal("message.update"),
    id: z.string().min(1),
    text: z.string(),
    streaming: z.boolean(),
  }),
  z.object({
    t: z.literal("result"),
    id: z.string().min(1),
    ok: z.boolean(),
    error: z.string().optional(),
    value: z.unknown().optional(),
  }),
  z.object({
    t: z.literal("ask.request"),
    id: z.string().min(1),
    questions: z.array(AgentAskQuestion).min(1),
  }),
  /** `answered` is absent from extensions older than the open asks. */
  z.object({
    t: z.literal("ask.resolved"),
    id: z.string().min(1),
    answered: z.boolean().optional(),
  }),
  /** omp is blocked on a tool approval; `command` is its approval prompt's detail lines, verbatim. */
  z.object({
    t: z.literal("approval.request"),
    id: z.string().min(1),
    toolName: z.string().min(1),
    command: z.string(),
    reason: z.string().optional(),
  }),
  z.object({ t: z.literal("approval.resolved"), id: z.string().min(1) }),
  /** Each top-level session polls the gate CLI and reports what it read; `null` when the CLI is missing or failing. */
  z.object({ t: z.literal("gate.status"), gate: GateStatus.nullable() }),
]);
type Inbound = z.infer<typeof Inbound>;

type RequestKind =
  | "conversation"
  | "reply"
  | "note"
  | "options"
  | "image"
  | "configure"
  | "abort"
  | "end"
  | "ask"
  | "approval"
  | "gate"
  | "canvas"
  | "guest";

/** The error code a rejected request maps to; the extension's message is passed through. */
const failureCode: Record<RequestKind, AckFailure["error"]["code"]> = {
  conversation: "internal",
  reply: "agent_cannot_respond",
  note: "agent_cannot_respond",
  options: "internal",
  image: "internal",
  configure: "agent_configure_failed",
  abort: "internal",
  end: "internal",
  ask: "agent_cannot_respond",
  approval: "agent_cannot_respond",
  gate: "gate_failed",
  canvas: "agent_cannot_respond",
  guest: "agent_cannot_respond",
};

const REQUEST_TIMEOUT_MS = 5000;
/** The gate CLI is a fresh bun process per command, and `done` copies a photo; give it longer. */
const GATE_TIMEOUT_MS = 15_000;
/** How long a launched omp has to register before its `joined` gives up (herdr has already started it). */
const LAUNCH_JOIN_TIMEOUT_MS = 60_000;
/** The extension reconnects every 3 s; past this a host that just started has heard from every omp that outlived it. */
export const RECONNECT_GRACE_MS = 5000;
/** How long `close` waits for the closed omp to disconnect. */
const CLOSE_TIMEOUT_MS = 10_000;
/** A session that answered with something unparseable offers nothing rather than failing the request. */
const NO_OPTIONS: AgentOptionsT = { models: [], skills: [] };

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly kind: RequestKind;
}

interface Connection {
  readonly socket: Socket<Connection>;
  buffer: string;
  /** Outbound bytes the kernel buffer did not take yet; flushed on `drain`. */
  outbound: Buffer | null;
  session: AgentSessionT | null;
  /** Where omp writes this session's transcript, when it told us. */
  sessionFile: string | null;
  readonly pending: Map<string, Pending>;
  /** What this session last read from the gate CLI; undefined until it has reported once. */
  gate: GateStatusT | null | undefined;
  /** The omp process behind this connection, from its `hello`; null until then or from an older extension. */
  pid: number | null;
  /** The herdr pane that omp runs in, from its `hello`; null when it said none. */
  herdrPane: string | null;
  /**
   * Set once this omp is being closed as a second process on a transcript another connection
   * carries (or on `close`): its session is unlisted and its frames are ignored until it is gone.
   */
  retired: boolean;
  /**
   * Set when the hello gate (`helloGate`) quarantined this omp: another process naming a managed
   * assistant or its session. Its socket stays open so it does not reconnect in a loop, but it is
   * never listed, routed, retired or closed, and its frames are ignored.
   */
  quarantined?: boolean;
  /** Settles when the socket closes. */
  readonly gone: { readonly promise: Promise<void>; readonly resolve: () => void };
}

/**
 * The pid of another live relay host that serves the bridge socket `path`, from the `<path>.pid`
 * file it wrote; null when there is none, it is this process, it is gone, or its pid now belongs
 * to some other program.
 */
export function otherHostServing(path: string): number | null {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(`${path}.pid`, "utf8"), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  try {
    process.kill(pid, 0);
    return /relay-host|\bserve\b/.test(
      execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }),
    )
      ? pid
      : null;
  } catch {
    return null;
  }
}

export function defaultSocketPath(): string {
  const override = process.env["RELAY_AGENTS_SOCKET"];
  if (override !== undefined && override.length > 0) return override;
  return `${process.env["XDG_RUNTIME_DIR"] ?? "/tmp"}/relay-agents.sock`;
}

export class OmpBridgeProvider implements AgentProvider {
  readonly id = "omp";
  onChange: ((change: AgentProviderChange) => void) | null = null;
  /**
   * Consulted first on every hello (`Lanes.helloGate`): `quarantine` parks the connection,
   * `own` and null take the normal path below. Unset, every hello takes the normal path. It decides
   * only: an `own` connection is announced to its lane through `helloBound`, once it is bound.
   * A gate that throws parks the connection (fail closed) and the bridge carries on.
   */
  helloGate:
    | ((facts: { sessionId: string; pid?: number; launchId?: string; kind?: string; assistant?: string; sessionFile?: string }) =>
        | "own"
        | "quarantine"
        | null)
    | null = null;
  /**
   * Called for an `own` hello once this connection is bound (its pid and session set, every other
   * connection on its session dropped or parked) and before the sessions are published: the lane
   * learns its child's session only when routing by that session id reaches this very connection.
   * A hook that throws is logged; the bridge carries on.
   */
  helloBound:
    | ((facts: { sessionId: string; pid?: number; launchId?: string; kind?: string; assistant?: string; sessionFile?: string }) => void)
    | null = null;

  private readonly connections = new Set<Connection>();
  private cached: AgentSessionT[] = [];
  private listening = false;
  private requestSeq = 0;
  /** The ask each session is currently blocked on, by omp session id; replayed to phones that subscribe late. */
  private readonly pendingAsks = new Map<string, AgentAsk>();
  /** Asks a device answered through `answerAsk` (`<session>:<ask>`), so an older extension's resolve still reads as answered. */
  private readonly answeredAsks = new Set<string>();
  /** The tool approval each session is currently blocked on, by omp session id; replayed like asks. */
  private readonly pendingApprovals = new Map<string, AgentApproval>();
  /** Sessions launched but not yet registered, by the `RELAY_LAUNCH_ID` their pane carries. */
  private readonly launches = new Map<string, (sessionId: string) => void>();
  private gateState: GateStatusT | null = null;
  /** `gateState` minus the ticking countdown: a change here is what phones are told about. */
  private gateKey = "null";
  /** When `start` began listening; omps that outlived a host restart reconnect within `RECONNECT_GRACE_MS` of it. */
  private listeningSince = 0;

  constructor(
    private readonly path: string,
    private readonly log: (line: string) => void,
    /** Directory a phone-started session opens in; `null` disables `agent.start`. */
    private readonly home: string | null,
    /** Closes a herdr pane (and the omp in it); `closeHerdrPane` outside tests. */
    private readonly closePane: (paneId: string) => Promise<unknown> = closeHerdrPane,
  ) {}

  get isAvailable(): boolean {
    return this.listening;
  }

  get sessions(): readonly AgentSessionT[] {
    return this.cached;
  }

  start(): void {
    if (this.listening) return;
    const other = otherHostServing(this.path);
    if (other !== null) {
      // Starting would unlink the live host's socket: every omp (and every subagent mirror) that connects afterwards would reach this process instead.
      throw new Error(
        `agent bridge socket ${this.path} is already served by relay host pid ${String(other)}; a second host (a test or proof run) needs its own RELAY_AGENTS_SOCKET`,
      );
    }
    if (existsSync(this.path)) unlinkSync(this.path); // stale socket from a previous run
    const handler: SocketHandler<Connection> = {
      open: (socket) => {
        socket.data = {
          socket,
          buffer: "",
          outbound: null,
          session: null,
          sessionFile: null,
          pending: new Map(),
          gate: undefined,
          pid: null,
          herdrPane: null,
          retired: false,
          gone: Promise.withResolvers<void>(),
        };
        this.connections.add(socket.data);
      },
      data: (socket, chunk) => {
        this.receive(socket.data, chunk);
      },
      drain: (socket) => {
        this.flush(socket.data);
      },
      close: (socket) => {
        this.drop(socket.data);
      },
      error: (socket, error) => {
        this.log(`agent bridge socket error: ${error.message}`);
        this.drop(socket.data);
      },
    };
    Bun.listen<Connection>({ unix: this.path, socket: handler });
    const pidFile = `${this.path}.pid`;
    writeFileSync(pidFile, String(process.pid));
    process.once("exit", () => {
      rmSync(pidFile, { force: true });
    });
    this.listening = true;
    this.listeningSince = Date.now();
  }

  async conversation(sessionId: string): Promise<AgentMessageT[] | null> {
    const connection = this.find(sessionId);
    if (connection === undefined) return null;
    const parsed = z
      .array(AgentMessage)
      .safeParse(await this.request(connection, "conversation", {}));
    return parsed.success ? parsed.data : [];
  }

  async reply(
    sessionId: string,
    text: string,
    submit: boolean,
    images?: readonly AgentImageT[],
  ): Promise<void> {
    await this.request(this.require(sessionId), "reply", {
      text,
      submit,
      ...(images === undefined ? {} : { images }),
    });
  }

  /** True only from an extension that knows notes; older ones answer every unknown request with an empty ok. */
  async note(sessionId: string, text: string): Promise<boolean> {
    return (await this.request(this.require(sessionId), "note", { text })) === true;
  }

  /**
   * Posts a live canvas row into the session's chat as a `relay-canvas` custom message: shown,
   * written to the session file, and pushed to the phone as an `AgentMessage` with `canvas`. Never
   * starts a model turn: a `start` row goes in as an aside to a turn already running (the one that
   * ran `canvas start`), later rows wait for the next turn when one is running. Resolves false when
   * the session's bridge predates canvas rows.
   */
  async canvas(sessionId: string, content: string, details: CanvasEntryT): Promise<boolean> {
    return (await this.request(this.require(sessionId), "canvas", { content, details })) === true;
  }

  /**
   * Posts a guest row (another assistant joined, spoke, left, or works on something) into the
   * session's chat as a `relay-guest` custom message: shown, written to the session file, and
   * pushed to the phone as an `AgentMessage` with `guest`. Never starts a model turn: mid-turn it
   * goes in as an aside. Resolves false when the session's bridge predates guest rows.
   */
  async guest(sessionId: string, content: string, details: GuestEntryT): Promise<boolean> {
    return (await this.request(this.require(sessionId), "guest", { content, details })) === true;
  }

  /** The live session whose transcript is `file` (top-level sessions report theirs); null when none is. */
  sessionForFile(file: string): AgentSessionT | null {
    for (const connection of this.connections) {
      if (connection.session !== null && connection.sessionFile === file) return connection.session;
    }
    return null;
  }

  /**
   * Closes the omp running session `sessionId`: its herdr pane when it runs in one, else `/exit`
   * through its bridge. The session leaves the list at once; resolves when the omp has
   * disconnected, or after `CLOSE_TIMEOUT_MS`. Nothing to do for a session that is not live.
   */
  async close(sessionId: string): Promise<void> {
    const connection = this.find(sessionId);
    if (connection === undefined) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    await Promise.race([this.retire(connection, sessionId, "closed by the host"), promise]);
    clearTimeout(timer);
  }

  /** Resolves once omp sessions that outlived a restart of this host have had time to reconnect. */
  reconnected(): Promise<void> {
    const wait = this.listeningSince + RECONNECT_GRACE_MS - Date.now();
    return wait > 0 ? Bun.sleep(wait) : Promise.resolve();
  }

  async options(sessionId: string): Promise<AgentOptionsT | null> {
    const connection = this.find(sessionId);
    if (connection === undefined) return null;
    const parsed = AgentOptions.safeParse(await this.request(connection, "options", {}));
    return parsed.success ? parsed.data : NO_OPTIONS;
  }

  /** Null for an unknown session or image, and for an answer the extension could not encode. */
  async image(sessionId: string, id: string): Promise<AgentImageT | null> {
    const connection = this.find(sessionId);
    if (connection === undefined) return null;
    const parsed = AgentImage.nullable().safeParse(
      await this.request(connection, "image", { imageId: id }),
    );
    return parsed.success ? parsed.data : null;
  }

  async configure(change: AgentConfigChange): Promise<void> {
    const { sessionId, ...fields } = change;
    await this.request(this.require(sessionId), "configure", fields);
  }

  async abort(sessionId: string): Promise<void> {
    await this.request(this.require(sessionId), "abort", {});
  }

  async end(sessionId: string): Promise<void> {
    await this.request(this.require(sessionId), "end", {});
  }

  async answerAsk(
    sessionId: string,
    askId: string,
    results: readonly AgentAskAnswer[],
  ): Promise<void> {
    const key = `${sessionId}:${askId}`;
    this.answeredAsks.add(key);
    try {
      await this.request(this.require(sessionId), "ask", { askId, results });
    } catch (error) {
      this.answeredAsks.delete(key);
      throw error;
    }
  }

  async cancelAsk(sessionId: string, askId: string): Promise<void> {
    await this.request(this.require(sessionId), "ask", { askId, cancel: true });
  }

  pendingAsk(sessionId: string): AgentAsk | null {
    return this.pendingAsks.get(sessionId) ?? null;
  }

  async decideApproval(
    sessionId: string,
    approvalId: string,
    allow: boolean,
    confirmed?: ApprovalConfirmation,
  ): Promise<void> {
    const connection = this.require(sessionId);
    const pending = this.pendingApprovals.get(sessionId);
    if (pending?.id !== approvalId)
      throw new AckFailure({
        code: "agent_cannot_respond",
        message: `approval ${approvalId} already settled`,
      });
    if (allow && pending.requiresBiometric && confirmed === undefined) {
      throw new AckFailure({
        code: "biometric_required",
        message: `${pending.destructive ?? "this call"} needs Face ID or the desktop to approve`,
      });
    }
    await this.request(connection, "approval", { approvalId, allow });
  }

  pendingApproval(sessionId: string): AgentApproval | null {
    return this.pendingApprovals.get(sessionId) ?? null;
  }

  get gate(): GateStatusT | null {
    return this.gateState;
  }

  /** Runs on the session that reported the gate last; its answer is the gate's new state. */
  async runGate(cmd: GateCommand): Promise<void> {
    let reporter: Connection | undefined;
    for (const connection of this.connections) {
      if (connection.gate !== undefined && connection.gate !== null) reporter = connection;
    }
    if (reporter === undefined) {
      throw new AckFailure({
        code: "gate_unavailable",
        message: "no omp session on the host can reach the habit gate",
      });
    }
    const body =
      cmd.kind === "gate.start"
        ? { action: "start", target: cmd.id }
        : cmd.kind === "gate.done"
          ? {
              action: "done",
              target: cmd.id,
              ...(cmd.photo === undefined ? {} : { photo: cmd.photo }),
            }
          : { action: "override", reason: cmd.reason };
    const parsed = GateStatus.safeParse(
      await this.request(reporter, "gate", body, GATE_TIMEOUT_MS),
    );
    if (parsed.success) this.setGate(parsed.data);
  }

  /**
   * Opens a new omp session in its own herdr workspace in `home`. Herdr owns the process, so a
   * host restart never takes the session with it; it registers itself over the socket like any
   * other. `prompt` rides in the pane's env and the session's bridge submits it once omp is up.
   * The pane's `RELAY_LAUNCH_ID`, echoed in its bridge's `hello`, settles `joined`.
   */
  async launch(
    prompt?: string,
    thinkingLevel?: string,
    profile?: "personal" | "work",
    resume?: string,
  ): Promise<{ readonly joined: Promise<string> }> {
    return this.launchJoined({
      ...(prompt === undefined ? {} : { prompt }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...(profile === undefined ? {} : { profile }),
      ...(resume === undefined ? {} : { resume }),
    });
  }

  /** `launchWith` whose `joined` settles with the session id the pane's omp registers under (`RELAY_LAUNCH_ID`). */
  async launchJoined(options: LaunchOptions): Promise<{ readonly joined: Promise<string> }> {
    const launchId = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    this.launches.set(launchId, resolve);
    const timer = setTimeout(() => {
      this.launches.delete(launchId);
      reject(
        new AckFailure({
          code: "agent_launch_failed",
          message: "the launched omp session never registered",
        }),
      );
    }, LAUNCH_JOIN_TIMEOUT_MS);
    try {
      await this.launchWith({ ...options, env: { ...options.env, RELAY_LAUNCH_ID: launchId } });
    } catch (error) {
      clearTimeout(timer);
      this.launches.delete(launchId);
      throw error;
    }
    return {
      joined: promise.finally(() => {
        clearTimeout(timer);
      }),
    };
  }

  /** `launch` with the full option set: extra pane env and a transcript to resume (the assistant thread). */
  async launchWith(options: LaunchOptions): Promise<void> {
    if (this.home === null) {
      throw new AckFailure({
        code: "agent_launch_failed",
        message: "host was started without --agent-home",
      });
    }
    const paneId = await launchInHerdr(this.home, this.log, options);
    const what =
      options.resume === undefined
        ? `omp${options.profile === undefined ? "" : ` (${options.profile})`}`
        : `omp resuming ${options.resume}`;
    this.log(
      `launched ${what} in ${this.home} (herdr pane ${paneId})${options.prompt === undefined ? "" : " with a first prompt"}`,
    );
  }

  /** The transcript file of a live session, when omp reported one; null otherwise. */
  sessionFile(sessionId: string): string | null {
    return this.find(sessionId)?.sessionFile ?? null;
  }

  /** The process behind a live session's connection: its pid, herdr pane and transcript as it reported them; null once it is gone. */
  paneOf(sessionId: string): { pid: number | null; herdrPane: string | null; sessionFile: string | null } | null {
    const connection = this.find(sessionId);
    return connection === undefined ? null : { pid: connection.pid, herdrPane: connection.herdrPane, sessionFile: connection.sessionFile ?? null };
  }

  private find(sessionId: string): Connection | undefined {
    for (const connection of this.connections) {
      if (connection.session?.id === sessionId) return connection;
    }
    return undefined;
  }

  private require(sessionId: string): Connection {
    const connection = this.find(sessionId);
    if (connection === undefined) {
      throw new AckFailure({
        code: "agent_not_found",
        message: "that omp session is no longer running",
      });
    }
    return connection;
  }

  /**
   * Sends `{ t, id, ...body }` and resolves with the matching `result.value`, or rejects with
   * `AckFailure` when the extension answers `ok: false` or stays silent. A `reply` that gets no answer
   * in time resolves instead: its frame is already in the live omp's socket, which takes it once its
   * event loop is free (a busy omp did, after the phone had been told the turn failed and Isaac had
   * sent it again). A disconnect within the wait still rejects it.
   */
  private request(
    connection: Connection,
    t: RequestKind,
    body: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    this.requestSeq += 1;
    const id = `${t}-${this.requestSeq}`;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      connection.pending.delete(id);
      if (t === "reply") {
        this.log(
          `agent session ${connection.session?.id ?? "(unregistered)"}: no answer to ${id} within ${String(timeoutMs)} ms; it is queued in the live omp`,
        );
        resolve(undefined);
        return;
      }
      reject(
        new AckFailure({
          code: "internal",
          message: `omp session did not answer ${t} within ${timeoutMs} ms`,
        }),
      );
    }, timeoutMs);
    connection.pending.set(id, { resolve, reject, timer, kind: t });
    this.write(connection, `${JSON.stringify({ t, id, ...body })}\n`);
    return promise;
  }

  /**
   * `socket.write` takes what fits in the kernel buffer and returns the count; a frame carrying an
   * image is far larger than that, so the rest waits for `drain`. Frames stay in order because
   * anything new goes behind what is already queued.
   */
  private write(connection: Connection, line: string): void {
    const bytes = Buffer.from(line, "utf8");
    connection.outbound =
      connection.outbound === null ? bytes : Buffer.concat([connection.outbound, bytes]);
    this.flush(connection);
  }

  private flush(connection: Connection): void {
    const queued = connection.outbound;
    if (queued === null) return;
    const written = connection.socket.write(queued);
    connection.outbound = written >= queued.length ? null : queued.subarray(Math.max(written, 0));
  }

  private receive(connection: Connection, chunk: Buffer | Uint8Array): void {
    connection.buffer += Buffer.from(chunk).toString("utf8");
    let newline = connection.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = connection.buffer.slice(0, newline);
      connection.buffer = connection.buffer.slice(newline + 1);
      if (line.trim().length > 0) this.handleLine(connection, line);
      newline = connection.buffer.indexOf("\n");
    }
  }

  private handleLine(connection: Connection, line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.log("agent bridge: dropping non-JSON frame");
      return;
    }
    const parsed = Inbound.safeParse(json);
    if (!parsed.success) {
      this.log(
        `agent bridge: dropping malformed frame: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`,
      );
      return;
    }
    this.handleFrame(connection, parsed.data);
  }

  private handleFrame(connection: Connection, frame: Inbound): void {
    // A quarantined omp (hello gate) is never heard.
    if (connection.quarantined === true) return;
    // A retired omp is on its way out: only answers to requests still count.
    if (connection.retired && frame.t !== "result") return;
    switch (frame.t) {
      case "hello": {
        const facts = {
          sessionId: frame.sessionId,
          ...(frame.pid === undefined ? {} : { pid: frame.pid }),
          ...(frame.launchId === undefined ? {} : { launchId: frame.launchId }),
          ...(frame.kind === undefined ? {} : { kind: frame.kind }),
          ...(frame.assistant === undefined ? {} : { assistant: frame.assistant }),
          ...(frame.sessionFile === undefined ? {} : { sessionFile: frame.sessionFile }),
        };
        let verdict: "own" | "quarantine" | null;
        try {
          verdict = this.helloGate?.(facts) ?? null;
        } catch (error) {
          // The gate could not decide (a lane's file unreadable): this omp is parked, every other connection is untouched.
          this.log(`agent session ${frame.sessionId}: hello gate failed (${error instanceof Error ? error.message : String(error)}); omp ${String(frame.pid ?? "?")} parked`);
          verdict = "quarantine";
        }
        if (verdict === "quarantine") {
          connection.quarantined = true;
          connection.pid = frame.pid ?? null;
          if (connection.session !== null) {
            connection.session = null;
            this.publish();
          }
          return;
        }
        if (frame.launchId !== undefined) {
          this.launches.get(frame.launchId)?.(frame.sessionId);
          this.launches.delete(frame.launchId);
        }
        connection.pid = frame.pid ?? null;
        connection.herdrPane = frame.herdrPane ?? null;
        for (const other of [...this.connections]) {
          if (other === connection || other.session?.id !== frame.sessionId) continue;
          // A managed lane's own child (verdict `own`) never enters the arbitration below, which closes
          // panes: its own earlier socket is replaced; any other connection on its session is parked
          // exactly as the gate parks a foreign hello (kept open, unlisted, never retired or ended).
          if (verdict === "own") {
            if (other.pid !== null && other.pid === connection.pid) this.drop(other);
            else {
              other.quarantined = true;
              other.session = null;
              this.log(`agent session ${frame.sessionId}: omp ${other.pid ?? "(pid unknown)"} parked: the managed lane's own omp ${connection.pid ?? "?"} runs this session`);
              this.publish();
            }
            continue;
          }
          // The same omp reconnecting before its old socket closed (or an extension too old to say
          // which process it is): the newer connection replaces the older.
          if (other.pid === null || connection.pid === null || other.pid === connection.pid) {
            this.drop(other);
            continue;
          }
          // A second omp on one transcript: herdr restoring a pane after its server restarted, or a
          // resume racing a reconnect. Replacing one connection with the other would make the
          // loser reconnect and win back every few seconds, so one of them is closed instead: an
          // assistant thread over a copy without the thread's identity, else the one already here.
          if (frame.assistant !== undefined && other.session.assistant === undefined) {
            void this.retire(
              other,
              frame.sessionId,
              `omp ${connection.pid} took over its transcript as assistant ${frame.assistant}`,
            );
            continue;
          }
          void this.retire(
            connection,
            frame.sessionId,
            `omp ${other.pid} already runs this transcript`,
          );
          return;
        }
        connection.session = {
          id: frame.sessionId,
          provider: frame.provider,
          title: frame.title,
          projectPath: frame.projectPath,
          status: frame.status,
          lastActivity: frame.lastActivity,
          lastActivityAt: frame.lastActivityAt,
          canRespond: frame.canRespond,
          ...(frame.statusDetail === undefined ? {} : { statusDetail: frame.statusDetail }),
          ...(frame.kind === undefined ? {} : { kind: frame.kind }),
          ...(frame.assistant === undefined ? {} : { assistant: frame.assistant }),
          ...(frame.owner === undefined ? {} : { owner: frame.owner }),
          ...(frame.job === undefined ? {} : { job: frame.job }),
          ...(frame.parentId === undefined ? {} : { parentId: frame.parentId }),
          ...(frame.account === undefined ? {} : { account: frame.account }),
          ...(frame.backgroundJobs === undefined || frame.backgroundJobs.length === 0
            ? {}
            : { backgroundJobs: frame.backgroundJobs }),
          ...(frame.handingOff === true ? { handingOff: true } : {}),
          ...(frame.goal === undefined ? {} : { goal: frame.goal }),
          ...(frame.sessionFile === undefined ? {} : { sessionFile: frame.sessionFile }),
        };
        connection.sessionFile = frame.sessionFile ?? null;
        // Bound: routing by this session id now reaches this connection. Only now does its lane take it as its child's.
        if (verdict === "own") {
          try {
            this.helloBound?.(facts);
          } catch (error) {
            this.log(`agent session ${frame.sessionId}: own hello not taken by its lane: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        this.log(
          `agent session ${frame.sessionId} (${frame.title}) ${frame.status}${frame.account === undefined ? "" : ` on ${frame.account.profile}${frame.account.email === undefined ? "" : ` (${frame.account.email})`}`}`,
        );
        this.publish();
        return;
      }
      case "status": {
        const current = connection.session;
        if (current === null) return;
        connection.session = {
          id: current.id,
          provider: current.provider,
          projectPath: current.projectPath,
          canRespond: frame.canRespond ?? current.canRespond,
          ...(current.kind === undefined ? {} : { kind: current.kind }),
          ...(current.assistant === undefined ? {} : { assistant: current.assistant }),
          ...(current.owner === undefined ? {} : { owner: current.owner }),
          ...(current.job === undefined ? {} : { job: current.job }),
          ...(current.parentId === undefined ? {} : { parentId: current.parentId }),
          title: frame.title ?? current.title,
          status: frame.status,
          lastActivity: frame.lastActivity,
          lastActivityAt: frame.lastActivityAt,
          ...(frame.statusDetail === undefined ? {} : { statusDetail: frame.statusDetail }),
          ...(frame.model === undefined ? {} : { model: frame.model }),
          ...(frame.modelVendor === undefined ? {} : { modelVendor: frame.modelVendor }),
          ...(frame.thinkingLevel === undefined ? {} : { thinkingLevel: frame.thinkingLevel }),
          ...(frame.contextUsed === undefined ? {} : { contextUsed: frame.contextUsed }),
          ...((frame.account ?? current.account) === undefined
            ? {}
            : { account: frame.account ?? current.account }),
          ...(frame.backgroundJobs === undefined || frame.backgroundJobs.length === 0
            ? {}
            : { backgroundJobs: frame.backgroundJobs }),
          ...(frame.handingOff === true ? { handingOff: true } : {}),
          ...(frame.goal === undefined ? {} : { goal: frame.goal }),
          ...((frame.sessionFile ?? current.sessionFile) === undefined
            ? {}
            : { sessionFile: frame.sessionFile ?? current.sessionFile }),
        };
        if (frame.sessionFile !== undefined) connection.sessionFile = frame.sessionFile;
        this.publish();
        return;
      }
      case "messages":
        if (connection.session === null) return;
        this.onChange?.({
          kind: "conversation",
          sessionId: connection.session.id,
          appended: frame.append,
        });
        return;
      case "message.update":
        if (connection.session === null) return;
        this.onChange?.({
          kind: "message",
          sessionId: connection.session.id,
          id: frame.id,
          text: frame.text,
          streaming: frame.streaming,
        });
        return;
      case "result": {
        const pending = connection.pending.get(frame.id);
        if (pending === undefined) {
          // Past its wait (a `reply` was acked then): a refusal now is the only trace that the turn did not land.
          if (!frame.ok)
            this.log(
              `agent session ${connection.session?.id ?? "(unregistered)"}: ${frame.id} refused after its wait: ${frame.error ?? "no reason"}`,
            );
          return;
        }
        connection.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.value);
        else
          pending.reject(
            new AckFailure({
              code: failureCode[pending.kind],
              message: frame.error ?? `${pending.kind} rejected`,
            }),
          );
        return;
      }
      case "ask.request": {
        if (connection.session === null) return;
        const ask: AgentAsk = { id: frame.id, questions: frame.questions };
        this.pendingAsks.set(connection.session.id, ask);
        this.onChange?.({ kind: "ask", sessionId: connection.session.id, ask });
        return;
      }
      case "ask.resolved": {
        if (connection.session === null) return;
        const sessionId = connection.session.id;
        // Only clear the pending ask if it is the one that resolved: a stale resolve never wipes a newer ask.
        if (this.pendingAsks.get(sessionId)?.id === frame.id) this.pendingAsks.delete(sessionId);
        const key = `${sessionId}:${frame.id}`;
        const answered = frame.answered ?? this.answeredAsks.has(key);
        this.answeredAsks.delete(key);
        this.onChange?.({ kind: "ask.resolved", sessionId, id: frame.id, answered });
        return;
      }
      case "approval.request": {
        if (connection.session === null) return;
        const destructive = destructivePattern(frame.command);
        const approval: AgentApproval = {
          id: frame.id,
          toolName: frame.toolName,
          command: frame.command,
          ...(frame.reason === undefined ? {} : { reason: frame.reason }),
          ...(destructive === null ? {} : { destructive }),
          requiresBiometric: destructive !== null,
        };
        this.pendingApprovals.set(connection.session.id, approval);
        this.onChange?.({ kind: "approval", sessionId: connection.session.id, approval });
        return;
      }
      case "approval.resolved": {
        if (connection.session === null) return;
        // As with asks: a stale resolve never wipes a newer approval.
        if (this.pendingApprovals.get(connection.session.id)?.id === frame.id)
          this.pendingApprovals.delete(connection.session.id);
        this.onChange?.({
          kind: "approval.resolved",
          sessionId: connection.session.id,
          id: frame.id,
        });
        return;
      }
      case "gate.status":
        connection.gate = frame.gate;
        this.setGate(frame.gate);
        return;
    }
  }

  /** Every session reads the same gate file, so the latest report from any of them is the gate. */
  private setGate(gate: GateStatusT | null): void {
    this.gateState = gate;
    const key = gate === null ? "null" : JSON.stringify({ ...gate, remainingSeconds: null });
    if (key === this.gateKey) return;
    this.gateKey = key;
    this.onChange?.({ kind: "gate" });
  }

  /**
   * Closes the omp behind `connection` (session `sessionId`): its herdr pane, else `/exit` through
   * its bridge. The connection stays open, so the extension does not reconnect, but its session is
   * unlisted and its frames are ignored; resolves when the socket closes.
   */
  private retire(connection: Connection, sessionId: string, why: string): Promise<void> {
    if (connection.retired) return connection.gone.promise;
    connection.retired = true;
    const pane = connection.herdrPane;
    this.log(
      `agent session ${sessionId}: closing omp ${connection.pid ?? "(pid unknown)"}${pane === null ? "" : ` in herdr pane ${pane}`}: ${why}`,
    );
    if (connection.session !== null) {
      connection.session = null;
      // The asks and approvals are this omp's only when no other connection carries the session.
      if (this.find(sessionId) === undefined) {
        this.pendingAsks.delete(sessionId);
        this.pendingApprovals.delete(sessionId);
      }
      this.publish();
    }
    const viaBridge = (): Promise<unknown> => this.request(connection, "end", {});
    void (pane === null ? viaBridge() : this.closePane(pane).catch(viaBridge)).catch(
      (error: unknown) => {
        this.log(
          `agent session ${sessionId}: omp ${connection.pid ?? "(pid unknown)"} did not close: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    return connection.gone.promise;
  }

  private drop(connection: Connection): void {
    if (!this.connections.delete(connection)) return;
    connection.gone.resolve();
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new AckFailure({ code: "agent_not_found", message: "omp session disconnected" }),
      );
    }
    connection.pending.clear();
    if (connection.session !== null) {
      this.pendingAsks.delete(connection.session.id);
      this.pendingApprovals.delete(connection.session.id);
    }
    connection.socket.end();
    // With the last reporting session gone nobody can reach the gate any more.
    if (
      connection.gate !== undefined &&
      ![...this.connections].some((other) => other.gate !== undefined)
    )
      this.setGate(null);
    if (connection.session !== null) {
      this.log(`agent session ${connection.session.id} ended`);
      this.publish();
    }
  }

  /** Recomputes the cached, recency-sorted list and notifies the transport. */
  private publish(): void {
    const sessions: AgentSessionT[] = [];
    for (const connection of this.connections) {
      if (connection.session !== null) sessions.push(connection.session);
    }
    sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    this.cached = sessions;
    this.onChange?.({ kind: "sessions" });
  }
}
