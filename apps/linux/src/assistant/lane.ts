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

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { AgentApproval, AgentAsk, AgentAskAnswer, AgentSession, ApprovalConfirmation, AssistantMessage } from "@relay/protocol";
import { type Actor, createActor, fromPromise, type StateValue, waitFor } from "xstate";
import {
  type ChildEnvConfig,
  childArgv,
  composeEnv,
  OmpChild,
  parseChildEnv,
  type PreflightDeps,
  preflight,
} from "../agents/omp-rpc";
import { type OmpDialogChange, OmpDialogs } from "../agents/omp-ui";
import { AckFailure, type AgentProviderChange } from "../seams";
import {
  type LaneChildRef,
  type LaneCloseResult,
  type LaneInputItem,
  type DeliverOutput,
  type LaneResult,
  laneMachine,
} from "./lane.machine";
import { herdrStore, type LaneRecord, LaneStore, laneFromHerdr, withHistory } from "./lane-store";

/** How long a launched child has to say hello. */
export const LANE_REGISTER_MS = 30_000;
/** How long the seed (recap) may run before the launch is refused. */
export const LANE_SEED_MS = 10_000;
/** How long omp has to admit one input (RPC `prompt` response). */
export const LANE_DELIVER_MS = 15_000;
/** How long `get_state` may take during a quiet check. */
export const LANE_STATE_MS = 3_000;
/** The rollover job's busy rule: a transcript touched in this window is busy. */
export const LANE_BUSY_MS = 10 * 60_000;
/** How long the host waits for a lane operation's answer before reporting it pending. */
export const LANE_OP_MS = 25_000;
/** How long a phone turn may wait for a cold start before it is refused (the phone gives up at 45 s). */
export const LANE_TURN_MS = 40_000;
/** How long flip waits for the pre-flip pane to go. */
export const FLIP_PANE_MS = 20_000;
/** How long shutdown waits for every child together. */
export const SHUTDOWN_MS = 3_000;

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
  /** Closes the live bridge session `sessionId` (its herdr pane): the flip's pre-flip pane. */
  readonly closeSession: (sessionId: string) => Promise<void>;
  /** The bridge's pending ask/approval for a session (pre-flip pane checks). */
  readonly blocked: (sessionId: string) => boolean;
  /** Puts a host row into the lane's thread (an exit, a command's output, a held notice). */
  readonly row: (id: string, row: AssistantMessage) => void;
  /** A lane's state moved: its listing may have changed. */
  readonly changed: (id: string) => void;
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
  /** Test seams. */
  readonly spawnChild?: typeof OmpChild.spawn;
  readonly runSeed?: (argv: string[], env: Record<string, string>, timeoutMs: number) => Promise<{ code: number | null; out: string }>;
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
  readonly lastRollover: { at: number; result: string } | null;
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

/** Whether a transcript has at least one message row (a launch that never materialized has none). */
function hasMessages(file: string): boolean {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .some((line) => line.startsWith("{") && line.includes('"type":"message"'));
  } catch {
    return false;
  }
}

/** Latest mtime of a transcript and anything under its sibling directory (subagent transcripts), as the rollover job reads busyness. */
function lastActivityMs(file: string): number {
  let latest = statSync(file).mtimeMs;
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.mtimeMs > latest) latest = st.mtimeMs;
      } catch {
        // vanished while walking
      }
    }
  };
  walk(file.replace(/\.jsonl$/, ""));
  return latest;
}

/** Rows a transcript gained past byte `cursor` that are not omp's own exit marker: something ran after the quiet check. */
function grewPast(file: string | null, cursor: number): boolean {
  if (file === null || !isFile(file)) return false;
  const text = readFileSync(file, "utf8");
  if (Buffer.byteLength(text) <= cursor) return false;
  const tail = Buffer.from(text).subarray(cursor).toString("utf8");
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

function statusRow(id: string, at: number, text: string): AssistantMessage {
  return { id: `lane-${id}-${String(at)}-${Math.random().toString(36).slice(2, 6)}`, role: "status", text, at };
}

class Lane {
  readonly actor: Actor<typeof laneMachine>;
  child: OmpChild | null = null;
  childRef: LaneChildRef | null = null;
  dialogs: OmpDialogs | null = null;
  /** The own child's current session id, set by the gate. */
  sessionId: string | null = null;
  private hello: { launchId: string; resolve: (facts: HelloFacts) => void } | null = null;
  lastRollover: { at: number; result: string } | null = null;
  readonly quarantined = new Map<string, { sessionId: string; pid: number | null; at: number }>();
  private seq = 0;
  /** Request id of the `prompt` carrying the lane's current input, and of the last one whose `prompt_result` arrived. */
  private awaiting: string | null = null;
  private landed: string | null = null;

  constructor(
    readonly id: string,
    private readonly lanes: Lanes,
    held: string | null,
  ) {
    const deps = lanes.deps;
    const machine = laneMachine.provide({
      actors: {
        launch: fromPromise(({ input, signal }) => this.launch(input.rollover, signal)),
        deliver: fromPromise(({ input }) => this.deliver(input.input)),
        close: fromPromise(({ input }) => this.close(input.mode, input.purpose)),
        returnToHerdr: fromPromise(({ input }) => this.returnToHerdr(input.force)),
      },
      actions: {
        showExit: ({ context }) => {
          const at = deps.now();
          const quoted = context.unobserved ?? context.pending;
          deps.row(
            id,
            statusRow(
              id,
              at,
              quoted === null
                ? `${context.title} stopped.`
                : `${context.title} stopped before taking: “${quoted.text.slice(0, 200)}”. Check what happened before sending it again.`,
            ),
          );
          this.dialogs?.dismissAll(`${context.title} stopped`);
        },
        recordHeld: ({ context }) => {
          const reason = context.held ?? "held";
          deps.log(`assistant ${id}: lane held: ${reason}`);
          const read = lanes.store.read(id);
          if (read.kind === "ok") lanes.store.write(id, { ...read.record, held: { reason, at: new Date(deps.now()).toISOString() } });
          deps.row(id, statusRow(id, deps.now(), `${context.title} is paused (${reason}); Eva has been told.`));
        },
        clearHeld: () => {
          const read = lanes.store.read(id);
          if (read.kind === "ok") {
            const { held: _held, ...rest } = read.record;
            lanes.store.write(id, rest);
          }
        },
      },
    });
    const agent = deps.agent(id);
    this.actor = createActor(machine, { input: { id, title: agent?.title ?? id, held } });
    let last = "";
    this.actor.subscribe((snapshot) => {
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
      const snapshot = await waitFor(this.actor, (s) => s.context.result?.opId === opId || s.status === "done", { timeout: timeoutMs });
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

  /** The state as a dotted path (`ready.awaitingRow`), as `GET /assistant/lanes` lists it. */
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
    this.lanes.store.write(this.id, { ...read.record, sessionFile: file, history });
    this.lanes.deps.log(`assistant ${this.id}: thread is ${file}`);
  }

  record(): LaneRecord | null {
    const read = this.lanes.store.read(this.id);
    return read.kind === "ok" ? read.record : null;
  }

  private childEnv(): ChildEnvConfig {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(this.lanes.deps.childEnvPath, "utf8"));
    } catch (error) {
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} can't start: child-env.json unreadable (${error instanceof Error ? error.message : String(error)})` });
    }
    const parsed = parseChildEnv(json);
    if (!parsed.ok) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} can't start: child-env.json ${parsed.reason}` });
    const checked = preflight(parsed.config, this.lanes.deps.preflightDeps, this.lanes.deps.readSecrets);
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

  /** Recaps `from` into thread.md through `child-env.json`'s seed command; throws on any failure. */
  async seed(config: ChildEnvConfig, env: Record<string, string>, from: string, stamp: string | null): Promise<void> {
    const deps = this.lanes.deps;
    const argv = [
      ...config.seed,
      "--agent",
      this.id,
      "--title",
      this.title,
      "--from",
      from,
      "--thread",
      join(deps.agentHome, "work", "eva", "agents", this.id, "thread.md"),
      ...(stamp === null ? [] : ["--stamp", stamp]),
    ];
    const run = deps.runSeed ?? runSeed;
    const { code, out } = await run(argv, env, LANE_SEED_MS);
    if (code !== 0) {
      throw new AckFailure({
        code: "agent_launch_failed",
        message: `${this.title} couldn't refresh its notes (recap exit ${String(code)}: ${out.trim().slice(0, 200)}); nothing was sent. Try again, or ask Eva to switch ${this.title} back.`,
      });
    }
  }

  private async launch(rollover: boolean, signal: AbortSignal): Promise<LaneChildRef> {
    const deps = this.lanes.deps;
    const agent = deps.agent(this.id);
    if (agent === undefined || agent.external === true)
      throw new AckFailure({ code: "agent_launch_failed", message: `${this.id} is not a registry assistant the host can run` });
    const config = this.childEnv();
    const launchId = randomUUID();
    const env = this.env(config, launchId);
    const record = this.record();
    if (record === null) throw new AckFailure({ code: "agent_launch_failed", message: `${this.title}'s lane file is unreadable` });
    const source = isFile(record.sessionFile) ? record.sessionFile : [...record.history].reverse().find((file) => isFile(file));
    if (source !== undefined) await this.seed(config, env, source, rollover ? new Date(deps.now()).toISOString() : null);
    if (signal.aborted) throw new Error("launch cancelled");
    const launchDir = join(deps.sessionsRoot, this.id, launchId);
    mkdirSync(launchDir, { recursive: true, mode: 0o700 });
    const argv = childArgv(config, {
      sessionDir: launchDir,
      ...(agent.profile === undefined ? {} : { profile: agent.profile }),
      ...(agent.model === undefined ? {} : { model: agent.model }),
    });
    const spawn = deps.spawnChild ?? OmpChild.spawn;
    mkdirSync(deps.logDir, { recursive: true });
    const child = spawn({
      argv,
      env,
      cwd: deps.agentHome,
      launchId,
      stderrPath: join(deps.logDir, `omp-${this.id}-${launchId}.stderr`),
      log: deps.log,
    });
    const ref: LaneChildRef = { launchId, pid: child.identity.pid, launchDir, startedAt: deps.now() };
    this.child = child;
    this.childRef = ref;
    this.sessionId = null;
    this.dialogs = new OmpDialogs({
      title: this.title,
      write: (frame) => child.send(frame),
      changed: (change) => this.dialogChanged(change),
      row: (text) => deps.row(this.id, statusRow(this.id, deps.now(), text)),
      log: deps.log,
    });
    child.onFrame = (frame) => this.frame(child, frame);
    child.onProtocolError = (reason) => {
      deps.log(`assistant ${this.id}: omp ${String(child.identity.pid)} protocol failure: ${reason}`);
      deps.row(this.id, statusRow(this.id, deps.now(), `${this.title} sent something Relay can't read; it was stopped.`));
      void child.close("operator");
    };
    void child.exited.then(({ code, signal: sig }) => {
      deps.log(`assistant ${this.id}: omp ${String(child.identity.pid)} exited ${String(code)}${sig === null ? "" : ` ${sig}`}`);
      if (this.child === child) {
        this.child = null;
        this.childRef = null;
        this.sessionId = null;
        this.actor.send({ type: "child.exited" });
      }
    });
    deps.log(`assistant ${this.id}: launched omp ${String(ref.pid)} (launch ${launchId}) in ${launchDir}`);
    const abort = (): void => void child.close("force");
    signal.addEventListener("abort", abort, { once: true });
    try {
      const registered = Promise.withResolvers<HelloFacts>();
      const timer = setTimeout(() => {
        this.hello = null;
        registered.reject(new AckFailure({ code: "agent_launch_failed", message: `${this.title} did not connect to Relay Host within 30 s` }));
      }, LANE_REGISTER_MS);
      this.hello = { launchId, resolve: registered.resolve };
      void child.exited.then(() =>
        registered.reject(new AckFailure({ code: "agent_launch_failed", message: `${this.title} stopped while starting` })),
      );
      signal.addEventListener("abort", () => registered.reject(new Error("launch cancelled")), { once: true });
      const facts = await registered.promise.finally(() => {
        clearTimeout(timer);
        this.hello = null;
      });
      // One lane-file write before the prime: the previous file to history, the new pointer.
      const previous = record.sessionFile;
      const history = isFile(previous) ? withHistory(record.history, previous) : record.history;
      if (previous !== undefined && !isFile(previous)) deps.log(`assistant ${this.id}: previous pointer ${previous} never materialized; dropped`);
      const fresh = this.record() ?? record;
      this.lanes.store.write(this.id, { ...fresh, history, sessionFile: facts.sessionFile ?? launchDir });
      await child.request({ type: "set_event_filter", events: [] }, LANE_DELIVER_MS).catch((error: unknown) => {
        deps.log(`assistant ${this.id}: set_event_filter failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      // omp's own whole-form ask (one `method:"ask"` request per form, one card on the phone) instead of one select per question.
      await child.request({ type: "set_ask_dialog", enabled: true }, LANE_DELIVER_MS).catch((error: unknown) => {
        deps.log(`assistant ${this.id}: set_ask_dialog failed (asks arrive one question at a time): ${error instanceof Error ? error.message : String(error)}`);
      });
      const prime = this.prime();
      if (prime !== null) {
        const answer = await child.request({ type: "prompt", message: prime }, LANE_DELIVER_MS);
        if (answer["success"] !== true)
          throw new AckFailure({ code: "agent_launch_failed", message: `${this.title} refused its prime: ${String(answer["error"] ?? "no reason")}` });
      }
      return ref;
    } catch (error) {
      void child.close("force");
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private prime(): string | null {
    try {
      const text = readFileSync(join(this.lanes.deps.agentHome, ".omp", "assistant", "agents", this.id, "prime.md"), "utf8").trim();
      return text.length === 0 ? null : text;
    } catch {
      return null;
    }
  }

  private dialogChanged(change: OmpDialogChange): void {
    const sessionId = this.sessionId;
    if (sessionId === null) return;
    this.lanes.deps.providerChange({ ...change, sessionId } as AgentProviderChange);
  }

  private frame(child: OmpChild, frame: Record<string, unknown>): void {
    if (this.child !== child) return;
    switch (frame["type"]) {
      case "extension_ui_request":
        if (frame["method"] === "cancel" && typeof frame["targetId"] === "string") this.dialogs?.onCancel(frame["targetId"]);
        else this.dialogs?.onRequest(frame);
        return;
      case "command_output":
        if (typeof frame["text"] === "string" && frame["text"].trim() !== "")
          this.lanes.deps.row(this.id, statusRow(this.id, this.lanes.deps.now(), frame["text"].trim().slice(0, 4000)));
        return;
      case "prompt_result":
        // Only the waiting input's own result (matched by request id; the prime's is not it): it settled, so it is no longer unobserved.
        if (this.awaiting === null || frame["id"] !== this.awaiting) return;
        this.landed = this.awaiting;
        if (this.actor.getSnapshot().matches({ ready: "awaitingRow" })) this.actor.send({ type: "row.observed" });
        return;
      default:
        return;
    }
  }

  /** A bridge change for the own session: a user row means omp took the waiting input. */
  observe(change: AgentProviderChange): void {
    if (change.kind !== "conversation" || change.sessionId !== this.sessionId) return;
    if (change.appended.some((message) => message.role === "user") && this.actor.getSnapshot().matches({ ready: "awaitingRow" }))
      this.actor.send({ type: "row.observed" });
  }

  private async deliver(input: LaneInputItem): Promise<DeliverOutput> {
    const child = this.child;
    if (child === null || !child.alive()) throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is not running` });
    if (input.deadline !== undefined && this.lanes.deps.now() > input.deadline)
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} took too long to start; nothing was sent. Send it again.` });
    const dialogs = this.dialogs;
    if (dialogs !== null && dialogs.openCount() > 0) {
      if (input.kind === "background") throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is waiting on Isaac; nothing was sent` });
      // Isaac typing over an open question answers it the way the terminal does: the question is dropped.
      dialogs.cancelAll();
    }
    const requestId = `turn-${input.opId}`;
    this.awaiting = requestId;
    this.landed = null;
    const answer = await child.request(
      {
        type: "prompt",
        id: requestId,
        message: input.text,
        streamingBehavior: "steer",
        ...(input.images === undefined || input.images.length === 0
          ? {}
          : { images: input.images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) }),
      },
      LANE_DELIVER_MS,
    );
    if (answer["success"] !== true)
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} did not take it: ${String(answer["error"] ?? "no reason")}` });
    // A command omp ran by itself (`agentInvoked: false`) leaves no row to wait for; nor does an input whose result came with its admission.
    const data = answer["data"];
    const builtin = typeof data === "object" && data !== null && "agentInvoked" in data && data.agentInvoked === false;
    return { landed: builtin || this.landed === requestId };
  }

  session(): AgentSession | undefined {
    return this.lanes.deps.sessions().find((session) => session.id === this.sessionId && session.status !== "ended");
  }

  private async close(mode: "quiet" | "operator" | "force", purpose: string): Promise<LaneCloseResult> {
    const child = this.child;
    if (child === null) return { outcome: "clean", late: false, detail: "no child" };
    const file = this.record()?.sessionFile ?? null;
    const transcript = isFile(file ?? undefined) ? file : null;
    const cursor = transcript === null ? 0 : statSync(transcript).size;
    if (mode === "quiet") {
      const busy = (detail: string): LaneCloseResult => ({ outcome: "busy", late: false, detail });
      if (this.actor.getSnapshot().context.unobserved !== null) return busy("an input is still waiting to land");
      if ((this.dialogs?.openCount() ?? 0) > 0) return busy("a question is open");
      const session = this.session();
      if (session !== undefined && session.status !== "idle") return busy(`status ${session.status}`);
      if ((session?.backgroundJobs?.length ?? 0) > 0) return busy("background jobs running");
      if (purpose === "rollover" && transcript !== null && this.lanes.deps.now() - lastActivityMs(transcript) < LANE_BUSY_MS)
        return busy("active in the last 10 minutes");
      const state = await child.getState(LANE_STATE_MS);
      if (state === null) return busy("no get_state answer");
      const quiet =
        state["isSettled"] === true &&
        state["isStreaming"] !== true &&
        state["isCompacting"] !== true &&
        state["hasPendingAsyncWork"] !== true &&
        state["queuedMessageCount"] === 0;
      if (!quiet) return busy(`not settled: ${JSON.stringify({ isStreaming: state["isStreaming"], queued: state["queuedMessageCount"], async: state["hasPendingAsyncWork"] })}`);
    }
    const result = await child.close(mode);
    const late = grewPast(transcript ?? (isFile(this.record()?.sessionFile) ? (this.record()?.sessionFile ?? null) : null), cursor);
    this.lanes.deps.log(`assistant ${this.id}: closed omp ${String(child.identity.pid)}: ${result.outcome}${late ? " late" : ""} in ${String(result.ms)} ms`);
    return { outcome: result.outcome, late, detail: `code ${String(result.code)} signal ${String(result.signal)}` };
  }

  private async returnToHerdr(force: boolean): Promise<string> {
    const deps = this.lanes.deps;
    const notes: string[] = [];
    const child = this.child;
    if (child !== null && child.alive()) {
      const closed = await child.close(force ? "force" : "operator");
      notes.push(`child ${closed.outcome}`);
    } else notes.push("no child");
    const read = this.lanes.store.read(this.id);
    const herdr = herdrStore(deps.assistantsDir, this.id);
    const record = read.kind === "ok" ? read.record : laneFromHerdr(herdr.load());
    const candidates = [record.sessionFile, ...[...record.history].reverse()];
    const last = candidates.find((file) => isFile(file) && hasMessages(file));
    if (last !== undefined) {
      try {
        const config = this.childEnv();
        await this.seed(config, this.env(config, "backout"), last, null);
        notes.push("recap ok");
      } catch (error) {
        notes.push(`recap failed: ${error instanceof AckFailure ? error.error.message : error instanceof Error ? error.message : String(error)}`);
      }
    } else notes.push("nothing to recap");
    const history = withHistory(record.history.filter((file) => isFile(file)), isFile(record.sessionFile) ? record.sessionFile : undefined);
    herdr.save({ history });
    const moved = this.lanes.store.retire(this.id, new Date(deps.now()));
    notes.push(`lane file ${moved ?? "absent"}`);
    deps.log(`assistant ${this.id}: returned to herdr: ${notes.join("; ")}`);
    deps.row(this.id, statusRow(this.id, deps.now(), `${this.title} switched back to its terminal; its next reply starts a fresh, recapped context.`));
    return notes.join("; ");
  }

  /** Request on the own child (abort, set_model, …); refused when there is none. */
  async rpc(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (child === null || !child.alive()) throw new AckFailure({ code: "agent_not_found", message: `${this.title} is not running` });
    const answer = await child.request(command, LANE_DELIVER_MS);
    if (answer["success"] !== true)
      throw new AckFailure({ code: "agent_cannot_respond", message: String(answer["error"] ?? `${String(command["type"])} refused`) });
    return answer;
  }
}

async function runSeed(argv: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  const [cmd, ...args] = argv;
  if (cmd === undefined) return { code: null, out: "empty seed argv" };
  const proc = Bun.spawn([cmd, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, out: `${stdout}${stderr}` };
}

export class Lanes {
  readonly store: LaneStore;
  private readonly lanes = new Map<string, Lane>();
  /** Ids whose flip or backout is running: their turns are refused meanwhile. */
  private readonly switching = new Set<string>();
  private sealedAll = false;

  constructor(readonly deps: LanesDeps) {
    this.store = new LaneStore(deps.assistantsDir);
    for (const id of this.store.ids()) this.load(id);
  }

  private load(id: string): Lane | undefined {
    const read = this.store.read(id);
    if (read.kind === "absent") return undefined;
    const held = read.kind === "invalid" ? `lane file unreadable: ${read.reason}` : (read.record.held?.reason ?? null);
    const lane = new Lane(id, this, held);
    this.lanes.set(id, lane);
    this.deps.log(`assistant ${id}: managed lane${held === null ? "" : ` (held: ${held})`}`);
    lane.start();
    return lane;
  }

  /**
   * The lane of `id` while it is managed. A returned lane is dropped; so is a lane whose file vanished,
   * but only while no operation runs on it (`idle`, `held`, `sealed`, no child): this is read from
   * change listeners, and stopping an actor mid-operation would cut off whoever waits on its answer.
   */
  private lane(id: string): Lane | undefined {
    const lane = this.lanes.get(id);
    if (lane === undefined) return this.store.exists(id) ? this.load(id) : undefined;
    const snapshot = lane.actor.getSnapshot();
    const done = snapshot.status === "done";
    const resting = lane.child === null && (snapshot.matches("idle") || snapshot.matches("held") || snapshot.matches("sealed"));
    if (done || (resting && !this.store.exists(id))) {
      if (!done) lane.actor.stop();
      this.lanes.delete(id);
      return this.store.exists(id) ? this.load(id) : undefined;
    }
    return lane;
  }

  managed(id: string): boolean {
    return this.lane(id) !== undefined;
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
   * The bridge's hello gate. `own`: this lane's spawned child (first hello or reconnect, or an
   * in-process session change inside its launch dir). `quarantine`: any other hello naming a
   * managed assistant or an own child's session. `null`: not ours; the bridge's own path runs.
   */
  helloGate(facts: HelloFacts): "own" | "quarantine" | null {
    for (const lane of this.lanes.values()) {
      const ref = lane.childRef;
      if (ref === null || lane.child === null || !lane.child.alive()) continue;
      // Our spawned pid is our child. Its first hello carries the launch id; a re-announce after an
      // in-process session change carries none (F33), so only a *different* launch id disqualifies.
      if (facts.pid !== ref.pid) continue;
      if (facts.launchId !== undefined && facts.launchId !== ref.launchId) return this.quarantine(lane, facts, "own pid with another launch id");
      const fileOk = facts.sessionFile === undefined || under(ref.launchDir, facts.sessionFile);
      if (facts.kind === "assistant" && facts.assistant === lane.id && fileOk) {
        lane.ownHello(facts);
        return "own";
      }
      return this.quarantine(lane, facts, "own pid with the wrong identity");
    }
    for (const lane of this.lanes.values()) {
      if (facts.assistant === lane.id) return this.quarantine(lane, facts, "claims a managed assistant");
      if (lane.sessionId !== null && facts.sessionId === lane.sessionId) return this.quarantine(lane, facts, "claims the own child's session");
    }
    if (facts.assistant !== undefined && this.store.exists(facts.assistant)) {
      const lane = this.lane(facts.assistant);
      if (lane !== undefined) return this.quarantine(lane, facts, "claims a managed assistant");
    }
    return null;
  }

  private quarantine(lane: Lane, facts: HelloFacts, why: string): "quarantine" {
    lane.quarantined.set(facts.sessionId, { sessionId: facts.sessionId, pid: facts.pid ?? null, at: this.deps.now() });
    this.deps.log(`assistant ${lane.id}: quarantined omp ${String(facts.pid ?? "?")} session ${facts.sessionId}: ${why} (left running, not listed)`);
    return "quarantine";
  }

  /** A bridge change: lanes watch their own sessions for rows and files. */
  observe(change: AgentProviderChange): void {
    if (change.kind === "sessions") {
      for (const lane of this.lanes.values()) {
        if (lane.sessionId === null) continue;
        const file = this.deps.sessions().find((session) => session.id === lane.sessionId)?.sessionFile;
        if (file !== undefined) lane.noteFile(file);
      }
      return;
    }
    if (change.kind === "conversation") this.ownerOf(change.sessionId)?.observe(change);
  }

  /**
   * One input for `id` (Isaac's turn, a job line, an answer follow-up). Resolves once omp admitted
   * it; rejects with `AckFailure` before anything was sent when the lane cannot take it now.
   */
  async submit(id: string, text: string, kind: "user" | "background", images?: LaneInputItem["images"]): Promise<void> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: `${id} is not a managed lane` });
    const title = lane.title;
    if (this.switching.has(id) || this.sealedAll)
      throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is switching over; nothing was sent. Send again in a minute.` });
    const snapshot = lane.actor.getSnapshot();
    if (snapshot.matches("held"))
      throw new AckFailure({ code: "agent_launch_failed", message: `${title} is paused (${snapshot.context.held ?? "held"}); nothing was sent.` });
    const input: LaneInputItem = {
      opId: lane.opId("input"),
      text,
      kind,
      deadline: this.deps.now() + LANE_TURN_MS,
      ...(images === undefined || images.length === 0 ? {} : { images }),
    };
    const event = { type: "input.submit", input } as const;
    if (!snapshot.can(event)) {
      if (kind === "background") throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is busy; nothing was sent` });
      throw new AckFailure({ code: "agent_cannot_respond", message: `${title} hasn't taken your last message yet; send this after it shows.` });
    }
    // A job line is never queued behind running work: queued input dies with the child on EOF (F36), after a 2xx.
    const status = lane.session()?.status;
    if (kind === "background" && status !== undefined && status !== "idle")
      throw new AckFailure({ code: "agent_cannot_respond", message: `${title} is busy (${status}); nothing was sent` });
    const result = await lane.op(event, input.opId, LANE_TURN_MS + LANE_DELIVER_MS + 1_000);
    if (!result.ok) {
      const code = result.code === "pending" || result.code === "busy" || result.code === "refused" ? "agent_cannot_respond" : result.code;
      throw new AckFailure({
        code: code as "agent_cannot_respond",
        message: result.code === "pending" ? `${title} did not answer in time; check the thread before sending again.` : result.message,
      });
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

  pendingAsk(sessionId: string): AgentAsk | null {
    return this.dialogsOf(sessionId)?.pendingAsk() ?? null;
  }

  pendingApproval(sessionId: string): AgentApproval | null {
    return this.dialogsOf(sessionId)?.pendingApproval() ?? null;
  }

  answerAsk(sessionId: string, askId: string, results: readonly AgentAskAnswer[]): void {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that question is no longer open" });
    dialogs.answerAsk(askId, results);
  }

  cancelAsk(sessionId: string, askId: string): void {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that question is no longer open" });
    dialogs.cancelAsk(askId);
  }

  decideApproval(sessionId: string, approvalId: string, allow: boolean, confirmed?: ApprovalConfirmation): void {
    const dialogs = this.dialogsOf(sessionId);
    if (dialogs === null) throw new AckFailure({ code: "agent_cannot_respond", message: "that approval is no longer open" });
    dialogs.decideApproval(approvalId, allow, confirmed);
  }

  /** Operator close (`agent.end`, registry removal). */
  async close(id: string): Promise<LaneResult | null> {
    const lane = this.lane(id);
    if (lane === undefined) return null;
    const opId = lane.opId("close");
    return lane.op({ type: "lane.close", opId }, opId, LANE_OP_MS);
  }

  async closeSession(sessionId: string): Promise<void> {
    const lane = this.ownerOf(sessionId);
    if (lane === undefined) throw new AckFailure({ code: "agent_not_found", message: "that omp session is no longer running" });
    const result = await this.close(lane.id);
    if (result !== null && !result.ok) throw new AckFailure({ code: "agent_cannot_respond", message: result.message });
  }

  /** `POST /assistant/rollover`: quiet close, then a fresh seeded session with the rollover line first. */
  async rollover(id: string, since: number): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) return { result: "not_managed" };
    const snapshot = lane.actor.getSnapshot();
    if (snapshot.matches("held")) return { result: "held", detail: snapshot.context.held ?? "held" };
    const started = lane.childRef?.startedAt ?? null;
    if (started !== null && started >= since) return { result: "fresh" };
    if (started === null) {
      const file = lane.record()?.sessionFile;
      if (isFile(file) && statSync(file).birthtimeMs >= since) return { result: "fresh" };
    }
    const opId = lane.opId("rollover");
    const line: LaneInputItem = {
      opId: lane.opId("line"),
      text: `[From ${lane.title}'s background jobs] Rollover: fresh context, read work/eva/agents/${id}/thread.md`,
      kind: "background",
    };
    const result = await lane.op({ type: "lane.rollover", opId, line }, opId, LANE_OP_MS);
    const out = result.ok ? { result: result.value } : { result: result.code === "busy" ? "busy" : result.code === "pending" ? "pending" : "held", detail: result.message };
    lane.lastRollover = { at: this.deps.now(), result: out.result };
    this.deps.log(`assistant ${id}: rollover ${out.result}${"detail" in out && out.detail !== undefined ? ` (${out.detail})` : ""}`);
    return out;
  }

  /** `assistant lane --backend omp`: closes the pre-flip pane by id, writes the lane file. */
  async flip(id: string): Promise<{ result: string; detail?: string }> {
    const agent = this.deps.agent(id);
    if (agent === undefined || agent.external === true)
      throw new AckFailure({ code: "invalid_command", message: `${id} is not an assistant the host can run` });
    if (this.store.exists(id)) throw new AckFailure({ code: "invalid_command", message: `${id} already runs on omp` });
    if (this.switching.has(id)) throw new AckFailure({ code: "invalid_command", message: `${id} is already switching` });
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(this.deps.childEnvPath, "utf8"));
    } catch {
      throw new AckFailure({ code: "agent_launch_failed", message: `child-env.json unreadable at ${this.deps.childEnvPath}` });
    }
    const parsed = parseChildEnv(json);
    if (!parsed.ok) throw new AckFailure({ code: "agent_launch_failed", message: `child-env.json ${parsed.reason}` });
    const checked = preflight(parsed.config, this.deps.preflightDeps, this.deps.readSecrets);
    if (!checked.ok) throw new AckFailure({ code: "agent_launch_failed", message: checked.reason });
    this.switching.add(id);
    try {
      const pane = this.deps
        .sessions()
        .find((session) => session.kind === "assistant" && session.assistant === id && session.status !== "ended");
      if (pane !== undefined) {
        if (pane.status !== "idle" || this.deps.blocked(pane.id) || (pane.backgroundJobs?.length ?? 0) > 0)
          return { result: "busy", detail: `the running ${agent.title} is ${pane.status}; nothing changed` };
        const gone = this.deps.closeSession(pane.id);
        const timeout = sleep(FLIP_PANE_MS, "timeout" as const);
        if ((await Promise.race([gone.then(() => "gone" as const), timeout])) === "timeout")
          return { result: "busy", detail: "the running pane did not close within 20 s; nothing changed" };
      }
      const herdr = herdrStore(this.deps.assistantsDir, id).load();
      this.store.write(id, laneFromHerdr(herdr));
      this.load(id);
      this.deps.log(`assistant ${id}: flipped to omp (lane file written; ${pane === undefined ? "no pane was running" : `pane session ${pane.id} closed`})`);
      return { result: "flipped" };
    } finally {
      this.switching.delete(id);
    }
  }

  /** `assistant lane --backend herdr [--force]`: from any lane state, back to a fresh herdr pane. */
  async backout(id: string, force: boolean): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "invalid_command", message: `${id} is not on omp` });
    this.switching.add(id);
    try {
      // A close already running ends within its ladder (≤ 13 s): backout follows it instead of being refused.
      if (lane.actor.getSnapshot().matches("closing"))
        await waitFor(lane.actor, (snapshot) => !snapshot.matches("closing"), { timeout: LANE_OP_MS }).catch(() => undefined);
      const opId = lane.opId("backout");
      const result = await lane.op({ type: "lane.backout", opId, force }, opId, LANE_OP_MS + 20_000);
      if (result.ok) {
        lane.actor.stop();
        this.lanes.delete(id);
        return { result: "returned", detail: result.value };
      }
      return { result: result.code === "busy" ? "busy" : "failed", detail: result.message };
    } finally {
      this.switching.delete(id);
    }
  }

  /** Clears `held` (operator); refused while a stuck child lives. */
  async release(id: string): Promise<{ result: string; detail?: string }> {
    const lane = this.lane(id);
    if (lane === undefined) throw new AckFailure({ code: "invalid_command", message: `${id} is not on omp` });
    const opId = lane.opId("release");
    const result = await lane.op({ type: "lane.release", opId }, opId, LANE_OP_MS);
    return result.ok ? { result: result.value } : { result: "refused", detail: result.message };
  }

  /** Install: seal every lane after a quiet clean close; any refusal unseals all. */
  async quiesce(): Promise<{ result: "sealed" | "refused"; lanes: Record<string, string> }> {
    const out: Record<string, string> = {};
    const lanes = [...this.lanes.values()];
    const results = await Promise.all(
      lanes.map(async (lane) => {
        const opId = lane.opId("quiesce");
        const result = await lane.op({ type: "lane.quiesce", opId }, opId, LANE_OP_MS);
        out[lane.id] = result.ok ? result.value : `${result.code}: ${result.message}`;
        return result.ok;
      }),
    );
    if (results.every(Boolean)) {
      this.sealedAll = true;
      return { result: "sealed", lanes: out };
    }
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

  /** Shutdown's first step: EOF to every own child, at most `SHUTDOWN_MS` together. */
  async shutdown(): Promise<void> {
    this.sealedAll = true;
    const closing = [...this.lanes.values()].flatMap((lane) => (lane.child === null ? [] : [lane.child.close("operator")]));
    if (closing.length === 0) return;
    await Promise.race([Promise.allSettled(closing), sleep(SHUTDOWN_MS)]);
  }

  listing(): LaneListing[] {
    return this.store.ids().flatMap((id) => {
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
          lastRollover: lane.lastRollover,
          record: lane.record(),
          quarantined: [...lane.quarantined.values()],
        },
      ];
    });
  }
}
